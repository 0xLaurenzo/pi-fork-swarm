import assert from "node:assert/strict";
import test from "node:test";
import {
	buildAdversarialCounterexamplePrompt,
	buildAdversarialWorkerDirective,
	buildAntiCollisionDirective,
	buildDiagnosticTriangulationDirective,
	buildExplicitGridTargetDirective,
	buildHybridGen0Seeds,
	buildScoutHypothesesPrompt,
	enumerateGridCells,
	parseScoutHypotheses,
	UNSEEDED_WILDCARD_SEED,
} from "../src/cell-fill.ts";
import type { AxisSpec, CandidateElite, SeedSpec } from "../src/types.ts";

const AXES_4CELL: AxisSpec[] = [
	{ id: "churn", label: "Patch Size", kind: "churn", thresholds: [60], binLabels: ["compact", "extensive"] },
	{ id: "complexity", label: "Branch Complexity", kind: "complexity_delta", threshold: 2, binLabels: ["low_branch", "high_branch"] },
];

function makeElite(id: string, nicheKey: string, file: string, summary: string): CandidateElite {
	return {
		id,
		islandId: 0,
		branchName: "b",
		generation: 0,
		operator: "seed",
		parents: [],
		strategyPrompt: summary,
		diff: `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new_${id}\n`,
		fingerprint: id,
		filesTouched: [file],
		churnLoc: 25,
		gate: {
			executed: true,
			compiled: true,
			passed: true,
			exitCode: 0,
			testsPassedCount: 10,
			testsFailedCount: 0,
			durationMs: 50,
			outputTail: "",
		},
		fitness: 1090,
		niche: { bins: [], key: nicheKey },
		summary,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 100,
	};
}

test("G3 explicit_grid enumerates 2x2 cells and prioritizes empty cells", () => {
	const cells = enumerateGridCells(AXES_4CELL);
	assert.equal(cells.length, 4);

	const occupied = [
		makeElite("e1", "churn=compact|complexity=low_branch", "src/a.rs", "compact fix"),
		makeElite("e2", "churn=compact|complexity=high_branch", "src/a.rs", "branchy compact fix"),
	];
	const dir0 = buildExplicitGridTargetDirective(AXES_4CELL, occupied, 0);
	const dir1 = buildExplicitGridTargetDirective(AXES_4CELL, occupied, 1);
	assert.ok(dir0.includes("churn=extensive|complexity=low_branch"));
	assert.ok(dir1.includes("churn=extensive|complexity=high_branch"));
	assert.ok(dir0.includes("currently EMPTY"));
});

test("G4a anti_collision and G4b diagnostic_triangulation stay strictly axis-free while directing search", () => {
	const e1 = makeElite("e1", "semantic=cell_1", "src/parser.rs", "Handles binary bytes in header parser");
	const e2 = makeElite("e2", "semantic=cell_2", "src/reader.rs", "Pre-scans buffer in reader before header");
	const e3 = makeElite("e3", "semantic=cell_3", "src/options.rs", "Adds strict mode check in LoadOptions");

	// G4a: pure repulsion from all existing cards
	const g4a = buildAntiCollisionDirective([e1, e2, e3]);
	assert.ok(g4a.includes("Existing_Cell_A"));
	assert.ok(g4a.includes("Existing_Cell_B"));
	assert.ok(g4a.includes("Existing_Cell_C"));
	assert.ok(g4a.includes("GENUINELY DIFFERENT"));
	assert.equal(g4a.includes("complexity_delta"), false);
	assert.equal(g4a.includes("<= 60 LOC"), false);

	// G4b with 3 elites: diverge Card_A, partially overlap Card_B and Card_C
	const g4b3 = buildDiagnosticTriangulationDirective([e1, e2, e3], 0);
	assert.ok(g4b3.includes("Card_A (DIVERGE FROM)"));
	assert.ok(g4b3.includes("Card_B (PARTIALLY OVERLAP WITH)"));
	assert.ok(g4b3.includes("Card_C (PARTIALLY OVERLAP WITH)"));
	assert.ok(g4b3.includes("DIVERGE from Card_A"));
	assert.ok(g4b3.includes("PARTIALLY OVERLAP with Card_B and Card_C"));
	assert.equal(g4b3.includes("<= 60 LOC"), false);

	// G4b slot rotation picks a different repel card on slot 1
	const g4bSlot1 = buildDiagnosticTriangulationDirective([e1, e2, e3], 1);
	assert.ok(g4bSlot1.includes("src/reader.rs"));
	assert.notEqual(g4b3, g4bSlot1);

	// G4b gracefully handles single-cell archive
	const g4b1 = buildDiagnosticTriangulationDirective([e1], 0);
	assert.ok(g4b1.includes("Card_A (DIVERGE FROM)"));
	assert.equal(g4b1.includes("Card_B"), false);
});

