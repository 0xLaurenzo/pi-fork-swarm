/**
 * CodeEvolve shared-trunk session-fork swarm orchestrator.
 *
 * Execution-contract guarantees:
 *   1. Deterministic generation commitment: workers evaluate in parallel via `Promise.allSettled`,
 *      then outcomes are committed to `IslandPopulation` in deterministic slot order.
 *   2. Safe sibling cleanup: no worker rejection escapes `Promise.allSettled` to tear down
 *      worktrees underneath still-running siblings.
 *   3. Terminal cancellation: aborting during Scout, Workers, Verification, or Judge sets
 *      `result.aborted = true`, suppresses winner selection (`winner = null`), and forbids auto-apply.
 *   4. Per-island stall tracking (including passing-but-flat plateaus) allocating Meta-Prompting
 *      to stalled islands, and exact ring migration at `gen % migrationInterval === 0`.
 *   5. Explicit auto-apply eligibility (`winnerEligibleForAutoApply`) requiring every configured
 *      mandatory gate (`check`, `test`, `bench`) to pass.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { type FileEntry, getAgentDir, type ReadonlySessionManager } from "@earendil-works/pi-coding-agent";
import {
	computeFitness,
	createSeededRng,
	diffFingerprint,
	isEligibleForAutoApply,
	IslandPopulation,
	selectSeedSpecs,
} from "./archive.ts";
import { classifyNicheWithAxes, selectDefaultAxes } from "./axes.ts";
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
} from "./cell-fill.ts";
import {
	countDiffChangedLines,
	type CrossTestTournamentResult,
	formatCrossTestTournamentSummary,
	rankFinalistsByCrossTest,
	runCrossTestTournament,
	splitDiffProdAndTest,
} from "./cross-test.ts";
import {
	allocateBanditIslands,
	buildNeutralClassifierPrompt,
	buildProgressiveInitialAxes,
	buildWorkerSelfPlacePrompt,
	classifyUnstructuredNiche,
	computeSlidingAxesFromGen0,
	hasProductionFileEdit,
	parseCellPlacement,
} from "./dynamic-archive.ts";
import { capAuxThinking, computeCacheHitPct, detectIslandStall, parseJudgeChoice } from "./helpers.ts";
import {
	buildAgenticRubricPrompt,
	getPromptComponentIdMap,
	getTaskPreset,
	resolvePromptPack,
} from "./prompts/index.ts";

export { capAuxThinking, computeCacheHitPct, detectIslandStall, parseJudgeChoice };
import {
	addUsage,
	type ChildSteerHandle,
	createSwarmModelRuntime,
	emptyUsage,
	hasSubstantialLiveContext,
	resolveSwarmModel,
	runForkedPiSession,
	snapshotBranchEntries,
	type TrunkSnapshot,
} from "./session-fork.ts";
import { detectTestCommand, runVerificationGate } from "./test-gate.ts";
import {
	appendTelemetryEvent,
	buildRunTelemetryEvent,
	generateRunId,
} from "./telemetry.ts";
import { writeSwarmRunTrace } from "./trace.ts";
import type {
	CandidateElite,
	GenerationSummary,
	PhaseWallBreakdown,
	SwarmConfig,
	SwarmOperator,
	SwarmProgressEvent,
	SwarmResult,
	SwarmRunDiagnostics,
	TokenUsageSummary,
	WorkerOutcome,
	WorkerTelemetry,
} from "./types.ts";
import { type ManagedWorktree, WorktreePool } from "./worktree.ts";

export interface RunSwarmOptions {
	cwd: string;
	config: SwarmConfig;
	activeModel?: Model<any>;
	activeThinking?: ThinkingLevel;
	projectTrusted?: boolean;
	liveSessionManager?: ReadonlySessionManager;
	signal?: AbortSignal;
	onProgress?: (event: SwarmProgressEvent) => void;
}

interface WorkerJob {
	slot: number;
	islandId: number;
	id: string;
	branchName: string;
	label: string;
	generation: number;
	operator: SwarmOperator;
	parents: string[];
	strategyPrompt: string;
	baseDiff?: string;
	prompt: string;
}

interface EvaluatedJobResult {
	job: WorkerJob;
	outcome: WorkerOutcome;
	candidate?: CandidateElite;
	workerFileEntries?: FileEntry[];
	aborted: boolean;
}

function parseMutatedStrategy(responseText: string, fallback: string): string {
	const trimmed = responseText.trim();
	if (!trimmed) return fallback;
	const m = trimmed.match(/STRATEGY\s*:\s*([\s\S]+)/i);
	const body = (m ? m[1] : trimmed).trim();
	return body.slice(0, 1200) || fallback;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runForkSwarm(options: RunSwarmOptions): Promise<SwarmResult> {
	const {
		cwd,
		config,
		activeModel,
		activeThinking,
		projectTrusted = false,
		liveSessionManager,
		signal,
		onProgress,
	} = options;
	const startedAt = Date.now();

	const preset = getTaskPreset(config.preset);
	const promptPack = resolvePromptPack(config.promptPack, config.promptComponents);
	const promptComponentIds = getPromptComponentIdMap(promptPack);

	// Preflight model availability BEFORE creating temporary worktrees.
	const modelRuntime = await createSwarmModelRuntime(getAgentDir(), signal);
	const model = await resolveSwarmModel(modelRuntime, activeModel, config.modelOverride);
	const workerModel = config.workerModelOverride
		? await resolveSwarmModel(modelRuntime, model, config.workerModelOverride)
		: model;
	const judgeModel = config.judgeModelOverride
		? await resolveSwarmModel(modelRuntime, model, config.judgeModelOverride)
		: model;
	const coordModelId = `${model.provider}/${model.id}`;
	const workerModelId = `${workerModel.provider}/${workerModel.id}`;
	const judgeModelId = `${judgeModel.provider}/${judgeModel.id}`;
	const modelId =
		workerModelId === coordModelId && judgeModelId === coordModelId
			? coordModelId
			: `${coordModelId} (workers=${workerModelId}${judgeModelId !== coordModelId ? `, judge=${judgeModelId}` : ""})`;
	const thinkingLevel = config.thinkingOverride ?? activeThinking;

	const pool = await WorktreePool.create(cwd);
	const repoRoot = pool.repoRoot;

	const testCommand =
		config.verification.testCommand === undefined
			? projectTrusted
				? detectTestCommand(repoRoot)
				: null
			: config.verification.testCommand;
	const checkCommand = config.verification.checkCommand ?? null;
	const benchCommand = config.verification.benchCommand ?? null;
	const effectiveVerification = {
		...config.verification,
		checkCommand,
		testCommand,
		benchCommand,
	};

	const totalEvals = config.branches * (config.rounds + 1);
	const islandsUsed = Math.max(1, Math.min(config.evolution.islands, config.branches));
	const baseAxesUsed =
		config.evolution.axes && config.evolution.axes.length > 0
			? config.evolution.axes
			: selectDefaultAxes(preset, totalEvals, islandsUsed);

	const archiveMode = config.evolution.archiveMode ?? "static";
	const targetCells = config.evolution.targetCells ?? 4;
	const islandScheduler = config.evolution.islandScheduler ?? "static";
	const cellFillMode = config.evolution.cellFillMode ?? "none";
	const enforceProdEdit = Boolean(config.evolution.enforceProdEditForBugfix) && preset.name === "bugfix";
	const judgeFinalistsCount = config.evolution.judgeFinalists ?? 3;
	let activeAxes = archiveMode === "progressive" ? buildProgressiveInitialAxes(baseAxesUsed) : baseAxesUsed;

	const islandRewards = Array.from({ length: islandsUsed }, () => 0);
	const islandPulls = Array.from({ length: islandsUsed }, () => 0);
	let totalBanditPulls = 0;

	const rng =
		config.evolution.rngSeed !== undefined ? createSeededRng(config.evolution.rngSeed) : Math.random;

	const runId = generateRunId();
	const population = new IslandPopulation(islandsUsed);
	const outcomes: WorkerOutcome[] = [];
	const generationSummaries: GenerationSummary[] = [];
	let totalUsage = emptyUsage();
	let generationsRun = 0;
	let aborted = Boolean(signal?.aborted);

	// Diagnostics Logging v3 (Issue #12): per-phase wall time, usage, archive fill, and straggler tracking
	const phaseWallMs: PhaseWallBreakdown = {
		scoutMs: 0,
		hypothesesMs: 0,
		genWallMs: [],
		verifyGateMs: 0,
		classifierMs: 0,
		crossTestMs: 0,
		agenticRubricMs: 0,
		judgeMs: 0,
	};
	const phaseUsage: SwarmRunDiagnostics["phaseUsage"] = {
		scout: emptyUsage(),
		hypotheses: emptyUsage(),
		gen0: emptyUsage(),
		gen1Plus: emptyUsage(),
		classifier: emptyUsage(),
		metaPrompt: emptyUsage(),
		agenticRubric: emptyUsage(),
		judge: emptyUsage(),
	};
	const occupiedCellsByGen: number[] = [];
	const stragglerRatioByGen: number[] = [];
	let rubricHitTurnLimit = false;
	let crossTestStats: SwarmRunDiagnostics["crossTestStats"];
	let finalistIds: string[] | undefined;
	let blindMap: Record<string, string> | undefined;

	type RubricPhaseOutcome = {
		rubricTrunk: TrunkSnapshot;
		rubricContext?: string;
		usage: TokenUsageSummary;
		wallMs: number;
		hitTurnLimit: boolean;
		aborted: boolean;
	};
	const eagerRubricAbort = new AbortController();
	const onOuterAbortForRubric = () => eagerRubricAbort.abort();
	signal?.addEventListener("abort", onOuterAbortForRubric, { once: true });
	let eagerRubricPromise: Promise<RubricPhaseOutcome> | null = null;
	let eagerRubricConsumed = false;

	try {
		const worktrees = await pool.allocateSlots(config.branches, {
			cargoTargetSeedDir: effectiveVerification.cargoTargetSeedDir,
		});

		// ------------------------------------------------------------------
		// Stage 0: Build Shared Exploration Trunk (Live Session or Scout)
		// ------------------------------------------------------------------
		const useLiveTrunk =
			liveSessionManager !== undefined &&
			(config.trunkMode === "live" ||
				(config.trunkMode === "auto" && hasSubstantialLiveContext(liveSessionManager)));

		let trunk: TrunkSnapshot;
		if (useLiveTrunk && liveSessionManager) {
			onProgress?.({
				phase: "trunk",
				message: `Forking directly from live Pi session (${modelId}, preset=${preset.name})...`,
			});
			trunk = {
				repoRoot,
				fileEntries: snapshotBranchEntries(liveSessionManager, repoRoot),
				source: "live",
				turns: 0,
				usage: emptyUsage(),
			};
		} else {
			onProgress?.({
				phase: "trunk",
				message: `Running shared read-only Scout trunk (${modelId}, pack=${promptPack.id})...`,
			});
			const scoutPrompt = promptPack.scout.render({
				task: config.task,
				preset,
				testCommand,
				checkCommand,
				benchCommand,
				constraints: config.constraints,
				focusPaths: config.focusPaths,
			});

			const scoutT0 = Date.now();
			const scoutRes = await runForkedPiSession({
				repoRoot,
				worktreeDir: worktrees[0].dir,
				modelRuntime,
				model,
				thinkingLevel,
				projectTrusted,
				mode: "scout",
				prompt: scoutPrompt,
				maxTurns: config.maxScoutTurns,
				signal,
				onProgress: (p) => {
					onProgress?.({
						phase: "trunk",
						message: `Scout trunk: turn ${p.turns}${p.lastTool ? ` (${p.lastTool})` : ""}...`,
					});
				},
			});
			phaseWallMs.scoutMs += Date.now() - scoutT0;
			phaseUsage.scout = addUsage(phaseUsage.scout, scoutRes.usage);
			totalUsage = addUsage(totalUsage, scoutRes.usage);
			if (scoutRes.aborted || signal?.aborted) {
				aborted = true;
			} else if (scoutRes.error && scoutRes.turns <= 1 && !scoutRes.finalText.trim()) {
				throw new Error(`Scout trunk failed on ${modelId}: ${scoutRes.error}`);
			}
			trunk = {
				repoRoot,
				fileEntries: scoutRes.fileEntries,
				source: "scout",
				turns: scoutRes.turns,
				usage: scoutRes.usage,
			};
		}

		const classifierThinking = capAuxThinking(thinkingLevel, "low");
		const auxReasoningThinking = capAuxThinking(thinkingLevel, "medium");

		// Eager Background Agentic Rubric Verifier (Issue #11 wall-time optimization):
		// Because the 5-turn read-only verifier only inspects clean baseline HEAD off `trunk`,
		// launch it right after Scout finishes on a lightweight read-only worktree so its ~55s
		// latency overlaps 100% with hypotheses + Gen 0 and keeps all worker slots free for Cross-Testing.
		const useAgenticRubricEager = Boolean(config.evolution.agenticRubricJudge);
		const rubricTurnsConfig = Math.max(1, Math.min(12, config.evolution.agenticRubricTurns ?? 5));
		if (useAgenticRubricEager && !aborted && !signal?.aborted) {
			const roSlot = await pool.allocateReadOnlySlot();
			const rubricPrompt = buildAgenticRubricPrompt(config.task, preset, config.constraints);
			const rubT0 = Date.now();
			eagerRubricPromise = runForkedPiSession({
				repoRoot,
				worktreeDir: roSlot.dir,
				modelRuntime,
				model: judgeModel,
				thinkingLevel,
				projectTrusted,
				mode: "scout",
				prompt: rubricPrompt,
				maxTurns: rubricTurnsConfig,
				trunk,
				captureBranchEntries: true,
				signal: eagerRubricAbort.signal,
			})
				.then((rubricRes): RubricPhaseOutcome => {
					const wallMs = Date.now() - rubT0;
					if (rubricRes.aborted || eagerRubricAbort.signal.aborted || signal?.aborted) {
						return {
							rubricTrunk: trunk,
							usage: rubricRes.usage,
							wallMs,
							hitTurnLimit: Boolean(rubricRes.hitTurnLimit),
							aborted: true,
						};
					}
					const nextTrunk: TrunkSnapshot =
						!rubricRes.error && rubricRes.fileEntries.length > 0
							? { ...trunk, fileEntries: rubricRes.fileEntries }
							: trunk;
					const rubricText =
						!rubricRes.error && rubricRes.finalText.trim() ? rubricRes.finalText.trim() : undefined;
					return {
						rubricTrunk: nextTrunk,
						rubricContext: rubricText,
						usage: rubricRes.usage,
						wallMs,
						hitTurnLimit: Boolean(rubricRes.hitTurnLimit),
						aborted: false,
					};
				})
				.catch((): RubricPhaseOutcome => ({
					rubricTrunk: trunk,
					usage: emptyUsage(),
					wallMs: Date.now() - rubT0,
					hitTurnLimit: false,
					aborted: Boolean(signal?.aborted),
				}));
		}

		// Helper: zero-tool Meta-Prompter forked from shared trunk (`P -> P'`)
		const generateMutatedStrategy = async (params: {
			gen: number;
			parentPrompt: string;
			parentSummary: string;
			stalledFailureSignature?: string;
		}): Promise<string> => {
			const fallback = `${preset.defaultOperatorNotes.metaPrompt} Pivot to a genuinely different design from: ${params.parentPrompt}`;
			onProgress?.({
				phase: "meta",
				generation: params.gen,
				message: `Gen ${params.gen}: mutating meta-prompt P → P'...`,
			});
			// Deterministic sorted strategy list for reproducible experiments.
			const existingStrategies = Array.from(
				new Set(population.allIndividuals.map((c) => c.strategyPrompt).filter(Boolean)),
			).sort();
			const metaGenPrompt = promptPack.metaPromptGen.render({
				task: config.task,
				preset,
				generation: params.gen,
				parentPrompt: params.parentPrompt,
				parentSummary: params.parentSummary,
				stalledFailureSignature: params.stalledFailureSignature,
				existingStrategies,
				constraints: config.constraints,
			});

			const metaRes = await runForkedPiSession({
				repoRoot,
				worktreeDir: worktrees[0].dir,
				modelRuntime,
				model,
				thinkingLevel: auxReasoningThinking,
				projectTrusted,
				mode: "meta_prompt",
				prompt: metaGenPrompt,
				maxTurns: 1,
				trunk,
				signal,
			});
			phaseUsage.metaPrompt = addUsage(phaseUsage.metaPrompt, metaRes.usage);
			totalUsage = addUsage(totalUsage, metaRes.usage);
			if (metaRes.aborted || signal?.aborted) {
				aborted = true;
				return fallback;
			}
			if (metaRes.error || !metaRes.finalText.trim()) {
				return fallback;
			}
			return parseMutatedStrategy(metaRes.finalText, fallback);
		};

		const executeGeneration = async (
			gen: number,
			jobs: WorkerJob[],
			migrationsExecuted: number,
		): Promise<{
			stalledIslands: Set<number>;
			dominantFailureByIsland: Map<number, string | undefined>;
		}> => {
			if (aborted || signal?.aborted || jobs.length === 0) {
				return { stalledIslands: new Set(), dominantFailureByIsland: new Map() };
			}
			generationsRun = Math.max(generationsRun, gen + 1);
			const globalBestBefore = population.bestFitness();
			const islandBestBefore = Array.from({ length: islandsUsed }, (_, i) => population.island(i).bestFitness());

			const workerStates = jobs.map((j) => ({
				id: j.id,
				label: j.label,
				operator: j.operator,
				islandId: j.islandId,
				status: "pending" as "pending" | "running" | "done" | "failed",
				turns: 0,
				lastTool: undefined as string | undefined,
			}));

			const emitGenProgress = (msg: string) => {
				onProgress?.({
					phase: "gen",
					generation: gen,
					message: msg,
					activeWorkers: workerStates.map((w) => ({ ...w })),
				});
			};

			emitGenProgress(`Gen ${gen}: launching ${jobs.length} forked workers...`);

			// Phase A: Evaluate every job in parallel WITHOUT mutating shared `population`.
			// Every error is caught at the job boundary so no sibling worktree is ever torn down mid-run.
			// Soft straggler pacing: once >= 75% of siblings have finished and >= 2 passed, politely
			// steer runaway stragglers (> 1.5x median wall and >= 90s) to wrap up in 2 turns (never hard-kills).
			const steerHandles: Array<ChildSteerHandle | undefined> = new Array(jobs.length);
			const finishedWalls: number[] = [];
			let genPassedCount = 0;

			const evaluateOneJob = async (job: WorkerJob, idx: number): Promise<EvaluatedJobResult> => {
				const t0 = Date.now();
				try {
					if (idx > 0) await sleep(150 * idx);
					if (signal?.aborted) {
						workerStates[idx].status = "failed";
						return {
							job,
							aborted: true,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: "aborted",
								usage: emptyUsage(),
								wallMs: Date.now() - t0,
							},
						};
					}

					const wt: ManagedWorktree = worktrees[job.slot];
					workerStates[idx].status = "running";
					emitGenProgress(`Gen ${gen}: running ${jobs.length} parallel forked workers...`);

					const resetOk = await pool.resetSlot(wt, job.baseDiff);
					if (!resetOk) {
						workerStates[idx].status = "failed";
						return {
							job,
							aborted: false,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: "error",
								error: "Failed to reset isolated worktree or apply parent diff",
								usage: emptyUsage(),
								wallMs: Date.now() - t0,
							},
						};
					}

					const workerEnvOverrides = wt.cargoTargetDir
						? { CARGO_TARGET_DIR: wt.cargoTargetDir, CARGO_INCREMENTAL: "0" }
						: undefined;

					const runRes = await runForkedPiSession({
						repoRoot,
						worktreeDir: wt.dir,
						modelRuntime,
						model: workerModel,
						thinkingLevel,
						projectTrusted,
						mode: "worker",
						prompt: job.prompt,
						maxTurns: config.maxWorkerTurns,
						trunk,
						captureBranchEntries: archiveMode === "worker_self_place",
						envOverrides: workerEnvOverrides,
						signal,
						onSteerHandle: (h) => {
							steerHandles[idx] = h;
						},
						onProgress: (p) => {
							workerStates[idx].turns = p.turns;
							workerStates[idx].lastTool = p.lastTool;
							emitGenProgress(`Gen ${gen}: running ${jobs.length} parallel forked workers...`);
						},
					});

					if (runRes.aborted || signal?.aborted) {
						workerStates[idx].status = "failed";
						return {
							job,
							aborted: true,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: "aborted",
								error: runRes.error,
								usage: runRes.usage,
								wallMs: Date.now() - t0,
							},
						};
					}

					const { diff, filesTouched, churnLoc } = await pool.extractDiff(wt);
					if (!diff.trim()) {
						workerStates[idx].status = "failed";
						return {
							job,
							aborted: false,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: runRes.error ? "error" : "no_diff",
								error: runRes.error ?? "Worker produced no repository diff",
								usage: runRes.usage,
								wallMs: Date.now() - t0,
							},
						};
					}

					const fp = diffFingerprint(diff);
					// Skip expensive test gate if this exact canonical patch already exists on this island.
					if (population.isDuplicateOnIsland(job.islandId, fp)) {
						workerStates[idx].status = "done";
						const existing = population.findByFingerprint(fp);
						return {
							job,
							aborted: false,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: "duplicate",
								duplicateOf: existing?.id,
								error: runRes.error,
								usage: runRes.usage,
								wallMs: Date.now() - t0,
							},
						};
					}

					const workerTelemetry: WorkerTelemetry = {
						toolCounts: runRes.toolCounts ?? {},
						bashMs: runRes.bashMs ?? 0,
						fileToolMs: runRes.fileToolMs ?? 0,
						preEditTurns: runRes.preEditTurns ?? runRes.turns,
						hitTurnLimit: runRes.hitTurnLimit,
						steeredForBudget: Boolean(runRes.steeredForBudget),
					};

					const gateT0 = Date.now();
					const gate = await runVerificationGate(
						wt.dir,
						repoRoot,
						effectiveVerification,
						signal,
						wt.buildDir,
						wt.cargoTargetDir,
					);
					phaseWallMs.verifyGateMs += Date.now() - gateT0;
					if (gate.aborted || signal?.aborted) {
						workerStates[idx].status = "failed";
						return {
							job,
							aborted: true,
							outcome: {
								id: job.id,
								islandId: job.islandId,
								branchName: job.branchName,
								generation: gen,
								operator: job.operator,
								status: "aborted",
								usage: runRes.usage,
								wallMs: Date.now() - t0,
							},
						};
					}

					let effectiveGate = gate;
					if (enforceProdEdit && !hasProductionFileEdit(filesTouched)) {
						effectiveGate = {
							...gate,
							passed: false,
							outputTail: `${gate.outputTail}\n[prod-edit-guard] Rejected test-only diff (0 production files modified).`.trim(),
						};
					}

					const diffSplit = splitDiffProdAndTest(diff);
					const prodChurnLoc = countDiffChangedLines(diffSplit.prodDiff);
					const fitnessChurnLoc = diffSplit.prodFiles.length > 0 ? prodChurnLoc : churnLoc;
					const niche = classifyNicheWithAxes({ diff, filesTouched, churnLoc }, activeAxes);
					const fitness = computeFitness(effectiveGate, fitnessChurnLoc, preset.fitnessWeights, enforceProdEdit);

					const elite: CandidateElite = {
						id: job.id,
						islandId: job.islandId,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						parents: job.parents,
						strategyPrompt: job.strategyPrompt,
						diff,
						fingerprint: fp,
						filesTouched,
						churnLoc,
						gate: effectiveGate,
						fitness,
						niche,
						summary: runRes.finalText.trim().slice(0, 600),
						usage: runRes.usage,
						wallMs: Date.now() - t0,
					};

					const status: WorkerOutcome["status"] =
						effectiveGate.executed && effectiveGate.passed
							? "passed"
							: !effectiveGate.compiled
								? "compile_failed"
								: effectiveGate.executed || effectiveGate.checkExecuted
									? "compiled"
									: "edited";

					workerStates[idx].status = runRes.error ? "failed" : "done";
					finishedWalls.push(elite.wallMs);
					if (status === "passed") genPassedCount++;
					emitGenProgress(`Gen ${gen}: finished ${job.id} (${status}, fit=${fitness})`);

					return {
						job,
						aborted: false,
						candidate: elite,
						workerFileEntries: archiveMode === "worker_self_place" ? runRes.fileEntries : undefined,
						outcome: {
							id: job.id,
							islandId: job.islandId,
							branchName: job.branchName,
							generation: gen,
							operator: job.operator,
							status,
							elite,
							error: runRes.error,
							usage: runRes.usage,
							wallMs: elite.wallMs,
							telemetry: workerTelemetry,
						},
					};
				} catch (err) {
					workerStates[idx].status = "failed";
					return {
						job,
						aborted: Boolean(signal?.aborted),
						outcome: {
							id: job.id,
							islandId: job.islandId,
							branchName: job.branchName,
							generation: gen,
							operator: job.operator,
							status: signal?.aborted ? "aborted" : "error",
							error: err instanceof Error ? err.message : String(err),
							usage: emptyUsage(),
							wallMs: Date.now() - t0,
						},
					};
				}
			};

			const genT0 = Date.now();
			const stragglerMinFinished = Math.ceil(jobs.length * 0.75);
			const stragglerTimer =
				jobs.length >= 3
					? setInterval(() => {
							if (finishedWalls.length < stragglerMinFinished || genPassedCount < 2) return;
							const sorted = [...finishedWalls].sort((a, b) => a - b);
							const medianWall = sorted[Math.floor(sorted.length / 2)];
							const elapsed = Date.now() - genT0;
							if (elapsed < Math.max(90_000, medianWall * 1.5)) return;
							for (let i = 0; i < jobs.length; i++) {
								if (workerStates[i].status === "running") {
									steerHandles[i]?.steer(
										"[Pacing notice: most sibling workers have already finished. Wrap up your current edit and run tests within the next 2 turns.]",
										2,
									);
								}
							}
						}, 5_000)
					: null;
			let settled: PromiseSettledResult<EvaluatedJobResult>[];
			try {
				settled = await Promise.allSettled(jobs.map((job, idx) => evaluateOneJob(job, idx)));
			} finally {
				if (stragglerTimer) clearInterval(stragglerTimer);
			}
			phaseWallMs.genWallMs.push(Date.now() - genT0);

			// Phase B: Commit settled results in DETERMINISTIC slot order (`job.slot` ascending)
			// so seeded experiments produce identical archives regardless of worker completion timing!
			const evaluated: EvaluatedJobResult[] = settled.map((s, idx) =>
				s.status === "fulfilled"
					? s.value
					: {
							job: jobs[idx],
							aborted: Boolean(signal?.aborted),
							outcome: {
								id: jobs[idx].id,
								islandId: jobs[idx].islandId,
								branchName: jobs[idx].branchName,
								generation: gen,
								operator: jobs[idx].operator,
								status: "error",
								error: s.reason instanceof Error ? s.reason.message : String(s.reason),
								usage: emptyUsage(),
								wallMs: 0,
							},
						},
			);
			evaluated.sort((a, b) => a.job.slot - b.job.slot || a.job.id.localeCompare(b.job.id));

			const genOutcomes: WorkerOutcome[] = [];
			const operatorsUsed: Record<string, number> = {};

			// Pre-classify in parallel when an island's semantic archive is already saturated (`>= targetCells`),
			// because the cell set is fixed and candidates can be labeled concurrently at low thinking.
			const preclassifiedNiche = new Map<string, ReturnType<typeof parseCellPlacement>["niche"]>();
			if (archiveMode === "semantic_classifier" || archiveMode === "worker_self_place") {
				const parallelTasks: Array<Promise<void>> = [];
				const seenParallelFp = new Set<string>();
				for (const item of evaluated) {
					if (!item.candidate || item.aborted) continue;
					const fpKey = `${item.candidate.islandId}:${item.candidate.fingerprint}`;
					if (seenParallelFp.has(fpKey)) continue;
					if (population.isDuplicateOnIsland(item.candidate.islandId, item.candidate.fingerprint)) continue;
					const islElites = population.island(item.candidate.islandId).elites();
					if (islElites.length < targetCells) continue;
					seenParallelFp.add(fpKey);
					const cand = item.candidate;
					const clsPrompt =
						archiveMode === "semantic_classifier"
							? buildNeutralClassifierPrompt(config.task, islElites, cand, targetCells)
							: buildWorkerSelfPlacePrompt(islElites, cand, targetCells);
					const clsTrunk: TrunkSnapshot =
						archiveMode === "worker_self_place" && item.workerFileEntries && item.workerFileEntries.length > 0
							? { ...trunk, fileEntries: item.workerFileEntries }
							: trunk;
					parallelTasks.push(
						(async () => {
							const clsRes = await runForkedPiSession({
								repoRoot,
								worktreeDir: worktrees[0].dir,
								modelRuntime,
								model: archiveMode === "worker_self_place" ? workerModel : model,
								thinkingLevel: classifierThinking,
								projectTrusted,
								mode: "judge",
								prompt: clsPrompt,
								maxTurns: 1,
								trunk: clsTrunk,
								signal,
							});
							phaseUsage.classifier = addUsage(phaseUsage.classifier, clsRes.usage);
							totalUsage = addUsage(totalUsage, clsRes.usage);
							if (clsRes.aborted || signal?.aborted) aborted = true;
							const parsed = parseCellPlacement(clsRes.finalText, islElites, cand, targetCells);
							preclassifiedNiche.set(fpKey, parsed.niche);
						})(),
					);
				}
				if (parallelTasks.length > 0) {
					const clsParT0 = Date.now();
					await Promise.all(parallelTasks);
					phaseWallMs.classifierMs += Date.now() - clsParT0;
				}
			}

			for (const item of evaluated) {
				if (item.aborted) aborted = true;
				totalUsage = addUsage(totalUsage, item.outcome.usage);
				if (gen === 0) phaseUsage.gen0 = addUsage(phaseUsage.gen0, item.outcome.usage);
				else phaseUsage.gen1Plus = addUsage(phaseUsage.gen1Plus, item.outcome.usage);
				operatorsUsed[item.job.operator] = (operatorsUsed[item.job.operator] ?? 0) + 1;

				if (item.candidate && !item.aborted) {
					const existingBefore = population.findByFingerprint(item.candidate.fingerprint);
					const isDup = population.isDuplicateOnIsland(item.candidate.islandId, item.candidate.fingerprint);
					if (!isDup) {
						const fpKey = `${item.candidate.islandId}:${item.candidate.fingerprint}`;
						const preNiche = preclassifiedNiche.get(fpKey);
						const islElites = population.island(item.candidate.islandId).elites();
						if (preNiche) {
							item.candidate.niche = preNiche;
						} else if (archiveMode === "unstructured") {
							const placed = classifyUnstructuredNiche(item.candidate, islElites, targetCells);
							item.candidate.niche = placed.niche;
						} else if (archiveMode === "semantic_classifier" || archiveMode === "worker_self_place") {
							if (islElites.length === 0) {
								item.candidate.niche = {
									bins: [{ axisId: "semantic", binId: "cell_1" }],
									key: "semantic=cell_1",
								};
							} else {
								const clsPrompt =
									archiveMode === "semantic_classifier"
										? buildNeutralClassifierPrompt(config.task, islElites, item.candidate, targetCells)
										: buildWorkerSelfPlacePrompt(islElites, item.candidate, targetCells);
								const clsTrunk: TrunkSnapshot =
									archiveMode === "worker_self_place" && item.workerFileEntries && item.workerFileEntries.length > 0
										? { ...trunk, fileEntries: item.workerFileEntries }
										: trunk;
								const clsT0 = Date.now();
								const clsRes = await runForkedPiSession({
									repoRoot,
									worktreeDir: worktrees[0].dir,
									modelRuntime,
									model: archiveMode === "worker_self_place" ? workerModel : model,
									thinkingLevel: classifierThinking,
									projectTrusted,
									mode: "judge",
									prompt: clsPrompt,
									maxTurns: 1,
									trunk: clsTrunk,
									signal,
								});
								phaseWallMs.classifierMs += Date.now() - clsT0;
								phaseUsage.classifier = addUsage(phaseUsage.classifier, clsRes.usage);
								totalUsage = addUsage(totalUsage, clsRes.usage);
								if (clsRes.aborted || signal?.aborted) {
									aborted = true;
								}
								const parsed = parseCellPlacement(clsRes.finalText, islElites, item.candidate, targetCells);
								item.candidate.niche = parsed.niche;
							}
						}
					}

					const inserted = population.insert(item.candidate);
					if (!inserted) {
						const dupeOutcome: WorkerOutcome = {
							...item.outcome,
							status: "duplicate",
							duplicateOf: existingBefore?.id,
							elite: undefined,
						};
						genOutcomes.push(dupeOutcome);
						outcomes.push(dupeOutcome);
						continue;
					}
				} else if (item.outcome.status === "duplicate") {
					population.duplicatesSkipped++;
				}

				genOutcomes.push(item.outcome);
				outcomes.push(item.outcome);
			}

			// MESB (Sliding Boundaries): recalibrate axis thresholds from Gen-0 empirical medians
			if (gen === 0 && archiveMode === "sliding" && population.allCandidates.length >= 2) {
				activeAxes = computeSlidingAxesFromGen0(population.allCandidates, baseAxesUsed);
				population.rebinAll(activeAxes);
				emitGenProgress(
					`Gen 0: sliding boundaries recalibrated (${activeAxes.map((a) => `${a.id}`).join(", ")})`,
				);
			}

			// Update AdaEvolve UCB1 bandit island rewards
			if (islandScheduler === "bandit" && islandsUsed > 1) {
				for (let islIdx = 0; islIdx < islandsUsed; islIdx++) {
					const islCount = genOutcomes.filter((o) => o.islandId === islIdx).length;
					if (islCount > 0) {
						const delta = Math.max(0, population.island(islIdx).bestFitness() - islandBestBefore[islIdx]);
						islandPulls[islIdx] += 1;
						totalBanditPulls += 1;
						islandRewards[islIdx] += delta > 0 ? Math.min(1, delta / 100) : 0;
					}
				}
			}

			// Compute per-island stall status
			const stalledIslands = new Set<number>();
			const dominantFailureByIsland = new Map<number, string | undefined>();
			for (let islIdx = 0; islIdx < islandsUsed; islIdx++) {
				const islOutcomes = genOutcomes.filter((o) => o.islandId === islIdx);
				const st = detectIslandStall({
					generation: gen,
					bestBefore: islandBestBefore[islIdx],
					bestAfter: population.island(islIdx).bestFitness(),
					islandOutcomes: islOutcomes,
				});
				if (st.stalled) stalledIslands.add(islIdx);
				dominantFailureByIsland.set(islIdx, st.dominantFailure);
			}

			const globalBestAfter = population.bestFitness();
			const workerWalls = genOutcomes.map((o) => o.wallMs).filter((w) => w > 0).sort((a, b) => a - b);
			if (workerWalls.length > 0) {
				const med = workerWalls[Math.floor(workerWalls.length / 2)];
				const max = workerWalls[workerWalls.length - 1];
				stragglerRatioByGen.push(med > 0 ? Number((max / med).toFixed(2)) : 1);
			}
			occupiedCellsByGen.push(new Set(population.allIndividuals.map((c) => c.niche.key)).size);

			generationSummaries.push({
				generation: gen,
				operatorsUsed,
				bestFitnessBefore: globalBestBefore,
				bestFitnessAfter: globalBestAfter,
				stalled: stalledIslands.size > 0,
				migrationsExecuted,
				passingCount: population.allPassing.length,
				uniqueCandidates: population.allCandidates.length,
			});

			return { stalledIslands, dominantFailureByIsland };
		};

		// ------------------------------------------------------------------
		// Generation 0: Diverse Parallel Seed Branches across 1..M islands
		// ------------------------------------------------------------------
		const seedSource = config.seedDirectives?.length ? config.seedDirectives : preset.seedDirectives;
		const fallbackSeeds = selectSeedSpecs(config.branches, seedSource);
		let seeds = fallbackSeeds;

		// G5 (`scout_hypotheses`) & G5+G4a (`hypotheses_anti_collision`):
		// Coordinator enumerates mutually-exclusive repo-grounded hypotheses in 1 fork call.
		let reserveHypotheses: SeedSpec[] = [];
		if (
			(cellFillMode === "scout_hypotheses" || cellFillMode === "hypotheses_anti_collision") &&
			!aborted &&
			!signal?.aborted
		) {
			const isHybrid = cellFillMode === "hypotheses_anti_collision";
			// For hybrid G5+G4a: (branches - 1) Gen-0 hypotheses + 2 Gen-1+ reserves, leaving 1 worker completely unseeded.
			const requestedCount = isHybrid ? Math.max(1, config.branches - 1) + 2 : config.branches;
			onProgress?.({
				phase: "trunk",
				message: isHybrid
					? `Gen 0: partitioning ${Math.max(0, config.branches - 1)} hypotheses (+2 reserves) + 1 unseeded worker...`
					: `Gen 0: partitioning ${config.branches} codebase-grounded hypotheses...`,
			});
			const hypPrompt = buildScoutHypothesesPrompt(config.task, requestedCount, config.constraints);
			const hypT0 = Date.now();
			const hypRes = await runForkedPiSession({
				repoRoot,
				worktreeDir: worktrees[0].dir,
				modelRuntime,
				model,
				thinkingLevel: auxReasoningThinking,
				projectTrusted,
				mode: "meta_prompt",
				prompt: hypPrompt,
				maxTurns: 1,
				trunk,
				signal,
			});
			phaseWallMs.hypothesesMs += Date.now() - hypT0;
			phaseUsage.hypotheses = addUsage(phaseUsage.hypotheses, hypRes.usage);
			totalUsage = addUsage(totalUsage, hypRes.usage);
			if (hypRes.aborted || signal?.aborted) {
				aborted = true;
			} else if (!hypRes.error && hypRes.finalText.trim()) {
				const parsed = parseScoutHypotheses(hypRes.finalText, requestedCount, fallbackSeeds);
				if (isHybrid) {
					const split = buildHybridGen0Seeds(parsed, config.branches, fallbackSeeds);
					seeds = split.gen0Seeds;
					reserveHypotheses = split.reserveHypotheses;
				} else {
					seeds = parsed;
				}
			} else if (isHybrid) {
				seeds = buildHybridGen0Seeds([], config.branches, fallbackSeeds).gen0Seeds;
			}
		}

		const gen0Jobs: WorkerJob[] = seeds.map((sp, idx) => {
			const islandId = idx % islandsUsed;
			const basePrompt = promptPack.seed.render({
				task: config.task,
				preset,
				seed: sp,
				testCommand,
				checkCommand,
				constraints: config.constraints,
			});
			const gridNudge =
				cellFillMode === "explicit_grid"
					? buildExplicitGridTargetDirective(activeAxes, [], idx)
					: "";
			return {
				slot: idx,
				islandId,
				id: `g0_i${islandId}_${sp.name}`,
				branchName: sp.name,
				label: sp.label,
				generation: 0,
				operator: "seed",
				parents: [],
				strategyPrompt: gridNudge ? `${sp.directive}\n${gridNudge}` : sp.directive,
				prompt: gridNudge ? `${basePrompt}\n\n${gridNudge}` : basePrompt,
			};
		});

		let prevStall = await executeGeneration(0, gen0Jobs, 0);

		// ------------------------------------------------------------------
		// Generations 1..R: CodeEvolve Loop (Migrate, Depth, Crossover, Meta)
		// ------------------------------------------------------------------
		for (let gen = 1; gen <= config.rounds; gen++) {
			if (aborted || signal?.aborted) break;

			// Progressive cell resolution: expand coarse Gen 0–1 grid to full grid at Gen 2
			if (archiveMode === "progressive" && gen === 2 && activeAxes.length < baseAxesUsed.length) {
				activeAxes = baseAxesUsed;
				population.rebinAll(activeAxes);
				onProgress?.({
					phase: "gen",
					generation: gen,
					message: `Gen ${gen}: progressive archive refined to ${activeAxes.length} axes`,
				});
			}

			// Exact ring migration schedule: fires on `gen % migrationInterval === 0` (e.g. Gen 2 for T=2).
			let migrationsExecuted = 0;
			if (
				islandsUsed > 1 &&
				config.evolution.migrationInterval > 0 &&
				gen % config.evolution.migrationInterval === 0
			) {
				migrationsExecuted = population.migrateRing(config.evolution.migrationCount);
				onProgress?.({
					phase: "migrate",
					generation: gen,
					message: `Gen ${gen}: ring migration across ${islandsUsed} islands (${migrationsExecuted} elite(s) accepted)`,
				});
			}

			// G6 (`adversarial_tests`): Synthesize concrete counterexamples targeting current passing elites
			let adversarialDirective = "";
			if (cellFillMode === "adversarial_tests" && population.allPassing.length > 0 && !aborted && !signal?.aborted) {
				onProgress?.({
					phase: "meta",
					generation: gen,
					message: `Gen ${gen}: generating adversarial edge-case counterexamples...`,
				});
				const topPassing = [...population.allPassing].sort((a, b) => b.fitness - a.fitness);
				const advPrompt = buildAdversarialCounterexamplePrompt(config.task, topPassing, config.constraints);
				const advRes = await runForkedPiSession({
					repoRoot,
					worktreeDir: worktrees[0].dir,
					modelRuntime,
					model,
					thinkingLevel,
					projectTrusted,
					mode: "meta_prompt",
					prompt: advPrompt,
					maxTurns: 1,
					trunk,
					signal,
				});
				totalUsage = addUsage(totalUsage, advRes.usage);
				if (advRes.aborted || signal?.aborted) {
					aborted = true;
					break;
				}
				if (!advRes.error && advRes.finalText.trim()) {
					adversarialDirective = buildAdversarialWorkerDirective(advRes.finalText);
				}
			}

			const isFinalRound = gen === config.rounds;
			const jobs: WorkerJob[] = [];
			const anyCompiled = population.allCandidates.some((c) => c.gate.compiled);
			const allowMetaThisRound = config.evolution.stallMetaPrompt && (!isFinalRound || !anyCompiled);

			// Track per-island slot allocations for Meta-Prompting and active Cell-Filling nudges
			const metaCountByIsland = new Map<number, number>();
			const cellFillCountByIsland = new Map<number, number>();
			const nonMetaCountByIsland = new Map<number, number>();

			const slotIslands =
				islandScheduler === "bandit" && islandsUsed > 1
					? allocateBanditIslands({
							branches: config.branches,
							islands: islandsUsed,
							islandRewards,
							islandPulls,
							totalPulls: totalBanditPulls,
						})
					: Array.from({ length: config.branches }, (_, slot) => slot % islandsUsed);

			const gridCellCapacity =
				archiveMode === "static" || archiveMode === "sliding" || archiveMode === "progressive"
					? Math.max(1, enumerateGridCells(activeAxes).length)
					: Math.max(1, targetCells);

			for (let slot = 0; slot < config.branches; slot++) {
				if (aborted || signal?.aborted) break;
				const islandId = slotIslands[slot];
				const isl = population.island(islandId);
				const sp = seeds[slot % seeds.length];

				if (isl.allCandidates.length === 0) {
					jobs.push({
						slot,
						islandId,
						id: `g${gen}_i${islandId}_reseed_${slot + 1}`,
						branchName: sp.name,
						label: `Reseed ${sp.label}`,
						generation: gen,
						operator: "seed",
						parents: [],
						strategyPrompt: sp.directive,
						prompt: promptPack.seed.render({
							task: config.task,
							preset,
							seed: sp,
							testCommand,
							checkCommand,
							constraints: config.constraints,
						}),
					});
					continue;
				}

				const slotsForThisIsland = slotIslands.filter((x) => x === islandId).length;
				const maxNudgeForIsland = Math.max(1, Math.floor(slotsForThisIsland / 2));
				const cellFillUsedHere = cellFillCountByIsland.get(islandId) ?? 0;
				const islElites = isl.elites();

				// Active Cell-Filling Steering (G3, G4a, G4b, G5+G4a, G6) — allocates up to half the round's slots
				// to clean-slate nudged exploration when empty cells exist (or adversarial counterexamples fire).
				const emptyCellsHere = Math.max(0, gridCellCapacity - islElites.length);
				const hybridAllowedThisRound = !isFinalRound || population.allPassing.length === 0;
				const maxNudgeHere =
					cellFillMode === "hypotheses_anti_collision"
						? Math.min(maxNudgeForIsland, emptyCellsHere)
						: maxNudgeForIsland;

				if (cellFillUsedHere < maxNudgeHere) {
					let nudgeDirective = "";
					let nudgeTag = "";
					if (cellFillMode === "adversarial_tests" && adversarialDirective) {
						nudgeDirective = adversarialDirective;
						nudgeTag = "adv";
					} else if (emptyCellsHere > 0) {
						if (cellFillMode === "explicit_grid") {
							nudgeDirective = buildExplicitGridTargetDirective(activeAxes, islElites, slot + gen);
							nudgeTag = "grid";
						} else if (cellFillMode === "anti_collision") {
							nudgeDirective = buildAntiCollisionDirective(islElites, 4);
							nudgeTag = "anticoll";
						} else if (cellFillMode === "hypotheses_anti_collision" && hybridAllowedThisRound) {
							const reserve = reserveHypotheses.shift();
							nudgeDirective = buildAntiCollisionDirective(islElites, 4, reserve);
							nudgeTag = reserve ? `anticoll_${reserve.name.slice(0, 14)}` : "anticoll";
						} else if (cellFillMode === "diagnostic_triangulation") {
							nudgeDirective = buildDiagnosticTriangulationDirective(islElites, slot + gen);
							nudgeTag = "triang";
						}
					}
					if (nudgeDirective) {
						cellFillCountByIsland.set(islandId, cellFillUsedHere + 1);
						jobs.push({
							slot,
							islandId,
							id: `g${gen}_i${islandId}_${nudgeTag}_${slot + 1}`,
							branchName: nudgeTag,
							label: `CellFill(${nudgeTag}) #${slot + 1}`,
							generation: gen,
							operator: "meta_prompt",
							parents: [],
							strategyPrompt: nudgeDirective.slice(0, 800),
							baseDiff: undefined,
							prompt: promptPack.metaPromptExec.render({
								task: config.task,
								preset,
								generation: gen,
								mutatedPrompt: nudgeDirective,
								testCommand,
								checkCommand,
								constraints: config.constraints,
							}),
						});
						continue;
					}
				}

				const islStalled = prevStall.stalledIslands.has(islandId);
				const metaUsedHere = metaCountByIsland.get(islandId) ?? 0;
				const maxMetaForIsland = maxNudgeForIsland;

				if (allowMetaThisRound && islStalled && metaUsedHere < maxMetaForIsland) {
					metaCountByIsland.set(islandId, metaUsedHere + 1);
					const uniformParent = isl.sampleUniform(rng)!;
					const mutatedP = await generateMutatedStrategy({
						gen,
						parentPrompt: uniformParent.strategyPrompt,
						parentSummary: uniformParent.summary,
						stalledFailureSignature: prevStall.dominantFailureByIsland.get(islandId),
					});
					if (aborted || signal?.aborted) break;

					jobs.push({
						slot,
						islandId,
						id: `g${gen}_i${islandId}_meta_${slot + 1}`,
						branchName: "meta_prompt",
						label: `Meta-Prompt #${slot + 1}`,
						generation: gen,
						operator: "meta_prompt",
						parents: [],
						strategyPrompt: mutatedP,
						baseDiff: undefined,
						prompt: promptPack.metaPromptExec.render({
							task: config.task,
							preset,
							generation: gen,
							mutatedPrompt: mutatedP,
							testCommand,
							checkCommand,
							constraints: config.constraints,
						}),
					});
					continue;
				}

				const nonMetaIdx = nonMetaCountByIsland.get(islandId) ?? 0;
				nonMetaCountByIsland.set(islandId, nonMetaIdx + 1);
				// Final round biases toward Depth Exploitation (60%+); middle rounds alternate Depth & Crossover.
				const wantDepth = isFinalRound ? nonMetaIdx % 3 !== 1 : nonMetaIdx % 2 === 0;

				const [parentS] = isl.sampleParentsByRank(1, rng);
				if (!parentS) continue;

				if (!wantDepth) {
					const inspirations = population.sampleInspirations(
						islandId,
						parentS.id,
						config.evolution.inspirationCountIota,
						rng,
					);
					if (inspirations.length > 0) {
						const goal =
							parentS.gate.passed && inspirations.every((i) => i.gate.passed)
								? nonMetaIdx % 2 === 0
									? "Both Parent S and the inspirations pass tests. Synthesize the leanest, cleanest hybrid combining their best design ideas."
									: "Both Parent S and the inspirations pass tests. Synthesize the most robust, edge-case-hardened hybrid combining their strengths."
								: preset.defaultOperatorNotes.crossover;

						jobs.push({
							slot,
							islandId,
							id: `g${gen}_i${islandId}_xover_${slot + 1}`,
							branchName: "crossover",
							label: `Crossover (${parentS.id}+${inspirations.length})`,
							generation: gen,
							operator: "inspiration_crossover",
							parents: [parentS.id, ...inspirations.map((i) => i.id)],
							strategyPrompt: `Crossover of ${parentS.id} inspired by ${inspirations.map((i) => i.id).join(", ")}: ${goal}`,
							baseDiff: undefined,
							prompt: promptPack.inspirationCrossover.render({
								task: config.task,
								preset,
								generation: gen,
								parent: parentS,
								inspirations,
								goal,
								testCommand,
								checkCommand,
								constraints: config.constraints,
							}),
						});
						continue;
					}
				}

				// Depth Exploitation (S + k ordered recent ancestors in S's lineage)
				const ancestors = population.getAncestors(parentS.id, config.evolution.ancestorDepthK);
				const goal = parentS.gate.passed
					? nonMetaIdx % 2 === 0
						? "Parent S already passes tests. Tighten and simplify the implementation while keeping every test green."
						: "Parent S already passes tests. Harden edge cases and polish clarity while keeping every test green."
					: preset.defaultOperatorNotes.depthExploit;

				jobs.push({
					slot,
					islandId,
					id: `g${gen}_i${islandId}_depth_${slot + 1}`,
					branchName: "depth_exploit",
					label: `Depth ${parentS.id} (k=${ancestors.length})`,
					generation: gen,
					operator: "depth_exploit",
					parents: [parentS.id],
					strategyPrompt: parentS.strategyPrompt,
					baseDiff: parentS.diff,
					prompt: promptPack.depthExploit.render({
						task: config.task,
						preset,
						generation: gen,
						parent: parentS,
						ancestors,
						goal,
						testCommand,
						checkCommand,
						constraints: config.constraints,
					}),
				});
			}

			if (aborted || signal?.aborted) break;
			prevStall = await executeGeneration(gen, jobs, migrationsExecuted);
		}

		// ------------------------------------------------------------------
		// Final Selection: Cancellation is strictly terminal for selection!
		// ------------------------------------------------------------------
		if (signal?.aborted) aborted = true;

		const useCrossTest = Boolean(config.evolution.crossTestJudge) && Boolean(effectiveVerification.testCommand);
		const useAgenticRubric = Boolean(config.evolution.agenticRubricJudge);
		const crossTestPoolSize = Math.min(Math.max(judgeFinalistsCount + 1, 6), 8);
		const initialPool = useCrossTest
			? population.topForCrossTest(crossTestPoolSize)
			: population.topForSelection(judgeFinalistsCount);
		let finalists = initialPool.slice(0, judgeFinalistsCount);
		let winner: CandidateElite | null = null;
		let selectionMethod: SwarmResult["selectionMethod"] = "none";
		let judgeReasoning = "";
		let judgeError: string | undefined;

		if (!aborted) {
			if (initialPool.length === 1) {
				winner = initialPool[0];
				selectionMethod = "sole_elite";
			} else if (initialPool.length >= 2) {
				const isBlindJudge = promptPack.judge.id === "judge.blind_tournament.v1";
				const rubricTurns = Math.max(1, Math.min(12, config.evolution.agenticRubricTurns ?? 5));

				// J23 Cross-Test-First: Run sibling Cross-Testing Tournament across the broader
				// spectrum-diverse pool (`initialPool`, up to 10 passing candidates) IN PARALLEL
				// with the read-only Agentic Rubric Verifier, then rank by hard execution evidence
				// BEFORE shrinking to `judgeFinalistsCount` (5) for the blind Final Judge!
				const runCrossTestPhase = async (
					crossWorktrees: typeof worktrees,
				): Promise<CrossTestTournamentResult | undefined> => {
					if (!useCrossTest || crossWorktrees.length === 0) return undefined;
					const ctT0 = Date.now();
					const tournament = await runCrossTestTournament({
						finalists: initialPool,
						pool,
						worktrees: crossWorktrees,
						repoRoot,
						verification: effectiveVerification,
						signal,
					});
					phaseWallMs.crossTestMs += Date.now() - ctT0;
					if (signal?.aborted) {
						aborted = true;
						return undefined;
					}
					if (tournament.pairsExecuted > 0) {
						let compatibleRuns = 0;
						let siblingFailures = 0;
						let incompatibleRuns = 0;
						for (const c of tournament.cells) {
							if (c.outcome === "pass") compatibleRuns++;
							else if (c.outcome === "test_fail") {
								compatibleRuns++;
								siblingFailures++;
							} else if (c.outcome === "compile_incompatible" || c.outcome === "apply_conflict") {
								incompatibleRuns++;
							}
						}
						crossTestStats = {
							uniqueSuites: tournament.uniqueSuites,
							pairsExecuted: tournament.pairsExecuted,
							compatibleRuns,
							siblingFailures,
							incompatibleRuns,
						};
						return tournament;
					}
					return undefined;
				};

				const runAgenticRubricPhase = async (): Promise<{
					rubricTrunk: TrunkSnapshot;
					rubricContext?: string;
				}> => {
					if (!useAgenticRubric) return { rubricTrunk: trunk };
					if (eagerRubricPromise) {
						eagerRubricConsumed = true;
						const res = await eagerRubricPromise;
						phaseWallMs.agenticRubricMs += res.wallMs;
						phaseUsage.agenticRubric = addUsage(phaseUsage.agenticRubric, res.usage);
						totalUsage = addUsage(totalUsage, res.usage);
						if (res.hitTurnLimit) rubricHitTurnLimit = true;
						if (res.aborted || signal?.aborted) {
							aborted = true;
							return { rubricTrunk: trunk };
						}
						return { rubricTrunk: res.rubricTrunk, rubricContext: res.rubricContext };
					}
					const rubT0 = Date.now();
					// Ensure worktrees[0] is clean at baseline HEAD so the verifier never reads a stale worker diff.
					await pool.resetSlot(worktrees[0]);
					const rubricPrompt = buildAgenticRubricPrompt(config.task, preset, config.constraints);
					const rubricRes = await runForkedPiSession({
						repoRoot,
						worktreeDir: worktrees[0].dir,
						modelRuntime,
						model: judgeModel,
						thinkingLevel,
						projectTrusted,
						mode: "scout",
						prompt: rubricPrompt,
						maxTurns: rubricTurns,
						trunk,
						captureBranchEntries: true,
						signal,
					});
					phaseWallMs.agenticRubricMs += Date.now() - rubT0;
					phaseUsage.agenticRubric = addUsage(phaseUsage.agenticRubric, rubricRes.usage);
					totalUsage = addUsage(totalUsage, rubricRes.usage);
					if (rubricRes.hitTurnLimit) rubricHitTurnLimit = true;
					if (rubricRes.aborted || signal?.aborted) {
						aborted = true;
						return { rubricTrunk: trunk };
					}
					const nextTrunk: TrunkSnapshot =
						!rubricRes.error && rubricRes.fileEntries.length > 0
							? { ...trunk, fileEntries: rubricRes.fileEntries }
							: trunk;
					const rubricText = !rubricRes.error && rubricRes.finalText.trim() ? rubricRes.finalText.trim() : undefined;
					return { rubricTrunk: nextTrunk, rubricContext: rubricText };
				};

				let crossTestTournament: CrossTestTournamentResult | undefined;
				let rubricTrunk: TrunkSnapshot = trunk;
				let rubricContext: string | undefined;

				if (useCrossTest && useAgenticRubric) {
					onProgress?.({
						phase: "judge",
						message: `J23 Judge: running cross-test tournament (${initialPool.length} pool) ∥ repo-grounded rubric verifier...`,
					});
					// When eagerRubricPromise is already running on its own read-only worktree, ALL worker
					// slots (`worktrees`) are free for parallel Cross-Testing!
					if (eagerRubricPromise) {
						const [ct, rub] = await Promise.all([
							runCrossTestPhase(worktrees),
							runAgenticRubricPhase(),
						]);
						crossTestTournament = ct;
						rubricTrunk = rub.rubricTrunk;
						rubricContext = rub.rubricContext;
					} else if (worktrees.length >= 2) {
						const [ct, rub] = await Promise.all([
							runCrossTestPhase(worktrees.slice(1)),
							runAgenticRubricPhase(),
						]);
						crossTestTournament = ct;
						rubricTrunk = rub.rubricTrunk;
						rubricContext = rub.rubricContext;
					} else {
						const rub = await runAgenticRubricPhase();
						rubricTrunk = rub.rubricTrunk;
						rubricContext = rub.rubricContext;
						if (!aborted) crossTestTournament = await runCrossTestPhase(worktrees);
					}
				} else if (useCrossTest) {
					onProgress?.({
						phase: "judge",
						message: `Cross-testing ${initialPool.length} candidates across sibling test suites...`,
					});
					crossTestTournament = await runCrossTestPhase(worktrees);
				} else if (useAgenticRubric) {
					onProgress?.({
						phase: "judge",
						message: `Building repo-grounded verification rubric (${rubricTurns} read-only turns)...`,
					});
					const rub = await runAgenticRubricPhase();
					rubricTrunk = rub.rubricTrunk;
					rubricContext = rub.rubricContext;
				}

				// Shrink to top `judgeFinalistsCount` using hard Cross-Test execution evidence when available!
				finalists = crossTestTournament
					? rankFinalistsByCrossTest(initialPool, crossTestTournament, judgeFinalistsCount)
					: population.topForSelection(judgeFinalistsCount);

				// Deterministically shuffle finalist presentation order for blind judging (de-anchoring).
				const presentedFinalists = [...finalists];
				if (isBlindJudge) {
					for (let i = presentedFinalists.length - 1; i > 0; i--) {
						const j = Math.floor(rng() * (i + 1));
						[presentedFinalists[i], presentedFinalists[j]] = [presentedFinalists[j], presentedFinalists[i]];
					}
				}

				const choiceLabels = isBlindJudge
					? presentedFinalists.map((_, i) => `Candidate_${String.fromCharCode(65 + i)}`)
					: presentedFinalists.map((c) => c.id);
				const labelById = new Map<string, string>(
					presentedFinalists.map((c, i) => [c.id, choiceLabels[i]]),
				);
				const candidateByChoiceLabel = new Map<string, CandidateElite>(
					presentedFinalists.map((c, i) => [choiceLabels[i], c]),
				);

				finalistIds = presentedFinalists.map((c) => c.id);
				if (isBlindJudge) {
					blindMap = Object.fromEntries(presentedFinalists.map((c, i) => [choiceLabels[i], c.id]));
				}

				const crossTestSummary = crossTestTournament
					? formatCrossTestTournamentSummary(
							crossTestTournament,
							presentedFinalists.map((c) => c.id),
							labelById,
						)
					: undefined;

				if (!aborted) {
					onProgress?.({
						phase: "judge",
						message: `Judging top ${presentedFinalists.length} candidate implementations${isBlindJudge ? " (blind)" : ""}${crossTestSummary ? " + cross-test" : ""}${rubricContext ? " + rubric" : ""}...`,
					});
					const judgePrompt = promptPack.judge.render({
						task: config.task,
						preset,
						candidates: presentedFinalists,
						constraints: config.constraints,
						...(isBlindJudge ? { blindLabels: choiceLabels } : {}),
						...(crossTestSummary ? { crossTestSummary } : {}),
						...(rubricContext ? { rubricContext } : {}),
					});

					const judgeT0 = Date.now();
					const judgeRes = await runForkedPiSession({
						repoRoot,
						worktreeDir: worktrees[0].dir,
						modelRuntime,
						model: judgeModel,
						thinkingLevel: auxReasoningThinking,
						projectTrusted,
						mode: "judge",
						prompt: judgePrompt,
						maxTurns: 1,
						trunk: rubricTrunk,
						signal,
					});
					phaseWallMs.judgeMs += Date.now() - judgeT0;
					phaseUsage.judge = addUsage(phaseUsage.judge, judgeRes.usage);
					totalUsage = addUsage(totalUsage, judgeRes.usage);

					if (judgeRes.aborted || signal?.aborted) {
						aborted = true;
					} else if (judgeRes.error || !judgeRes.finalText.trim()) {
						judgeError = judgeRes.error ?? "Judge produced empty response";
						winner = finalists[0];
						selectionMethod = "top_fitness";
					} else {
						judgeReasoning = judgeRes.finalText.trim();
						if (isBlindJudge) {
							const legend = presentedFinalists.map((c, i) => `${choiceLabels[i]}=${c.id}`).join(", ");
							judgeReasoning = `[Blind map: ${legend}]\n${crossTestSummary ? `${crossTestSummary}\n\n` : ""}${judgeReasoning}`;
						}
						const chosenLabel = parseJudgeChoice(judgeRes.finalText.trim(), choiceLabels);
						if (chosenLabel && candidateByChoiceLabel.has(chosenLabel)) {
							winner = candidateByChoiceLabel.get(chosenLabel)!;
							selectionMethod = "judge";
						} else {
							judgeError = `Judge response did not contain a valid \`WINNER: <id>\` line; fell back to top fitness.`;
							winner = finalists[0];
							selectionMethod = "top_fitness";
						}
					}
				}
			}
		}

		const winnerEligibleForAutoApply =
			!aborted && isEligibleForAutoApply(winner, effectiveVerification);

		const alternatives = population.allCandidates
			.filter((c) => !winner || c.id !== winner.id)
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));

		const diagnostics: SwarmRunDiagnostics = {
			roleModels: {
				coordinator: coordModelId,
				worker: workerModelId,
				judge: judgeModelId,
			},
			phaseWallMs,
			phaseUsage,
			occupiedCellsByGen,
			stragglerRatioByGen,
			rubricHitTurnLimit,
			...(crossTestStats ? { crossTestStats } : {}),
			...(finalistIds ? { finalistIds } : {}),
			...(blindMap ? { blindMap } : {}),
		};

		const result: SwarmResult = {
			runId,
			task: config.task,
			repoRoot,
			baselineHeadCommit: pool.headCommit,
			baselineFingerprint: pool.baselineFingerprint,
			modelId,
			preset: config.preset,
			promptPack: promptPack.id,
			promptComponentIds,
			trunkSource: trunk.source,
			trunkTurns: trunk.turns,
			testCommand,
			checkCommand,
			benchCommand,
			islandsUsed,
			axesUsed: activeAxes,
			generationsRun,
			generationSummaries,
			workersTotal: outcomes.length,
			uniqueCandidates: population.allCandidates.length,
			duplicatesSkipped: population.duplicatesSkipped,
			passingCount: population.allPassing.length,
			winner,
			winnerEligibleForAutoApply,
			alternatives,
			allIndividuals: population.allIndividuals,
			selectionMethod,
			judgeReasoning,
			judgeError,
			outcomes,
			totalUsage,
			cacheHitPct: computeCacheHitPct(totalUsage),
			wallMs: Date.now() - startedAt,
			aborted,
			diagnostics,
		};

		if (config.saveTrace) {
			try {
				result.tracePath = writeSwarmRunTrace(repoRoot, config.traceDir, config, result);
			} catch (err) {
				result.traceError = err instanceof Error ? err.message : String(err);
			}
			try {
				const runEv = buildRunTelemetryEvent(config, result);
				result.telemetryPath = appendTelemetryEvent(repoRoot, runEv);
			} catch {
				// Telemetry logging is best-effort and must never fail a completed swarm run.
			}
		}

		onProgress?.({
			phase: "done",
			message: aborted
				? "Swarm cancelled — no candidate selected or applied."
				: winner
					? `Swarm finished: winner ${winner.id} (${winner.churnLoc} LOC, fit=${winner.fitness})`
					: "Swarm finished with no candidate patches.",
		});

		return result;
	} finally {
		signal?.removeEventListener("abort", onOuterAbortForRubric);
		if (eagerRubricPromise && !eagerRubricConsumed) {
			eagerRubricAbort.abort();
			await eagerRubricPromise.catch(() => {});
		}
		await pool.dispose();
	}
}
