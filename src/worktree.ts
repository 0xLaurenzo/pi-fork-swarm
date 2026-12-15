/**
 * Isolated git worktree management for parallel swarm workers.
 *
 * Design invariants:
 * - Never mutates the user's live working tree, index, or branches during exploration.
 * - Preserves the user's uncommitted tracked edits inside each worker's detached
 *   worktree via a local snapshot commit, so `extractDiff` returns ONLY the worker's
 *   incremental changes and `applyPatchToRepo` applies cleanly on top of the user's tree.
 * - Cleans up all temporary worktrees even on abort/error.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GIT_ENV: NodeJS.ProcessEnv = {
	...process.env,
	GIT_TERMINAL_PROMPT: "0",
	GIT_CONFIG_GLOBAL: "/dev/null",
};

interface GitRunResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

async function runGit(cwd: string, args: string[], input?: string): Promise<GitRunResult> {
	return new Promise((resolve) => {
		const child = execFile(
			"git",
			args,
			{
				cwd,
				env: GIT_ENV,
				maxBuffer: 32 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
					return;
				}
				const code = typeof (error as NodeJS.ErrnoException & { code?: number | string }).code === "number"
					? ((error as unknown as { code: number }).code)
					: 1;
				resolve({ stdout: stdout ?? "", stderr: stderr ?? String(error), exitCode: code });
			},
		);
		if (input !== undefined && child.stdin) {
			child.stdin.write(input);
			child.stdin.end();
		}
	});
}

/** Resolve the enclosing git repository root, or throw a clear error if not in a git repo. */
export async function resolveGitRepoRoot(cwd: string): Promise<string> {
	const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (res.exitCode !== 0 || !res.stdout.trim()) {
		throw new Error(
			`pi-fork-swarm requires a git repository for isolated parallel worktrees (not found at ${cwd}).`,
		);
	}
	return fs.realpathSync(res.stdout.trim());
}

/** Check whether the repository has at least one commit (`HEAD` exists). */
async function resolveHeadCommit(repoRoot: string): Promise<string> {
	const res = await runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
	if (res.exitCode !== 0 || !res.stdout.trim()) {
		throw new Error("Repository has no commits yet (`HEAD` is unborn). Create an initial commit first.");
	}
	return res.stdout.trim();
}

export interface ManagedWorktree {
	slot: number;
	dir: string;
	baseCommit: string;
}

/** Manages a pool of isolated detached git worktrees rooted at the user's current tree state. */
export class WorktreePool {
	readonly repoRoot: string;
	readonly headCommit: string;
	private readonly baseDirtyPatch: string;
	private readonly tempRoot: string;
	private readonly worktrees: ManagedWorktree[] = [];

	private constructor(repoRoot: string, headCommit: string, baseDirtyPatch: string, tempRoot: string) {
		this.repoRoot = repoRoot;
		this.headCommit = headCommit;
		this.baseDirtyPatch = baseDirtyPatch;
		this.tempRoot = tempRoot;
	}

	static async create(repoRoot: string): Promise<WorktreePool> {
		const resolved = await resolveGitRepoRoot(repoRoot);
		const headCommit = await resolveHeadCommit(resolved);
		// Capture any uncommitted tracked changes in the user's working tree so workers
		// build on top of the user's live workspace without ever touching it.
		const dirty = await runGit(resolved, ["diff", "--binary", "HEAD"]);
		const dirtyPatch = dirty.exitCode === 0 ? dirty.stdout : "";
		const tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-fork-swarm-"));
		return new WorktreePool(resolved, headCommit, dirtyPatch, tempRoot);
	}

	/** Allocate `count` clean isolated worktrees (each snapshotting HEAD + any local dirty edits). */
	async allocateSlots(count: number): Promise<ManagedWorktree[]> {
		for (let slot = this.worktrees.length; slot < count; slot++) {
			const dir = path.join(this.tempRoot, `slot-${slot}`);
			const add = await runGit(this.repoRoot, ["worktree", "add", "--detach", dir, this.headCommit]);
			if (add.exitCode !== 0) {
				throw new Error(`Failed to create isolated git worktree ${dir}: ${add.stderr.trim()}`);
			}
			let baseCommit = this.headCommit;
			if (this.baseDirtyPatch.trim().length > 0) {
				const ap = await runGit(dir, ["apply", "--whitespace=nowarn", "-"], this.baseDirtyPatch);
				if (ap.exitCode === 0) {
					await runGit(dir, ["add", "-A"]);
					const commitRes = await runGit(dir, [
						"-c",
						"user.name=pi-fork-swarm",
						"-c",
						"user.email=swarm@local",
						"-c",
						"commit.gpgsign=false",
						"commit",
						"--no-verify",
						"-m",
						"pi-fork-swarm base snapshot",
					]);
					if (commitRes.exitCode === 0) {
						const rev = await runGit(dir, ["rev-parse", "HEAD"]);
						if (rev.exitCode === 0 && rev.stdout.trim()) {
							baseCommit = rev.stdout.trim();
						}
					}
				}
			}
			this.worktrees.push({ slot, dir, baseCommit });
		}
		return this.worktrees.slice(0, count);
	}

