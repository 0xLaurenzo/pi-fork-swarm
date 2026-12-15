import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { analyzeDiff, WorktreePool } from "../src/worktree.ts";

function initTempGitRepo(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-repo-"));
	const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" };
	execFileSync("git", ["init", "-q"], { cwd: dir, env });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, env });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, env });
	execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, env });
	fs.writeFileSync(path.join(dir, "app.txt"), "line1\nline2\nline3\n");
	execFileSync("git", ["add", "app.txt"], { cwd: dir, env });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir, env });
	return dir;
}

test("WorktreePool isolates parallel edits, preserves user dirty changes, extracts diff, and applies cleanly", async () => {
	const repoDir = initTempGitRepo();
	const pool = await WorktreePool.create(repoDir);
	try {
		// Simulate uncommitted user edit BEFORE creating a fresh pool.
		fs.writeFileSync(path.join(repoDir, "app.txt"), "line1-dirty\nline2\nline3\n");
	} finally {
		await pool.dispose();
	}

	const dirtyPool = await WorktreePool.create(repoDir);
	try {
		const slots = await dirtyPool.allocateSlots(2);
		assert.equal(slots.length, 2);
		// Both worktrees must inherit the user's dirty edit without touching the user's repo.
		assert.equal(fs.readFileSync(path.join(slots[0].dir, "app.txt"), "utf-8"), "line1-dirty\nline2\nline3\n");

		// Worker 0 edits line3 and adds a new file; Worker 1 remains untouched.
		fs.writeFileSync(path.join(slots[0].dir, "app.txt"), "line1-dirty\nline2\nline3-fixed\n");
		fs.writeFileSync(path.join(slots[0].dir, "helper.txt"), "hello\n");

		const extracted = await dirtyPool.extractDiff(slots[0]);
		assert.deepEqual(extracted.filesTouched, ["app.txt", "helper.txt"]);
		assert.equal(extracted.churnLoc, 3); // -line3, +line3-fixed, +hello
		assert.equal(fs.existsSync(path.join(repoDir, "helper.txt")), false);

		// Applying the winning patch lands cleanly on top of the user's dirty working tree!
		const applied = await dirtyPool.applyPatchToRepo(extracted.diff);
		assert.equal(applied.ok, true);
		assert.equal(fs.readFileSync(path.join(repoDir, "app.txt"), "utf-8"), "line1-dirty\nline2\nline3-fixed\n");
		assert.equal(fs.readFileSync(path.join(repoDir, "helper.txt"), "utf-8"), "hello\n");
	} finally {
		await dirtyPool.dispose();
		fs.rmSync(repoDir, { recursive: true, force: true });
	}
});

test("analyzeDiff counts added+removed lines and touched files", () => {
	const sample = `--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,3 @@\n-old\n+new1\n+new2\n`;
	assert.deepEqual(analyzeDiff(sample), { filesTouched: ["src/a.ts"], churnLoc: 3 });
});
