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
import { getAgentDir, type ReadonlySessionManager } from "@earendil-works/pi-coding-agent";
import {
	computeFitness,
	createSeededRng,
	diffFingerprint,
	isEligibleForAutoApply,
	IslandPopulation,
	selectSeedSpecs,
} from "./archive.ts";
import { classifyNicheWithAxes, selectDefaultAxes } from "./axes.ts";
import { computeCacheHitPct, detectIslandStall, parseJudgeChoice } from "./helpers.ts";
import {
	getPromptComponentIdMap,
	getTaskPreset,
	resolvePromptPack,
} from "./prompts/index.ts";

export { computeCacheHitPct, detectIslandStall, parseJudgeChoice };
import {
	addUsage,
	createSwarmModelRuntime,
	emptyUsage,
	hasSubstantialLiveContext,
	resolveSwarmModel,
	runForkedPiSession,
	snapshotBranchEntries,
	type TrunkSnapshot,
} from "./session-fork.ts";
import { detectTestCommand, runVerificationGate } from "./test-gate.ts";
import { writeSwarmRunTrace } from "./trace.ts";
import type {
	CandidateElite,
	GenerationSummary,
	SwarmConfig,
	SwarmOperator,
	SwarmProgressEvent,
	SwarmResult,
	TokenUsageSummary,
	WorkerOutcome,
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
	const modelId = `${model.provider}/${model.id}`;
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
	const axesUsed =
		config.evolution.axes && config.evolution.axes.length > 0
			? config.evolution.axes
			: selectDefaultAxes(preset, totalEvals, islandsUsed);

	const rng =
		config.evolution.rngSeed !== undefined ? createSeededRng(config.evolution.rngSeed) : Math.random;

	const population = new IslandPopulation(islandsUsed);
	const outcomes: WorkerOutcome[] = [];
	const generationSummaries: GenerationSummary[] = [];
	let totalUsage = emptyUsage();
	let generationsRun = 0;
	let aborted = Boolean(signal?.aborted);

	try {
		const worktrees = await pool.allocateSlots(config.branches);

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
				thinkingLevel,
				projectTrusted,
				mode: "meta_prompt",
				prompt: metaGenPrompt,
				maxTurns: 1,
				trunk,
				signal,
			});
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

					const runRes = await runForkedPiSession({
						repoRoot,
						worktreeDir: wt.dir,
						modelRuntime,
						model,
						thinkingLevel,
						projectTrusted,
						mode: "worker",
						prompt: job.prompt,
						maxTurns: config.maxWorkerTurns,
						trunk,
						signal,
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

					const gate = await runVerificationGate(
						wt.dir,
						repoRoot,
						effectiveVerification,
						signal,
						wt.buildDir,
					);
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

					const niche = classifyNicheWithAxes({ diff, filesTouched, churnLoc }, axesUsed);
					const fitness = computeFitness(gate, churnLoc, preset.fitnessWeights);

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
						gate,
						fitness,
						niche,
						summary: runRes.finalText.trim().slice(0, 600),
						usage: runRes.usage,
						wallMs: Date.now() - t0,
					};

					const status: WorkerOutcome["status"] =
						gate.executed && gate.passed
							? "passed"
							: !gate.compiled
								? "compile_failed"
								: gate.executed || gate.checkExecuted
									? "compiled"
									: "edited";

					workerStates[idx].status = runRes.error ? "failed" : "done";
					emitGenProgress(`Gen ${gen}: finished ${job.id} (${status}, fit=${fitness})`);

					return {
						job,
						aborted: false,
						candidate: elite,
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

			const settled = await Promise.allSettled(jobs.map((job, idx) => evaluateOneJob(job, idx)));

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

			for (const item of evaluated) {
				if (item.aborted) aborted = true;
				totalUsage = addUsage(totalUsage, item.outcome.usage);
				operatorsUsed[item.job.operator] = (operatorsUsed[item.job.operator] ?? 0) + 1;

				if (item.candidate && !item.aborted) {
					const existingBefore = population.findByFingerprint(item.candidate.fingerprint);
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
		const seeds = selectSeedSpecs(config.branches, seedSource);

		const gen0Jobs: WorkerJob[] = seeds.map((sp, idx) => {
			const islandId = idx % islandsUsed;
			return {
				slot: idx,
				islandId,
				id: `g0_i${islandId}_${sp.name}`,
				branchName: sp.name,
				label: sp.label,
				generation: 0,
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
			};
		});

		let prevStall = await executeGeneration(0, gen0Jobs, 0);

		// ------------------------------------------------------------------
		// Generations 1..R: CodeEvolve Loop (Migrate, Depth, Crossover, Meta)
		// ------------------------------------------------------------------
		for (let gen = 1; gen <= config.rounds; gen++) {
			if (aborted || signal?.aborted) break;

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

			const isFinalRound = gen === config.rounds;
			const jobs: WorkerJob[] = [];
			const anyCompiled = population.allCandidates.some((c) => c.gate.compiled);
			const allowMetaThisRound = config.evolution.stallMetaPrompt && (!isFinalRound || !anyCompiled);

			// Track how many Meta-Prompting slots each stalled island has received this round
			// so exploration targets stalled islands fairly instead of always slots 0..k.
			const metaCountByIsland = new Map<number, number>();
			const nonMetaCountByIsland = new Map<number, number>();

			for (let slot = 0; slot < config.branches; slot++) {
				if (aborted || signal?.aborted) break;
				const islandId = slot % islandsUsed;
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

				const islStalled = prevStall.stalledIslands.has(islandId);
				const metaUsedHere = metaCountByIsland.get(islandId) ?? 0;
				// Give each stalled island at least 1 Meta-Prompting slot (up to half of its slots).
				const slotsForThisIsland = Math.ceil((config.branches - islandId) / islandsUsed);
				const maxMetaForIsland = Math.max(1, Math.floor(slotsForThisIsland / 2));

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

		const finalists = population.topForSelection(3);
		let winner: CandidateElite | null = null;
		let selectionMethod: SwarmResult["selectionMethod"] = "none";
		let judgeReasoning = "";
		let judgeError: string | undefined;

		if (!aborted) {
			if (finalists.length === 1) {
				winner = finalists[0];
				selectionMethod = "sole_elite";
			} else if (finalists.length >= 2) {
				onProgress?.({
					phase: "judge",
					message: `Judging top ${finalists.length} candidate implementations...`,
				});
				const idList = finalists.map((c) => c.id);
				const judgePrompt = promptPack.judge.render({
					task: config.task,
					preset,
					candidates: finalists,
					constraints: config.constraints,
				});

				const judgeRes = await runForkedPiSession({
					repoRoot,
					worktreeDir: worktrees[0].dir,
					modelRuntime,
					model,
					thinkingLevel,
					projectTrusted,
					mode: "judge",
					prompt: judgePrompt,
					maxTurns: 1,
					trunk,
					signal,
				});
				totalUsage = addUsage(totalUsage, judgeRes.usage);

				if (judgeRes.aborted || signal?.aborted) {
					aborted = true;
				} else if (judgeRes.error || !judgeRes.finalText.trim()) {
					judgeError = judgeRes.error ?? "Judge produced empty response";
					winner = finalists[0];
					selectionMethod = "top_fitness";
				} else {
					judgeReasoning = judgeRes.finalText.trim();
					const chosenId = parseJudgeChoice(judgeReasoning, idList);
					if (chosenId) {
						winner = finalists.find((c) => c.id === chosenId) ?? finalists[0];
						selectionMethod = "judge";
					} else {
						judgeError = `Judge response did not contain a valid \`WINNER: <id>\` line; fell back to top fitness.`;
						winner = finalists[0];
						selectionMethod = "top_fitness";
					}
				}
			}
		}

		const winnerEligibleForAutoApply =
			!aborted && isEligibleForAutoApply(winner, effectiveVerification);

		const alternatives = population.allCandidates
			.filter((c) => !winner || c.id !== winner.id)
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));

		const result: SwarmResult = {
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
			axesUsed,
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
		};

		if (config.saveTrace) {
			try {
				result.tracePath = writeSwarmRunTrace(repoRoot, config.traceDir, config, result);
			} catch (err) {
				result.traceError = err instanceof Error ? err.message : String(err);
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
		await pool.dispose();
	}
}