	/** Reset a worktree cleanly back to its base snapshot, optionally applying a parent diff. */
	async resetSlot(wt: ManagedWorktree, parentDiff?: string): Promise<boolean> {
		await runGit(wt.dir, ["reset", "--hard", wt.baseCommit]);
		await runGit(wt.dir, ["clean", "-fd"]);
		if (parentDiff && parentDiff.trim().length > 0) {
			const ap = await runGit(wt.dir, ["apply", "--whitespace=nowarn", "-"], parentDiff);
			return ap.exitCode === 0;
		}
		return true;
	}

	/**
	 * Extract the unified diff produced by a worker relative to `wt.baseCommit`,
	 * including newly created non-ignored files.
	 */
	async extractDiff(wt: ManagedWorktree): Promise<{ diff: string; filesTouched: string[]; churnLoc: number }> {
		// Stage new untracked (non-ignored) files with intent-to-add so `git diff` includes them.
		const untracked = await runGit(wt.dir, ["ls-files", "--others", "--exclude-standard"]);
		if (untracked.exitCode === 0 && untracked.stdout.trim()) {
			const files = untracked.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
			if (files.length > 0) {
				await runGit(wt.dir, ["add", "-N", "--", ...files]);
			}
		}

		const diffRes = await runGit(wt.dir, ["diff", wt.baseCommit, "--"]);
		const diff = diffRes.exitCode === 0 ? diffRes.stdout : "";
		const { filesTouched, churnLoc } = analyzeDiff(diff);
		return { diff, filesTouched, churnLoc };
	}

	/** Verify whether a unified diff applies cleanly to the user's real repository working tree. */
	async canApplyToRepo(diff: string): Promise<{ ok: boolean; error?: string }> {
		if (!diff.trim()) return { ok: false, error: "Empty diff" };
		const res = await runGit(this.repoRoot, ["apply", "--check", "--whitespace=nowarn", "-"], diff);
		if (res.exitCode !== 0) {
			return { ok: false, error: res.stderr.trim() || "git apply --check failed" };
		}
		return { ok: true };
	}

	/** Apply a winning unified diff cleanly to the user's live working tree. */
	async applyPatchToRepo(diff: string): Promise<{ ok: boolean; error?: string }> {
		const check = await this.canApplyToRepo(diff);
		if (!check.ok) return check;
		const res = await runGit(this.repoRoot, ["apply", "--whitespace=nowarn", "-"], diff);
		if (res.exitCode !== 0) {
			return { ok: false, error: res.stderr.trim() || "git apply failed" };
		}
		return { ok: true };
	}

	/** Remove all temporary worktrees and scratch directories. Safe to call multiple times. */
	async dispose(): Promise<void> {
		for (const wt of this.worktrees) {
			await runGit(this.repoRoot, ["worktree", "remove", "--force", wt.dir]);
		}
		this.worktrees.length = 0;
		await runGit(this.repoRoot, ["worktree", "prune"]);
		await fs.promises.rm(this.tempRoot, { recursive: true, force: true }).catch(() => {});
	}
}

/** Extract touched file paths and added+removed LOC count from a unified git diff. */
export function analyzeDiff(diff: string): { filesTouched: string[]; churnLoc: number } {
	const files = new Set<string>();
	let added = 0;
	let removed = 0;

	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ b/")) {
			const file = line.slice("+++ b/".length).trim();
			if (file && file !== "/dev/null") files.add(file);
		} else if (line.startsWith("--- a/")) {
			const file = line.slice("--- a/".length).trim();
			if (file && file !== "/dev/null") files.add(file);
		} else if (line.startsWith("+") && !line.startsWith("+++")) {
			added++;
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			removed++;
		}
	}

	return {
		filesTouched: [...files].sort(),
		churnLoc: added + removed,
	};
}
