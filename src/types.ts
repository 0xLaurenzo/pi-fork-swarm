/**
 * Core types for `@inkling/pi-fork-swarm`.
 * Strictly decoupled from any specific inference engine or model provider.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type TrunkMode = "auto" | "scout" | "live";

export type TaskPresetName = "bugfix" | "feature" | "refactor" | "perf";

export type SwarmOperator =
	| "seed"
	| "depth_exploit"
	| "inspiration_crossover"
	| "meta_prompt";

export type BuiltinAxisKind = "churn" | "scope" | "complexity_delta" | "test_delta";

export type AxisSpec =
	| {
			id: string;
			label: string;
			kind: "churn";
			/** Upper bounds defining bins; e.g. [15] -> 2 bins (tiny/broad), [12, 45] -> 3 bins. */
			thresholds?: number[];
			binLabels?: string[];
	  }
	| {
			id: string;
			label: string;
			kind: "scope";
			/** Upper bound for single/narrow scope (default 1 file). */
			singleFileMax?: number;
			binLabels?: [string, string];
	  }
	| {
			id: string;
			label: string;
			kind: "complexity_delta";
			/** Net control-flow keyword delta threshold separating low vs high complexity delta (default 2). */
			threshold?: number;
			binLabels?: [string, string];
	  }
	| {
			id: string;
			label: string;
			kind: "test_delta";
			binLabels?: [string, string];
	  }
	| {
			id: string;
			label: string;
			kind: "subsystem";
			/** Named path-prefix or regex buckets; unmatched diffs fall into `otherLabel` (or last bucket). */
			buckets: Array<{
				id: string;
				label: string;
				/** Glob-like substrings or regexes matched against touched file paths. */
				patterns: string[];
			}>;
			multiBucketLabel?: string;
			otherLabel?: string;
	  }
	| {
			id: string;
			label: string;
			kind: "diff_pattern";
			/** Classify by whether added diff lines match any pattern (e.g. new struct/type vs in-place edit). */
			matchLabel: string;
			noMatchLabel: string;
			patterns: string[];
	  };

export interface NicheKey {
	/** Ordered list of `axisId=binId` pairs making up the cell key. */
	bins: Array<{ axisId: string; binId: string }>;
	/** Canonical string key (e.g. `churn=tiny|scope=single_file`). */
	key: string;
}

export interface SeedSpec {
	name: string;
	label: string;
	directive: string;
}

export interface PromptComponentOverrides {
	scout?: string;
	seed?: string;
	metaPromptGen?: string;
	metaPromptExec?: string;
	depthExploit?: string;
	inspirationCrossover?: string;
	judge?: string;
}

export type ArchiveMode =
	| "static"
	| "sliding"
	| "progressive"
	| "unstructured"
	| "semantic_classifier"
	| "worker_self_place";

export type IslandSchedulerMode = "static" | "bandit";

export type CellFillMode =
	| "none"
	| "explicit_grid"
	| "anti_collision"
	| "diagnostic_triangulation"
	| "scout_hypotheses"
	| "hypotheses_anti_collision"
	| "adversarial_tests";

export interface EvolutionConfig {
	/** Number of parallel forked workers per generation (1..8). */
	branches: number;
	/** Evolutionary refinement rounds after Generation 0 (0..8). */
	rounds: number;
	/** Number of islands (1 = single archive; 2..4 = ring topology). Auto-clamped if budget is tiny unless forced. */
	islands: number;
	/** Ring migration interval T in generations (default 2). */
	migrationInterval: number;
	/** Number of top elites copied to the next island on migration (default 1). */
	migrationCount: number;
	/** Number of recent ancestors k passed into Depth Exploitation prompts (default 3). */
	ancestorDepthK: number;
	/** Number of non-ancestor inspirations ι passed into Inspiration-Based Crossover (default 2). */
	inspirationCountIota: number;
	/** Trigger Meta-Prompting Exploration automatically when a generation stalls (default true). */
	stallMetaPrompt: boolean;
	/** Optional custom MAP-Elites axes (defaults to budget-aware 2x2 or preset axes). */
	axes?: AxisSpec[];
	/** Archive partitioning mode (default: `"static"` fixed axes). */
	archiveMode?: ArchiveMode;
	/** Target cell cap for unstructured / semantic archive modes (default: 4). */
	targetCells?: number;
	/** Multi-island worker allocation scheduler (default: `"static"` round-robin). */
	islandScheduler?: IslandSchedulerMode;
	/** Active cell-filling / generation steering strategy (default: `"none"`). */
	cellFillMode?: CellFillMode;
	/** Disqualify test-only diffs (0 prod files edited) in bugfix mode + smooth churn tie-break past 200 LOC. */
	enforceProdEditForBugfix?: boolean;
	/** Number of finalists passed to the final Judge (default: 3). */
	judgeFinalists?: number;
	/** Run a cross-testing tournament (each finalist's prod patch vs siblings' test diffs) before final judging. */
	crossTestJudge?: boolean;
	/** Run a read-only Agentic Repo-Grounded Rubric verifier in parallel with cross-testing before final judging (J23). */
	agenticRubricJudge?: boolean;
	/** Max read-only turns for the Agentic Rubric verifier (default: 5). */
	agenticRubricTurns?: number;
	/** Optional deterministic PRNG seed for reproducible rank-sampling benchmarks. */
	rngSeed?: number;
}

