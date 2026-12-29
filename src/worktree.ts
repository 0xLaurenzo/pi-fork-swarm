/**
 * Worktree separation for parallel swarm workers (trusted execution).
 *
 * Design invariants:
 * - Sanitizes inherited `GIT_*` environment overrides so operations never redirect
 *   outside the target repository or detached worktree.
 * - Verifies a single canonical baseline (HEAD + optional tracked dirty snapshot) and
 *   fails closed on any Git failure instead of silently falling back to HEAD.
 * - Verifies worktree top-level path & re-detaches HEAD before every destructive
 *   `git reset --hard` / `git clean -fdx`, ensuring a worker cannot move shared branches.
 * - Extracts canonical binary-capable patches (`--binary --no-ext-diff`) using
 *   NUL-delimited `git ls-files -z` and structured `git diff --numstat -z`.
 * - Cleans up only owned temporary worktrees (never runs repo-wide `git worktree prune`).
 */

import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GIT_OVERRIDE_KEYS = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_PREFIX",
	"GIT_NAMESPACE",
	"GIT_SUPER_PREFIX",
] as const;

export function buildSanitizedGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	for (const key of GIT_OVERRIDE_KEYS) {
		delete env[key];
	}
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_CONFIG_GLOBAL = "/dev/null";
	env.GIT_CONFIG_NOSYSTEM = "1";
	return env;
}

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
				env: buildSanitizedGitEnv(),
				maxBuffer: 64 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (!error) {
					resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 });
					return;
				}
				const rawCode = (error as NodeJS.ErrnoException & { code?: number | string }).code;
				const code = typeof rawCode === "number" ? rawCode : 1;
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
	/** Per-slot scratch directory outside the worktree (used for Cargo target / build caches). */
	buildDir: string;
	/** Optional lock-free per-slot Cargo target dir (APFS CoW clone of seed cache on macOS). */
	cargoTargetDir?: string;
	baseCommit: string;
}

/**
 * Prepare a lock-free per-slot Cargo target directory inside `buildDir`.
 *
 * On macOS APFS, cloning a warm `seedDir` via `cp -cR` takes ~0.1–0.3s and near-zero
 * extra disk blocks (copy-on-write), letting all parallel workers compile and test
 * concurrently with zero `.cargo-lock` serialization!
 */
export function prepareSlotCargoTarget(seedDir: string | undefined, buildDir: string): string {
	const slotTarget = path.join(buildDir, "cargo-target");
	if (fs.existsSync(slotTarget)) return slotTarget;

	if (seedDir && fs.existsSync(seedDir)) {
		if (process.platform === "darwin") {
			const cpRes = spawnSync("cp", ["-cR", seedDir, slotTarget], {
				encoding: "utf-8",
				timeout: 60_000,
			});
			if (cpRes.status === 0 && fs.existsSync(slotTarget)) {
				// Clear cloned flock marker files so Cargo acquires locks cleanly in this slot.
				for (const rel of [".cargo-lock", path.join("debug", ".cargo-lock"), path.join("release", ".cargo-lock")]) {
					fs.rmSync(path.join(slotTarget, rel), { force: true });
				}
				return slotTarget;
			}
			// Clean partial directory on fallback
			fs.rmSync(slotTarget, { recursive: true, force: true });
		}
		// Non-macOS or cross-volume fallback: share seedDir rather than cold-compiling per slot
		return seedDir;
	}

	fs.mkdirSync(slotTarget, { recursive: true });
	return slotTarget;
}

export interface ExtractedPatch {
	diff: string;
	filesTouched: string[];
	churnLoc: number;
	treeHash: string;
}

/** Parse `git diff --numstat -z` output accurately across spaces, renames, binary, and non-ASCII paths. */
export function parseNumstatZ(stdout: string): { filesTouched: string[]; churnLoc: number } {
	if (!stdout) return { filesTouched: [], churnLoc: 0 };
	const parts = stdout.split("\0");
	const files = new Set<string>();
	let churnLoc = 0;

	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry) continue;
		const tab1 = entry.indexOf("\t");
		if (tab1 < 0) continue;
		const tab2 = entry.indexOf("\t", tab1 + 1);
		if (tab2 < 0) continue;

		const addedStr = entry.slice(0, tab1);
		const removedStr = entry.slice(tab1 + 1, tab2);
		const pathPart = entry.slice(tab2 + 1);

		const added = addedStr === "-" ? 0 : Number.parseInt(addedStr, 10) || 0;
		const removed = removedStr === "-" ? 0 : Number.parseInt(removedStr, 10) || 0;
		churnLoc += added + removed;

		if (pathPart === "") {
			// Rename/copy entry in `-z`: next two NUL fields are oldPath and newPath.
			const oldPath = parts[++i];
			const newPath = parts[++i];
			if (oldPath) files.add(oldPath);
			if (newPath) files.add(newPath);
		} else {
			files.add(pathPart);
		}
	}

	return {
		filesTouched: [...files].sort(),
		churnLoc,
	};
}

