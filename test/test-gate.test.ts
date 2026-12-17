import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
	detectCheckCommand,
	detectTestCommand,
	extractFailureSignature,
	parseBenchMetric,
	parseTestCounts,
	runTestGate,
	runVerificationGate,
} from "../src/test-gate.ts";

test("parseTestCounts parses Cargo, Node --test, pytest, and Go outputs", () => {
	assert.deepEqual(
		parseTestCounts("test result: ok. 18 passed; 2 failed; 0 ignored;"),
		{ passed: 18, failed: 2 },
	);
	assert.deepEqual(parseTestCounts("# tests 12\n# pass 11\n# fail 1\n"), { passed: 11, failed: 1 });
	assert.deepEqual(parseTestCounts("====== 7 passed, 3 failed in 0.42s ======"), { passed: 7, failed: 3 });
	assert.deepEqual(parseTestCounts("--- PASS: TestA\n--- PASS: TestB\n--- FAIL: TestC\n"), {
		passed: 2,
		failed: 1,
	});
});

test("parseBenchMetric & extractFailureSignature parse metrics and normalize error lines", () => {
	assert.equal(parseBenchMetric("warmed up\nMETRIC: 142.5\ndone"), 142.5);
	assert.equal(parseBenchMetric("throughput = 889.25 tok/s", "throughput\\s*=\\s*([\\d.]+)"), 889.25);
	assert.equal(parseBenchMetric("no metric here"), null);

	const sig = extractFailureSignature("Compiling foo\nerror[E0308]: mismatched types at src/lib.rs:42:9\n");
	assert.match(sig, /error\[E0308\]: mismatched types at src\/lib\.rs:L:C/);
});

test("detectTestCommand & detectCheckCommand detect Cargo, npm/pnpm, and TS", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-detect-"));
	try {
		assert.equal(detectTestCommand(tmp), null);
		assert.equal(detectCheckCommand(tmp), null);

		fs.writeFileSync(
			path.join(tmp, "package.json"),
			JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
		);
		assert.equal(detectTestCommand(tmp), null);

		fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
		fs.writeFileSync(path.join(tmp, "tsconfig.json"), "{}");
		assert.equal(detectTestCommand(tmp), "npm test");
		assert.equal(detectCheckCommand(tmp), "npx tsc --noEmit");

		fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "");
		assert.equal(detectTestCommand(tmp), "pnpm test");

		fs.writeFileSync(path.join(tmp, "Cargo.toml"), "[package]\nname='x'\n");
		assert.equal(detectTestCommand(tmp), "cargo test");
		assert.equal(detectCheckCommand(tmp), "cargo check --tests");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("runVerificationGate separates check failure, test pass, and benchmark metric extraction", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-gate-"));
	try {
		const skipped = await runTestGate(tmp, tmp, null, 5000);
		assert.equal(skipped.executed, false);
		assert.equal(skipped.passed, false);

		const compileFail = await runVerificationGate(tmp, tmp, {
			checkCommand: 'echo "error[E0425]: cannot find value x" && exit 1',
			testCommand: 'echo "should not run"',
			timeoutMs: 5000,
		});
		assert.equal(compileFail.checkExecuted, true);
		assert.equal(compileFail.compiled, false);
		assert.equal(compileFail.passed, false);
		assert.match(compileFail.failureSignature, /error\[E0425\]/);

		const passWithBench = await runVerificationGate(tmp, tmp, {
			checkCommand: "true",
			testCommand: 'echo "test result: ok. 5 passed; 0 failed;"',
			benchCommand: 'echo "METRIC: 312.5"',
			benchGoal: "higher",
			timeoutMs: 5000,
		});
		assert.equal(passWithBench.compiled, true);
		assert.equal(passWithBench.passed, true);
		assert.equal(passWithBench.testsPassedCount, 5);
		assert.equal(passWithBench.benchExecuted, true);
		assert.equal(passWithBench.benchMetric, 312.5);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
