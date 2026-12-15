/**
 * Evolutionary shared-trunk session-fork swarm orchestrator.
 *
 * Stages:
 *   0. Shared Exploration Trunk: either forks directly off the user's live Pi session
 *      (`live` / non-empty `auto`) or runs 1 read-only Scout session (`scout` / empty `auto`).
 *   1. Gen 0 Parallel Forks: spawns `N` isolated git-worktree Pi workers from the exact
 *      same shared trunk with diverse engineering directives (`minimal`, `idiomatic`,
 *      `edge_hardened`, `structural`, ...).
 *   2. Verification & MAP-Elites Archive: runs the verification test gate (when enabled),
 *      deduplicates diffs, and stores passing & stepping-stone elites by `(churn, scope)`.
 *   3. Gen 1..R Refinement: mutates failing stepping stones, polishes a lone passing elite,
 *      or recombines two distinct passing elites.
 *   4. Forked Judge Selection: zero-tool judge call forked off the shared trunk picks the
 *      cleanest, most spec-faithful winner.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { getAgentDir, ModelRuntime, type ReadonlySessionManager } from "@earendil-works/pi-coding-agent";
import {
	classifyNiche,
	computeFitness,
	diffFingerprint,
	formatNiche,
	MapElitesArchive,
	selectSeedSpecs,
} from "./archive.ts";
import {
	addUsage,
	emptyUsage,
	hasSubstantialLiveContext,
	resolveSwarmModel,
	runForkedPiSession,
	snapshotBranchEntries,
	type TrunkSnapshot,
} from "./session-fork.ts";
import { detectTestCommand, runTestGate } from "./test-gate.ts";
import type {
	CandidateElite,
	SwarmConfig,
	SwarmOperator,
	SwarmProgressEvent,
	SwarmResult,
	WorkerOutcome,
} from "./types.ts";
import { type ManagedWorktree, WorktreePool } from "./worktree.ts";

export interface RunSwarmOptions {
	cwd: string;
	config: SwarmConfig;
	activeModel?: Model<any>;
	activeThinking?: ThinkingLevel;
	liveSessionManager?: ReadonlySessionManager;
	signal?: AbortSignal;
	onProgress?: (event: SwarmProgressEvent) => void;
}

interface WorkerJob {
	slot: number;
	id: string;
	branchName: string;
	label: string;
	generation: number;
	operator: SwarmOperator;
	parents: string[];
	baseDiff?: string;
	prompt: string;
}

function parseJudgeChoice(responseText: string, candidateIds: readonly string[]): string {
	const lines = responseText.split("\n");
	for (const line of lines.slice(0, 6)) {
		const m = line.match(/WINNER\s*:\s*([A-Za-z0-9_.-]+)/i);
		if (m) {
			const picked = m[1].trim();
			const exact = candidateIds.find((id) => id.toLowerCase() === picked.toLowerCase());
			if (exact) return exact;
		}
	}
	for (const id of candidateIds) {
		if (responseText.includes(id)) return id;
	}
	return candidateIds[0];
}

function computeCacheHitPct(input: number, cacheRead: number): number {
	const total = input + cacheRead;
	if (total <= 0) return 0;
	return Number(((100 * cacheRead) / total).toFixed(1));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runForkSwarm(options: RunSwarmOptions): Promise<SwarmResult> {
	const { cwd, config, activeModel, activeThinking, liveSessionManager, signal, onProgress } = options;
	const startedAt = Date.now();

	const modelRuntime = await ModelRuntime.create({ agentDir: getAgentDir() });
	const model = await resolveSwarmModel(modelRuntime, activeModel, config.modelOverride);
	const modelId = `${model.provider}/${model.id}`;
	const thinkingLevel = config.thinkingOverride ?? activeThinking;

	const pool = await WorktreePool.create(cwd);
	const repoRoot = pool.repoRoot;
	const testCommand =
		config.testCommand === undefined ? detectTestCommand(repoRoot) : config.testCommand;

	const archive = new MapElitesArchive();
	const outcomes: WorkerOutcome[] = [];
	let totalUsage = emptyUsage();
	let generationsRun = 0;
	let aborted = false;

	try {
		const worktrees = await pool.allocateSlots(config.branches);

		// ------------------------------------------------------------------
		// Stage 0: Build Shared Exploration Trunk (Live Session or Scout)
		// ------------------------------------------------------------------
		const useLiveTrunk =
			liveSessionManager !== undefined &&
			(config.trunkMode === "live" ||
				(config.trunkMode === "auto" && hasSubstantialLiveContext(liveSessionManager, repoRoot)));

		let trunk: TrunkSnapshot;
		if (useLiveTrunk && liveSessionManager) {
			onProgress?.({
				phase: "trunk",
				message: `Forking directly from live Pi session (${modelId})...`,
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
				message: `Running shared read-only Scout trunk (${modelId})...`,
			});
			const testNote = testCommand ? `Verification command: \`${testCommand}\`` : "Verification: manual/judge review";
			const scoutPrompt = [
				`Task: ${config.task}`,
				testNote,
				"",
				"PHASE 1 — SHARED READ-ONLY EXPLORATION TRUNK:",
				"Do NOT edit files or run bash yet. Use `grep`, `find`, `ls`, and `read` efficiently (2–6 tool calls) to:",
				"1. Locate the exact source files, symbols, and line numbers relevant to the task.",
				"2. Read the exact surrounding code and any key types/interfaces/callers.",
				"3. End with a concise structured summary: exact file paths, line ranges, root cause / design constraints, and edge cases.",
			].join("\n");

			const scoutRes = await runForkedPiSession({
				repoRoot,
				worktreeDir: worktrees[0].dir,
				modelRuntime,
				model,
				thinkingLevel,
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
			if (scoutRes.aborted) {
				aborted = true;
			}
			trunk = {
				repoRoot,
				fileEntries: scoutRes.fileEntries,
				source: "scout",
				turns: scoutRes.turns,
				usage: scoutRes.usage,
			};
		}

		const executeGeneration = async (gen: number, jobs: WorkerJob[]): Promise<void> => {
			if (aborted || signal?.aborted || jobs.length === 0) return;
			generationsRun = Math.max(generationsRun, gen + 1);

			const workerStates = jobs.map((j) => ({
				id: j.id,
				label: j.label,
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

			const runOneJob = async (job: WorkerJob, idx: number): Promise<WorkerOutcome> => {
				// Tiny stagger so shared trunk prefix warms smoothly on local engines.
				if (idx > 0) await sleep(150 * idx);
				const wt: ManagedWorktree = worktrees[job.slot];
				const t0 = Date.now();
				workerStates[idx].status = "running";
				emitGenProgress(`Gen ${gen}: running ${jobs.length} parallel forked workers...`);

				const resetOk = await pool.resetSlot(wt, job.baseDiff);
				if (!resetOk) {
					workerStates[idx].status = "failed";
					return {
						id: job.id,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						status: "error",
						error: "Failed to apply parent diff into isolated worktree",
						usage: emptyUsage(),
						wallMs: Date.now() - t0,
					};
				}

				const runRes = await runForkedPiSession({
					repoRoot,
					worktreeDir: wt.dir,
					modelRuntime,
					model,
					thinkingLevel,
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
					aborted = true;
					workerStates[idx].status = "failed";
					return {
						id: job.id,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						status: "aborted",
						usage: runRes.usage,
						wallMs: Date.now() - t0,
					};
				}

				if (runRes.error) {
					workerStates[idx].status = "failed";
				}

				const { diff, filesTouched, churnLoc } = await pool.extractDiff(wt);
				if (!diff.trim()) {
					workerStates[idx].status = "failed";
					return {
						id: job.id,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						status: runRes.error ? "error" : "no_diff",
						error: runRes.error ?? "Worker produced no repository diff",
						usage: runRes.usage,
						wallMs: Date.now() - t0,
					};
				}

				const fp = diffFingerprint(diff);
				if (archive.isDuplicate(fp)) {
					archive.duplicatesSkipped++;
					workerStates[idx].status = "done";
					return {
						id: job.id,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						status: "duplicate",
						usage: runRes.usage,
						wallMs: Date.now() - t0,
					};
				}

				// Run verification test gate inside this worker's isolated worktree.
				const gate = await runTestGate(wt.dir, repoRoot, testCommand, config.testTimeoutMs, signal);
				const niche = classifyNiche(churnLoc, filesTouched);
				const fitness = computeFitness(gate, churnLoc);

				const elite: CandidateElite = {
					id: job.id,
					branchName: job.branchName,
					generation: gen,
					operator: job.operator,
					parents: job.parents,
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

				const inserted = archive.insert(elite);
				workerStates[idx].status = "done";
				emitGenProgress(`Gen ${gen}: finished ${job.id} (${gate.executed ? (gate.passed ? "PASS" : "FAIL") : "EDITED"})`);

				if (!inserted) {
					return {
						id: job.id,
						branchName: job.branchName,
						generation: gen,
						operator: job.operator,
						status: "duplicate",
						usage: runRes.usage,
						wallMs: elite.wallMs,
					};
				}

				return {
					id: job.id,
					branchName: job.branchName,
					generation: gen,
					operator: job.operator,
					status: gate.executed && gate.passed ? "passed" : "compiled_or_edited",
					elite,
					usage: runRes.usage,
					wallMs: elite.wallMs,
				};
			};

			const genOutcomes = await Promise.all(jobs.map((job, idx) => runOneJob(job, idx)));
			for (const o of genOutcomes) {
				totalUsage = addUsage(totalUsage, o.usage);
				outcomes.push(o);
			}
		};

		// ------------------------------------------------------------------
		// Generation 0: Diverse Parallel Seed Branches
		// ------------------------------------------------------------------
		const seeds = selectSeedSpecs(config.branches);
		const verifyInstruction = testCommand
			? `Verify your fix with \`bash\` (\`${testCommand}\`).`
			: "Verify your changes compile/typecheck cleanly if applicable.";

		const gen0Jobs: WorkerJob[] = seeds.map((sp, idx) => ({
			slot: idx,
			id: `g0_${sp.name}`,
			branchName: sp.name,
			label: sp.label,
			generation: 0,
			operator: "seed",
			parents: [],
			prompt: [
				`PHASE 2 — FORKED IMPLEMENTATION BRANCH (${sp.label}):`,
				`Task: ${config.task}`,
				`Directive: ${sp.directive}`,
				"You inherit the exploration context above. Only read additional files if strictly needed.",
				`Apply your changes directly using \`edit\` / \`write\`. ${verifyInstruction}`,
				"Finish with a 2–3 line summary of your exact change and verification result.",
			].join("\n"),
		}));

		await executeGeneration(0, gen0Jobs);

		// ------------------------------------------------------------------
		// Generations 1..R: MAP-Elites Mutate / Polish / Recombine
		// ------------------------------------------------------------------
		let didPassingRecombine = false;
		for (let gen = 1; gen <= config.rounds; gen++) {
			if (aborted || signal?.aborted) break;
			const passingTop = archive.topPassingDistinct(2);
			const steppingTop = archive.topSteppingStones(2);

			// If tests are disabled (judge-only mode), 1 refinement round polishes/combines top 2 designs.
			if (testCommand === null && steppingTop.length >= 2) {
				const [pa, pb] = steppingTop;
				const jobs: WorkerJob[] = [
					{
						slot: 0,
						id: `g${gen}_synth_lean`,
						branchName: "recombiner",
						label: "Synthesize Lean",
						generation: gen,
						operator: "recombine",
						parents: [pa.id, pb.id],
						prompt: [
							`Multi-Parent Synthesis (Gen ${gen}) for task: ${config.task}`,
							`=== CANDIDATE A (${pa.id}, ${pa.churnLoc} LOC) ===\n\`\`\`diff\n${pa.diff.slice(0, 2200)}\n\`\`\``,
							`=== CANDIDATE B (${pb.id}, ${pb.churnLoc} LOC) ===\n\`\`\`diff\n${pb.diff.slice(0, 2200)}\n\`\`\``,
							"Synthesize the cleanest, leanest hybrid combining the best design ideas of both candidates. Apply directly via `edit` and summarize.",
						].join("\n\n"),
					},
				];
				await executeGeneration(gen, jobs);
				break;
			}

			if (passingTop.length >= 2) {
				if (didPassingRecombine) break;
				const [pa, pb] = passingTop;
				const recombCount = Math.min(2, config.branches);
				const goals = [
					"Synthesize the MINIMAL, cleanest hybrid combining Parent A's leanness with Parent B's completeness.",
					"Synthesize the MOST ROBUST, idiomatic hybrid taking the strongest edge-case handling from both parents.",
				];
				const jobs: WorkerJob[] = Array.from({ length: recombCount }, (_, rIdx) => ({
					slot: rIdx,
					id: `g${gen}_recomb_${rIdx + 1}`,
					branchName: "recombiner",
					label: rIdx === 0 ? "Recombine Lean" : "Recombine Robust",
					generation: gen,
					operator: "recombine" as const,
					parents: [pa.id, pb.id],
					prompt: [
						`Multi-Parent Recombination (Gen ${gen}): BOTH parents below PASS \`${testCommand}\`!`,
						`=== PARENT A (${pa.id}, ${pa.churnLoc} LOC, niche=${formatNiche(pa.niche)}) ===\n\`\`\`diff\n${pa.diff.slice(0, 2200)}\n\`\`\``,
						`=== PARENT B (${pb.id}, ${pb.churnLoc} LOC, niche=${formatNiche(pb.niche)}) ===\n\`\`\`diff\n${pb.diff.slice(0, 2200)}\n\`\`\``,
						`Goal: ${goals[rIdx]}`,
						`Apply the synthesized patch in this clean worktree via \`edit\`, verify with \`bash\` (\`${testCommand}\`), and summarize.`,
					].join("\n\n"),
				}));
				await executeGeneration(gen, jobs);
				didPassingRecombine = true;
				break;
			}

			const jobs: WorkerJob[] = [];
			if (passingTop.length === 1) {
				const win = passingTop[0];
				const polishGoals = [
					"Tighten and simplify this passing implementation to reduce churn while keeping all tests green.",
					"Harden edge cases and improve clarity while keeping all tests green.",
				];
				for (let p = 0; p < Math.min(2, config.branches); p++) {
					jobs.push({
						slot: p,
						id: `g${gen}_polish_${p + 1}`,
						branchName: "polish",
						label: p === 0 ? "Polish Lean" : "Polish Robust",
						generation: gen,
						operator: "polish",
						parents: [win.id],
						baseDiff: win.diff,
						prompt: [
							`Current Passing Elite (${win.id}, ${win.churnLoc} LOC) is ALREADY applied in your worktree:`,
							`\`\`\`diff\n${win.diff.slice(0, 2200)}\n\`\`\``,
							`Goal: ${polishGoals[p]}`,
							`Refine via \`edit\`, verify with \`bash\` (\`${testCommand}\`), and summarize.`,
						].join("\n\n"),
					});
				}
				for (let slot = jobs.length; slot < config.branches; slot++) {
					const st = steppingTop.length > 0 ? steppingTop[slot % steppingTop.length] : undefined;
					if (st) {
						jobs.push({
							slot,
							id: `g${gen}_alt_${slot - 1}`,
							branchName: seeds[slot % seeds.length].name,
							label: `Fix ${st.id}`,
							generation: gen,
							operator: "mutate",
							parents: [st.id],
							baseDiff: st.diff,
							prompt: [
								`Stepping-Stone Parent (${st.id}, passed=${st.gate.testsPassedCount}, failed=${st.gate.testsFailedCount}) is ALREADY applied in your worktree:`,
								`\`\`\`diff\n${st.diff.slice(0, 1800)}\n\`\`\``,
								`Test failure:\n\`\`\`\n${st.gate.outputTail}\n\`\`\``,
								`Fix every failure via \`read\`/\`edit\` and verify with \`bash\` (\`${testCommand}\`) into a DISTINCT passing solution.`,
							].join("\n\n"),
						});
					} else {
						jobs.push({
							slot,
							id: `g${gen}_alt_${slot - 1}`,
							branchName: seeds[slot % seeds.length].name,
							label: `Alt Design #${slot}`,
							generation: gen,
							operator: "mutate",
							parents: [],
							prompt: [
								`Task: ${config.task}`,
								`Propose a structurally different passing implementation from:\n\`\`\`diff\n${win.diff.slice(0, 1600)}\n\`\`\``,
								`Apply via \`edit\` and verify with \`bash\` (\`${testCommand}\`).`,
							].join("\n\n"),
						});
					}
				}
			} else {
				for (let slot = 0; slot < config.branches; slot++) {
					const sp = seeds[slot % seeds.length];
					if (steppingTop.length >= 2 && slot >= Math.ceil(config.branches / 2)) {
						const [pa, pb] = steppingTop;
						jobs.push({
							slot,
							id: `g${gen}_xover_${slot}`,
							branchName: sp.name,
							label: `Crossover #${slot}`,
							generation: gen,
							operator: "recombine",
							parents: [pa.id, pb.id],
							prompt: [
								`Stepping-Stone Crossover (Gen ${gen}): combine the working parts of Parent A & B while fixing BOTH failures!`,
								`=== PARENT A (${pa.id}, passed=${pa.gate.testsPassedCount}, failed=${pa.gate.testsFailedCount}) ===\n\`\`\`diff\n${pa.diff.slice(0, 1600)}\n\`\`\`\nFailure A:\n\`\`\`\n${pa.gate.outputTail.slice(0, 900)}\n\`\`\``,
								`=== PARENT B (${pb.id}, passed=${pb.gate.testsPassedCount}, failed=${pb.gate.testsFailedCount}) ===\n\`\`\`diff\n${pb.diff.slice(0, 1600)}\n\`\`\`\nFailure B:\n\`\`\`\n${pb.gate.outputTail.slice(0, 900)}\n\`\`\``,
								`Inspect any missing symbols with \`read\`/\`grep\`, apply one clean combined fix via \`edit\`, and verify with \`bash\` (\`${testCommand}\`).`,
							].join("\n\n"),
						});
					} else if (steppingTop.length > 0) {
						const parent = steppingTop[slot % steppingTop.length];
						jobs.push({
							slot,
							id: `g${gen}_mut_${slot + 1}`,
							branchName: sp.name,
							label: `Mutate ${parent.id}`,
							generation: gen,
							operator: "mutate",
							parents: [parent.id],
							baseDiff: parent.diff,
							prompt: [
								`Targeted Repair (Gen ${gen}): stepping stone ${parent.id} (passed=${parent.gate.testsPassedCount}, failed=${parent.gate.testsFailedCount}) is ALREADY applied in your worktree:`,
								`\`\`\`diff\n${parent.diff.slice(0, 2000)}\n\`\`\``,
								`Exact compiler / test failure:\n\`\`\`\n${parent.gate.outputTail}\n\`\`\``,
								`Inspect any referenced symbols with \`grep\`/\`read\`, fix EVERY failure via \`edit\`, and verify with \`bash\` (\`${testCommand}\`).`,
							].join("\n\n"),
						});
					} else {
						jobs.push({
							slot,
							id: `g${gen}_reseed_${slot + 1}`,
							branchName: sp.name,
							label: `Reseed ${sp.label}`,
							generation: gen,
							operator: "seed",
							parents: [],
							prompt: [
								`Previous branch produced no repository edit for task: ${config.task}`,
								`Directive (${sp.label}): ${sp.directive}`,
								`Read the exact target lines, apply your fix with \`edit\`, and ${verifyInstruction}`,
							].join("\n"),
						});
					}
				}
			}

			await executeGeneration(gen, jobs);
		}

		// ------------------------------------------------------------------
		// Final Selection: Forked Zero-Tool Judge over Top Elites
		// ------------------------------------------------------------------
		const finalists = archive.topForSelection(3);
		let winner: CandidateElite | null = null;
		let selectionMethod: SwarmResult["selectionMethod"] = "none";
		let judgeReasoning = "";

		if (finalists.length === 1) {
			winner = finalists[0];
			selectionMethod = "sole_elite";
		} else if (finalists.length >= 2 && !aborted && !signal?.aborted) {
			onProgress?.({
				phase: "judge",
				message: `Judging top ${finalists.length} candidate implementations...`,
			});
			const candBlocks = finalists.map(
				(c) =>
					`=== ${c.id} (op=${c.operator}, niche=${formatNiche(c.niche)}, churn=${c.churnLoc} LOC, ${c.gate.executed ? (c.gate.passed ? "TESTS PASS" : `TESTS FAIL ${c.gate.testsPassedCount}/${c.gate.testsPassedCount + c.gate.testsFailedCount}`) : "NO AUTO-TEST"}) ===\n` +
					`Files: ${c.filesTouched.join(", ")}\n` +
					`\`\`\`diff\n${c.diff.slice(0, 2400)}\n\`\`\``,
			);
			const idList = finalists.map((c) => c.id);
			const judgePrompt = [
				`Do NOT call any tools. Compare the ${finalists.length} candidate implementations for: ${config.task}`,
				"Pick the cleanest, most correct, minimal, idiomatic solution with the fewest edge-case risks.",
				"",
				...candBlocks,
				"",
				`Start your very first line with: \`WINNER: <id>\` where <id> is one of: ${idList.join(", ")}.`,
				"Then give 2–4 concise bullet points comparing the candidates.",
			].join("\n");

			const judgeRes = await runForkedPiSession({
				repoRoot,
				worktreeDir: worktrees[0].dir,
				modelRuntime,
				model,
				thinkingLevel,
				mode: "judge",
				prompt: judgePrompt,
				maxTurns: 1,
				trunk,
				signal,
			});
			totalUsage = addUsage(totalUsage, judgeRes.usage);
			judgeReasoning = judgeRes.finalText.trim();
			const chosenId = parseJudgeChoice(judgeReasoning, idList);
			winner = finalists.find((c) => c.id === chosenId) ?? finalists[0];
			selectionMethod = judgeReasoning ? "judge" : "top_fitness";
		}

		const alternatives = archive.allCandidates
			.filter((c) => !winner || c.id !== winner.id)
			.sort((a, b) => b.fitness - a.fitness);

		onProgress?.({
			phase: "done",
			message: winner
				? `Swarm finished: winner ${winner.id} (${winner.churnLoc} LOC)`
				: "Swarm finished with no candidate patches.",
		});

		return {
			task: config.task,
			repoRoot,
			modelId,
			trunkSource: trunk.source,
			trunkTurns: trunk.turns,
			testCommand,
			generationsRun,
			workersTotal: outcomes.length,
			uniqueCandidates: archive.allCandidates.length,
			duplicatesSkipped: archive.duplicatesSkipped,
			passingCount: archive.allPassing.length,
			winner,
			alternatives,
			selectionMethod,
			judgeReasoning,
			outcomes,
			totalUsage,
			cacheHitPct: computeCacheHitPct(totalUsage.input, totalUsage.cacheRead),
			wallMs: Date.now() - startedAt,
			aborted,
		};
	} finally {
		await pool.dispose();
	}
}