/** Manages a pool of detached git worktrees rooted at one verified baseline snapshot. */
export class WorktreePool {
	readonly repoRoot: string;
	readonly headCommit: string;
	/** Hash of `(headCommit + baseDirtyPatch)` identifying the exact starting workspace baseline. */
	readonly baselineFingerprint: string;
	private readonly baseDirtyPatch: string;
	private readonly tempRoot: string;
	private readonly worktrees: ManagedWorktree[] = [];
	private readonly readOnlyWorktrees: ManagedWorktree[] = [];
	/** Canonical snapshot commit reused across every slot when the user has tracked dirty changes. */
	private canonicalBaseCommit: string;

	private constructor(
		repoRoot: string,
		headCommit: string,
		baseDirtyPatch: string,
		baselineFingerprint: string,
		tempRoot: string,
	) {
		this.repoRoot = repoRoot;
		this.headCommit = headCommit;
		this.baseDirtyPatch = baseDirtyPatch;
		this.baselineFingerprint = baselineFingerprint;
		this.tempRoot = tempRoot;
		this.canonicalBaseCommit = headCommit;
	}

	static async create(repoRoot: string): Promise<WorktreePool> {
		const resolved = await resolveGitRepoRoot(repoRoot);
		const headCommit = await resolveHeadCommit(resolved);
		// Fail closed if capturing the user's tracked dirty state fails (never silently fall back to HEAD).
		const dirty = await runGit(resolved, ["diff", "--binary", "--no-ext-diff", "HEAD"]);
		if (dirty.exitCode !== 0) {
			throw new Error(
				`Failed to snapshot uncommitted workspace changes from ${resolved}: ${dirty.stderr.trim() || `git diff exited ${dirty.exitCode}`}`,
			);
		}
		const dirtyPatch = dirty.stdout;
		const baselineFingerprint = createHash("sha256")
			.update(headCommit)
			.update("\0")
			.update(dirtyPatch)
			.digest("hex")
			.slice(0, 16);
		const rawTempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-fork-swarm-"));
		const tempRoot = fs.realpathSync(rawTempRoot);
		return new WorktreePool(resolved, headCommit, dirtyPatch, baselineFingerprint, tempRoot);
	}

	/** Verify that `wt.dir` is still our intended detached worktree inside `this.tempRoot`. */
	private async verifyWorktreeBoundary(wt: ManagedWorktree): Promise<void> {
		const realDir = fs.realpathSync(wt.dir);
		if (!realDir.startsWith(`${this.tempRoot}${path.sep}`)) {
			throw new Error(`Worktree path escaped pool directory: ${realDir}`);
		}
		const top = await runGit(realDir, ["rev-parse", "--show-toplevel"]);
		if (top.exitCode !== 0 || !top.stdout.trim()) {
			throw new Error(`Worktree metadata damaged at ${realDir}: ${top.stderr.trim()}`);
		}
		const realTop = fs.realpathSync(top.stdout.trim());
		if (realTop !== realDir) {
			throw new Error(`Refusing destructive git op: top-level ${realTop} !== worktree ${realDir}`);
		}
	}

