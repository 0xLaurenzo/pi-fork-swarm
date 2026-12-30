/**
 * Cross-Testing Tournament (execution-based judging) for `@inkling/pi-fork-swarm`.
 *
 * Splits each finalist's unified git diff into:
 *   - `prodDiff`: non-test production code changes
 *   - `testDiff`: test & snapshot file changes (`isTestOrSnapshotFile`)
 *
 * Then executes every unique sibling `testDiff` against every other compiled finalist's
 * `prodDiff` inside our isolated `WorktreePool` slots (reusing warm APFS CoW Cargo targets),
 * giving the Final Judge hard pass/fail counterexample evidence instead of pure static guessing.
 */

import { diffFingerprint } from "./archive.ts";
import { isTestOrSnapshotFile } from "./dynamic-archive.ts";
import { extractFailureSignature, runVerificationGate } from "./test-gate.ts";
import type { CandidateElite, VerificationConfig } from "./types.ts";
import type { ManagedWorktree, WorktreePool } from "./worktree.ts";

export type CrossTestCellOutcome = "self" | "pass" | "test_fail" | "compile_incompatible" | "apply_conflict" | "skipped";

export interface CrossTestCellResult {
	candidateId: string;
	suiteAuthorIds: string[];
	outcome: CrossTestCellOutcome;
	failureDetail?: string;
	/** True when the sibling test suite only modifies integration test files (`tests/`), indicating public-API usage. */
	isIntegrationSuite?: boolean;
}

export interface CrossTestCandidateSummary {
	candidateId: string;
	siblingPassed: number;
	siblingFailed: number;
	siblingIncompatible: number;
	/** Count of compile errors against sibling integration test suites (`tests/`), indicating public-API/macro compile defects. */
	publicCompileErrors?: number;
	failures: Array<{ fromIds: string[]; detail: string }>;
	incompatibleDetails?: Array<{ fromIds: string[]; detail: string; isIntegrationSuite?: boolean }>;
}

/**
 * Count added/removed lines in a unified git diff (excluding `+++` / `---` file headers).
 * Used to measure production-only diff churn so thorough regression tests never penalize fitness.
 */
