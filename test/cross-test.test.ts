import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_EVOLUTION_CONFIG } from "../src/config.ts";
import {
	countDiffChangedLines,
	formatCrossTestTournamentSummary,
	runCrossTestTournament,
	splitDiffProdAndTest,
} from "../src/cross-test.ts";
import { isTestOrSnapshotFile } from "../src/dynamic-archive.ts";
import { parseJudgeChoice } from "../src/helpers.ts";
import {
	buildAgenticRubricPrompt,
	DEFAULT_PROMPT_PACK_ID,
	getTaskPreset,
	resolvePromptPack,
} from "../src/prompts/index.ts";
import type { CandidateElite } from "../src/types.ts";
import { WorktreePool } from "../src/worktree.ts";

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf-8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		},
	});
}

test("isTestOrSnapshotFile matches Rust tests.rs and splitDiffProdAndTest separates prod vs test diffs cleanly", () => {
	assert.equal(isTestOrSnapshotFile("harper-core/src/linting/phrase_set_corrections/tests.rs"), true);
	assert.equal(isTestOrSnapshotFile("compiler-core/src/type_/tests/warnings.rs"), true);
	assert.equal(isTestOrSnapshotFile("compiler-core/src/type_/tests.rs"), true);
	assert.equal(isTestOrSnapshotFile("tests/load_options_test.rs"), true);
	assert.equal(isTestOrSnapshotFile("src/foo.snap"), true);
	assert.equal(isTestOrSnapshotFile("harper-core/src/linting/phrase_set_corrections/mod.rs"), false);
	assert.equal(isTestOrSnapshotFile("compiler-core/src/reference.rs"), false);

	const combined = [
		"diff --git a/src/lib.js b/src/lib.js",
		"index 1111111..2222222 100644",
		"--- a/src/lib.js",
		"+++ b/src/lib.js",
		"@@ -1 +1 @@",
		"-export const ok = false;",
		"+export const ok = true;",
		"diff --git a/src/tests.js b/src/tests.js",
		"index 3333333..4444444 100644",
		"--- a/src/tests.js",
		"+++ b/src/tests.js",
		"@@ -1 +1 @@",
		"-// old",
		"+// new test",
		"",
	].join("\n");

	const split = splitDiffProdAndTest(combined);
	assert.deepEqual(split.prodFiles, ["src/lib.js"]);
	assert.deepEqual(split.testFiles, ["src/tests.js"]);
	assert.ok(split.prodDiff.includes("+export const ok = true;"));
	assert.equal(split.prodDiff.includes("src/tests.js"), false);
	assert.ok(split.testDiff.includes("+// new test"));
	assert.equal(split.testDiff.includes("src/lib.js"), false);
});

