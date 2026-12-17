/**
 * Standard task presets (`bugfix`, `feature`, `refactor`, `perf`) for `@inkling/pi-fork-swarm`.
 *
 * Each preset bundles domain-tailored seed directives, non-fitness MAP-Elites axes,
 * fitness weights, operator guidance, and judge rubric criteria so users do not have
 * to hand-author boilerplate prompts for recurring engineering workflows.
 */

import type { TaskPresetName } from "../types.ts";
import type { TaskPreset } from "./types.ts";

export const TASK_PRESETS: Record<TaskPresetName, TaskPreset> = {
	bugfix: {
		name: "bugfix",
		label: "Bug Fix",
		description: "Surgical root-cause bug fixing prioritizing test verification, low blast radius, and edge-case safety.",
		seedDirectives: [
			{
				name: "minimal",
				label: "Minimal",
				directive:
					"Implement the smallest, cleanest, most surgical fix possible with minimal blast radius and zero unnecessary refactoring.",
			},
			{
				name: "edge_hardened",
				label: "Edge-Hardened",
				directive:
					"Implement a defensive, edge-case-hardened fix explicitly handling boundary conditions, empty/invalid inputs, and error paths.",
			},
			{
				name: "structural",
				label: "Root-Cause",
				directive:
					"Fix the underlying architectural or invariant bug directly rather than patching symptoms; extract a focused helper if it clarifies invariants.",
			},
			{
				name: "idiomatic",
				label: "Idiomatic",
				directive:
					"Implement the most idiomatic fix matching the repository's existing patterns, types, naming conventions, and error handling.",
			},
			{
				name: "test_first",
				label: "Test-Backed",
				directive:
					"Add a focused regression test reproducing the failure alongside the cleanest fix that passes cleanly.",
			},
			{
				name: "alternative",
				label: "Alternative",
				directive:
					"Explore a genuinely distinct control-flow or data-flow fix rather than the first obvious patch.",
			},
		],
		judgeRubric: [
			"Correctness and test verification (passes all existing and regression checks).",
			"Addresses root cause cleanly without fragile symptom patches.",
			"Minimal blast radius and adherence to repository invariants & style.",
			"Edge-case safety (boundary inputs, error propagation, concurrency/lifetimes).",
		],
		defaultAxesSmall: [
			{ id: "churn", label: "Patch Size", kind: "churn", thresholds: [15], binLabels: ["tiny", "broad"] },
			{ id: "scope", label: "File Scope", kind: "scope", singleFileMax: 1, binLabels: ["single_file", "multi_file"] },
		],
		defaultAxesLarge: [
			{
				id: "churn",
				label: "Patch Size",
				kind: "churn",
				thresholds: [12, 45],
				binLabels: ["tiny", "medium", "large"],
			},
			{ id: "scope", label: "File Scope", kind: "scope", singleFileMax: 1, binLabels: ["single_file", "multi_file"] },
		],
		fitnessWeights: {
			churnPenaltyPerLoc: 0.25,
			maxChurnPenaltyLoc: 200,
			benchWeight: 0,
		},
		defaultOperatorNotes: {
			depthExploit:
				"Follow the winning refinement gradient along this lineage to eliminate remaining failures or tighten edge-case handling without inflating diff size.",
			crossover:
				"Combine the cleanest root-cause mechanism from Parent S with the strongest edge-case guards or simplifications from the inspirations.",
			metaPrompt:
				"Re-examine the bug's root cause from a different layer (caller vs callee, data representation, or state-machine invariant).",
		},
	},

	feature: {
		name: "feature",
		label: "Feature",
		description: "New capability implementation balancing API ergonomics, modularity, and test coverage.",
		seedDirectives: [
			{
				name: "minimal_api",
				label: "Lean API",
				directive:
					"Implement the cleanest minimal API surface satisfying every requirement with straightforward data flow and low complexity.",
			},
			{
				name: "modular",
				label: "Modular",
				directive:
					"Decompose the feature into clean, reusable, well-typed modules/helpers with clear separation of concerns.",
			},
			{
				name: "type_safe",
				label: "Type-Safe",
				directive:
					"Make invalid states unrepresentable via strong types/enums/schemas and explicit error handling across every boundary.",
			},
			{
				name: "test_backed",
				label: "Test-Backed",
				directive:
					"Implement the feature together with comprehensive unit/integration tests covering happy paths and failure modes.",
			},
			{
				name: "extensible",
				label: "Extensible",
				directive:
					"Design around clean extension points and config hooks so future variants fit naturally without rewriting core logic.",
			},
			{
				name: "idiomatic",
				label: "Idiomatic",
				directive:
					"Mirror the repository's existing feature patterns, naming, CLI/API conventions, and documentation style.",
			},
		],
		judgeRubric: [
			"Spec completeness and verified test pass.",
			"API ergonomics, clarity, and idiomatic fit with the codebase.",
			"Modularity, type safety, and maintainability.",
			"Test coverage and edge-case handling.",
		],
		defaultAxesSmall: [
			{
				id: "complexity",
				label: "Branch Complexity Delta",
				kind: "complexity_delta",
				threshold: 3,
				binLabels: ["low_branch", "high_branch"],
			},
			{ id: "scope", label: "File Scope", kind: "scope", singleFileMax: 2, binLabels: ["focused", "multi_module"] },
		],
		defaultAxesLarge: [
			{
				id: "churn",
				label: "Implementation Size",
				kind: "churn",
				thresholds: [40, 140],
				binLabels: ["compact", "moderate", "comprehensive"],
			},
			{
				id: "complexity",
				label: "Branch Complexity Delta",
				kind: "complexity_delta",
				threshold: 3,
				binLabels: ["low_branch", "high_branch"],
			},
		],
		fitnessWeights: {
			churnPenaltyPerLoc: 0.05,
			maxChurnPenaltyLoc: 400,
			benchWeight: 0,
		},
		defaultOperatorNotes: {
			depthExploit:
				"Build along this lineage to complete missing requirements, resolve test/type failures, and polish API ergonomics.",
			crossover:
				"Synthesize the cleanest public interface from Parent S with the strongest modular structure or edge-case tests from the inspirations.",
			metaPrompt:
				"Propose an alternative architecture for the feature (different abstraction boundary, state ownership, or data model).",
		},
	},

	refactor: {
		name: "refactor",
		label: "Refactor",
		description: "Behavior-preserving structural improvement focused on clarity, decoupling, and reduced complexity.",
		seedDirectives: [
			{
				name: "incremental",
				label: "Incremental",
				directive:
					"Apply clean, low-risk incremental extractions that preserve every existing interface while eliminating duplication.",
			},
			{
				name: "decoupled",
				label: "Decoupled",
				directive:
					"Separate responsibilities along clean module/data boundaries so core logic is pure and trivially unit-testable.",
			},
			{
				name: "simplify",
				label: "Simplify Flow",
				directive:
					"Flatten nested conditionals, remove dead code/indirection, and tighten control flow without changing observable behavior.",
			},
			{
				name: "type_driven",
				label: "Type-Driven",
				directive:
					"Consolidate scattered flags or untyped maps into explicit domain types that simplify callers and eliminate defensive checks.",
			},
		],
		judgeRubric: [
			"Zero behavioral regressions (all tests pass unchanged).",
			"Genuine reduction in coupling, duplication, or cognitive load.",
			"Clean, readable diff with clear naming and invariants.",
			"Preservation of public contracts and compatibility.",
		],
		defaultAxesSmall: [
			{ id: "churn", label: "Refactor Breadth", kind: "churn", thresholds: [30], binLabels: ["surgical", "broad"] },
			{
				id: "complexity",
				label: "Complexity Delta",
				kind: "complexity_delta",
				threshold: 0,
				binLabels: ["simpler", "restructured"],
			},
		],
		defaultAxesLarge: [
			{
				id: "churn",
				label: "Refactor Breadth",
				kind: "churn",
				thresholds: [25, 90],
				binLabels: ["surgical", "moderate", "broad"],
			},
			{ id: "scope", label: "File Scope", kind: "scope", singleFileMax: 1, binLabels: ["single_file", "multi_file"] },
		],
		fitnessWeights: {
			churnPenaltyPerLoc: 0.08,
			maxChurnPenaltyLoc: 300,
			benchWeight: 0,
		},
		defaultOperatorNotes: {
			depthExploit:
				"Continue simplifying along this lineage while keeping every existing test strictly green and eliminating leftover boilerplate.",
			crossover:
				"Combine the cleanest abstraction boundaries from Parent S with the sharpest control-flow simplifications from the inspirations.",
			metaPrompt:
				"Reconsider the decomposition axis — split along data lifecycle, ownership, or I/O vs pure logic instead of the current grouping.",
		},
	},

	perf: {
		name: "perf",
		label: "Performance",
		description: "Algorithmic and systems optimization driven by correctness tests plus benchmark metrics.",
		seedDirectives: [
			{
				name: "alloc_free",
				label: "Zero-Alloc",
				directive:
					"Eliminate unnecessary heap allocations, clones, temporary collections, and string copies on the hot path.",
			},
			{
				name: "algorithmic",
				label: "Algorithmic",
				directive:
					"Replace O(n^2) scans, repeated lookups, or redundant recomputation with a better algorithm or index structure.",
			},
			{
				name: "cache_locality",
				label: "Cache/Layout",
				directive:
					"Optimize data layout, batching, or memoization/caching for locality and amortized lookup cost.",
			},
			{
				name: "fast_path",
				label: "Fast-Path",
				directive:
					"Introduce a minimal specialized fast path for the common case while preserving exact fallback semantics for rare cases.",
			},
			{
				name: "parallel_io",
				label: "Concurrency/IO",
				directive:
					"Reduce lock contention, redundant I/O, or serialization overhead while guaranteeing determinism and safety.",
			},
		],
		judgeRubric: [
			"Exact semantic equivalence (all tests pass with zero correctness regressions).",
			"Measured benchmark improvement and asymptotic/constant-factor efficiency.",
			"Memory footprint and worst-case behavior safety.",
			"Maintainability and readability of the optimization.",
		],
		defaultAxesSmall: [
			{ id: "churn", label: "Optimization Scope", kind: "churn", thresholds: [25], binLabels: ["local", "structural"] },
			{
				id: "complexity",
				label: "Control-Flow Delta",
				kind: "complexity_delta",
				threshold: 2,
				binLabels: ["lean", "specialized"],
			},
		],
		defaultAxesLarge: [
			{
				id: "churn",
				label: "Optimization Scope",
				kind: "churn",
				thresholds: [20, 70],
				binLabels: ["local", "medium", "structural"],
			},
			{
				id: "complexity",
				label: "Control-Flow Delta",
				kind: "complexity_delta",
				threshold: 2,
				binLabels: ["lean", "specialized"],
			},
		],
		fitnessWeights: {
			churnPenaltyPerLoc: 0.05,
			maxChurnPenaltyLoc: 300,
			benchWeight: 10,
		},
		defaultOperatorNotes: {
			depthExploit:
				"Push the winning optimization mechanism further (remove remaining bottlenecks or allocations) while preserving exact test correctness.",
			crossover:
				"Combine complementary speedups from Parent S and the inspirations (e.g., algorithmic improvement + allocation elimination) without breaking invariants.",
			metaPrompt:
				"Switch optimization class completely (e.g., from micro-optimizing a loop to changing the underlying data structure, caching boundary, or algorithm).",
		},
	},
};

export const VALID_PRESET_NAMES = Object.keys(TASK_PRESETS) as TaskPresetName[];

export function getTaskPreset(name: TaskPresetName): TaskPreset {
	return TASK_PRESETS[name];
}
