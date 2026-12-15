/**
 * Core types for `@inkling/pi-fork-swarm`.
 * Strictly decoupled from any specific inference engine or model provider.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type TrunkMode = "auto" | "scout" | "live";

export type SwarmOperator = "seed" | "mutate" | "polish" | "recombine";

export type ChurnTier = "tiny" | "medium" | "large";
export type ScopeTier = "single_file" | "multi_file";

export interface NicheKey {
	churn: ChurnTier;
	scope: ScopeTier;
}

export interface SeedSpec {
	name: string;
	label: string;
	directive: string;
}

export interface SwarmConfig {
	/** Task or problem statement to solve. */
	task: string;
	/** Parallel forked workers per generation (1..8). */
	branches: number;
	/** Refinement rounds after Generation 0 (0..4). */
	rounds: number;
	/** Maximum tool turns per worker branch. */
	maxWorkerTurns: number;
	/** Maximum read-only turns for the shared Scout trunk. */
	maxScoutTurns: number;
	/** Explicit shell verification command, `null` to skip tests, or `undefined` to auto-detect. */
	testCommand?: string | null;
	/** Per-test-run timeout in milliseconds. */
	testTimeoutMs: number;
	/** How to construct the shared conversation trunk before forking. */
	trunkMode: TrunkMode;
	/** Optional model override (`provider/id` or fuzzy pattern); inherits active Pi model if omitted. */
	modelOverride?: string;
	/** Optional thinking level override; inherits active Pi thinking level if omitted. */
	thinkingOverride?: ThinkingLevel;
	/** Auto-apply winning patch into the user's working tree without prompting. */
	autoApply: boolean;
}

export interface TokenUsageSummary {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
}

export interface TestGateResult {
	executed: boolean;
	command: string | null;
	passed: boolean;
	exitCode: number | null;
	durationMs: number;
	testsPassedCount: number;
	testsFailedCount: number;
	outputTail: string;
}

export interface CandidateElite {
	id: string;
	branchName: string;
	generation: number;
	operator: SwarmOperator;
	parents: string[];
	diff: string;
	fingerprint: string;
	filesTouched: string[];
	churnLoc: number;
	gate: TestGateResult;
	fitness: number;
	niche: NicheKey;
	summary: string;
	usage: TokenUsageSummary;
	wallMs: number;
}

export interface WorkerOutcome {
	id: string;
	branchName: string;
	generation: number;
	operator: SwarmOperator;
	status: "passed" | "compiled_or_edited" | "no_diff" | "duplicate" | "error" | "aborted";
	elite?: CandidateElite;
	error?: string;
	usage: TokenUsageSummary;
	wallMs: number;
}

export interface SwarmProgressEvent {
	phase: "trunk" | "gen" | "gate" | "judge" | "done";
	generation?: number;
	message: string;
	activeWorkers?: Array<{
		id: string;
		label: string;
		status: "pending" | "running" | "done" | "failed";
		turns: number;
		lastTool?: string;
	}>;
}

export interface SwarmResult {
	task: string;
	repoRoot: string;
	modelId: string;
	trunkSource: "live" | "scout";
	trunkTurns: number;
	testCommand: string | null;
	generationsRun: number;
	workersTotal: number;
	uniqueCandidates: number;
	duplicatesSkipped: number;
	passingCount: number;
	winner: CandidateElite | null;
	alternatives: CandidateElite[];
	selectionMethod: "none" | "sole_elite" | "judge" | "top_fitness";
	judgeReasoning: string;
	outcomes: WorkerOutcome[];
	totalUsage: TokenUsageSummary;
	cacheHitPct: number;
	wallMs: number;
	aborted: boolean;
}
