import assert from "node:assert/strict";
import test from "node:test";
import { parseSwarmArgs, tokenizeArgs } from "../src/args.ts";

test("tokenizeArgs handles single quotes, double quotes, and escapes", () => {
	assert.deepEqual(
		tokenizeArgs(`--branches 4 --test "cargo test -p my-crate" 'Fix empty header'`),
		["--branches", "4", "--test", "cargo test -p my-crate", "Fix empty header"],
	);
	assert.deepEqual(tokenizeArgs(`--test echo\\ hi Fix\\ bug`), ["--test", "echo hi", "Fix bug"]);
});

test("parseSwarmArgs parses CodeEvolve flags, presets, packs, and task text", () => {
	const res = parseSwarmArgs(
		`--preset perf --pack compact-v1 --branches 6 --rounds 3 --islands 2 --migrate 2 --k 4 --iota 2 --seed 42 --turns 20 --scout-turns 5 --check "cargo check" --test "cargo test" --bench "cargo bench" --bench-goal lower --constraint "no unsafe" --fresh --model anthropic/claude-sonnet-4-5 --thinking medium --apply Speed up parser`,
	);
	assert.equal(res.kind, "run");
	assert.equal(res.config.preset, "perf");
	assert.equal(res.config.promptPack, "compact-v1");
	assert.equal(res.config.branches, 6);
	assert.equal(res.config.rounds, 3);
	assert.equal(res.config.evolution.islands, 2);
	assert.equal(res.config.evolution.migrationInterval, 2);
	assert.equal(res.config.evolution.ancestorDepthK, 4);
	assert.equal(res.config.evolution.inspirationCountIota, 2);
	assert.equal(res.config.evolution.rngSeed, 42);
	assert.equal(res.config.maxWorkerTurns, 20);
	assert.equal(res.config.maxScoutTurns, 5);
	assert.equal(res.config.verification.checkCommand, "cargo check");
	assert.equal(res.config.verification.testCommand, "cargo test");
	assert.equal(res.config.verification.benchCommand, "cargo bench");
	assert.equal(res.config.verification.benchGoal, "lower");
	assert.deepEqual(res.config.constraints, ["no unsafe"]);
	assert.equal(res.config.trunkMode, "scout");
	assert.equal(res.config.modelOverride, "anthropic/claude-sonnet-4-5");
	assert.equal(res.config.thinkingOverride, "medium");
	assert.equal(res.config.autoApply, true);
	assert.equal(res.config.task, "Speed up parser");
});

test("parseSwarmArgs parses init, plan, prompts, plans subcommands and --plan flag", () => {
	const initCmd = parseSwarmArgs("init --preset feature --force");
	assert.equal(initCmd.kind, "init");
	assert.equal(initCmd.preset, "feature");
	assert.equal(initCmd.force, true);

	const planCmd = parseSwarmArgs("plan --preset refactor --pack codeevolve-v1 Redesign storage layer");
	assert.equal(planCmd.kind, "plan");
	assert.equal(planCmd.preset, "refactor");
	assert.equal(planCmd.promptPack, "codeevolve-v1");
	assert.equal(planCmd.task, "Redesign storage layer");

	const promptsCmd = parseSwarmArgs("prompts depthExploit --pack compact-v1 --preset perf");
	assert.equal(promptsCmd.kind, "prompts");
	assert.equal(promptsCmd.role, "depthExploit");
	assert.equal(promptsCmd.promptPack, "compact-v1");
	assert.equal(promptsCmd.preset, "perf");

	const plansCmd = parseSwarmArgs("plans");
	assert.equal(plansCmd.kind, "plans");

	const runFromPlan = parseSwarmArgs("--plan my-feature --live");
	assert.equal(runFromPlan.kind, "run");
	assert.equal(runFromPlan.config.planPath, "my-feature");
	assert.equal(runFromPlan.config.trunkMode, "live");
});

test("parseSwarmArgs supports --no-test, --help, and rejects invalid flags", () => {
	assert.equal(parseSwarmArgs("").help, true);
	assert.equal(parseSwarmArgs("--help").help, true);

	const noTest = parseSwarmArgs("--no-test --live Compare 3 API shapes");
	assert.equal(noTest.kind, "run");
	assert.equal(noTest.config.testCommand, null);
	assert.equal(noTest.config.trunkMode, "live");

	const badBranches = parseSwarmArgs("--branches 99 Fix bug");
	assert.match(badBranches.error ?? "", /between 1 and 8/);

	const unknown = parseSwarmArgs("--bogus Fix bug");
	assert.match(unknown.error ?? "", /Unknown flag/);

	const missingTask = parseSwarmArgs("--branches 2");
	assert.match(missingTask.error ?? "", /task description/);
});