test("G5 scout_hypotheses parses mutually-exclusive hypotheses with clean fallback", () => {
	const prompt = buildScoutHypothesesPrompt("Fix header parsing", 4, ["No breaking changes"]);
	assert.ok(prompt.includes("MUTUALLY EXCLUSIVE"));
	assert.ok(prompt.includes("HYPOTHESIS 4"));

	const fallback: SeedSpec[] = [
		{ name: "minimal", label: "Minimal", directive: "Minimal fix" },
		{ name: "structural", label: "Structural", directive: "Structural fix" },
	];
	const sampleOut = [
		"HYPOTHESIS 1 [strict_header_parser]: Update parser::header to take strict: bool and skip trailing binary bytes in lenient mode.",
		"HYPOTHESIS 2 [reader_prescan]: Sanitize the raw header slice inside reader.rs before passing it to nom header combinator.",
		"HYPOTHESIS 3 [nom_comment_token]: Extend the header nom combinator to consume non-UTF8 comment tokens on line 1.",
	].join("\n");

	const parsed = parseScoutHypotheses(sampleOut, 4, fallback);
	assert.equal(parsed.length, 4);
	assert.equal(parsed[0].name, "strict_header_parser");
	assert.equal(parsed[1].name, "reader_prescan");
	assert.equal(parsed[2].name, "nom_comment_token");
	assert.equal(parsed[3].name, "structural"); // filled cleanly from fallback
});

test("G6 adversarial_tests builds counterexample prompt and worker challenge directive", () => {
	const e1 = makeElite("e1", "semantic=cell_1", "src/reference.rs", "Uses local alias map");
	const prompt = buildAdversarialCounterexamplePrompt("Fix unused import bug", [e1], []);
	assert.ok(prompt.includes("adversarial test designer"));
	assert.ok(prompt.includes("COUNTEREXAMPLE 1:"));
	assert.ok(prompt.includes("Passing_Solution_1"));

	const dir = buildAdversarialWorkerDirective("COUNTEREXAMPLE 1: import foo as _bar must not mark bar as used.");
	assert.ok(dir.includes("ADVERSARIAL COUNTEREXAMPLE CHALLENGE"));
	assert.ok(dir.includes("FIRST add concrete unit test(s)"));
});

test("G5+G4a hypotheses_anti_collision strips human hints, keeps 1 unseeded worker, and reserves extra hypotheses", () => {
	const prompt = buildScoutHypothesesPrompt("Fix parser", 5, []);
	assert.equal(prompt.includes("parser vs caller"), false);
	assert.equal(prompt.includes("strict vs lenient"), false);

	const fallback: SeedSpec[] = [
		{ name: "minimal", label: "Minimal", directive: "Minimal fix" },
		{ name: "structural", label: "Structural", directive: "Structural fix" },
	];
	const sampleOut = [
		"HYPOTHESIS 1 [h1]: First approach in module A.",
		"HYPOTHESIS 2 [h2]: Second approach in module B.",
		"HYPOTHESIS 3 [h3]: Third approach in module C.",
		"HYPOTHESIS 4 [h4]: Reserve approach D.",
		"HYPOTHESIS 5 [h5]: Reserve approach E.",
	].join("\n");

	const parsed = parseScoutHypotheses(sampleOut, 5, fallback);
	const { gen0Seeds, reserveHypotheses } = buildHybridGen0Seeds(parsed, 4, fallback);
	assert.equal(gen0Seeds.length, 4);
	assert.equal(gen0Seeds[0].name, "h1");
	assert.equal(gen0Seeds[1].name, "h2");
	assert.equal(gen0Seeds[2].name, "h3");
	assert.equal(gen0Seeds[3].name, UNSEEDED_WILDCARD_SEED.name);
	assert.equal(reserveHypotheses.length, 2);
	assert.equal(reserveHypotheses[0].name, "h4");
	assert.equal(reserveHypotheses[1].name, "h5");

	const e1 = makeElite("e1", "semantic=cell_1", "src/a.rs", "Approach 1");
	const withReserve = buildAntiCollisionDirective([e1], 4, reserveHypotheses[0]);
	assert.ok(withReserve.includes("Existing_Cell_A"));
	assert.ok(withReserve.includes("[h4] Reserve approach D."));
	assert.equal(withReserve.includes("<= 60 LOC"), false);
});
