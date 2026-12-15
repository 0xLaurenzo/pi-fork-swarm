import assert from "node:assert/strict";
import test from "node:test";
import {
	classifyNiche,
	computeFitness,
	diffFingerprint,
	formatNiche,
	MapElitesArchive,
	selectSeedSpecs,
} from "../src/archive.ts";
import type { CandidateElite, TestGateResult } from "../src/types.ts";

function makeElite(
	id: string,
	diff: string,
	churnLoc: number,
	filesTouched: string[],
	gate: Partial<TestGateResult>,
): CandidateElite {
	const fullGate: TestGateResult = {
		executed: true,
		command: "cargo test",
		passed: false,
		exitCode: 1,
		durationMs: 500,
		testsPassedCount: 0,
		testsFailedCount: 1,
		outputTail: "",
		...gate,
	};
	return {
		id,
		branchName: id,
		generation: 0,
		operator: "seed",
		parents: [],
		diff,
		fingerprint: diffFingerprint(diff),
		filesTouched,
		churnLoc,
		gate: fullGate,
		fitness: computeFitness(fullGate, churnLoc),
		niche: classifyNiche(churnLoc, filesTouched),
		summary: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 1000,
	};
}

test("diffFingerprint ignores hunk line numbers and trailing spaces", () => {
	const d1 = `--- a/foo.rs\n+++ b/foo.rs\n@@ -10,3 +10,3 @@\n-let x = 1;\n+let x = 2;   \n`;
	const d2 = `--- a/foo.rs\n+++ b/foo.rs\n@@ -99,3 +99,3 @@\n-let x = 1;\n+let x = 2;\n`;
	assert.equal(diffFingerprint(d1), diffFingerprint(d2));
});

test("MapElitesArchive deduplicates diffs and ranks passing niches above stepping stones", () => {
	const archive = new MapElitesArchive();
	const passTiny = makeElite(
		"g0_min",
		"--- a/a.rs\n+++ b/a.rs\n+fix1\n",
		4,
		["a.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 20, testsFailedCount: 0 },
	);
	const passTinyDupe = makeElite(
		"g0_dupe",
		"--- a/a.rs\n+++ b/a.rs\n+fix1\n",
		4,
		["a.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 20, testsFailedCount: 0 },
	);
	const passMulti = makeElite(
		"g0_struct",
		"--- a/a.rs\n+++ b/a.rs\n+fixA\n--- a/b.rs\n+++ b/b.rs\n+fixB\n",
		28,
		["a.rs", "b.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 20, testsFailedCount: 0 },
	);
	const nearMiss = makeElite(
		"g0_near",
		"--- a/a.rs\n+++ b/a.rs\n+partial\n",
		6,
		["a.rs"],
		{ passed: false, exitCode: 1, testsPassedCount: 18, testsFailedCount: 2 },
	);

	assert.equal(archive.insert(passTiny), true);
	assert.equal(archive.insert(passTinyDupe), false);
	assert.equal(archive.duplicatesSkipped, 1);
	assert.equal(archive.insert(passMulti), true);
	assert.equal(archive.insert(nearMiss), true);

	assert.equal(formatNiche(passTiny.niche), "tiny/single_file");
	assert.equal(formatNiche(passMulti.niche), "medium/multi_file");

	const topPass = archive.topPassingDistinct(2);
	assert.deepEqual(
		topPass.map((e) => e.id),
		["g0_min", "g0_struct"],
	);
	const topSteps = archive.topSteppingStones(2);
	assert.deepEqual(
		topSteps.map((e) => e.id),
		["g0_near"],
	);
});

test("selectSeedSpecs returns requested branch count with unique names", () => {
	const specs = selectSeedSpecs(6);
	assert.equal(specs.length, 6);
	assert.equal(new Set(specs.map((s) => s.name)).size, 6);
});
