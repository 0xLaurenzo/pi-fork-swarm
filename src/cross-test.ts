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
}

export interface CrossTestCandidateSummary {
	candidateId: string;
	siblingPassed: number;
	siblingFailed: number;
	siblingIncompatible: number;
	failures: Array<{ fromIds: string[]; detail: string }>;
	incompatibleDetails?: Array<{ fromIds: string[]; detail: string }>;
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
	signal?: AbortSignal;
}): Promise<CrossTestTournamentResult> {
	const { finalists, pool, worktrees, repoRoot, verification, signal } = options;
	const t0 = Date.now();

	const byCandidateId = new Map<string, CrossTestCandidateSummary>();
	for (const c of finalists) {
		byCandidateId.set(c.id, {
			candidateId: c.id,
			siblingPassed: 0,
			siblingFailed: 0,
			siblingIncompatible: 0,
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
			suiteByFp.set(fp, { fingerprint: fp, testDiff: sp.testDiff, authorIds: [c.id] });
		}
	}

	const uniqueSuites = [...suiteByFp.values()];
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
				if (!summary.incompatibleDetails) summary.incompatibleDetails = [];
				summary.incompatibleDetails.push({
					fromIds: cell.suiteAuthorIds,
					detail: cell.failureDetail,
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
			const fromLabels = f.fromIds.map((fid) => labelById.get(fid) ?? fid).join("/");
			lines.push(`    * FAILED suite from ${fromLabels}: ${f.detail}`);
		}
		for (const inc of (sum.incompatibleDetails ?? []).slice(0, 2)) {
			const fromLabels = inc.fromIds.map((fid) => labelById.get(fid) ?? fid).join("/");
			lines.push(`    * COMPILE_INCOMPATIBLE suite from ${fromLabels}: ${inc.detail}`);
		}
	}

	return lines.join("\n");
}
