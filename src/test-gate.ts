/**
 * Language-agnostic verification gate & lexicographic execution evaluator.
 *
 * Hardening invariants:
 *   1. Checks `signal?.aborted` BEFORE spawning and cleanly cancels without TDZ errors.
 *   2. Spawns detached POSIX process groups and kills the entire process tree on abort/timeout,
 *      waiting for process termination before returning so worktree resets never race descendants.
 *   3. Isolates per-slot Cargo build output inside `buildDir` (never writes into `repoRoot/target`).
 *   4. Separates compile failures (`checkCommand` / compiler error heuristics), test execution,
 *      and optional benchmark metrics (`benchCommand` + `benchMetricRegex`).
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestGateResult, VerificationConfig } from "./types.ts";

const DEFAULT_NPM_NO_TEST = "no test specified";

const COMPILE_ERROR_RE =
	/(?:error\[E\d+\]|could not compile|cannot find (?:value|type|module)|SyntaxError:|error TS\d+:|build failed|undefined reference|compilation failed)/i;

/** Auto-detect a fast, idiomatic test command from repository root markers, or return `null`. */
export function detectTestCommand(repoRoot: string): string | null {
	if (fs.existsSync(path.join(repoRoot, "Cargo.toml"))) {
		return "cargo test";
	}

	const pkgPath = path.join(repoRoot, "package.json");
	if (fs.existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
				scripts?: Record<string, string>;
			};
			const testScript = pkg.scripts?.test?.trim();
			if (testScript && !testScript.toLowerCase().includes(DEFAULT_NPM_NO_TEST)) {
				if (fs.existsSync(path.join(repoRoot, "pnpm-lock.yaml"))) return "pnpm test";
				if (fs.existsSync(path.join(repoRoot, "bun.lock")) || fs.existsSync(path.join(repoRoot, "bun.lockb"))) {
					return "bun test";
				}
				return "npm test";
			}
		} catch {
			// Ignore malformed package.json
		}
	}

	if (
		fs.existsSync(path.join(repoRoot, "pytest.ini")) ||
		fs.existsSync(path.join(repoRoot, "conftest.py")) ||
		fs.existsSync(path.join(repoRoot, "pyproject.toml"))
	) {
		if (
			fs.existsSync(path.join(repoRoot, "tests")) ||
			fs.existsSync(path.join(repoRoot, "test")) ||
			fs.existsSync(path.join(repoRoot, "pytest.ini"))
		) {
			return "pytest -q";
		}
	}

	if (fs.existsSync(path.join(repoRoot, "go.mod"))) {
		return "go test ./...";
	}

	return null;
}

/** Auto-detect a fast compile/typecheck command when available, or return `null`. */
export function detectCheckCommand(repoRoot: string): string | null {
	if (fs.existsSync(path.join(repoRoot, "Cargo.toml"))) {
		return "cargo check --tests";
	}
	if (fs.existsSync(path.join(repoRoot, "tsconfig.json"))) {
		return "npx tsc --noEmit";
	}
	if (fs.existsSync(path.join(repoRoot, "go.mod"))) {
		return "go vet ./...";
	}
	return null;
}