export function countDiffChangedLines(diff: string): number {
	if (!diff || !diff.trim()) return 0;
	let count = 0;
	for (const line of diff.split("\n")) {
		if ((line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---"))) {
			count++;
		}
	}
	return count;
}

/** Extract a concise 1-line compiler diagnostic from verification gate output for compile-incompatible suites. */
function extractCompileErrorDetail(outputTail: string): string | undefined {
	if (!outputTail) return undefined;
	const lines = outputTail
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const primary = lines.filter(
		(l) =>
			/^error(\[E\d+\])?:/i.test(l) ||
			/cannot find|not found in|mismatched types|trait bound|TS\d{4}:|SyntaxError|TypeError/i.test(l),
	);
	if (primary.length > 0) {
		return primary.slice(0, 2).join(" | ").slice(0, 220);
	}
	const sig = extractFailureSignature(outputTail);
	return sig ? sig.slice(0, 220) : undefined;
}

export interface CrossTestTournamentResult {
	uniqueSuites: number;
	pairsExecuted: number;
	wallMs: number;
	byCandidateId: Map<string, CrossTestCandidateSummary>;
	cells: CrossTestCellResult[];
}

/**
 * Split a unified git diff cleanly into production-file sections vs test/snapshot-file sections
 * while preserving exact diff headers and trailing newlines for `git apply`.
 */
export function splitDiffProdAndTest(diff: string): {
	prodDiff: string;
	testDiff: string;
	prodFiles: string[];
	testFiles: string[];
} {
	if (!diff || !diff.trim()) {
		return { prodDiff: "", testDiff: "", prodFiles: [], testFiles: [] };
	}

	const lines = diff.split("\n");
	const sections: Array<{ file: string; lines: string[] }> = [];
	let current: { file: string; lines: string[] } | null = null;

	for (const line of lines) {
		const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (m) {
			if (current) sections.push(current);
			current = { file: m[2], lines: [line] };
			continue;
		}
		if (current) current.lines.push(line);
	}
	if (current) sections.push(current);

	const prodSections: string[] = [];
	const testSections: string[] = [];
	const prodFiles: string[] = [];
	const testFiles: string[] = [];

	for (const sec of sections) {
		// Trim trailing empty string caused by final newline split so we re-join cleanly with `\n`
		const secLines = sec.lines.length > 0 && sec.lines[sec.lines.length - 1] === "" ? sec.lines.slice(0, -1) : sec.lines;
		const text = `${secLines.join("\n")}\n`;
		if (isTestOrSnapshotFile(sec.file)) {
			testSections.push(text);
			testFiles.push(sec.file);
		} else {
			prodSections.push(text);
			prodFiles.push(sec.file);
		}
	}

	return {
		prodDiff: prodSections.join(""),
		testDiff: testSections.join(""),
		prodFiles,
		testFiles,
	};
}

interface UniqueTestSuite {
	fingerprint: string;
	testDiff: string;
	authorIds: string[];
	testLoc: number;
	isIntegrationSuite: boolean;
}

/** True if all files in a test diff live in an integration test directory (`tests/`, `__tests__/`, `test/`), i.e. public-API tests. */
function isPublicIntegrationTestSuite(testFiles: readonly string[]): boolean {
	if (testFiles.length === 0) return false;
	return testFiles.every((f) => /(^|\/)(tests|__tests__|test)\//i.test(f));
}

/**
 * Run a parallel cross-testing tournament across `finalists` using `worktrees` slots.
 */
export async function runCrossTestTournament(options: {
	finalists: readonly CandidateElite[];
	pool: WorktreePool;
	worktrees: readonly ManagedWorktree[];
	repoRoot: string;
	verification: VerificationConfig;
	/** Optional cap on unique sibling test suites executed (defaults to 5, preferring largest integration suites first). */
	maxUniqueSuites?: number;
	signal?: AbortSignal;
}): Promise<CrossTestTournamentResult> {
	const { finalists, pool, worktrees, repoRoot, verification, maxUniqueSuites = 5, signal } = options;
	const t0 = Date.now();

	const byCandidateId = new Map<string, CrossTestCandidateSummary>();
	for (const c of finalists) {
		byCandidateId.set(c.id, {
			candidateId: c.id,
			siblingPassed: 0,
			siblingFailed: 0,
			siblingIncompatible: 0,
			publicCompileErrors: 0,
			failures: [],
			incompatibleDetails: [],
		});
	}

	if (finalists.length < 2 || !verification.testCommand || worktrees.length === 0 || signal?.aborted) {
		return { uniqueSuites: 0, pairsExecuted: 0, wallMs: Date.now() - t0, byCandidateId, cells: [] };
	}

	// 1. Split each finalist's diff and deduplicate identical test diffs
	const splitById = new Map<string, ReturnType<typeof splitDiffProdAndTest>>();
	const suiteByFp = new Map<string, UniqueTestSuite>();
	for (const c of finalists) {
		const sp = splitDiffProdAndTest(c.diff);
		splitById.set(c.id, sp);
		if (!sp.testDiff.trim()) continue;
		const fp = diffFingerprint(sp.testDiff);
		const existing = suiteByFp.get(fp);
		if (existing) {
			existing.authorIds.push(c.id);
		} else {
			suiteByFp.set(fp, {
				fingerprint: fp,
				testDiff: sp.testDiff,
				authorIds: [c.id],
				testLoc: countDiffChangedLines(sp.testDiff),
				isIntegrationSuite: isPublicIntegrationTestSuite(sp.testFiles),
			});
		}
	}

	const allUniqueSuites = [...suiteByFp.values()].sort(
		(a, b) =>
			Number(b.isIntegrationSuite) - Number(a.isIntegrationSuite) ||
			b.testLoc - a.testLoc ||
			a.fingerprint.localeCompare(b.fingerprint),
	);
	const uniqueSuites = maxUniqueSuites > 0 ? allUniqueSuites.slice(0, maxUniqueSuites) : allUniqueSuites;
	if (uniqueSuites.length === 0) {
		return { uniqueSuites: 0, pairsExecuted: 0, wallMs: Date.now() - t0, byCandidateId, cells: [] };
	}

	// 2. Build deterministic off-diagonal evaluation jobs
	interface CrossJob {
		candidate: CandidateElite;
		prodDiff: string;
		suite: UniqueTestSuite;
	}
	const jobs: CrossJob[] = [];
	for (const cand of finalists) {
		if (!cand.gate.compiled) continue;
		const sp = splitById.get(cand.id)!;
		if (!sp.prodDiff.trim()) continue;
		for (const suite of uniqueSuites) {
			if (suite.authorIds.includes(cand.id)) continue;
			jobs.push({ candidate: cand, prodDiff: sp.prodDiff, suite });
		}
	}

	if (jobs.length === 0) {
		return { uniqueSuites: uniqueSuites.length, pairsExecuted: 0, wallMs: Date.now() - t0, byCandidateId, cells: [] };
	}

	// 3. Execute jobs in parallel across allocated worktree slots (each with warm APFS CoW Cargo target)
	const cells: CrossTestCellResult[] = new Array(jobs.length);
	let nextIdx = 0;
	const workerCount = Math.min(worktrees.length, jobs.length);

	const runSlot = async (slotIdx: number) => {
		const wt = worktrees[slotIdx];
		while (true) {
			if (signal?.aborted) return;
			const idx = nextIdx++;
			if (idx >= jobs.length) return;
			const job = jobs[idx];

			const prodOk = await pool.resetSlot(wt, job.prodDiff);
			if (!prodOk) {
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "apply_conflict",
				};
				continue;
			}
			const testOk = await pool.applyExtraDiff(wt, job.suite.testDiff);
			if (!testOk) {
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "apply_conflict",
				};
				continue;
			}

			const gate = await runVerificationGate(
				wt.dir,
				repoRoot,
				{
					...verification,
					checkCommand: null,
					benchCommand: null,
				},
				signal,
				wt.buildDir,
				wt.cargoTargetDir,
			);

			if (gate.aborted || signal?.aborted) {
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "skipped",
				};
				continue;
			}

			if (gate.executed && gate.passed) {
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "pass",
				};
			} else if (!gate.compiled) {
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "compile_incompatible",
					failureDetail: extractCompileErrorDetail(gate.outputTail),
					isIntegrationSuite: job.suite.isIntegrationSuite,
				};
			} else {
				const detail =
					extractFailureSignature(gate.outputTail) ||
					gate.outputTail
						.split("\n")
						.map((l) => l.trim())
						.filter((l) => /FAILED|assertion|panicked|error\[|thread '.*' panicked/i.test(l))
						.slice(-2)
						.join(" | ")
						.slice(0, 220) ||
					"sibling test suite failed";
				cells[idx] = {
					candidateId: job.candidate.id,
					suiteAuthorIds: job.suite.authorIds,
					outcome: "test_fail",
					failureDetail: detail,
				};
			}
		}
	};

	await Promise.all(Array.from({ length: workerCount }, (_, s) => runSlot(s)));

	// 4. Aggregate deterministic per-candidate summaries
	const completedCells = cells.filter((c): c is CrossTestCellResult => Boolean(c));
	for (const cell of completedCells) {
		const summary = byCandidateId.get(cell.candidateId);
		if (!summary) continue;
		if (cell.outcome === "pass") {
			summary.siblingPassed++;
		} else if (cell.outcome === "test_fail") {
			summary.siblingFailed++;
			summary.failures.push({
				fromIds: cell.suiteAuthorIds,
				detail: cell.failureDetail ?? "sibling test failed",
			});
		} else if (cell.outcome === "compile_incompatible" || cell.outcome === "apply_conflict") {
			summary.siblingIncompatible++;
			if (cell.outcome === "compile_incompatible" && cell.failureDetail) {
				if (cell.isIntegrationSuite) {
					summary.publicCompileErrors = (summary.publicCompileErrors ?? 0) + 1;
				}
				if (!summary.incompatibleDetails) summary.incompatibleDetails = [];
				summary.incompatibleDetails.push({
					fromIds: cell.suiteAuthorIds,
					detail: cell.failureDetail,
					isIntegrationSuite: cell.isIntegrationSuite,
				});
			}
		}
	}

	return {
		uniqueSuites: uniqueSuites.length,
		pairsExecuted: completedCells.length,
		wallMs: Date.now() - t0,
		byCandidateId,
		cells: completedCells,
	};
}

