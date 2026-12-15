import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { detectTestCommand, parseTestCounts, runTestGate } from "../src/test-gate.ts";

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

test("detectTestCommand detects Cargo, npm/pnpm, and ignores npm placeholder script", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-detect-"));
	try {
		assert.equal(detectTestCommand(tmp), null);

		fs.writeFileSync(
			path.join(tmp, "package.json"),
			JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
		);
		assert.equal(detectTestCommand(tmp), null);

		fs.writeFileSync(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
		assert.equal(detectTestCommand(tmp), "npm test");

		fs.writeFileSync(path.join(tmp, "pnpm-lock.yaml"), "");
		assert.equal(detectTestCommand(tmp), "pnpm test");

		fs.writeFileSync(path.join(tmp, "Cargo.toml"), "[package]\nname='x'\n");
		assert.equal(detectTestCommand(tmp), "cargo test");
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("runTestGate executes shell commands and handles judge-only null mode", async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-gate-"));
	try {
		const skipped = await runTestGate(tmp, tmp, null, 5000);
		assert.equal(skipped.executed, false);
		assert.equal(skipped.passed, false);

		const ok = await runTestGate(tmp, tmp, 'echo "test result: ok. 5 passed; 0 failed;"', 5000);
		assert.equal(ok.executed, true);
		assert.equal(ok.passed, true);
		assert.equal(ok.testsPassedCount, 5);
		assert.equal(ok.testsFailedCount, 0);

		const fail = await runTestGate(tmp, tmp, 'echo "1 passed, 2 failed" && exit 1', 5000);
		assert.equal(fail.executed, true);
		assert.equal(fail.passed, false);
		assert.equal(fail.testsPassedCount, 1);
		assert.equal(fail.testsFailedCount, 2);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
