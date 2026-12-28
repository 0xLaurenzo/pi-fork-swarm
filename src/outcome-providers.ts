/**
 * Pluggable VCS / CI `OutcomeProvider` adapters for Diagnostics Logging v3 (Issue #12).
 *
 * Keeps `@inkling/pi-fork-swarm` core 100% VCS/CI-agnostic:
 *   - `git_local`: offline default checking local git history & computing `humanFixupLoc`
 *   - `github`:    opt-in local `gh` CLI adapter (runs strictly on user `/swarm stats --sync`,
 *                  NEVER inside sandboxed worker sessions) pulling PR merge status,
 *                  `statusCheckRollup`, review thread counts, and `humanFixupLoc`.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	appendTelemetryEvent,
	DEFAULT_TELEMETRY_REL_PATH,
	type OutcomeProvider,
	type PendingRunForOutcome,
	readTelemetryEvents,
	type SwarmApplyTelemetryEvent,
	type SwarmOutcomeEvent,
	type SwarmRunTelemetryEvent,
} from "./telemetry.ts";

const execFileAsync = promisify(execFile);

export type ExecCommandFn = (
	cmd: string,
	args: string[],
	cwd: string,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

export const defaultExecCommand: ExecCommandFn = async (cmd, args, cwd) => {
	try {
		const { stdout, stderr } = await execFileAsync(cmd, args, {
			cwd,
			encoding: "utf-8",
			timeout: 30_000,
			maxBuffer: 8 * 1024 * 1024,
		});
		return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
	} catch (err: any) {
		return {
			ok: false,
			stdout: typeof err?.stdout === "string" ? err.stdout : "",
			stderr: typeof err?.stderr === "string" ? err.stderr : String(err?.message ?? err),
		};
	}
};

/** Compute total changed LOC (added + deleted) from `git diff --numstat base..target -- files`. */
async function computeCommitChurnDelta(
	execCmd: ExecCommandFn,
	repoRoot: string,
	baseCommit: string,
	targetCommit: string,
	appliedChurnLoc: number,
	files: readonly string[],
): Promise<number> {
	const args = ["diff", "--numstat", `${baseCommit}..${targetCommit}`];
	if (files.length > 0) args.push("--", ...files);
	const res = await execCmd("git", args, repoRoot);
	if (!res.ok) return 0;
	let totalLoc = 0;
	for (const line of res.stdout.split("\n")) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 3) continue;
		const add = Number.parseInt(parts[0], 10);
		const del = Number.parseInt(parts[1], 10);
		if (Number.isFinite(add)) totalLoc += add;
		if (Number.isFinite(del)) totalLoc += del;
	}
	return Math.max(0, Math.abs(totalLoc - Math.max(0, appliedChurnLoc)));
}

/**
 * Built-in offline `git_local` OutcomeProvider.
 * Checks if commits have landed after `baseCommit` touching the applied candidate's files
 * and estimates `humanFixupLoc` relative to the applied candidate's churn.
 */
export function createGitLocalOutcomeProvider(execCmd: ExecCommandFn = defaultExecCommand): OutcomeProvider {
	return {
		name: "git_local",
		async syncOutcomes(repoRoot, pending) {
			const events: SwarmOutcomeEvent[] = [];
			const headRes = await execCmd("git", ["rev-parse", "HEAD"], repoRoot);
			const currentHead = headRes.ok ? headRes.stdout.trim() : "";

			for (const item of pending) {
				const { run, apply } = item;
				if (!run.baseCommit || !currentHead || currentHead === run.baseCommit) continue;

				// Check if baseCommit is an ancestor of current HEAD
				const anc = await execCmd("git", ["merge-base", "--is-ancestor", run.baseCommit, currentHead], repoRoot);
				if (!anc.ok) continue;

				const logArgs = ["log", "--format=%H", `${run.baseCommit}..${currentHead}`];
				if (apply.appliedFiles.length > 0) logArgs.push("--", ...apply.appliedFiles);
				const logRes = await execCmd("git", logArgs, repoRoot);
				const commits = logRes.ok ? logRes.stdout.trim().split("\n").filter(Boolean) : [];
				if (commits.length === 0) continue;

				const fixupLoc = await computeCommitChurnDelta(
					execCmd,
					repoRoot,
					run.baseCommit,
					currentHead,
					apply.appliedChurnLoc ?? 0,
					apply.appliedFiles,
				);

				events.push({
					kind: "outcome",
					version: 3,
					runId: run.runId,
					timestamp: new Date().toISOString(),
					provider: "git_local",
					status: "merged",
					ciStatus: "unknown",
					failedChecks: [],
					humanFixupLoc: fixupLoc,
					ref: currentHead.slice(0, 10),
				});
			}
			return events;
		},
	};
}