/** Parse pass/fail test counts from common test runner outputs (Cargo, Node, Vitest/Jest, pytest, Go). */
export function parseTestCounts(output: string): { passed: number; failed: number } {
	let passed = 0;
	let failed = 0;

	// Rust cargo test: "test result: ok. 18 passed; 2 failed; ..."
	const cargoMatches = [...output.matchAll(/test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed/g)];
	if (cargoMatches.length > 0) {
		for (const m of cargoMatches) {
			passed += Number.parseInt(m[1], 10);
			failed += Number.parseInt(m[2], 10);
		}
		return { passed, failed };
	}

	// Node --test: "# pass 12" / "# fail 1" or "ℹ pass 12"
	const nodePassMatches = [...output.matchAll(/^(?:ℹ|#)\s+pass\s+(\d+)/gm)];
	const nodeFailMatches = [...output.matchAll(/^(?:ℹ|#)\s+fail\s+(\d+)/gm)];
	if (nodePassMatches.length > 0 || nodeFailMatches.length > 0) {
		const lastP = nodePassMatches[nodePassMatches.length - 1];
		const lastF = nodeFailMatches[nodeFailMatches.length - 1];
		return {
			passed: Number.parseInt(lastP?.[1] ?? "0", 10),
			failed: Number.parseInt(lastF?.[1] ?? "0", 10),
		};
	}

	// Jest / Vitest explicit "Tests:" summary line (avoids confusing "Test Files:" counts with test counts)
	const vitestTestLine = output.match(/^\s*Tests\s+(.+)$/im);
	if (vitestTestLine) {
		const line = vitestTestLine[1];
		const p = line.match(/(\d+)\s+passed\b/i);
		const f = line.match(/(\d+)\s+failed\b/i);
		if (p || f) {
			return {
				passed: Number.parseInt(p?.[1] ?? "0", 10),
				failed: Number.parseInt(f?.[1] ?? "0", 10),
			};
		}
	}

	// pytest / generic summary: prefer the LAST summary occurrence in output
	const passedMatches = [...output.matchAll(/(\d+)\s+passed\b/gi)];
	const failedMatches = [...output.matchAll(/(\d+)\s+failed\b/gi)];
	if (passedMatches.length > 0 || failedMatches.length > 0) {
		const lastP = passedMatches[passedMatches.length - 1];
		const lastF = failedMatches[failedMatches.length - 1];
		return {
			passed: Number.parseInt(lastP?.[1] ?? "0", 10),
			failed: Number.parseInt(lastF?.[1] ?? "0", 10),
		};
	}

	// Go test: count "--- PASS:" and "--- FAIL:"
	const goPass = output.match(/^---\s+PASS:/gm)?.length ?? 0;
	const goFail = output.match(/^---\s+FAIL:/gm)?.length ?? 0;
	if (goPass > 0 || goFail > 0) {
		return { passed: goPass, failed: goFail };
	}

	return { passed: 0, failed: 0 };
}

/** Extract a numeric benchmark metric using a custom regex (capture group 1) or default `METRIC:` line. */
export function parseBenchMetric(output: string, metricRegex?: string): number | null {
	let pattern: RegExp;
	try {
		pattern = metricRegex
			? new RegExp(metricRegex, "m")
			: /\bMETRIC\s*[:=]\s*([-+]?\d+(?:\.\d+)?)/i;
	} catch {
		return null;
	}
	const m = output.match(pattern);
	if (!m) return null;
	const val = Number.parseFloat(m[1] ?? m[0]);
	return Number.isFinite(val) ? val : null;
}

/** Extract a normalized signature of the primary compiler or test failure for stall detection. */
export function extractFailureSignature(output: string): string {
	const lines = output
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const keyLine =
		lines.find((l) =>
			/^(error(\[E\d+\])?:|FAILED\b|FAIL\b|AssertionError|panicked at|--- FAIL:|not ok\b)/i.test(l),
		) ??
		lines.find((l) => /error|fail|assert|panic/i.test(l)) ??
		lines[lines.length - 1] ??
		"";
	return keyLine
		.replace(/0x[0-9a-f]+/gi, "0xHEX")
		.replace(/:\d+:\d+/g, ":L:C")
		.slice(0, 140);
}

/** Extract a concise, high-signal tail of compiler/test errors for repair prompts. */
export function trimGateOutput(output: string, maxChars = 2400): string {
	const cleaned = output.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `... [${cleaned.length - maxChars} chars omitted] ...\n${cleaned.slice(-maxChars)}`;
}

interface ShellRunResult {
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	durationMs: number;
	output: string;
}

function killProcessTree(pid: number | undefined, sig: NodeJS.Signals): void {
	if (!pid || pid <= 0) return;
	if (process.platform !== "win32") {
		try {
			// Negative PID kills the entire detached POSIX process group.
			process.kill(-pid, sig);
			return;
		} catch {
			// Fallback to direct PID if group already gone
		}
	}
	try {
		process.kill(pid, sig);
	} catch {
		// Process already exited
	}
}

function runShellCommand(
	worktreeDir: string,
	repoRoot: string,
	command: string,
	timeoutMs: number,
	signal?: AbortSignal,
	buildDir?: string,
	cargoTargetDir?: string,
): Promise<ShellRunResult> {
	// Never spawn a subprocess if already aborted!
	if (signal?.aborted) {
		return Promise.resolve({
			exitCode: null,
			timedOut: false,
			aborted: true,
			durationMs: 0,
			output: "[Aborted before command execution]",
		});
	}

	const started = Date.now();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CI: "1",
		GIT_TERMINAL_PROMPT: "0",
	};

	// Isolate per-slot Cargo build output outside `repoRoot` so workers never pollute
	// the user's `target/` directory or contend on Cargo build locks.
	if (cargoTargetDir) {
		env.CARGO_TARGET_DIR = cargoTargetDir;
		if (!env.CARGO_INCREMENTAL) env.CARGO_INCREMENTAL = "0";
	} else if (!env.CARGO_TARGET_DIR && fs.existsSync(path.join(repoRoot, "Cargo.toml"))) {
		env.CARGO_TARGET_DIR = buildDir
			? path.join(buildDir, "cargo-target")
			: path.join(worktreeDir, ".swarm-cargo-target");
	}

	return new Promise<ShellRunResult>((resolve) => {
		const child = spawn(command, {
			cwd: worktreeDir,
			env,
			shell: true,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});

		let combined = "";
		let settled = false;
		let killedForTimeout = false;
		let killedForAbort = false;
		let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
		let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
		let settleFallbackTimer: ReturnType<typeof setTimeout> | undefined;

		const appendChunk = (chunk: Buffer) => {
			combined += chunk.toString("utf-8");
			if (combined.length > 128_000) {
				combined = combined.slice(-96_000);
			}
		};
		child.stdout?.on("data", appendChunk);
		child.stderr?.on("data", appendChunk);

		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (forceKillTimer) clearTimeout(forceKillTimer);
			if (settleFallbackTimer) clearTimeout(settleFallbackTimer);
			signal?.removeEventListener("abort", onAbort);
			const durationMs = Date.now() - started;
			let outText = combined;
			if (killedForTimeout) {
				outText = `${combined}\n[Timed out after ${Math.round(timeoutMs / 1000)}s]`;
			} else if (killedForAbort) {
				outText = `${combined}\n[Aborted]`;
			}
			resolve({
				exitCode,
				timedOut: killedForTimeout,
				aborted: killedForAbort,
				durationMs,
				output: outText,
			});
		};

		const terminateTreeAndWait = () => {
			killProcessTree(child.pid, "SIGTERM");
			if (!forceKillTimer) {
				forceKillTimer = setTimeout(() => {
					killProcessTree(child.pid, "SIGKILL");
				}, 1500);
				forceKillTimer.unref();
			}
			// Wait for `close` so descendants actually exit before returning, with a hard 3s cap.
			if (!settleFallbackTimer) {
				settleFallbackTimer = setTimeout(() => {
					finish(killedForTimeout ? 124 : null);
				}, 3000);
				settleFallbackTimer.unref();
			}
		};

		const onAbort = () => {
			killedForAbort = true;
			terminateTreeAndWait();
		};

		timeoutTimer = setTimeout(() => {
			killedForTimeout = true;
			terminateTreeAndWait();
		}, timeoutMs);

		if (signal?.aborted) {
			onAbort();
		} else {
			signal?.addEventListener("abort", onAbort, { once: true });
		}

		child.on("error", (err) => {
			combined += `\nSpawn error: ${err.message}`;
			finish(1);
		});
		child.on("close", (code) => {
			finish(killedForTimeout ? 124 : code);
		});
	});
}

/**
 * Run the lexicographic verification pipeline inside `worktreeDir`:
 *   1. Optional `checkCommand` (compile/typecheck)
 *   2. Optional `testCommand` (skipped if `checkCommand` failed or aborted)
 *   3. Optional `benchCommand` (run only when tests pass or in bench-only mode)
 */
export async function runVerificationGate(
	worktreeDir: string,
	repoRoot: string,
	verification: VerificationConfig,
	signal?: AbortSignal,
	buildDir?: string,
	cargoTargetDir?: string,
): Promise<TestGateResult> {
	const checkCmd = verification.checkCommand?.trim() || null;
	const testCmd = verification.testCommand?.trim() || null;
	const benchCmd = verification.benchCommand?.trim() || null;
	const timeoutMs = verification.timeoutMs;

	if (signal?.aborted) {
		return {
			executed: false,
			command: testCmd,
			checkExecuted: false,
			checkCommand: checkCmd,
			compiled: false,
			passed: false,
			aborted: true,
			exitCode: null,
			durationMs: 0,
			testsPassedCount: 0,
			testsFailedCount: 0,
			benchExecuted: false,
			benchPassed: false,
			benchMetric: null,
			benchGoal: verification.benchGoal,
			outputTail: "[Aborted]",
			failureSignature: "",
		};
	}

	if (!checkCmd && !testCmd && !benchCmd) {
		return {
			executed: false,
			command: null,
			checkExecuted: false,
			checkCommand: null,
			compiled: true,
			passed: false,
			aborted: false,
			exitCode: null,
			durationMs: 0,
			testsPassedCount: 0,
			testsFailedCount: 0,
			benchExecuted: false,
			benchPassed: false,
			benchMetric: null,
			benchGoal: verification.benchGoal,
			outputTail: "",
			failureSignature: "",
		};
	}

	let totalDuration = 0;
	let checkExecuted = false;
	let compiled = true;

	// Step 1: Optional fast compile/typecheck gate
	if (checkCmd) {
		checkExecuted = true;
		const chk = await runShellCommand(worktreeDir, repoRoot, checkCmd, timeoutMs, signal, buildDir, cargoTargetDir);
		totalDuration += chk.durationMs;
		if (chk.aborted) {
			return {
				executed: false,
				command: testCmd,
				checkExecuted: true,
				checkCommand: checkCmd,
				compiled: false,
				passed: false,
				aborted: true,
				exitCode: null,
				durationMs: totalDuration,
				testsPassedCount: 0,
				testsFailedCount: 0,
				benchExecuted: false,
				benchPassed: false,
				benchMetric: null,
				benchGoal: verification.benchGoal,
				outputTail: trimGateOutput(chk.output),
				failureSignature: "",
			};
		}
		compiled = !chk.timedOut && chk.exitCode === 0;
		if (!compiled) {
			return {
				executed: false, // Test command did NOT run!
				command: testCmd,
				checkExecuted: true,
				checkCommand: checkCmd,
				compiled: false,
				passed: false,
				aborted: false,
				exitCode: chk.exitCode,
				durationMs: totalDuration,
				testsPassedCount: 0,
				testsFailedCount: 0,
				benchExecuted: false,
				benchPassed: false,
				benchMetric: null,
				benchGoal: verification.benchGoal,
				outputTail: trimGateOutput(chk.output),
				failureSignature: extractFailureSignature(chk.output),
			};
		}
	}

	// Step 2: Automated test gate
	let executed = false;
	let passed = false;
	let exitCode: number | null = 0;
	let testsPassedCount = 0;
	let testsFailedCount = 0;
	let outputTail = "";
	let failureSignature = "";

	if (testCmd) {
		executed = true;
		const tst = await runShellCommand(worktreeDir, repoRoot, testCmd, timeoutMs, signal, buildDir, cargoTargetDir);
		totalDuration += tst.durationMs;
		if (tst.aborted) {
			return {
				executed: true,
				command: testCmd,
				checkExecuted,
				checkCommand: checkCmd,
				compiled,
				passed: false,
				aborted: true,
				exitCode: null,
				durationMs: totalDuration,
				testsPassedCount: 0,
				testsFailedCount: 0,
				benchExecuted: false,
				benchPassed: false,
				benchMetric: null,
				benchGoal: verification.benchGoal,
				outputTail: trimGateOutput(tst.output),
				failureSignature: "",
			};
		}
		exitCode = tst.exitCode;
		passed = !tst.timedOut && tst.exitCode === 0;
		const counts = parseTestCounts(tst.output);
		testsPassedCount = counts.passed;
		testsFailedCount = counts.failed;
		outputTail = trimGateOutput(tst.output);
		if (!passed) {
			failureSignature = extractFailureSignature(tst.output);
			if (!checkExecuted && counts.passed === 0 && counts.failed === 0 && COMPILE_ERROR_RE.test(tst.output)) {
				compiled = false;
			}
		}
	}

	// Step 3: Optional benchmark gate (only when tests passed or no testCommand was set)
	let benchExecuted = false;
	let benchPassed = false;
	let benchMetric: number | null = null;
	if (benchCmd && (passed || !testCmd) && compiled && !signal?.aborted) {
		benchExecuted = true;
		const bRes = await runShellCommand(worktreeDir, repoRoot, benchCmd, timeoutMs, signal, buildDir, cargoTargetDir);
		totalDuration += bRes.durationMs;
		if (bRes.aborted) {
			return {
				executed,
				command: testCmd,
				checkExecuted,
				checkCommand: checkCmd,
				compiled,
				passed,
				aborted: true,
				exitCode,
				durationMs: totalDuration,
				testsPassedCount,
				testsFailedCount,
				benchExecuted: true,
				benchPassed: false,
				benchMetric: null,
				benchGoal: verification.benchGoal,
				outputTail: outputTail || trimGateOutput(bRes.output),
				failureSignature,
			};
		}
		if (!bRes.timedOut && bRes.exitCode === 0) {
			benchMetric = parseBenchMetric(bRes.output, verification.benchMetricRegex);
			benchPassed = benchMetric !== null;
		}
		if (!benchPassed && !outputTail) {
			outputTail = trimGateOutput(bRes.output);
			failureSignature = extractFailureSignature(bRes.output);
		}
	}

	return {
		executed,
		command: testCmd,
		checkExecuted,
		checkCommand: checkCmd,
		compiled,
		passed,
		aborted: false,
		exitCode,
		durationMs: totalDuration,
		testsPassedCount,
		testsFailedCount,
		benchExecuted,
		benchPassed,
		benchMetric,
		benchGoal: verification.benchGoal,
		outputTail,
		failureSignature,
	};
}

/** Backwards-compatible wrapper for single-command test gate execution. */
export async function runTestGate(
	worktreeDir: string,
	repoRoot: string,
	command: string | null,
	timeoutMs: number,
	signal?: AbortSignal,
	buildDir?: string,
): Promise<TestGateResult> {
	return runVerificationGate(
		worktreeDir,
		repoRoot,
		{ testCommand: command, timeoutMs },
		signal,
		buildDir,
	);
}