/**
 * Rank a broader pre-tournament candidate pool using hard Cross-Test execution evidence
 * BEFORE shrinking to `maxFinalists` for the LLM Judge.
 *
 * Priority order (Bitter-Lesson execution evidence first, never short-diff bias):
 *   1. Fewest runtime `TEST_FAIL`s (`siblingFailed` ascending)
 *   2. Fewest public integration-test compile errors (`publicCompileErrors` ascending)
 *   3. Most sibling test suites passed (`siblingPassed` descending)
 *   4. Discriminator bonus: candidate's own test suite exposed a `TEST_FAIL` or public
 *      integration-test compile error on at least 1 other candidate (while itself passing!)
 *   5. Distinct MAP-Elites niche diversity (keep one leader per semantic cell before duplicates)
 *   6. Tie-breaker: fitness descending, then ID.
 */
export function rankFinalistsByCrossTest(
	candidates: readonly CandidateElite[],
	tournament: CrossTestTournamentResult,
	maxFinalists: number,
): CandidateElite[] {
	if (candidates.length <= maxFinalists || tournament.pairsExecuted === 0) {
		return candidates.slice(0, maxFinalists);
	}

	// Track which candidate authors wrote a test suite that exposed a behavioral or public-API defect in a sibling
	const discriminatorKills = new Map<string, number>();
	for (const cell of tournament.cells) {
		const isStrongKill =
			cell.outcome === "test_fail" ||
			(cell.outcome === "compile_incompatible" && Boolean(cell.isIntegrationSuite) && Boolean(cell.failureDetail));
		if (!isStrongKill) continue;
		for (const authorId of cell.suiteAuthorIds) {
			discriminatorKills.set(authorId, (discriminatorKills.get(authorId) ?? 0) + 1);
		}
	}

	const scoreOf = (c: CandidateElite) => {
		const s = tournament.byCandidateId.get(c.id);
		const failed = s?.siblingFailed ?? 0;
		const pubCompile = s?.publicCompileErrors ?? 0;
		const passed = s?.siblingPassed ?? 0;
		const kills = failed === 0 ? (discriminatorKills.get(c.id) ?? 0) : 0;
		return { failed, pubCompile, passed, kills };
	};

	const sorted = [...candidates].sort((a, b) => {
		const sa = scoreOf(a);
		const sb = scoreOf(b);
		if (sa.failed !== sb.failed) return sa.failed - sb.failed;
		if (sa.pubCompile !== sb.pubCompile) return sa.pubCompile - sb.pubCompile;
		if (sb.passed !== sa.passed) return sb.passed - sa.passed;
		if (sb.kills !== sa.kills) return sb.kills - sa.kills;
		return b.fitness - a.fitness || a.id.localeCompare(b.id);
	});

	// Preserve niche diversity among tied top survivors while always keeping strict execution leaders first
	const picked: CandidateElite[] = [];
	const seenIds = new Set<string>();
	const seenNiches = new Set<string>();

	// First pass: always keep any candidate that strictly discriminated (killed a sibling) and has 0 failures
	for (const c of sorted) {
		if (picked.length >= maxFinalists) break;
		const s = scoreOf(c);
		if (s.failed === 0 && s.pubCompile === 0 && s.kills > 0 && !seenIds.has(c.id)) {
			seenIds.add(c.id);
			seenNiches.add(c.niche.key);
			picked.push(c);
		}
	}

	// Second pass: best survivor from each distinct semantic niche
	for (const c of sorted) {
		if (picked.length >= maxFinalists) break;
		if (seenIds.has(c.id) || seenNiches.has(c.niche.key)) continue;
		seenIds.add(c.id);
		seenNiches.add(c.niche.key);
		picked.push(c);
	}

	// Third pass: fill remaining slots strictly by execution rank
	for (const c of sorted) {
		if (picked.length >= maxFinalists) break;
		if (seenIds.has(c.id)) continue;
		seenIds.add(c.id);
		picked.push(c);
	}

	return picked.slice(0, maxFinalists);
}

