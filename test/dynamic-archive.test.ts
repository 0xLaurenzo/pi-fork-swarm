import assert from "node:assert/strict";
import test from "node:test";
import { computeFitness, diffFingerprint, IslandPopulation } from "../src/archive.ts";
import { classifyNicheWithAxes } from "../src/axes.ts";
import {
	allocateBanditIslands,
	buildDiagnosticsCard,
	buildNeutralClassifierPrompt,
	buildProgressiveInitialAxes,
	buildWorkerSelfPlacePrompt,
	classifyUnstructuredNiche,
	computeDiffJaccardDistance,
	computeSlidingAxesFromGen0,
	hasProductionFileEdit,
	parseCellPlacement,
} from "../src/dynamic-archive.ts";
import { getTaskPreset } from "../src/prompts/presets.ts";
import type { AxisSpec, CandidateElite } from "../src/types.ts";

function makeCand(id: string, diff: string, filesTouched: string[], churnLoc: number, fitness = 1000): CandidateElite {
	const gate = {
		executed: true,
		command: "cargo test",
		checkExecuted: false,
		checkCommand: null,
		compiled: true,
		passed: true,
		exitCode: 0,
		durationMs: 100,
		testsPassedCount: 10,
		testsFailedCount: 0,
		benchExecuted: false,
		benchMetric: null,
		benchGoal: "higher" as const,
		outputTail: "",
		failureSignature: "",
	};
	return {
		id,
		islandId: 0,
		branchName: id,
		generation: 0,
		operator: "seed",
		parents: [],
		strategyPrompt: "test",
		diff,
		fingerprint: diffFingerprint(diff),
		filesTouched,
		churnLoc,
		gate,
		fitness,
		niche: { bins: [{ axisId: "semantic", binId: "cell_1" }], key: "semantic=cell_1" },
		summary: `Summary for ${id}`,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 100,
	};
}

test("hasProductionFileEdit rejects test-only and snapshot-only diffs", () => {
	assert.equal(hasProductionFileEdit(["tests/no_exit_message.rs"]), false);
	assert.equal(hasProductionFileEdit(["compiler-core/src/erlang/tests/snapshots/foo.snap"]), false);
	assert.equal(hasProductionFileEdit(["crates/rmcp/tests/test_server_discover.rs"]), false);
	assert.equal(hasProductionFileEdit(["crates/rmcp/src/model.rs", "crates/rmcp/tests/test_server_discover.rs"]), true);
	assert.equal(hasProductionFileEdit(["src/recipe.rs"]), true);
});

test("computeFitness with smoothChurnTiebreak distinguishes 200+ LOC candidates", () => {
	const gate = makeCand("a", "diff", ["src/a.rs"], 220).gate;
	const weights = getTaskPreset("bugfix").fitnessWeights;
	// Without smooth tiebreak (Wave 1 default), both cap identically at 1050-range
	assert.equal(computeFitness(gate, 220, weights, false), computeFitness(gate, 320, weights, false));
	// With smooth tiebreak (Wave 2), smaller patch strictly outranks larger patch
	assert.ok(computeFitness(gate, 220, weights, true) > computeFitness(gate, 320, weights, true));
});

test("MESB sliding boundaries recalibrate axes on large 150-300 LOC patches and rebin archive", () => {
	const baseAxes: AxisSpec[] = [
		{ id: "churn", label: "Patch Size", kind: "churn", thresholds: [60], binLabels: ["compact", "extensive"] },
		{ id: "complexity", label: "Branch Complexity", kind: "complexity_delta", threshold: 2, binLabels: ["low", "high"] },
	];
	const c1 = makeCand("c1", "diff --git a/src/a.rs b/src/a.rs\n+let x = 1;\n", ["src/a.rs"], 150, 1040);
	const c2 = makeCand("c2", "diff --git a/src/a.rs b/src/a.rs\n+if a { if b { if c { if d {} } } }\n", ["src/a.rs"], 160, 1039);
	const c3 = makeCand("c3", "diff --git a/src/a.rs b/src/a.rs\n+let y = 2;\n", ["src/a.rs"], 280, 1035);
	const c4 = makeCand("c4", "diff --git a/src/a.rs b/src/a.rs\n+if a && b && c && d || e {}\n", ["src/a.rs"], 300, 1034);

	// Under static axes (churn<=60), all 4 collapse into churn=extensive
	const staticChurnBins = new Set([c1, c2, c3, c4].map((c) => classifyNicheWithAxes(c, baseAxes).bins[0].binId));
	assert.equal(staticChurnBins.size, 1);

	const pop = new IslandPopulation(1);
	for (const c of [c1, c2, c3, c4]) pop.insert(c);

	const sliding = computeSlidingAxesFromGen0([c1, c2, c3, c4], baseAxes);
	pop.rebinAll(sliding);
	const slidingKeys = new Set(pop.island(0).elites().map((e) => e.niche.key));
	assert.ok(slidingKeys.size >= 3, `Expected sliding boundaries to populate >=3 cells, got ${slidingKeys.size}`);

	// Progressive initial axes reduces 2 axes -> 1 coarse axis
	const progInit = buildProgressiveInitialAxes(baseAxes);
	assert.equal(progInit.length, 1);
});