export interface VerificationConfig {
	/** Optional fast compile/typecheck command run before tests to separate compile vs test failures. */
	checkCommand?: string | null;
	/** Explicit shell verification command, `null` to skip tests, or `undefined` to auto-detect. */
	testCommand?: string | null;
	/** Optional benchmark command run on passing candidates (especially for `--preset perf`). */
	benchCommand?: string | null;
	/** Regex with capture group 1 extracting a numeric metric from `benchCommand` output. */
	benchMetricRegex?: string;
	/** Whether higher or lower benchmark metric is better (default: `"higher"`). */
	benchGoal?: "higher" | "lower";
	/** Per-command timeout in milliseconds. */
	timeoutMs: number;
	/** Optional warm Cargo target directory cloned via APFS CoW per worker slot to avoid `.cargo-lock` contention. */
	cargoTargetSeedDir?: string;
}

export interface RepoSwarmConfig {
	version: 1;
	preset?: TaskPresetName;
	promptPack?: string;
	promptComponents?: PromptComponentOverrides;
	commands?: {
		check?: string | null;
		test?: string | null;
		bench?: string | null;
		benchMetricRegex?: string;
		benchGoal?: "higher" | "lower";
		timeoutMs?: number;
		cargoTargetSeedDir?: string;
	};
	constraints?: string[];
	focusPaths?: string[];
	evolution?: Partial<EvolutionConfig>;
	trace?: {
		enabled?: boolean;
		dir?: string;
		/** Optional JSONL telemetry log path (default `.pi/swarm-telemetry.jsonl`). */
		telemetryPath?: string;
		/** Optional outcome provider for `/swarm stats --sync` (`"git_local"` or `"github"`). */
		outcomeProvider?: "git_local" | "github";
	};
}

export interface SwarmPlanFile {
	version: 1;
	id: string;
	createdAt: string;
	updatedAt: string;
	task: string;
	preset: TaskPresetName;
	promptPack: string;
	promptComponents?: PromptComponentOverrides;
	seedDirectives?: SeedSpec[];
	constraints: string[];
	focusPaths: string[];
	commands: {
		check?: string | null;
		test?: string | null;
		bench?: string | null;
		benchMetricRegex?: string;
		benchGoal?: "higher" | "lower";
	};
	evolution: EvolutionConfig;
	notes?: string;
}

export interface SwarmConfig {
	/** Task or problem statement to solve. */
	task: string;
	/** Task preset controlling default seed directives, fitness weights, axes, and judge rubric. */
	preset: TaskPresetName;
	/** Named prompt pack ID from the prompt registry (for isolated A/B benchmarking). */
	promptPack: string;
	/** Optional per-component ID overrides (`{ depthExploit: "depth_exploit.minimal" }`). */
	promptComponents?: PromptComponentOverrides;
	/** Optional custom seed directives (e.g. from an interactive plan). */
	seedDirectives?: SeedSpec[];
	/** Hard constraints injected once into the shared trunk. */
	constraints: string[];
	/** Optional repo path hints injected once into the shared trunk for Scout focus. */
	focusPaths: string[];
	/** Parallel forked workers per generation (1..8). */
	branches: number;
	/** Refinement rounds after Generation 0 (0..8). */
	rounds: number;
	/** Evolutionary settings (islands, migration, k, iota, axes, rngSeed). */
	evolution: EvolutionConfig;
	/** Maximum tool turns per worker branch. */
	maxWorkerTurns: number;
	/** Maximum read-only turns for the shared Scout trunk. */
	maxScoutTurns: number;
	/** Verification commands (check, test, optional bench). */
	verification: VerificationConfig;
	/** Back-compat alias for `verification.testCommand`. */
	testCommand?: string | null;
	/** Back-compat alias for `verification.timeoutMs`. */
	testTimeoutMs: number;
	/** How to construct the shared conversation trunk before forking. */
	trunkMode: TrunkMode;
	/** Optional model override (`provider/id` or fuzzy pattern) for Coordinator (Scout/Meta/Classifier) and default role; inherits active Pi model if omitted. */
	modelOverride?: string;
	/** Optional model override specifically for Implementor workers (and Variant B self-placement); defaults to `modelOverride`. */
	workerModelOverride?: string;
	/** Optional model override specifically for the Final Judge; defaults to `modelOverride`. */
	judgeModelOverride?: string;
	/** Optional thinking level override; inherits active Pi thinking level if omitted. */
	thinkingOverride?: ThinkingLevel;
	/** Auto-apply winning patch into the user's working tree without prompting. */
	autoApply: boolean;
	/** Whether to export a structured JSON run trace. */
	saveTrace: boolean;
	/** Directory (relative to repoRoot or absolute) for JSON run traces. */
	traceDir: string;
	/** Optional path to the `.pi/swarm-plans/*.json` file that produced this run. */
	planPath?: string;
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
	/** Whether `testCommand` was actually executed. */
	executed: boolean;
	command: string | null;
	checkExecuted: boolean;
	checkCommand: string | null;
	compiled: boolean;
	passed: boolean;
	aborted?: boolean;
	exitCode: number | null;
	durationMs: number;
	testsPassedCount: number;
	testsFailedCount: number;
	benchExecuted: boolean;
	benchPassed?: boolean;
	benchMetric: number | null;
	benchGoal?: "higher" | "lower";
	outputTail: string;
	failureSignature: string;
}

