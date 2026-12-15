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

test("parseSwarmArgs parses flags, overrides, and task text", () => {
	const res = parseSwarmArgs(
		`--branches 6 --rounds 2 --turns 20 --scout-turns 5 --test "npm test" --fresh --model anthropic/claude-sonnet-4-5 --thinking medium --apply Fix auth retry bug`,
	);
	assert.equal(res.error, undefined);
	assert.equal(res.help, undefined);
	assert.ok(res.config);
	assert.equal(res.config.branches, 6);
	assert.equal(res.config.rounds, 2);
	assert.equal(res.config.maxWorkerTurns, 20);
	assert.equal(res.config.maxScoutTurns, 5);
	assert.equal(res.config.testCommand, "npm test");
	assert.equal(res.config.trunkMode, "scout");
	assert.equal(res.config.modelOverride, "anthropic/claude-sonnet-4-5");
	assert.equal(res.config.thinkingOverride, "medium");
	assert.equal(res.config.autoApply, true);
	assert.equal(res.config.task, "Fix auth retry bug");
});

test("parseSwarmArgs supports --no-test, --live, --help, and rejects invalid flags", () => {
	assert.equal(parseSwarmArgs("").help, true);
	assert.equal(parseSwarmArgs("--help").help, true);

	const noTest = parseSwarmArgs("--no-test --live Compare 3 API shapes");
	assert.equal(noTest.config?.testCommand, null);
	assert.equal(noTest.config?.trunkMode, "live");

	const badBranches = parseSwarmArgs("--branches 99 Fix bug");
	assert.match(badBranches.error ?? "", /between 1 and 8/);

	const unknown = parseSwarmArgs("--bogus Fix bug");
	assert.match(unknown.error ?? "", /Unknown flag/);

	const missingTask = parseSwarmArgs("--branches 2");
	assert.match(missingTask.error ?? "", /task description/);
});