test("runCrossTestTournament catches buggy candidate using sibling's edge-case test and formats blind judge prompt", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xtest-unit-")));
	let pool: WorktreePool | null = null;
	try {
		const repo = path.join(tmp, "repo");
		fs.mkdirSync(path.join(repo, "src"), { recursive: true });
		fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
		git(repo, ["init", "-b", "main"]);
		fs.writeFileSync(path.join(repo, "src/fix.mjs"), "export function check(x) { return false; }\n");
		fs.writeFileSync(
			path.join(repo, "tests/run.mjs"),
			'import { check } from "../src/fix.mjs"; if (check(1) !== true) process.exit(1);\n',
		);
		git(repo, ["add", "."]);
		git(repo, ["commit", "-m", "base"]);

		// Candidate 1 (buggy): returns true for everything, only tests check(1) === true
		fs.writeFileSync(path.join(repo, "src/fix.mjs"), "export function check(x) { return true; }\n");
		fs.writeFileSync(
			path.join(repo, "tests/run.mjs"),
			'import { check } from "../src/fix.mjs"; if (check(1) !== true) process.exit(1); console.log("ok");\n',
		);
		const diffBuggy = git(repo, ["diff"]);
		git(repo, ["checkout", "--force"]);

		// Candidate 2 (correct): handles edge case x === 0 -> false, AND tests check(0) === false
		fs.writeFileSync(path.join(repo, "src/fix.mjs"), "export function check(x) { return x > 0; }\n");
		fs.writeFileSync(
			path.join(repo, "tests/run.mjs"),
			'import { check } from "../src/fix.mjs"; if (check(1) !== true || check(0) !== false) { console.error("FAILED edge_case_zero"); process.exit(1); }\n',
		);
		const diffCorrect = git(repo, ["diff"]);
		git(repo, ["checkout", "--force"]);

		const makeCand = (id: string, diff: string, fitness: number, churnLoc: number): CandidateElite => ({
			id,
			islandId: 0,
			branchName: "test",
			generation: 1,
			operator: "depth_exploit",
			parents: [],
			strategyPrompt: "fix",
			diff,
			fingerprint: id,
			filesTouched: ["src/fix.mjs", "tests/run.mjs"],
			churnLoc,
			gate: {
				executed: true,
				compiled: true,
				passed: true,
				exitCode: 0,
				testsPassedCount: 1,
				testsFailedCount: 0,
				durationMs: 10,
				outputTail: "",
			},
			fitness,
			niche: { bins: [{ axisId: "churn", binId: "compact" }], key: "churn=compact" },
			summary: "",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
			wallMs: 100,
		});

		const candBuggy = makeCand("g2_i0_depth_1", diffBuggy, 1095, 20);
		const candCorrect = makeCand("g1_i0_meta_2", diffCorrect, 1085, 60);

		pool = await WorktreePool.create(repo);
		const worktrees = await pool.allocateSlots(2);

		const tournament = await runCrossTestTournament({
			finalists: [candBuggy, candCorrect],
			pool,
			worktrees,
			repoRoot: repo,
			verification: {
				testCommand: "node tests/run.mjs",
				timeoutMs: 15_000,
			},
		});

		assert.equal(tournament.uniqueSuites, 2);
		assert.equal(tournament.pairsExecuted, 2);

		const buggySum = tournament.byCandidateId.get("g2_i0_depth_1")!;
		const correctSum = tournament.byCandidateId.get("g1_i0_meta_2")!;
		assert.equal(buggySum.siblingPassed, 0);
		assert.equal(buggySum.siblingFailed, 1);
		assert.equal(correctSum.siblingPassed, 1);
		assert.equal(correctSum.siblingFailed, 0);

		// Verify blind judge formatting strips fitness, churn, and real IDs completely!
		const ordered = [candCorrect, candBuggy];
		const labels = ["Candidate_A", "Candidate_B"];
		const labelById = new Map([
			[candCorrect.id, "Candidate_A"],
			[candBuggy.id, "Candidate_B"],
		]);
		const summaryText = formatCrossTestTournamentSummary(
			tournament,
			ordered.map((c) => c.id),
			labelById,
		);
		assert.ok(summaryText.includes("Candidate_A: passed 1/1"));
		assert.ok(summaryText.includes("Candidate_B: passed 0/1"));
		assert.ok(summaryText.includes("FAILED 1"));
		assert.equal(summaryText.includes("g2_i0_depth_1"), false);
		assert.equal(summaryText.includes("g1_i0_meta_2"), false);

		const pack = resolvePromptPack("compact-v1", { judge: "judge.blind_tournament.v1" });
		const rendered = pack.judge.render({
			task: "Fix edge case for x === 0",
			preset: getTaskPreset("bugfix"),
			candidates: ordered,
			constraints: [],
			blindLabels: labels,
			crossTestSummary: summaryText,
		});
		assert.equal(rendered.includes("fitness="), false);
		assert.equal(rendered.includes("churn="), false);
		assert.equal(rendered.includes("g2_i0_depth_1"), false);
		assert.equal(rendered.includes("g1_i0_meta_2"), false);
		assert.ok(rendered.includes("Candidate_A"));
		assert.ok(rendered.includes("Candidate_B"));
		assert.ok(rendered.includes("Cross-Testing Tournament Results"));

		assert.equal(parseJudgeChoice("WINNER: Candidate_A\n- Passed sibling tests.", labels), "Candidate_A");
		assert.equal(parseJudgeChoice("WINNER: Candidate A\n- Space-tolerant fallback.", labels), "Candidate_A");
	} finally {
		if (pool) await pool.dispose();
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("swarm-v2 default pack, J23 agentic rubric prompt, and winning production defaults are wired cleanly", () => {
	assert.equal(DEFAULT_PROMPT_PACK_ID, "swarm-v2");
	const pack = resolvePromptPack();
	assert.equal(pack.id, "swarm-v2");
	assert.equal(pack.judge.id, "judge.blind_tournament.v1");
	assert.equal(pack.scout.id, "scout.compact.v1");

	const rubricPrompt = buildAgenticRubricPrompt("Fix header parser strictness", getTaskPreset("bugfix"), [
		"Do not break public API",
	]);
	assert.ok(rubricPrompt.includes("5 specific yes/no criteria"));
	assert.ok(rubricPrompt.includes("R1–R5"));
	assert.ok(rubricPrompt.includes("existing call sites"));
	assert.ok(rubricPrompt.includes("Do not break public API"));

	assert.equal(DEFAULT_EVOLUTION_CONFIG.archiveMode, "semantic_classifier");
	assert.equal(DEFAULT_EVOLUTION_CONFIG.cellFillMode, "hypotheses_anti_collision");
	assert.equal(DEFAULT_EVOLUTION_CONFIG.islandScheduler, "bandit");
	assert.equal(DEFAULT_EVOLUTION_CONFIG.crossTestJudge, true);
	assert.equal(DEFAULT_EVOLUTION_CONFIG.agenticRubricJudge, true);
	assert.equal(DEFAULT_EVOLUTION_CONFIG.enforceProdEditForBugfix, true);
	assert.equal(DEFAULT_EVOLUTION_CONFIG.stallMetaPrompt, false);
});

test("countDiffChangedLines isolates prod-only churn and cross-test summary surfaces compile_incompatible diagnostics", () => {
	const combined = [
		"diff --git a/src/macro.rs b/src/macro.rs",
		"index 111..222 100644",
		"--- a/src/macro.rs",
		"+++ b/src/macro.rs",
		"@@ -1,2 +1,4 @@",
		"-old_line();",
		"+new_line_1();",
		"+new_line_2();",
		"diff --git a/tests/test_cfg_routers.rs b/tests/test_cfg_routers.rs",
		"new file mode 100644",
		"--- /dev/null",
		"+++ b/tests/test_cfg_routers.rs",
		"@@ -0,0 +1,5 @@",
		"+#[test]",
		"+fn test_1() {}",
		"+fn test_2() {}",
		"+fn test_3() {}",
		"+fn test_4() {}",
		"",
	].join("\n");

	const split = splitDiffProdAndTest(combined);
	assert.equal(countDiffChangedLines(split.prodDiff), 3);
	assert.equal(countDiffChangedLines(split.testDiff), 5);
	assert.equal(countDiffChangedLines(combined), 8);

	// Verify compile_incompatible diagnostics are surfaced with blind labels (no ID leak)
	const summary = formatCrossTestTournamentSummary(
		{
			uniqueSuites: 2,
			pairsExecuted: 2,
			wallMs: 50,
			cells: [],
			byCandidateId: new Map([
				[
					"real_incomplete",
					{
						candidateId: "real_incomplete",
						siblingPassed: 0,
						siblingFailed: 0,
						siblingIncompatible: 1,
						failures: [],
						incompatibleDetails: [
							{
								fromIds: ["real_complete"],
								detail: "error[E0599]: no function or associated item named `disabled_by_cfg_attr` found",
							},
						],
					},
				],
				[
					"real_complete",
					{
						candidateId: "real_complete",
						siblingPassed: 1,
						siblingFailed: 0,
						siblingIncompatible: 0,
						failures: [],
						incompatibleDetails: [],
					},
				],
			]),
		},
		["real_incomplete", "real_complete"],
		new Map([
			["real_incomplete", "Candidate_A"],
			["real_complete", "Candidate_B"],
		]),
	);

	assert.ok(summary.includes("COMPILE_INCOMPATIBLE suite from Candidate_B"));
	assert.ok(summary.includes("error[E0599]"));
	assert.equal(summary.includes("real_incomplete"), false);
	assert.equal(summary.includes("real_complete"), false);
});