test("Unstructured diff-distance archive opens novel cells up to cap and clusters near-duplicates", () => {
	const e1 = makeCand("e1", "diff --git a/src/a.rs b/src/a.rs\n+fn parse_meta_server_info() { extract_meta(); }\n", ["src/a.rs"], 20);
	const r1 = classifyUnstructuredNiche(e1, [], 2);
	assert.equal(r1.openedNew, true);
	e1.niche = r1.niche;

	// Very similar patch -> clusters into e1's cell
	const e1Near = makeCand("e1n", "diff --git a/src/a.rs b/src/a.rs\n+fn parse_meta_server_info() { extract_meta(); ok }\n", ["src/a.rs"], 22);
	const rNear = classifyUnstructuredNiche(e1Near, [e1], 2, 0.35);
	assert.equal(rNear.openedNew, false);
	assert.equal(rNear.niche.key, e1.niche.key);

	// Disjoint mechanism -> opens cell_2
	const e2 = makeCand("e2", "diff --git a/src/b.rs b/src/b.rs\n+struct CustomVisitor { fallback_impl: Option<Impl> }\n", ["src/b.rs"], 40);
	const r2 = classifyUnstructuredNiche(e2, [e1], 2, 0.25);
	assert.equal(r2.openedNew, true);
	assert.notEqual(r2.niche.key, e1.niche.key);
	e2.niche = r2.niche;

	// Third distinct patch when cap=2 -> must compete inside closest existing cell (cannot exceed cap=2)
	const e3 = makeCand("e3", "diff --git a/src/c.rs b/src/c.rs\n+enum TaggedWrapper { Direct, Meta }\n", ["src/c.rs"], 30);
	const r3 = classifyUnstructuredNiche(e3, [e1, e2], 2, 0.25);
	assert.equal(r3.openedNew, false);
	assert.ok([e1.niche.key, e2.niche.key].includes(r3.niche.key));
	assert.ok(computeDiffJaccardDistance(e1.diff, e2.diff) > 0.7);
});

test("AdaEvolve UCB1 bandit scheduler routes surplus slots to improving island", () => {
	const alloc = allocateBanditIslands({
		branches: 4,
		islands: 2,
		islandRewards: [0.0, 2.5],
		islandPulls: [2, 2],
		totalPulls: 4,
	});
	assert.equal(alloc.length, 4);
	// Island 1 had higher improvement -> gets 3 slots, Island 0 keeps 1 slot
	assert.equal(alloc.filter((x) => x === 1).length, 3);
	assert.equal(alloc.filter((x) => x === 0).length, 1);
});

test("Diagnostics card & Variant A/B cell placement parse existing cells, NEW cells, and enforce cap", () => {
	const e1 = makeCand(
		"e1",
		"diff --git a/src/model.rs b/src/model.rs\n@@ -10,2 +10,5 @@ impl Deserialize for DiscoverResult\n+fn helper() {}\n",
		["src/model.rs"],
		25,
	);
	e1.niche = { bins: [{ axisId: "semantic", binId: "serde_helper" }], key: "semantic=serde_helper" };

	const card = buildDiagnosticsCard(e1, e1.niche.key);
	assert.ok(card.includes("src/model.rs"));
	assert.ok(card.includes("Introduces new fn/type/helper: yes"));
	assert.ok(!card.includes("thresholds"), "Diagnostics card must remain axis-free");

	const cand = makeCand("c2", "diff --git a/src/model.rs b/src/model.rs\n+enum RawDiscover {}\n", ["src/model.rs"], 30);
	const neutralPrompt = buildNeutralClassifierPrompt("Fix discover", [e1], cand, 4);
	const selfPrompt = buildWorkerSelfPlacePrompt([e1], cand, 4);
	assert.ok(neutralPrompt.includes("CELL: <existing_cell_id>"));
	assert.ok(selfPrompt.includes("Guess which cell your solution belongs in"));

	const pExisting = parseCellPlacement("CELL: semantic=serde_helper\nSame deserialization path.", [e1], cand, 4);
	assert.equal(pExisting.niche.key, "semantic=serde_helper");
	assert.equal(pExisting.openedNew, false);

	const pNew = parseCellPlacement("CELL: NEW enum_preprocess\nUses untagged enum preprocessing.", [e1], cand, 4);
	assert.equal(pNew.niche.key, "semantic=enum_preprocess");
	assert.equal(pNew.openedNew, true);
	assert.equal(pNew.claimedNew, true);

	// When cap=1 is full, claiming NEW must be clamped into existing cell
	const pCapped = parseCellPlacement("CELL: NEW sneaky_escape\nTrying to dodge elite.", [e1], cand, 1);
	assert.equal(pCapped.claimedNew, true);
	assert.equal(pCapped.openedNew, false);
	assert.equal(pCapped.niche.key, "semantic=serde_helper");
});
