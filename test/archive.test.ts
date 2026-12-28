import assert from "node:assert/strict";
import test from "node:test";
import {
	classifyNiche,
	computeFitness,
	computeRankProbabilities,
	createSeededRng,
	diffFingerprint,
	formatNiche,
	IslandPopulation,
	MapElitesArchive,
	sampleByRank,
	selectSeedSpecs,
} from "../src/archive.ts";
import { resolvePromptPack } from "../src/prompts/index.ts";
import { getTaskPreset } from "../src/prompts/presets.ts";
import type { CandidateElite, TestGateResult } from "../src/types.ts";

function makeElite(
	id: string,
	diff: string,
	churnLoc: number,
	filesTouched: string[],
	gate: Partial<TestGateResult>,
	extra?: Partial<CandidateElite>,
): CandidateElite {
	const fullGate: TestGateResult = {
		executed: true,
		command: "cargo test",
		checkExecuted: false,
		checkCommand: null,
		compiled: true,
		passed: false,
		exitCode: 1,
		durationMs: 500,
		testsPassedCount: 0,
		testsFailedCount: 1,
		benchExecuted: false,
		benchMetric: null,
		outputTail: "",
		failureSignature: "",
		...gate,
	};
	return {
		id,
		islandId: 0,
		branchName: id,
		generation: 0,
		operator: "seed",
		parents: [],
		strategyPrompt: `strategy for ${id}`,
		diff,
		fingerprint: diffFingerprint(diff),
		filesTouched,
		churnLoc,
		gate: fullGate,
		fitness: computeFitness(fullGate, churnLoc),
		niche: classifyNiche(churnLoc, filesTouched, diff),
		summary: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 1000,
		...extra,
	};
}

test("diffFingerprint strips transient index OIDs while distinguishing edits at different hunk locations", () => {
	const d1 = `diff --git a/foo.rs b/foo.rs\nindex 1111111..2222222 100644\n--- a/foo.rs\n+++ b/foo.rs\n@@ -10,3 +10,3 @@\n-let x = 1;\n+let x = 2;\n`;
	const d1Same = `diff --git a/foo.rs b/foo.rs\nindex 9999999..aaaaaaa 100644\n--- a/foo.rs\n+++ b/foo.rs\n@@ -10,3 +10,3 @@\n-let x = 1;\n+let x = 2;\n`;
	const d2DiffLoc = `diff --git a/foo.rs b/foo.rs\nindex 1111111..2222222 100644\n--- a/foo.rs\n+++ b/foo.rs\n@@ -99,3 +99,3 @@\n-let x = 1;\n+let x = 2;\n`;
	assert.equal(diffFingerprint(d1), diffFingerprint(d1Same));
	assert.notEqual(diffFingerprint(d1), diffFingerprint(d2DiffLoc));
});

test("computeRankProbabilities produces exact 1/rk harmonic probabilities", () => {
	const p3 = computeRankProbabilities(3);
	assert.equal(p3.length, 3);
	assert.ok(Math.abs(p3[0] - 6 / 11) < 1e-12);
	assert.ok(Math.abs(p3[1] - 3 / 11) < 1e-12);
	assert.ok(Math.abs(p3[2] - 2 / 11) < 1e-12);

	const p4 = computeRankProbabilities(4);
	assert.ok(Math.abs(p4[0] - 12 / 25) < 1e-12);
	assert.ok(Math.abs(p4[1] - 6 / 25) < 1e-12);
	assert.ok(Math.abs(p4[2] - 4 / 25) < 1e-12);
	assert.ok(Math.abs(p4[3] - 3 / 25) < 1e-12);
});

test("sampleByRank is scale-invariant and reproducible with seeded RNG", () => {
	const items = [
		{ id: "low", fitness: 10 },
		{ id: "mid", fitness: 12 },
		{ id: "huge", fitness: 10000 },
	];
	const rng = createSeededRng(42);
	const counts: Record<string, number> = { low: 0, mid: 0, huge: 0 };
	for (let i = 0; i < 6000; i++) {
		const [pick] = sampleByRank(items, 1, rng);
		counts[pick.id]++;
	}
	// Rank 1 (~54.5%) should be ~2x rank 2 (~27.3%) despite 1000x score gap
	const ratio12 = counts.huge / counts.mid;
	assert.ok(ratio12 > 1.8 && ratio12 < 2.2, `expected ~2.0, got ${ratio12}`);
	assert.ok(counts.low > 900, `expected rank 3 to stay alive, got ${counts.low}`);
});

