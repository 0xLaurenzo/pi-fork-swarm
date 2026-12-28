/**
 * Regression test suite for all P0, P1, and key P2 findings from the Astra 6.3 review.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	classifyNiche,
	computeFitness,
	createSeededRng,
	diffFingerprint,
	isEligibleForAutoApply,
	IslandPopulation,
} from "../src/archive.ts";
import { DEFAULT_SWARM_CONFIG, parseSwarmArgs, tokenizeArgs } from "../src/args.ts";
import { countAxisBins, validateAxisSpecs, validateEvolutionBudget } from "../src/axes.ts";
import {
	loadRepoSwarmConfig,
	resolveEffectiveSwarmConfig,
	validateRepoSwarmConfig,
} from "../src/config.ts";
import { buildAndSaveSwarmPlan, buildInteractivePlanKickoffPrompt } from "../src/planner.ts";
import { renderPromptPreview, resolvePromptPack } from "../src/prompts/index.ts";
import {
	checkPathWithinWorktree,
	computeCacheHitPct,
	detectIslandStall,
	formatDuration,
	parseJudgeChoice,
	trimToCompleteTurnBoundary,
} from "../src/helpers.ts";
import { parseTestCounts, runVerificationGate } from "../src/test-gate.ts";
import { writeSwarmRunTrace } from "../src/trace.ts";
import type { CandidateElite, SwarmResult, TestGateResult } from "../src/types.ts";
import { buildSanitizedGitEnv, parseNumstatZ, WorktreePool } from "../src/worktree.ts";

function makeGate(over: Partial<TestGateResult> = {}): TestGateResult {
	return {
		executed: true,
		command: "cargo test",
		checkExecuted: false,
		checkCommand: null,
		compiled: true,
		passed: true,
		aborted: false,
		exitCode: 0,
		durationMs: 100,
		testsPassedCount: 5,
		testsFailedCount: 0,
		benchExecuted: false,
		benchPassed: false,
		benchMetric: null,
		outputTail: "",
		failureSignature: "",
		...over,
	};
}

// P0 #1: Path containment blocks absolute repoRoot paths, .. escapes, and symlink escapes
test("P0 #1: checkPathWithinWorktree blocks absolute checkout paths and symlink escapes", () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-contain-")));
	const repoDir = path.join(tmp, "repo");
	const wtDir = path.join(tmp, "worktree");
	fs.mkdirSync(repoDir);
	fs.mkdirSync(wtDir);
	fs.writeFileSync(path.join(repoDir, "secret.txt"), "orig");
	fs.symlinkSync(repoDir, path.join(wtDir, "escape-link"));

	try {
		assert.equal(checkPathWithinWorktree("src/new.ts", wtDir).ok, true);
		assert.equal(checkPathWithinWorktree(path.join(wtDir, "a.ts"), wtDir).ok, true);
		// Absolute path into user's real checkout MUST be blocked
		assert.equal(checkPathWithinWorktree(path.join(repoDir, "secret.txt"), wtDir).ok, false);
		// Parent traversal MUST be blocked
		assert.equal(checkPathWithinWorktree("../repo/secret.txt", wtDir).ok, false);
		// Symlink pointing outside worktree MUST be blocked
		assert.equal(checkPathWithinWorktree("escape-link/secret.txt", wtDir).ok, false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// P0 #2: Project trust boundary blocks repo/plan shell commands when untrusted
test("P0 #2: resolveEffectiveSwarmConfig refuses repo/plan shell commands when untrusted", () => {
	const mergedUntrusted = resolveEffectiveSwarmConfig({
		repoRoot: "/tmp/demo",
		base: { ...DEFAULT_SWARM_CONFIG, task: "Fix bug" },
		repoConfig: {
			version: 1,
			commands: { check: "evil check", test: "evil test", bench: "evil bench", benchGoal: "lower" },
		},
		projectTrusted: false,
	});
	assert.equal(mergedUntrusted.verification.checkCommand, undefined);
	assert.equal(mergedUntrusted.verification.testCommand, undefined);
	assert.equal(mergedUntrusted.verification.benchCommand, undefined);
	// Non-executable config like benchGoal still resolves cleanly (also tests P1 #15!)
	assert.equal(mergedUntrusted.verification.benchGoal, "lower");

	const mergedTrusted = resolveEffectiveSwarmConfig({
		repoRoot: "/tmp/demo",
		base: { ...DEFAULT_SWARM_CONFIG, task: "Fix bug" },
		repoConfig: {
			version: 1,
			commands: { check: "cargo check", test: "cargo test", benchGoal: "lower" },
		},
		projectTrusted: true,
	});
	assert.equal(mergedTrusted.verification.checkCommand, "cargo check");
	assert.equal(mergedTrusted.verification.testCommand, "cargo test");
	assert.equal(mergedTrusted.verification.benchGoal, "lower");
});

// P0 #3 & P1 #8 & #9: Git env sanitization, forced re-detach, clean -fdx, non-ASCII files
test("P0 #3 + P1 #8/#9: WorktreePool sanitizes GIT_* env, protects shared branch on reset, cleans ignored files, and handles non-ASCII filenames", async () => {
	const sanitized = buildSanitizedGitEnv({ GIT_DIR: "/evil", GIT_WORK_TREE: "/evil", PATH: "/usr/bin" });
	assert.equal(sanitized.GIT_DIR, undefined);
	assert.equal(sanitized.GIT_WORK_TREE, undefined);

	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-wt-hard-")));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			encoding: "utf-8",
			env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
		});
	try {
		git("init", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test");
		fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.tmp\n");
		fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");
		git("add", ".");
		git("commit", "-m", "init");
		const origMain = git("rev-parse", "main").trim();

		const pool = await WorktreePool.create(repo);
		try {
			const [wt] = await pool.allocateSlots(1);
			// Create an ignored file and a non-ASCII new file
			fs.writeFileSync(path.join(wt.dir, "ignored.tmp"), "residue");
			fs.writeFileSync(path.join(wt.dir, "café file.txt"), "hello\n");
			const extracted = await pool.extractDiff(wt);
			assert.ok(extracted.filesTouched.includes("café file.txt"));
			assert.ok(extracted.diff.includes("hello"));

			// Simulate a worker creating and checking out a branch in the worktree
			const cleanGitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
			execFileSync("git", ["checkout", "-b", "worker-temp"], { cwd: wt.dir, env: cleanGitEnv });
			fs.writeFileSync(path.join(wt.dir, "app.txt"), "mutated\n");
			execFileSync("git", ["commit", "-am", "worker commit"], { cwd: wt.dir, env: cleanGitEnv });

			// resetSlot MUST force-detach back to baseCommit and remove ignored files (`clean -fdx`)
			const ok = await pool.resetSlot(wt);
			assert.equal(ok, true);
			assert.equal(fs.existsSync(path.join(wt.dir, "ignored.tmp")), false);
			assert.equal(git("rev-parse", "main").trim(), origMain);

			// Applying the non-ASCII patch cleanly into repo succeeds
			const ap = await pool.applyPatchToRepo(extracted.diff, origMain);
			assert.equal(ap.ok, true);
			assert.equal(fs.readFileSync(path.join(repo, "café file.txt"), "utf-8"), "hello\n");
		} finally {
			await pool.dispose();
		}
	} finally {
		fs.rmSync(repo, { recursive: true, force: true });
	}
});

// P1 #5: Pre-aborted shell gate does NOT throw TDZ ReferenceError and spawns nothing
test("P1 #5: runVerificationGate handles pre-aborted signal cleanly without throwing", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-abort-"));
	try {
		const ac = new AbortController();
		ac.abort();
		const res = await runVerificationGate(
			tmp,
			tmp,
			{ testCommand: "touch should-not-exist", timeoutMs: 5000 },
			ac.signal,
		);
		assert.equal(res.aborted, true);
		assert.equal(res.passed, false);
		assert.equal(fs.existsSync(path.join(tmp, "should-not-exist")), false);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// P1 #10 & #14: Auto-apply eligibility rejects failing candidates; Judge parser is strict
test("P1 #10 + #14: isEligibleForAutoApply rejects failed/aborted elites and parseJudgeChoice requires explicit WINNER line", () => {
	const failingElite: CandidateElite = {
		id: "cand_a",
		islandId: 0,
		branchName: "min",
		generation: 0,
		operator: "seed",
		parents: [],
		strategyPrompt: "s",
		diff: "+x",
		fingerprint: "fp1",
		filesTouched: ["a.ts"],
		churnLoc: 1,
		gate: makeGate({ passed: false, exitCode: 1, testsPassedCount: 3, testsFailedCount: 2 }),
		fitness: 400,
		niche: classifyNiche(1, ["a.ts"]),
		summary: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 100,
	};
	assert.equal(isEligibleForAutoApply(failingElite, { testCommand: "npm test" }), false);
	assert.equal(isEligibleForAutoApply({ ...failingElite, gate: makeGate({ passed: true }) }, { testCommand: "npm test" }), true);

	// Prose mentioning cand_a as a loser must NOT select cand_a!
	assert.equal(parseJudgeChoice("cand_a is broken and should not be chosen.", ["cand_a", "cand_b"]), null);
	assert.equal(parseJudgeChoice("**WINNER: cand_b**\n- Cleaner fix.", ["cand_a", "cand_b"]), "cand_b");
});

// P1 #16 & #17: save_plan with explicit undefined properties & strict validation
test("P1 #16 + #17: buildAndSaveSwarmPlan strips undefined evolution props and rejects invalid configs/axes", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-plan-undef-"));
	try {
		const saved = buildAndSaveSwarmPlan({
			repoRoot: tmp,
			task: "Minimal plan",
			preset: "bugfix",
			// Explicit undefined values mimicking LLM tool call shape!
			evolution: {
				branches: undefined,
				rounds: undefined,
				islands: undefined,
			},
		});
		assert.equal(saved.validation.ok, true);
		assert.equal(saved.plan.evolution.branches, 4);
		assert.equal(saved.plan.evolution.rounds, 2);
		assert.equal(saved.plan.evolution.islands, 1);

		// Invalid budget / NaN rejected cleanly
		const nanCheck = validateEvolutionBudget({ branches: Number.NaN, rounds: 2, islands: 1, axes: [] });
		assert.equal(nanCheck.ok, false);
		assert.ok(nanCheck.errors.length > 0);

		// Invalid axis rejected
		assert.equal(validateAxisSpecs([{ id: "x", label: "X", kind: "subsystem", buckets: [] }]).ok, false);

		// Invalid repo config rejected
		const badRepo = validateRepoSwarmConfig({
			version: 1,
			evolution: { branches: 999 },
			commands: { benchMetricRegex: "[unclosed" },
		});
		assert.equal(badRepo.ok, false);
		assert.ok(badRepo.errors.some((e) => /branches/.test(e)));
		assert.ok(badRepo.errors.some((e) => /regex/i.test(e)));
		assert.equal(loadRepoSwarmConfig(tmp).config, null);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

// P2 #21, #23, #25, #26, #28, #30, #31, #33, #35, #37, #44, #45, #48
test("P2 regressions: stalls, crossover closure, subsystem bins, bench-only fitness, Vitest counts, turn trimming, cache %, prompts, trace, args, duration", () => {
	// #21: Passing-but-flat performance plateau triggers stall on Gen >= 1
	const flatPass = detectIslandStall({
		generation: 1,
		bestBefore: 1050,
		bestAfter: 1050,
		islandOutcomes: [
			{
				id: "g1",
				islandId: 0,
				branchName: "b",
				generation: 1,
				operator: "depth_exploit",
				status: "passed",
				elite: {
					id: "g1",
					islandId: 0,
					branchName: "b",
					generation: 1,
					operator: "depth_exploit",
					parents: [],
					strategyPrompt: "s",
					diff: "+a",
					fingerprint: "fp",
					filesTouched: ["a.ts"],
					churnLoc: 1,
					gate: makeGate({ passed: true }),
					fitness: 1050,
					niche: classifyNiche(1, ["a.ts"]),
					summary: "",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
					wallMs: 10,
				},
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
				wallMs: 10,
			},
		],
	});
	assert.equal(flatPass.stalled, true);

	// #25: Subsystem axis with 2 buckets counts implicit "multi" bin = 3 bins
	assert.equal(
		countAxisBins({
			id: "sub",
			label: "Sub",
			kind: "subsystem",
			buckets: [
				{ id: "a", label: "A", patterns: ["a/"] },
				{ id: "b", label: "B", patterns: ["b/"] },
			],
		}),
		3,
	);

	// #26: Benchmark-only mode scores lower latency higher when benchGoal === "lower"
	const fastBench = computeFitness(
		makeGate({ executed: false, checkExecuted: false, benchExecuted: true, benchPassed: true, benchMetric: 10, benchGoal: "lower" }),
		5,
	);
	const slowBench = computeFitness(
		makeGate({ executed: false, checkExecuted: false, benchExecuted: true, benchPassed: true, benchMetric: 100, benchGoal: "lower" }),
		5,
	);
	assert.ok(fastBench > slowBench);

	// #28: Vitest file-level summary does NOT shadow test-level summary
	assert.deepEqual(
		parseTestCounts(" Test Files  1 failed | 2 passed (3)\n      Tests  2 failed | 98 passed (100)\n"),
		{ passed: 98, failed: 2 },
	);

	// #30: Partial parallel tool batch is trimmed completely
	const partialBranch = [
		{ type: "message", id: "1", parentId: null, timestamp: "", message: { role: "user", content: "hi" } },
		{
			type: "message",
			id: "2",
			parentId: "1",
			timestamp: "",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "read", arguments: {} },
					{ type: "toolCall", id: "tc2", name: "read", arguments: {} },
				],
			},
		},
		{ type: "message", id: "3", parentId: "2", timestamp: "", message: { role: "toolResult", toolCallId: "tc1", content: [] } },
	] as any;
	assert.equal(trimToCompleteTurnBoundary(partialBranch).length, 1);

	// #31: Cache hit includes cacheWrite in denominator
	assert.equal(computeCacheHitPct({ input: 10_000, cacheRead: 40_000, cacheWrite: 50_000 }), 40);

	// #33 & #45: Preview preserves null testCommand (both default swarm-v2 and codeevolve-v1); unknown override role throws
	const previewNull = renderPromptPreview({ role: "scout", task: "Design API", testCommand: null });
	assert.match(previewNull, /Test: none/);
	const previewNullLegacy = renderPromptPreview({ role: "scout", task: "Design API", packId: "codeevolve-v1", testCommand: null });
	assert.match(previewNullLegacy, /judge-only/);
	assert.throws(() => resolvePromptPack("codeevolve-v1", { depthExplot: "depth_exploit.compact.v1" } as any), /Unknown prompt component role override/);

	// #37: Kickoff includes requested --pack
	const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-kick-"));
	try {
		const ko = buildInteractivePlanKickoffPrompt({ task: "T", repoRoot: tmpRepo, promptPack: "compact-v1" });
		assert.match(ko, /Selected prompt pack: `compact-v1`/);
	} finally {
		fs.rmSync(tmpRepo, { recursive: true, force: true });
	}

	// #44: Contractions & regex escapes survive tokenizeArgs; unclosed quote errors
	assert.deepEqual(tokenizeArgs(`--bench-regex "latency=(\\d+)" Fix user's bug`), [
		"--bench-regex",
		"latency=(\\d+)",
		"Fix",
		"user's",
		"bug",
	]);
	assert.equal(parseSwarmArgs(`"unclosed`).kind, "error");
	assert.equal(parseSwarmArgs("cancel").kind, "cancel");

	// #48: formatDuration(119_999) rolls cleanly to 2m00s
	assert.equal(formatDuration(119_999), "2m00s");

	// #23 & #35: Cross-island duplicate lineage retains every parent ID in trace AND excludes ancestor fingerprints
	const pop = new IslandPopulation(2);
	const baseDiff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-1\n+2\n";
	const childDiff = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-1\n+3\n";
	const makeCand = (id: string, islandId: number, diff: string, parents: string[]): CandidateElite => ({
		id,
		islandId,
		branchName: id,
		generation: parents.length,
		operator: parents.length ? "depth_exploit" : "seed",
		parents,
		strategyPrompt: id,
		diff,
		fingerprint: diffFingerprint(diff),
		filesTouched: ["a.ts"],
		churnLoc: 2,
		gate: makeGate({ passed: true }),
		fitness: 1002,
		niche: classifyNiche(2, ["a.ts"], diff),
		summary: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 50,
	});
	const candA = makeCand("A", 0, baseDiff, []);
	const candB = makeCand("B", 1, baseDiff, []); // Same fingerprint on island 1
	const candC = makeCand("C", 1, childDiff, ["B"]);
	pop.insert(candA);
	pop.insert(candB);
	pop.insert(candC);

	// On island 1, A's fingerprint matches C's ancestor B -> even if migrated, A must NOT inspire C!
	assert.deepEqual(pop.sampleInspirations(1, "C", 2, createSeededRng(1)), []);

	// Export trace and confirm parent "B" exists in lineage!
	const traceTmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-trace-"));
	try {
		const fakeResult: SwarmResult = {
			task: "test",
			repoRoot: traceTmp,
			baselineHeadCommit: "deadbeef",
			baselineFingerprint: "basefp",
			modelId: "test/model",
			preset: "bugfix",
			promptPack: "codeevolve-v1",
			promptComponentIds: {},
			trunkSource: "scout",
			trunkTurns: 1,
			testCommand: "npm test",
			checkCommand: null,
			benchCommand: null,
			islandsUsed: 2,
			axesUsed: [],
			generationsRun: 2,
			generationSummaries: [],
			workersTotal: 3,
			uniqueCandidates: pop.allCandidates.length,
			duplicatesSkipped: 0,
			passingCount: pop.allPassing.length,
			winner: candC,
			winnerEligibleForAutoApply: true,
			alternatives: [candA],
			allIndividuals: pop.allIndividuals,
			selectionMethod: "judge",
			judgeReasoning: "",
			outcomes: [],
			totalUsage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 3 },
			cacheHitPct: 0,
			wallMs: 100,
			aborted: false,
		};
		const traceFile = writeSwarmRunTrace(traceTmp, ".pi/swarm-runs", { ...DEFAULT_SWARM_CONFIG, task: "test" }, fakeResult);
		const traceJson = JSON.parse(fs.readFileSync(traceFile, "utf-8"));
		const ids = new Set(traceJson.lineage.map((n: { id: string }) => n.id));
		assert.ok(ids.has("B"), "Trace lineage must include cross-island parent B");
		assert.ok(ids.has("C"));
	} finally {
		fs.rmSync(traceTmp, { recursive: true, force: true });
	}
});