	/** Allocate `count` isolated detached worktrees sharing one verified canonical baseline commit. */
	async allocateSlots(count: number, options?: { cargoTargetSeedDir?: string }): Promise<ManagedWorktree[]> {
		const isCargoRepo = fs.existsSync(path.join(this.repoRoot, "Cargo.toml"));
		const seedDir = options?.cargoTargetSeedDir ?? process.env.CARGO_TARGET_DIR;

		for (let slot = this.worktrees.length; slot < count; slot++) {
			const dir = path.join(this.tempRoot, `slot-${slot}`);
			const buildDir = path.join(this.tempRoot, `build-${slot}`);
			await fs.promises.mkdir(buildDir, { recursive: true });

			const add = await runGit(this.repoRoot, [
				"worktree",
				"add",
				"--detach",
				dir,
				this.canonicalBaseCommit,
			]);
			if (add.exitCode !== 0) {
				throw new Error(`Failed to create detached git worktree ${dir}: ${add.stderr.trim()}`);
			}

			// Build the canonical dirty-workspace snapshot commit ONCE on slot 0 and reuse across all slots.
			if (slot === 0 && this.baseDirtyPatch.length > 0 && this.canonicalBaseCommit === this.headCommit) {
				const ap = await runGit(dir, ["apply", "--binary", "--whitespace=nowarn", "-"], this.baseDirtyPatch);
				if (ap.exitCode !== 0) {
					throw new Error(
						`Failed to replay uncommitted workspace changes into isolated baseline: ${ap.stderr.trim()}`,
					);
				}
				const addAll = await runGit(dir, ["add", "-A"]);
				if (addAll.exitCode !== 0) {
					throw new Error(`Failed to stage baseline snapshot: ${addAll.stderr.trim()}`);
				}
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
				if (commitRes.exitCode !== 0) {
					throw new Error(`Failed to commit isolated baseline snapshot: ${commitRes.stderr.trim()}`);
				}
				const rev = await runGit(dir, ["rev-parse", "--verify", "HEAD"]);
				if (rev.exitCode !== 0 || !rev.stdout.trim()) {
					throw new Error(`Failed to resolve baseline snapshot commit: ${rev.stderr.trim()}`);
				}
				this.canonicalBaseCommit = rev.stdout.trim();
			}

			const realBuildDir = fs.realpathSync(buildDir);
			const cargoTargetDir = isCargoRepo ? prepareSlotCargoTarget(seedDir, realBuildDir) : undefined;

			this.worktrees.push({
				slot,
				dir: fs.realpathSync(dir),
				buildDir: realBuildDir,
				...(cargoTargetDir ? { cargoTargetDir } : {}),
				baseCommit: this.canonicalBaseCommit,
			});
		}
		return this.worktrees.slice(0, count);
	}

	/**
	 * Allocate a lightweight read-only detached worktree at `canonicalBaseCommit` without
	 * cloning any Cargo target cache (for concurrent read-only verification such as the
	 * eager Agentic Rubric Verifier). Automatically cleaned up by `dispose()`.
	 */
	async allocateReadOnlySlot(): Promise<ManagedWorktree> {
		const idx = this.readOnlyWorktrees.length;
		const dir = path.join(this.tempRoot, `readonly-${idx}`);
		const buildDir = path.join(this.tempRoot, `readonly-build-${idx}`);
		await fs.promises.mkdir(buildDir, { recursive: true });
		const add = await runGit(this.repoRoot, [
			"worktree",
			"add",
			"--detach",
			dir,
			this.canonicalBaseCommit,
		]);
		if (add.exitCode !== 0) {
			throw new Error(`Failed to create read-only detached git worktree ${dir}: ${add.stderr.trim()}`);
		}
		const wt: ManagedWorktree = {
			slot: -(idx + 1),
			dir: fs.realpathSync(dir),
			buildDir: fs.realpathSync(buildDir),
			baseCommit: this.canonicalBaseCommit,
		};
		this.readOnlyWorktrees.push(wt);
		return wt;
	}

	/**
	 * Reset a worktree cleanly back to its detached base snapshot (including removing ignored files),
	 * optionally applying a parent diff. Fails closed if any git invariant or command fails.
	 */
	async resetSlot(wt: ManagedWorktree, parentDiff?: string): Promise<boolean> {
		try {
			await this.verifyWorktreeBoundary(wt);
		} catch {
			return false;
		}
		// Always force-detach onto `wt.baseCommit` first so if a worker switched to a named branch,
		// `reset --hard` can NEVER rewrite that shared branch ref!
		const detach = await runGit(wt.dir, ["checkout", "--detach", "--force", wt.baseCommit]);
		if (detach.exitCode !== 0) return false;

		const reset = await runGit(wt.dir, ["reset", "--hard", wt.baseCommit]);
		if (reset.exitCode !== 0) return false;

		// Remove both untracked AND ignored files so clean-slate jobs (e.g. Meta-Prompting) inherit zero residue.
		const clean = await runGit(wt.dir, ["clean", "-fdx"]);
		if (clean.exitCode !== 0) return false;

		if (parentDiff && parentDiff.length > 0) {
			const ap = await runGit(wt.dir, ["apply", "--binary", "--whitespace=nowarn", "-"], parentDiff);
			return ap.exitCode === 0;
		}
		return true;
	}