test("computeFitness enforces lexicographic compile < partial < all-pass < perf bench tiers", () => {
	const compileFail = computeFitness(
		{
			executed: true,
			command: "cargo test",
			checkExecuted: true,
			checkCommand: "cargo check",
			compiled: false,
			passed: false,
			exitCode: 1,
			durationMs: 100,
			testsPassedCount: 0,
			testsFailedCount: 0,
			benchExecuted: false,
			benchMetric: null,
			outputTail: "",
			failureSignature: "error[E0308]",
		},
		10,
	);
	const compiledZero = computeFitness(
		{
			executed: true,
			command: "cargo test",
			checkExecuted: true,
			checkCommand: "cargo check",
			compiled: true,
			passed: false,
			exitCode: 1,
			durationMs: 100,
			testsPassedCount: 0,
			testsFailedCount: 5,
			benchExecuted: false,
			benchMetric: null,
			outputTail: "",
			failureSignature: "FAILED",
		},
		10,
	);
	const partialPass = computeFitness(
		{
			executed: true,
			command: "cargo test",
			checkExecuted: true,
			checkCommand: "cargo check",
			compiled: true,
			passed: false,
			exitCode: 1,
			durationMs: 100,
			testsPassedCount: 4,
			testsFailedCount: 1,
			benchExecuted: false,
			benchMetric: null,
			outputTail: "",
			failureSignature: "FAILED",
		},
		10,
	);
	const allPassSlow = computeFitness(
		{
			executed: true,
			command: "cargo test",
			checkExecuted: true,
			checkCommand: "cargo check",
			compiled: true,
			passed: true,
			exitCode: 0,
			durationMs: 100,
			testsPassedCount: 5,
			testsFailedCount: 0,
			benchExecuted: true,
			benchMetric: 100,
			benchGoal: "higher",
			outputTail: "",
			failureSignature: "",
		},
		10,
		getTaskPreset("perf").fitnessWeights,
	);
	const allPassFast = computeFitness(
		{
			executed: true,
			command: "cargo test",
			checkExecuted: true,
			checkCommand: "cargo check",
			compiled: true,
			passed: true,
			exitCode: 0,
			durationMs: 100,
			testsPassedCount: 5,
			testsFailedCount: 0,
			benchExecuted: true,
			benchMetric: 500,
			benchGoal: "higher",
			outputTail: "",
			failureSignature: "",
		},
		10,
		getTaskPreset("perf").fitnessWeights,
	);

	assert.ok(compileFail < compiledZero);
	assert.ok(compiledZero < partialPass);
	assert.ok(partialPass < allPassSlow);
	assert.ok(allPassSlow < allPassFast);
});

test("MapElitesArchive deduplicates diffs and competes strictly within behavioral cells", () => {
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

	assert.equal(formatNiche(passTiny.niche), "churn=tiny|scope=single_file");
	assert.equal(formatNiche(passMulti.niche), "churn=broad|scope=multi_file");

	// Near-miss shares cell with passTiny, so passTiny stays the cell elite
	assert.deepEqual(
		archive.elites().map((e) => e.id),
		["g0_min", "g0_struct"],
	);
	assert.deepEqual(
		archive.topPassingDistinct(2).map((e) => e.id),
		["g0_min", "g0_struct"],
	);
});