interface GhPrInfo {
	number: number;
	state: string;
	mergedAt?: string | null;
	mergeCommit?: { oid?: string } | null;
	headRefName?: string;
	reviewThreads?: { totalCount?: number } | unknown[];
	statusCheckRollup?: Array<{
		name?: string;
		context?: string;
		conclusion?: string | null;
		state?: string | null;
		status?: string | null;
	}>;
}

function summarizeStatusChecks(rollup: GhPrInfo["statusCheckRollup"]): {
	ciStatus: "pass" | "fail" | "unknown";
	failedChecks: string[];
} {
	if (!Array.isArray(rollup) || rollup.length === 0) {
		return { ciStatus: "unknown", failedChecks: [] };
	}
	const failedChecks: string[] = [];
	let anyPassed = false;
	for (const chk of rollup) {
		const name = chk.name || chk.context || "unnamed-check";
		const verdict = String(chk.conclusion || chk.state || "").toUpperCase();
		if (verdict === "FAILURE" || verdict === "ERROR" || verdict === "TIMED_OUT" || verdict === "ACTION_REQUIRED") {
			failedChecks.push(name);
		} else if (verdict === "SUCCESS" || verdict === "NEUTRAL" || verdict === "SKIPPED") {
			anyPassed = true;
		}
	}
	if (failedChecks.length > 0) {
		return { ciStatus: "fail", failedChecks: [...new Set(failedChecks)] };
	}
	return { ciStatus: anyPassed ? "pass" : "unknown", failedChecks: [] };
}

/**
 * Opt-in `github` OutcomeProvider using local `gh` CLI (strictly outside agent sandboxes).
 * Correlates runs by `repoBranch` or `Swarm-Run: <runId>` trailer in PRs, pulling merge status,
 * `statusCheckRollup` failed checks, review thread count, and `humanFixupLoc`.
 */
