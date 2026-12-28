/**
 * Structured JSON experiment trace exporter for `@inkling/pi-fork-swarm`.
 *
 * Records complete experimental inputs (baseline commit + dirty fingerprint,
 * resolved config, prompt pack & component IDs, axes, islands), EVERY attempted
 * worker outcome (including failures, duplicates, no-diff, and aborts), and the
 * complete individual lineage graph (zero dangling parent IDs across islands).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { slugifyPlanName } from "./config.ts";
import type { SwarmConfig, SwarmResult } from "./types.ts";

export interface SwarmRunTrace {
	version: 3;
	runId?: string;
	timestamp: string;
	task: string;
	modelId: string;
	baseline: {
		headCommit: string;
		fingerprint: string;
	};
	preset: SwarmResult["preset"];
	promptPack: string;
	promptComponentIds: Record<string, string>;
	planPath?: string;
	config: {
		branches: number;
		rounds: number;
		islands: number;
		migrationInterval: number;
		migrationCount: number;
		ancestorDepthK: number;
		inspirationCountIota: number;
		stallMetaPrompt: boolean;
		rngSeed?: number;
		trunkMode: string;
		trunkSource: "live" | "scout";
		trunkTurns: number;
		maxWorkerTurns: number;
		maxScoutTurns: number;
		checkCommand: string | null;
		testCommand: string | null;
		benchCommand: string | null;
		benchMetricRegex?: string;
		benchGoal?: "higher" | "lower";
		timeoutMs: number;
		constraints: string[];
		focusPaths: string[];
		axes: SwarmResult["axesUsed"];
	};
	metrics: {
		wallMs: number;
		aborted: boolean;
		cacheHitPct: number;
		totalUsage: SwarmResult["totalUsage"];
		workersTotal: number;
		uniqueCandidates: number;
		duplicatesSkipped: number;
		passingCount: number;
		selectionMethod: SwarmResult["selectionMethod"];
		winnerId: string | null;
		winnerFitness: number | null;
		winnerEligibleForAutoApply: boolean;
	};
	generations: SwarmResult["generationSummaries"];
	attempts: Array<{
		id: string;
		islandId: number;
		generation: number;
		operator: string;
		status: string;
		duplicateOf?: string;
		error?: string;
		wallMs: number;
		usage: SwarmResult["totalUsage"];
	}>;
	lineage: Array<{
		id: string;
		islandId: number;
		generation: number;
		operator: string;
		parents: string[];
		fingerprint: string;
		niche: string;
		fitness: number;
		compiled: boolean;
		passed: boolean;
		testsPassed: number;
		testsFailed: number;
		benchMetric: number | null;
		churnLoc: number;
		filesTouched: string[];
		strategyPrompt: string;
		wallMs: number;
	}>;
	judgeReasoning: string;
	judgeError?: string;
	diagnostics?: SwarmResult["diagnostics"];
}

export function writeSwarmRunTrace(
	repoRoot: string,
	traceDir: string,
	config: SwarmConfig,
	result: SwarmResult,
): string {
	const resolvedDir = path.isAbsolute(traceDir) ? traceDir : path.join(repoRoot, traceDir);
	fs.mkdirSync(resolvedDir, { recursive: true });

	const now = new Date();
	const stamp = now.toISOString().replace(/[:.]/g, "-");
	const slug = slugifyPlanName(config.task).slice(0, 32);
	const outPath = path.join(resolvedDir, `${stamp}-${slug}.json`);

	// Export `allIndividuals` (every inserted ID across all islands) so parent IDs never dangle.
	const lineageNodes =
		result.allIndividuals.length > 0
			? result.allIndividuals
			: result.winner
				? [result.winner, ...result.alternatives]
				: result.alternatives;

	const trace: SwarmRunTrace = {
		version: 3,
		runId: result.runId,
		timestamp: now.toISOString(),
		task: result.task,
		modelId: result.modelId,
		baseline: {
			headCommit: result.baselineHeadCommit,
			fingerprint: result.baselineFingerprint,
		},
		preset: result.preset,
		promptPack: result.promptPack,
		promptComponentIds: result.promptComponentIds,
		planPath: config.planPath,
		config: {
			branches: config.branches,
			rounds: config.rounds,
			islands: result.islandsUsed,
			migrationInterval: config.evolution.migrationInterval,
			migrationCount: config.evolution.migrationCount,
			ancestorDepthK: config.evolution.ancestorDepthK,
			inspirationCountIota: config.evolution.inspirationCountIota,
			stallMetaPrompt: config.evolution.stallMetaPrompt,
			rngSeed: config.evolution.rngSeed,
			trunkMode: config.trunkMode,
			trunkSource: result.trunkSource,
			trunkTurns: result.trunkTurns,
			maxWorkerTurns: config.maxWorkerTurns,
			maxScoutTurns: config.maxScoutTurns,
			checkCommand: result.checkCommand,
			testCommand: result.testCommand,
			benchCommand: result.benchCommand,
			benchMetricRegex: config.verification.benchMetricRegex,
			benchGoal: config.verification.benchGoal,
			timeoutMs: config.verification.timeoutMs,
			constraints: config.constraints,
			focusPaths: config.focusPaths,
			axes: result.axesUsed,
		},
		metrics: {
			wallMs: result.wallMs,
			aborted: result.aborted,
			cacheHitPct: result.cacheHitPct,
			totalUsage: result.totalUsage,
			workersTotal: result.workersTotal,
			uniqueCandidates: result.uniqueCandidates,
			duplicatesSkipped: result.duplicatesSkipped,
			passingCount: result.passingCount,
			selectionMethod: result.selectionMethod,
			winnerId: result.winner?.id ?? null,
			winnerFitness: result.winner?.fitness ?? null,
			winnerEligibleForAutoApply: result.winnerEligibleForAutoApply,
		},
		generations: result.generationSummaries,
		attempts: result.outcomes.map((o) => ({
			id: o.id,
			islandId: o.islandId,
			generation: o.generation,
			operator: o.operator,
			status: o.status,
			duplicateOf: o.duplicateOf,
			error: o.error,
			wallMs: o.wallMs,
			usage: o.usage,
		})),
		lineage: lineageNodes.map((c) => ({
			id: c.id,
			islandId: c.islandId,
			generation: c.generation,
			operator: c.operator,
			parents: c.parents,
			fingerprint: c.fingerprint,
			niche: c.niche.key,
			fitness: c.fitness,
			compiled: c.gate.compiled,
			passed: c.gate.passed,
			testsPassed: c.gate.testsPassedCount,
			testsFailed: c.gate.testsFailedCount,
			benchMetric: c.gate.benchMetric,
			churnLoc: c.churnLoc,
			filesTouched: c.filesTouched,
			strategyPrompt: c.strategyPrompt,
			wallMs: c.wallMs,
		})),
		judgeReasoning: result.judgeReasoning,
		judgeError: result.judgeError,
		...(result.diagnostics ? { diagnostics: result.diagnostics } : {}),
	};

	fs.writeFileSync(outPath, `${JSON.stringify(trace, null, 2)}\n`, "utf-8");
	return outPath;
}
