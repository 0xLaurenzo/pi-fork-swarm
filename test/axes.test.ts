import assert from "node:assert/strict";
import test from "node:test";
import {
	classifyNicheWithAxes,
	countGridCells,
	estimateComplexityDelta,
	validateEvolutionBudget,
} from "../src/axes.ts";
import type { AxisSpec } from "../src/types.ts";

test("estimateComplexityDelta measures net control-flow delta", () => {
	const addedBranches = `--- a/a.ts\n+++ b/a.ts\n+if (a && b) {\n+  for (const x of xs) {}\n+}\n`;
	const simplified = `--- a/a.ts\n+++ b/a.ts\n-if (a) {\n-  if (b) { return 1; }\n-}\n+return a && b ? 1 : 0;\n`;
	assert.equal(estimateComplexityDelta(addedBranches), 3);
	assert.equal(estimateComplexityDelta(simplified), -1);
});

test("classifyNicheWithAxes supports custom subsystem and diff_pattern axes", () => {
	const axes: AxisSpec[] = [
		{
			id: "subsystem",
			label: "Subsystem",
			kind: "subsystem",
			buckets: [
				{ id: "parser", label: "Parser", patterns: ["src/parser"] },
				{ id: "codegen", label: "Codegen", patterns: ["src/codegen"] },
			],
			multiBucketLabel: "both",
			otherLabel: "other",
		},
		{
			id: "data_struct",
			label: "New Data Struct",
			kind: "diff_pattern",
			matchLabel: "new_type",
			noMatchLabel: "in_place",
			patterns: ["/\\b(struct|enum|interface|class)\\b/"],
		},
	];

	assert.equal(countGridCells(axes), 8);

	const n1 = classifyNicheWithAxes(
		{
			diff: "--- a/src/parser/expr.rs\n+++ b/src/parser/expr.rs\n+struct FastToken { id: u32 }\n",
			filesTouched: ["src/parser/expr.rs"],
			churnLoc: 12,
		},
		axes,
	);
	assert.equal(n1.key, "subsystem=parser|data_struct=new_type");

	const n2 = classifyNicheWithAxes(
		{
			diff: "--- a/src/parser/a.rs\n+++ b/src/parser/a.rs\n+x += 1;\n--- a/src/codegen/b.rs\n+++ b/src/codegen/b.rs\n+y += 1;\n",
			filesTouched: ["src/parser/a.rs", "src/codegen/b.rs"],
			churnLoc: 4,
		},
		axes,
	);
	assert.equal(n2.key, "subsystem=both|data_struct=in_place");
});

test("validateEvolutionBudget flags over-partitioning, island starvation, and fitness-axis leakage", () => {
	const grid2x2: AxisSpec[] = [
		{ id: "churn", label: "Patch Size", kind: "churn", thresholds: [15], binLabels: ["tiny", "broad"] },
		{ id: "scope", label: "Scope", kind: "scope", singleFileMax: 1, binLabels: ["single", "multi"] },
	];

	// 12 evals, 1 island x 4 cells = 3 evals/cell -> OK!
	const good = validateEvolutionBudget({ branches: 4, rounds: 2, islands: 1, axes: grid2x2 });
	assert.equal(good.ok, true);
	assert.equal(good.evalsPerCell, 3);

	// 12 evals, 4 islands x 4 cells = 16 cells -> 0.75 evals/cell -> warns over-partitioning + island starvation!
	const badBudget = validateEvolutionBudget({ branches: 4, rounds: 2, islands: 4, axes: grid2x2 });
	assert.equal(badBudget.ok, false);
	assert.ok(badBudget.warnings.some((w) => /Over-partitioned/.test(w)));
	assert.ok(badBudget.warnings.some((w) => /Island starvation/.test(w)));

	// Fitness-as-axis leak check
	const leakAxes: AxisSpec[] = [
		{ id: "query_latency_ms", label: "Query Latency", kind: "churn", thresholds: [15] },
	];
	const badAxis = validateEvolutionBudget({ branches: 4, rounds: 2, islands: 1, axes: leakAxes });
	assert.equal(badAxis.ok, false);
	assert.ok(badAxis.warnings.some((w) => /fitness metric/.test(w)));
});