export function createGitHubOutcomeProvider(execCmd: ExecCommandFn = defaultExecCommand): OutcomeProvider {
	return {
		name: "github",
		async syncOutcomes(repoRoot, pending) {
			if (pending.length === 0) return [];
			const fields = "number,state,mergedAt,mergeCommit,headRefName,statusCheckRollup,reviewThreads";
			const events: SwarmOutcomeEvent[] = [];

			for (const { run, apply } of pending) {
				let pr: GhPrInfo | null = null;

				// 1. Try matching by recorded branch name (ignoring detached/main/master)
				if (run.repoBranch && run.repoBranch !== "HEAD" && run.repoBranch !== "main" && run.repoBranch !== "master") {
					const byBranch = await execCmd(
						"gh",
						["pr", "list", "--head", run.repoBranch, "--state", "all", "--limit", "1", "--json", fields],
						repoRoot,
					);
					if (byBranch.ok && byBranch.stdout.trim()) {
						try {
							const parsed = JSON.parse(byBranch.stdout) as GhPrInfo[];
							if (Array.isArray(parsed) && parsed.length > 0) pr = parsed[0];
						} catch {
							// ignore parse error
						}
					}
				}

				// 2. Fallback: search PRs containing `Swarm-Run: <runId>` trailer or runId
				if (!pr) {
					const bySearch = await execCmd(
						"gh",
						["pr", "list", "--state", "all", "--search", run.runId, "--limit", "1", "--json", fields],
						repoRoot,
					);
					if (bySearch.ok && bySearch.stdout.trim()) {
						try {
							const parsed = JSON.parse(bySearch.stdout) as GhPrInfo[];
							if (Array.isArray(parsed) && parsed.length > 0) pr = parsed[0];
						} catch {
							// ignore parse error
						}
					}
				}

				if (!pr) continue;

				const upperState = String(pr.state || "").toUpperCase();
				const status: SwarmOutcomeEvent["status"] =
					upperState === "MERGED" || Boolean(pr.mergedAt)
						? "merged"
						: upperState === "CLOSED"
							? "closed_unmerged"
							: "open";

				const { ciStatus, failedChecks } = summarizeStatusChecks(pr.statusCheckRollup);
				const reviewThreads = Array.isArray(pr.reviewThreads)
					? pr.reviewThreads.length
					: typeof pr.reviewThreads?.totalCount === "number"
						? pr.reviewThreads.totalCount
						: undefined;

				const targetSha = pr.mergeCommit?.oid || "";
				const humanFixupLoc =
					status === "merged" && targetSha && run.baseCommit
						? await computeCommitChurnDelta(
								execCmd,
								repoRoot,
								run.baseCommit,
								targetSha,
								apply.appliedChurnLoc ?? 0,
								apply.appliedFiles,
							)
						: 0;

				events.push({
					kind: "outcome",
					version: 3,
					runId: run.runId,
					timestamp: new Date().toISOString(),
					provider: "github",
					status,
					ciStatus,
					failedChecks,
					humanFixupLoc,
					...(reviewThreads !== undefined ? { reviewThreads } : {}),
					ref: `PR #${pr.number}`,
				});
			}

			return events;
		},
	};
}

/** Find applied runs whose outcome is not yet terminal (`merged` / `closed_unmerged`). */
export function findPendingRunsForOutcome(
	repoRoot: string,
	relPath: string = DEFAULT_TELEMETRY_REL_PATH,
): PendingRunForOutcome[] {
	const events = readTelemetryEvents(repoRoot, relPath);
	const runsById = new Map<string, SwarmRunTelemetryEvent>();
	const appliesById = new Map<string, SwarmApplyTelemetryEvent>();
	const terminalRunIds = new Set<string>();

	for (const ev of events) {
		if (ev.kind === "run") runsById.set(ev.runId, ev);
		else if (ev.kind === "apply") appliesById.set(ev.runId, ev);
		else if (ev.kind === "outcome" && (ev.status === "merged" || ev.status === "closed_unmerged")) {
			terminalRunIds.add(ev.runId);
		}
	}

	const pending: PendingRunForOutcome[] = [];
	for (const [runId, apply] of appliesById) {
		if (terminalRunIds.has(runId)) continue;
		if (!apply.appliedCandidateId) continue;
		const run = runsById.get(runId);
		if (run) pending.push({ run, apply });
	}
	return pending;
}

export async function syncPendingOutcomes(options: {
	repoRoot: string;
	providerName?: "git_local" | "github";
	provider?: OutcomeProvider;
	execCmd?: ExecCommandFn;
	telemetryPath?: string;
}): Promise<{ synced: SwarmOutcomeEvent[]; pendingCount: number; providerName: string }> {
	const relPath = options.telemetryPath ?? DEFAULT_TELEMETRY_REL_PATH;
	const pending = findPendingRunsForOutcome(options.repoRoot, relPath);
	const provider: OutcomeProvider =
		options.provider ??
		(options.providerName === "github"
			? createGitHubOutcomeProvider(options.execCmd)
			: createGitLocalOutcomeProvider(options.execCmd));

	if (pending.length === 0) {
		return { synced: [], pendingCount: 0, providerName: provider.name };
	}

	const synced = await provider.syncOutcomes(options.repoRoot, pending);
	for (const ev of synced) {
		appendTelemetryEvent(options.repoRoot, ev, relPath);
	}
	return { synced, pendingCount: pending.length, providerName: provider.name };
}