	/** Apply an additional unified patch (e.g. a sibling's test-only diff) onto an already-prepared slot. */
	async applyExtraDiff(wt: ManagedWorktree, extraDiff: string): Promise<boolean> {
		if (!extraDiff || !extraDiff.trim()) return true;
		try {
			await this.verifyWorktreeBoundary(wt);
		} catch {
			return false;
		}
		const ap = await runGit(wt.dir, ["apply", "--binary", "--whitespace=nowarn", "-"], extraDiff);
		return ap.exitCode === 0;
	}

	/**
	 * Extract a canonical, binary-capable patch relative to `wt.baseCommit`,
	 * preserving exact filenames (spaces/non-ASCII), file modes, and binary payloads.
	 */
	async extractDiff(wt: ManagedWorktree): Promise<ExtractedPatch> {
		await this.verifyWorktreeBoundary(wt);

		const untracked = await runGit(wt.dir, ["ls-files", "--others", "--exclude-standard", "-z"]);
		if (untracked.exitCode !== 0) {
			throw new Error(`git ls-files failed in ${wt.dir}: ${untracked.stderr.trim()}`);
		}
		if (untracked.stdout.length > 0) {
			const files = untracked.stdout.split("\0").filter((f) => f.length > 0);
			if (files.length > 0) {
				const addN = await runGit(wt.dir, ["add", "-N", "--", ...files]);
				if (addN.exitCode !== 0) {
					throw new Error(`git add -N failed in ${wt.dir}: ${addN.stderr.trim()}`);
				}
			}
		}

		const [diffRes, numstatRes] = await Promise.all([
			runGit(wt.dir, ["diff", "--binary", "--no-ext-diff", wt.baseCommit, "--"]),
			runGit(wt.dir, ["diff", "--numstat", "-z", "--no-ext-diff", wt.baseCommit, "--"]),
		]);
		if (diffRes.exitCode !== 0) {
			throw new Error(`git diff failed in ${wt.dir}: ${diffRes.stderr.trim()}`);
		}

		const diff = diffRes.stdout;
		const stats =
			numstatRes.exitCode === 0 ? parseNumstatZ(numstatRes.stdout) : analyzeDiff(diff);
		const treeHash = createHash("sha256").update(diff).digest("hex").slice(0, 16);

		return {
			diff,
			filesTouched: stats.filesTouched,
			churnLoc: stats.churnLoc,
			treeHash,
		};
	}

	/** Verify whether a unified/binary patch applies cleanly to the user's real repository working tree. */
	async canApplyToRepo(diff: string): Promise<{ ok: boolean; error?: string }> {
		if (!diff.trim()) return { ok: false, error: "Empty diff" };
		const res = await runGit(
			this.repoRoot,
			["apply", "--check", "--binary", "--whitespace=nowarn", "-"],
			diff,
		);
		if (res.exitCode !== 0) {
			return { ok: false, error: res.stderr.trim() || "git apply --check failed" };
		}
		return { ok: true };
	}

	/** Apply a winning patch cleanly to the user's live working tree, verifying HEAD hasn't drifted if requested. */
	async applyPatchToRepo(
		diff: string,
		expectedHeadCommit?: string,
	): Promise<{ ok: boolean; error?: string }> {
		if (expectedHeadCommit) {
			const currentHead = await resolveHeadCommit(this.repoRoot);
			if (currentHead !== expectedHeadCommit) {
				return {
					ok: false,
					error: `Repository HEAD changed (${expectedHeadCommit.slice(0, 8)} → ${currentHead.slice(0, 8)}) since swarm started; refusing auto-apply.`,
				};
			}
		}
		const check = await this.canApplyToRepo(diff);
		if (!check.ok) return check;
		const res = await runGit(
			this.repoRoot,
			["apply", "--binary", "--whitespace=nowarn", "-"],
			diff,
		);
		if (res.exitCode !== 0) {
			return { ok: false, error: res.stderr.trim() || "git apply failed" };
		}
		return { ok: true };
	}

	/** Remove ONLY temporary worktrees owned by this pool (never runs repo-wide `git worktree prune`). */
	async dispose(): Promise<void> {
		for (const wt of [...this.worktrees, ...this.readOnlyWorktrees]) {
			await runGit(this.repoRoot, ["worktree", "remove", "--force", wt.dir]);
		}
		this.worktrees.length = 0;
		this.readOnlyWorktrees.length = 0;
		await fs.promises.rm(this.tempRoot, { recursive: true, force: true }).catch(() => {});
	}
}

/** Fallback text diff analyzer (prefer `parseNumstatZ` for live git extractions). */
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
