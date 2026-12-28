/**
 * Isolated prompt component & preset interfaces for `@inkling/pi-fork-swarm`.
 *
 * Every prompt stage is represented as an independently addressable, versioned
 * component so individual prompts can be inspected during `/swarm plan` and
 * A/B-benchmarked one variable at a time without touching orchestrator logic.
 */

import type { AxisSpec, CandidateElite, SeedSpec, TaskPresetName } from "../types.ts";

export type PromptRole =
	| "scout"
	| "seed"
	| "metaPromptGen"
	| "metaPromptExec"
	| "depthExploit"
	| "inspirationCrossover"
	| "judge";

export interface ScoutPromptContext {
	task: string;
	preset: TaskPreset;
	testCommand: string | null;
	checkCommand: string | null;
	benchCommand: string | null;
	constraints: readonly string[];
	focusPaths: readonly string[];
}

export interface SeedPromptContext {
	task: string;
	preset: TaskPreset;
	seed: SeedSpec;
	testCommand: string | null;
	checkCommand: string | null;
	constraints: readonly string[];
}

export interface MetaPromptGenContext {
	task: string;
	preset: TaskPreset;
	generation: number;
	parentPrompt: string;
	parentSummary: string;
	stalledFailureSignature?: string;
	existingStrategies: readonly string[];
	constraints: readonly string[];
}

export interface MetaPromptExecContext {
	task: string;
	preset: TaskPreset;
	generation: number;
	mutatedPrompt: string;
	testCommand: string | null;
	checkCommand: string | null;
	constraints: readonly string[];
}

export interface DepthExploitPromptContext {
	task: string;
	preset: TaskPreset;
	generation: number;
	parent: CandidateElite;
	/** Ordered oldest -> newest recent ancestors of `parent` (strictly same lineage). */
	ancestors: readonly CandidateElite[];
	goal?: string;
	testCommand: string | null;
	checkCommand: string | null;
	constraints: readonly string[];
}

export interface InspirationCrossoverPromptContext {
	task: string;
	preset: TaskPreset;
	generation: number;
	parent: CandidateElite;
	/** Non-ancestor solutions sampled by rank from the archive. */
	inspirations: readonly CandidateElite[];
	goal?: string;
	testCommand: string | null;
	checkCommand: string | null;
	constraints: readonly string[];
}

export interface JudgePromptContext {
	task: string;
	preset: TaskPreset;
	candidates: readonly CandidateElite[];
	constraints: readonly string[];
	/** Optional anonymous labels (e.g. `["Candidate_A", "Candidate_B"]`) for blind, de-anchored judging. */
	blindLabels?: readonly string[];
	/** Optional formatted cross-testing tournament summary (execution evidence across sibling test suites). */
	crossTestSummary?: string;
	/** Optional repo-grounded verification rubric synthesized by the Agentic Rubric verifier (J3/J23). */
	rubricContext?: string;
}

export interface PromptComponent<TCtx> {
	/** Unique versioned identifier, e.g. `depth_exploit.codeevolve.v1`. */
	id: string;
	role: PromptRole;
	description: string;
	render(ctx: TCtx): string;
}

export interface ResolvedPromptPack {
	id: string;
	description: string;
	scout: PromptComponent<ScoutPromptContext>;
	seed: PromptComponent<SeedPromptContext>;
	metaPromptGen: PromptComponent<MetaPromptGenContext>;
	metaPromptExec: PromptComponent<MetaPromptExecContext>;
	depthExploit: PromptComponent<DepthExploitPromptContext>;
	inspirationCrossover: PromptComponent<InspirationCrossoverPromptContext>;
	judge: PromptComponent<JudgePromptContext>;
}

export interface FitnessWeights {
	/** Penalty per changed LOC (higher for bugfix, lower for feature/refactor). */
	churnPenaltyPerLoc: number;
	/** Max LOC counted toward churn penalty. */
	maxChurnPenaltyLoc: number;
	/** Bonus multiplier for benchmark metric improvement when `benchCommand` runs. */
	benchWeight: number;
}

export interface TaskPreset {
	name: TaskPresetName;
	label: string;
	description: string;
	seedDirectives: readonly SeedSpec[];
	judgeRubric: readonly string[];
	defaultAxesSmall: readonly AxisSpec[];
	defaultAxesLarge: readonly AxisSpec[];
	fitnessWeights: FitnessWeights;
	defaultOperatorNotes: {
		depthExploit: string;
		crossover: string;
		metaPrompt: string;
	};
}