test("IslandPopulation tracks k ancestors, excludes entire ancestor lineage from crossover, and migrates within cells", () => {
	const pop = new IslandPopulation(2);
	const rng = createSeededRng(7);

	// Lineage A on island 0: rootA (broad/multi) -> childA (tiny/single)
	const rootA = makeElite(
		"rootA",
		"--- a/a.rs\n+++ b/a.rs\n+a1\n--- a/b.rs\n+++ b/b.rs\n+a2\n",
		25,
		["a.rs", "b.rs"],
		{ passed: false, testsPassedCount: 4, testsFailedCount: 6 },
		{ islandId: 0, generation: 0, parents: [] },
	);
	const childA = makeElite(
		"childA",
		"--- a/a.rs\n+++ b/a.rs\n+a_refined\n",
		8,
		["a.rs"],
		{ passed: false, testsPassedCount: 8, testsFailedCount: 2 },
		{ islandId: 0, generation: 1, parents: ["rootA"] },
	);
	// Distinct Lineage B on island 0 (same cell as rootA? Put in tiny/multi so it stays an elite)
	const lineageB = makeElite(
		"lineageB",
		"--- a/a.rs\n+++ b/a.rs\n+b1\n--- a/b.rs\n+++ b/b.rs\n+b2\n",
		10,
		["a.rs", "b.rs"],
		{ passed: false, testsPassedCount: 7, testsFailedCount: 3 },
		{ islandId: 0, generation: 0, parents: [] },
	);

	// Island 1 holds a stronger solution in tiny/single (0.95 equiv) and a weak solution in broad/multi
	const isl1Strong = makeElite(
		"isl1_strong",
		"--- a/x.rs\n+++ b/x.rs\n+strong\n",
		6,
		["x.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 10, testsFailedCount: 0 },
		{ islandId: 1, generation: 0, parents: [] },
	);
	const isl1Weak = makeElite(
		"isl1_weak",
		"--- a/x.rs\n+++ b/x.rs\n+w1\n--- a/y.rs\n+++ b/y.rs\n+w2\n",
		30,
		["x.rs", "y.rs"],
		{ passed: false, testsPassedCount: 1, testsFailedCount: 9 },
		{ islandId: 1, generation: 0, parents: [] },
	);

	pop.insert(rootA);
	pop.insert(childA);
	pop.insert(lineageB);
	pop.insert(isl1Strong);
	pop.insert(isl1Weak);

	// Depth Exploitation: getAncestors(childA, 3) returns [rootA]
	assert.deepEqual(
		pop.getAncestors("childA", 3).map((c) => c.id),
		["rootA"],
	);

	// Inspiration-Based Crossover for childA MUST exclude rootA even though rootA is in a different cell!
	const insps = pop.sampleInspirations(0, "childA", 2, rng);
	assert.deepEqual(
		insps.map((c) => c.id),
		["lineageB"],
	);

	// Ring migration: island 0 sends childA (tiny/single, failing) -> loses to isl1_strong in tiny/single (NOT replacing isl1_weak!)
	// Island 1 sends isl1_strong (tiny/single, passing) -> beats childA in island 0's tiny/single cell!
	const accepted = pop.migrateRing(1);
	assert.equal(accepted, 1);
	assert.ok(pop.island(0).elites().some((e) => e.id === "isl1_strong"));
	assert.ok(pop.island(1).elites().some((e) => e.id === "isl1_strong"));
	assert.ok(pop.island(1).elites().some((e) => e.id === "isl1_weak"));
});

test("selectSeedSpecs returns requested branch count with unique names", () => {
	const specs = selectSeedSpecs(6);
	assert.equal(specs.length, 6);
	assert.equal(new Set(specs.map((s) => s.name)).size, 6);
});

test("IslandPopulation.topForSelection prefers distinct root lineages when cells collapse", () => {
	const pop = new IslandPopulation(1);
	// All 4 passing candidates fall in the SAME cell (churn=broad|scope=multi_file).
	// Lineage A has 2 high-fitness variants; Lineage B and C are distinct roots with slightly lower fitness.
	const a0 = makeElite(
		"a0",
		"--- a/a.rs\n+++ b/a.rs\n+a0\n--- a/t.rs\n+++ b/t.rs\n+t0\n",
		40,
		["a.rs", "t.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 10, testsFailedCount: 0 },
		{ parents: [] },
	);
	const a1 = makeElite(
		"a1",
		"--- a/a.rs\n+++ b/a.rs\n+a1\n--- a/t.rs\n+++ b/t.rs\n+t1\n",
		42,
		["a.rs", "t.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 10, testsFailedCount: 0 },
		{ parents: ["a0"] },
	);
	const b0 = makeElite(
		"b0",
		"--- a/a.rs\n+++ b/a.rs\n+b0\n--- a/t.rs\n+++ b/t.rs\n+tb0\n",
		55,
		["a.rs", "t.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 10, testsFailedCount: 0 },
		{ parents: [] },
	);
	const c0 = makeElite(
		"c0",
		"--- a/a.rs\n+++ b/a.rs\n+c0\n--- a/t.rs\n+++ b/t.rs\n+tc0\n",
		65,
		["a.rs", "t.rs"],
		{ passed: true, exitCode: 0, testsPassedCount: 10, testsFailedCount: 0 },
		{ parents: [] },
	);
	pop.insert(a0);
	pop.insert(a1);
	pop.insert(b0);
	pop.insert(c0);

	// Even though a1 has higher fitness than b0 and c0, topForSelection(3) picks [a0, b0, c0] (3 distinct lineages)!
	assert.deepEqual(
		pop.topForSelection(3).map((e) => e.id),
		["a0", "b0", "c0"],
	);
});

test("judge.full_diff.v1 resolves cleanly and preserves diffs beyond 2600 chars", () => {
	const pack = resolvePromptPack("compact-v1", { judge: "judge.full_diff.v1" });
	assert.equal(pack.judge.id, "judge.full_diff.v1");
	const longDiff = `--- a/src/lib.rs\n+++ b/src/lib.rs\n+${"x".repeat(4500)}\n+TAIL_MARKER\n`;
	const cand = makeElite("g0_a", longDiff, 10, ["src/lib.rs"], {
		passed: true,
		exitCode: 0,
		testsPassedCount: 5,
		testsFailedCount: 0,
	});
	const rendered = pack.judge.render({
		task: "Fix bug",
		preset: getTaskPreset("bugfix"),
		constraints: [],
		candidates: [cand],
	});
	assert.ok(rendered.includes("TAIL_MARKER"), "Expected full-diff judge to retain diff content past 2600 chars");
});