export interface CandidateElite {
	id: string;
	islandId: number;
	branchName: string;
	generation: number;
	operator: SwarmOperator;
	parents: string[];
	/** The conceptual strategy / directive prompt P(S) that generated this candidate. */
	strategyPrompt: string;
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

export interface WorkerTelemetry {
	toolCounts: Record<string, number>;
	bashMs: number;
	fileToolMs: number;
	preEditTurns: number;
	hitTurnLimit: boolean;
	steeredForBudget: boolean;
}

export interface PhaseWallBreakdown {
	scoutMs: number;
	hypothesesMs: number;
	genWallMs: number[];
	verifyGateMs: number;
	classifierMs: number;
	crossTestMs: number;
	agenticRubricMs: number;
	judgeMs: number;
}

export interface SwarmRunDiagnostics {
	roleModels: {
		coordinator: string;
		worker: string;
		judge: string;
	};
	phaseWallMs: PhaseWallBreakdown;
	phaseUsage: {
		scout: TokenUsageSummary;
		hypotheses: TokenUsageSummary;
		gen0: TokenUsageSummary;
		gen1Plus: TokenUsageSummary;
		classifier: TokenUsageSummary;
		metaPrompt: TokenUsageSummary;
		agenticRubric: TokenUsageSummary;
		judge: TokenUsageSummary;
	};
	occupiedCellsByGen: number[];
	stragglerRatioByGen: number[];
	rubricHitTurnLimit: boolean;
	crossTestStats?: {
		uniqueSuites: number;
		pairsExecuted: number;
		compatibleRuns: number;
		siblingFailures: number;
		incompatibleRuns: number;
	};
	finalistIds?: string[];
	blindMap?: Record<string, string>;
}

export interface WorkerOutcome {
	id: string;
	islandId: number;
	branchName: string;
	generation: number;
	operator: SwarmOperator;
	status:
		| "passed"
		| "compiled"
		| "compile_failed"
		| "edited"
		| "no_diff"
		| "duplicate"
		| "error"
		| "aborted";
	elite?: CandidateElite;
	duplicateOf?: string;
	error?: string;
	usage: TokenUsageSummary;
	wallMs: number;
	telemetry?: WorkerTelemetry;
}

export interface GenerationSummary {
	generation: number;
	operatorsUsed: Record<string, number>;
	bestFitnessBefore: number;
	bestFitnessAfter: number;
	stalled: boolean;
	migrationsExecuted: number;
	passingCount: number;
	uniqueCandidates: number;
}

export interface SwarmProgressEvent {
	phase: "trunk" | "meta" | "gen" | "migrate" | "gate" | "judge" | "done";
	generation?: number;
	message: string;
	activeWorkers?: Array<{
		id: string;
		label: string;
		operator: SwarmOperator;
		islandId: number;
		status: "pending" | "running" | "done" | "failed";
		turns: number;
		lastTool?: string;
	}>;
}

export interface SwarmResult {
	/** Stable short run identifier (e.g. `swm_20261228_a9f3c1`) correlating telemetry, apply, and VCS outcomes. */
	runId?: string;
	task: string;
	repoRoot: string;
	baselineHeadCommit: string;
	baselineFingerprint: string;
	modelId: string;
	preset: TaskPresetName;
	promptPack: string;
	promptComponentIds: Record<string, string>;
	trunkSource: "live" | "scout";
	trunkTurns: number;
	testCommand: string | null;
	checkCommand: string | null;
	benchCommand: string | null;
	islandsUsed: number;
	axesUsed: AxisSpec[];
	generationsRun: number;
	generationSummaries: GenerationSummary[];
	workersTotal: number;
	uniqueCandidates: number;
	duplicatesSkipped: number;
	passingCount: number;
	winner: CandidateElite | null;
	/** Whether `winner` passed every configured mandatory gate and is eligible for `--apply`. */
	winnerEligibleForAutoApply: boolean;
	alternatives: CandidateElite[];
	/** Complete list of all inserted individuals across islands (prevents dangling lineage parents). */
	allIndividuals: CandidateElite[];
	selectionMethod: "none" | "sole_elite" | "judge" | "top_fitness";
	judgeReasoning: string;
	judgeError?: string;
	outcomes: WorkerOutcome[];
	totalUsage: TokenUsageSummary;
	cacheHitPct: number;
	wallMs: number;
	aborted: boolean;
	tracePath?: string;
	traceError?: string;
	telemetryPath?: string;
	diagnostics?: SwarmRunDiagnostics;
}
