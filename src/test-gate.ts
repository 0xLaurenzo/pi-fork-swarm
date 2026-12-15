/**
 * Language-agnostic verification gate & test command auto-detector.
 *
 * Works across Rust, Node/TypeScript, Python, Go, or any custom `--test "<cmd>"`.
 * Gracefully degrades to judge-only mode when no test suite is present or `--no-test` is set.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { TestGateResult } from "./types.ts";

const DEFAULT_NPM_NO_TEST = "no test specified";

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

	// Node --test: "# pass 12" / "# fail 1"
	const nodePass = output.match(/^ℹ\s+pass\s+(\d+)|^#\s+pass\s+(\d+)/m);
	const nodeFail = output.match(/^ℹ\s+fail\s+(\d+)|^#\s+fail\s+(\d+)/m);
	if (nodePass || nodeFail) {
		passed = Number.parseInt(nodePass?.[1] ?? nodePass?.[2] ?? "0", 10);
		failed = Number.parseInt(nodeFail?.[1] ?? nodeFail?.[2] ?? "0", 10);
		return { passed, failed };
	}

	// pytest / Vitest / Jest: "12 passed, 2 failed" or "Tests  2 failed | 12 passed"
	const passedMatch = output.match(/(\d+)\s+passed\b/i);
	const failedMatch = output.match(/(\d+)\s+failed\b/i);
	if (passedMatch || failedMatch) {
		passed = Number.parseInt(passedMatch?.[1] ?? "0", 10);
		failed = Number.parseInt(failedMatch?.[1] ?? "0", 10);
		return { passed, failed };
	}

	// Go test: count "--- PASS:" and "--- FAIL:"
	const goPass = output.match(/^---\s+PASS:/gm)?.length ?? 0;
	const goFail = output.match(/^---\s+FAIL:/gm)?.length ?? 0;
	if (goPass > 0 || goFail > 0) {
		return { passed: goPass, failed: goFail };
	}

	return { passed: 0, failed: 0 };
}

/** Extract a concise, high-signal tail of compiler/test errors for repair prompts. */
export function trimGateOutput(output: string, maxChars = 2400): string {
	const cleaned = output.trim();
	if (cleaned.length <= maxChars) return cleaned;
	return `... [${cleaned.length - maxChars} chars omitted] ...\n${cleaned.slice(-maxChars)}`;
}

/** Run `command` inside `worktreeDir` with shared Rust target caching (when applicable) and abort/timeout support. */
export async function runTestGate(
	worktreeDir: string,
	repoRoot: string,
	command: string | null,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<TestGateResult> {
	if (!command || !command.trim()) {
		return {
			executed: false,
			command: null,
			passed: false,
			exitCode: null,
			durationMs: 0,
			testsPassedCount: 0,
			testsFailedCount: 0,
			outputTail: "",
		};
	}

	const started = Date.now();
	const env: NodeJS.ProcessEnv = {
		...process.env,
		CI: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	// Reuse compiled Cargo artifacts across isolated worktrees when testing a Rust repo.
	if (!env.CARGO_TARGET_DIR && fs.existsSync(path.join(repoRoot, "Cargo.toml"))) {
		env.CARGO_TARGET_DIR = path.join(repoRoot, "target");
	}

	return new Promise<TestGateResult>((resolve) => {
		const child = spawn(command, {
			cwd: worktreeDir,
			env,
			shell: true,
			stdio: ["ignore", "pipe", "pipe"],
		});

		let combined = "";
		const appendChunk = (chunk: Buffer) => {
			combined += chunk.toString("utf-8");
			if (combined.length > 128_000) {
				combined = combined.slice(-96_000);
			}
		};
		child.stdout?.on("data", appendChunk);
		child.stderr?.on("data", appendChunk);

		let settled = false;
		const finish = (exitCode: number | null, timedOut = false) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const durationMs = Date.now() - started;
			const outText = timedOut ? `${combined}\n[Timed out after ${Math.round(timeoutMs / 1000)}s]` : combined;
			const counts = parseTestCounts(outText);
			resolve({
				executed: true,
				command,
				passed: !timedOut && exitCode === 0,
				exitCode,
				durationMs,
				testsPassedCount: counts.passed,
				testsFailedCount: counts.failed,
				outputTail: trimGateOutput(outText),
			});
		};

		const killChild = () => {
			try {
				child.kill("SIGTERM");
			} catch {
				// ignore
			}
			setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
			}, 2500).unref();
		};

		const onAbort = () => {
			killChild();
			finish(null, false);
		};
		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			killChild();
			finish(124, true);
		}, timeoutMs);

		child.on("error", (err) => {
			combined += `\nSpawn error: ${err.message}`;
			finish(1, false);
		});
		child.on("close", (code) => finish(code, false));
	});
}