/**
 * Format cross-testing tournament evidence for the Final Judge prompt using `labelById`
 * (anonymous `Candidate A`, `Candidate B`, ... labels when blind judging is active).
 */
export function formatCrossTestTournamentSummary(
	tournament: CrossTestTournamentResult,
	orderedCandidateIds: readonly string[],
	labelById: ReadonlyMap<string, string>,
): string {
	if (tournament.uniqueSuites === 0 || tournament.pairsExecuted === 0) {
		return "";
	}

	const formatAuthors = (fromIds: readonly string[]): string => {
		const labels = fromIds.map((fid) => labelById.get(fid) ?? "an archive sibling");
		return [...new Set(labels)].join("/");
	};

	const lines: string[] = [
		`Cross-Testing Tournament Results (${tournament.uniqueSuites} unique sibling test suite(s), ${tournament.pairsExecuted} cross-evaluations):`,
		"- Each candidate's production patch was tested against every OTHER candidate's newly written test files.",
		"- `TEST_FAIL` means the sibling test compiled cleanly against this patch and FAILED (strong behavioral counterexample).",
		"- `INCOMPATIBLE` means the sibling test failed to apply or compile; inspect the compiler error below — differing private helper names are neutral, whereas a compile error on public API / macros / trait bounds (e.g., `E0599` / `E0277`) may indicate a real compile-time defect.",
		"",
	];

	for (const id of orderedCandidateIds) {
		const label = labelById.get(id) ?? id;
		const sum = tournament.byCandidateId.get(id);
		if (!sum) continue;
		const totalChecked = sum.siblingPassed + sum.siblingFailed;
		const statusLine =
			`- ${label}: passed ${sum.siblingPassed}/${totalChecked} compatible sibling test suite(s)` +
			(sum.siblingFailed > 0 ? `, **FAILED ${sum.siblingFailed}**` : "") +
			(sum.siblingIncompatible > 0 ? ` (${sum.siblingIncompatible} incompatible/skipped)` : "");
		lines.push(statusLine);
		for (const f of sum.failures.slice(0, 3)) {
			lines.push(`    * FAILED suite from ${formatAuthors(f.fromIds)}: ${f.detail}`);
		}
		for (const inc of (sum.incompatibleDetails ?? []).slice(0, 2)) {
			lines.push(`    * COMPILE_INCOMPATIBLE suite from ${formatAuthors(inc.fromIds)}: ${inc.detail}`);
		}
	}

	return lines.join("\n");
}
