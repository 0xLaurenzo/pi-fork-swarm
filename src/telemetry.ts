/**
 * Diagnostics Logging v3: Chokepoint Telemetry & VCS-Agnostic Outcome Schema (Issue #12).
 *
 * Appends compact, structured JSONL events to `.pi/swarm-telemetry.jsonl`:
 *   1. `run`     — 5-layer chokepoint telemetry emitted once per swarm execution
 *   2. `apply`   — live human acceptance signal (`applied_winner` vs `applied_alternative` vs `skipped`)
 *   3. `rate`    — optional lightweight follow-up rating (`good` | `edited` | `reverted`)
 *   4. `outcome` — external VCS/CI ground truth synced via pluggable `OutcomeProvider` (`git_local` / `github`)
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { splitDiffProdAndTest } from "./cross-test.ts";
import { computeDiffJaccardDistance, hasProductionFileEdit } from "./dynamic-archive.ts";
import { computeCacheHitPct } from "./helpers.ts";
import type { PhaseWallBreakdown, SwarmConfig, SwarmResult, TokenUsageSummary } from "./types.ts";

export const DEFAULT_TELEMETRY_REL_PATH = ".pi/swarm-telemetry.jsonl";

export type TelemetryUserAction =
	| "applied_winner"
	| "applied_alternative"
	| "auto_applied"
	| "skipped"
	| "aborted";

export type TelemetryRating = "good" | "edited" | "reverted";

export interface SwarmRunTelemetryEvent {
	kind: "run";
	version: 3;
	runId: string;
	timestamp: string;
	repoBranch?: string;
	baseCommit: string;
	task: string;
	preset: SwarmResult["preset"];
	promptPack: string;
	models: {
		coordinator: string;
		worker: string;
		judge: string;
	};
	topology: {
		branches: number;
		rounds: number;
		islands: number;
		archiveMode: string;
		islandScheduler: string;
		cellFillMode: string;
		crossTestJudge: boolean;
		agenticRubricJudge: boolean;
	};
	// A. Latency & Critical Path
	phaseWallMs: PhaseWallBreakdown & { totalMs: number };
	stragglerRatioByGen: number[];
	workerTimeSplitMs: {
		llmWaitMs: number;
		bashExecMs: number;
		fileToolMs: number;
	};
	hitMaxTurnsRate: {
		workers: number;
		rubric: boolean;
	};
	// B. Cost & KV-Cache Efficiency
	cacheHitByPhase: {
		scout: number;
		gen0: number;
		gen1Plus: number;
		classifier: number;
		metaPrompt: number;
		agenticRubric: number;
		judge: number;
		overall: number;
	};
	totalCostUsd: number;
	wastedOutputTokenRatio: number;
	costPerUniquePassingUsd: number | null;
	avgPreEditWorkerTurns: number;
	// C. Search & Archive Health
	archiveFillByGen: number[];
	occupiedCells: number;
	targetCells: number;
	executionFunnel: {
		prodEditRate: number;
		compiledRate: number;
		passedLocalTestRate: number;
		uniqueRate: number;
	};
	meanPairwiseProdJaccard: number | null;
	winnerProvenance: {
		id: string;
		generation: number;
		operator: string;
		branchName: string;
		wasUnseeded: boolean;
		churnLoc: number;
		fitness: number;
	} | null;
	// D. Verification & Judge Discriminative Power
	testGateFlatness: number;
	crossTestStats: {
		uniqueSuites: number;
		pairsExecuted: number;
		compatibleRuns: number;
		siblingFailures: number;
		killRate: number;
		incompatRate: number;
	} | null;
	selectionMethod: SwarmResult["selectionMethod"];
	judgePickedNonTopFitness: boolean;
	aborted: boolean;
	candidates: Array<{
		id: string;
		fingerprint: string;
		churnLoc: number;
		filesTouched: string[];
		passed: boolean;
	}>;
}

export interface SwarmApplyTelemetryEvent {
	kind: "apply";
	version: 3;
	runId: string;
	timestamp: string;
	userAction: TelemetryUserAction;
	appliedCandidateId: string | null;
	appliedFingerprint: string | null;
	appliedChurnLoc: number | null;
	appliedFiles: string[];
	userAgreedWithJudge: boolean | null;
	note?: string;
}

export interface SwarmRateTelemetryEvent {
	kind: "rate";
	version: 3;
	runId: string;
	timestamp: string;
	rating: TelemetryRating;
	note?: string;
}

export interface SwarmOutcomeEvent {
	kind: "outcome";
	version: 3;
	runId: string;
	timestamp: string;
	provider: "git_local" | "github" | "custom";
	status: "merged" | "closed_unmerged" | "open";
	ciStatus: "pass" | "fail" | "unknown";
	failedChecks: string[];
	humanFixupLoc: number;
	reviewThreads?: number;
	ref?: string;
}

export type SwarmTelemetryEvent =
	| SwarmRunTelemetryEvent
	| SwarmApplyTelemetryEvent
	| SwarmRateTelemetryEvent
	| SwarmOutcomeEvent;

export interface PendingRunForOutcome {
	run: SwarmRunTelemetryEvent;
	apply: SwarmApplyTelemetryEvent;
}

export interface OutcomeProvider {
	readonly name: "git_local" | "github" | "custom";
	syncOutcomes(repoRoot: string, pending: readonly PendingRunForOutcome[]): Promise<SwarmOutcomeEvent[]>;
}

export function generateRunId(now: Date = new Date()): string {
	const yyyy = now.getUTCFullYear();
	const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(now.getUTCDate()).padStart(2, "0");
	const hex = randomBytes(3).toString("hex");
	return `swm_${yyyy}${mm}${dd}_${hex}`;
}

function round(n: number, digits = 3): number {
	const p = 10 ** digits;
	return Math.round(n * p) / p;
}

function safeRate(num: number, den: number): number {
	return den > 0 ? round(num / den, 4) : 0;
}

function usageCachePct(u?: TokenUsageSummary): number {
	if (!u) return 0;
	return computeCacheHitPct(u);
}

/**
 * Compute mean pairwise Jaccard distance across passing candidates' PRODUCTION diffs
 * (detects fake diversity when multiple archive cells hold near-identical patches).
 */
export function computeMeanPairwiseProdJaccard(diffs: readonly string[]): number | null {
	if (diffs.length < 2) return null;
	const prodDiffs = diffs.map((d) => splitDiffProdAndTest(d).prodDiff);
	let sum = 0;
	let pairs = 0;
	for (let i = 0; i < prodDiffs.length; i++) {
		for (let j = i + 1; j < prodDiffs.length; j++) {
			sum += computeDiffJaccardDistance(prodDiffs[i], prodDiffs[j]);
			pairs++;
		}
	}
	return pairs > 0 ? round(sum / pairs, 4) : null;
}

export function detectCurrentGitBranch(repoRoot: string): string | undefined {
	try {
		const res = spawnSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
			encoding: "utf-8",
			timeout: 5_000,
		});
		const b = res.status === 0 ? (res.stdout || "").trim() : "";
		return b && b !== "HEAD" ? b : undefined;
	} catch {
		return undefined;
	}
}

export function buildRunTelemetryEvent(
	config: SwarmConfig,
	result: SwarmResult,
	repoBranch?: string,
): SwarmRunTelemetryEvent {
	const resolvedBranch = repoBranch ?? detectCurrentGitBranch(result.repoRoot);
	const runId = result.runId || generateRunId();
	const diag = result.diagnostics;
	const outcomes = result.outcomes;
	const workersTotal = outcomes.length;

	// Worker time split & truncation / pre-edit turns
	let bashExecMs = 0;
	let fileToolMs = 0;
	let llmWaitMs = 0;
	let hitLimitCount = 0;
	let preEditSum = 0;
	let preEditCount = 0;
	let wastedOutputTokens = 0;
	let totalWorkerOutputTokens = 0;
	let prodEditCount = 0;
	let compiledCount = 0;
	let passedCount = 0;

	for (const o of outcomes) {
		totalWorkerOutputTokens += o.usage.output;
		const isWasted =
			o.status === "compile_failed" ||
			o.status === "duplicate" ||
			o.status === "no_diff" ||
			o.status === "error" ||
			o.status === "aborted";
		if (isWasted) wastedOutputTokens += o.usage.output;

		if (o.elite) {
			if (hasProductionFileEdit(o.elite.filesTouched)) prodEditCount++;
			if (o.elite.gate.compiled) compiledCount++;
			if (o.elite.gate.passed) passedCount++;
		}

		if (o.telemetry) {
			bashExecMs += o.telemetry.bashMs;
			fileToolMs += o.telemetry.fileToolMs;
			llmWaitMs += Math.max(0, o.wallMs - o.telemetry.bashMs - o.telemetry.fileToolMs);
			if (o.telemetry.hitTurnLimit) hitLimitCount++;
			preEditSum += o.telemetry.preEditTurns;
			preEditCount++;
		} else {
			llmWaitMs += o.wallMs;
		}
	}

	const passingIndividuals = result.allIndividuals.filter((c) => c.gate.passed);
	const meanPairwiseProdJaccard = computeMeanPairwiseProdJaccard(
		passingIndividuals.slice(0, 8).map((c) => c.diff),
	);

	const occupiedCells = new Set(result.allIndividuals.map((c) => c.niche.key)).size;
	const targetCells = config.evolution.targetCells ?? 4;

	const topByFitness = [...result.allIndividuals].sort((a, b) => b.fitness - a.fitness)[0] ?? null;
	const judgePickedNonTopFitness = Boolean(
		result.selectionMethod === "judge" &&
			result.winner &&
			topByFitness &&
			result.winner.id !== topByFitness.id,
	);

	const ct = diag?.crossTestStats;
	const crossTestStats = ct
		? {
				uniqueSuites: ct.uniqueSuites,
				pairsExecuted: ct.pairsExecuted,
				compatibleRuns: ct.compatibleRuns,
				siblingFailures: ct.siblingFailures,
				killRate: safeRate(ct.siblingFailures, ct.compatibleRuns),
				incompatRate: safeRate(ct.incompatibleRuns, ct.pairsExecuted),
			}
		: null;

	const phaseWall: PhaseWallBreakdown = diag?.phaseWallMs ?? {
		scoutMs: 0,
		hypothesesMs: 0,
		genWallMs: [],
		verifyGateMs: 0,
		classifierMs: 0,
		crossTestMs: 0,
		agenticRubricMs: 0,
		judgeMs: 0,
	};

	const pu = diag?.phaseUsage;

	return {
		kind: "run",
		version: 3,
		runId,
		timestamp: new Date().toISOString(),
		...(resolvedBranch ? { repoBranch: resolvedBranch } : {}),
		baseCommit: result.baselineHeadCommit,
		task: result.task.slice(0, 400),
		preset: result.preset,
		promptPack: result.promptPack,
		models: diag?.roleModels ?? {
			coordinator: result.modelId,
			worker: result.modelId,
			judge: result.modelId,
		},
		topology: {
			branches: config.branches,
			rounds: config.rounds,
			islands: result.islandsUsed,
			archiveMode: config.evolution.archiveMode ?? "static",
			islandScheduler: config.evolution.islandScheduler ?? "static",
			cellFillMode: config.evolution.cellFillMode ?? "none",
			crossTestJudge: Boolean(config.evolution.crossTestJudge),
			agenticRubricJudge: Boolean(config.evolution.agenticRubricJudge),
		},
		phaseWallMs: {
			...phaseWall,
			totalMs: result.wallMs,
		},
		stragglerRatioByGen: diag?.stragglerRatioByGen ?? [],
		workerTimeSplitMs: {
			llmWaitMs: Math.round(llmWaitMs),
			bashExecMs: Math.round(bashExecMs),
			fileToolMs: Math.round(fileToolMs),
		},
		hitMaxTurnsRate: {
			workers: safeRate(hitLimitCount, workersTotal),
			rubric: Boolean(diag?.rubricHitTurnLimit),
		},
		cacheHitByPhase: {
			scout: usageCachePct(pu?.scout),
			gen0: usageCachePct(pu?.gen0),
			gen1Plus: usageCachePct(pu?.gen1Plus),
			classifier: usageCachePct(pu?.classifier),
			metaPrompt: usageCachePct(pu?.metaPrompt),
			agenticRubric: usageCachePct(pu?.agenticRubric),
			judge: usageCachePct(pu?.judge),
			overall: result.cacheHitPct,
		},
		totalCostUsd: round(result.totalUsage.cost, 5),
		wastedOutputTokenRatio: safeRate(wastedOutputTokens, totalWorkerOutputTokens),
		costPerUniquePassingUsd:
			result.passingCount > 0 ? round(result.totalUsage.cost / result.passingCount, 5) : null,
		avgPreEditWorkerTurns: preEditCount > 0 ? round(preEditSum / preEditCount, 2) : 0,
		archiveFillByGen: diag?.occupiedCellsByGen ?? [],
		occupiedCells,
		targetCells,
		executionFunnel: {
			prodEditRate: safeRate(prodEditCount, workersTotal),
			compiledRate: safeRate(compiledCount, workersTotal),
			passedLocalTestRate: safeRate(passedCount, workersTotal),
			uniqueRate: safeRate(result.uniqueCandidates, workersTotal),
		},
		meanPairwiseProdJaccard,
		winnerProvenance: result.winner
			? {
					id: result.winner.id,
					generation: result.winner.generation,
					operator: result.winner.operator,
					branchName: result.winner.branchName,
					wasUnseeded: result.winner.branchName === "unseeded_free",
					churnLoc: result.winner.churnLoc,
					fitness: result.winner.fitness,
				}
			: null,
		testGateFlatness: safeRate(result.passingCount, Math.max(1, result.uniqueCandidates)),
		crossTestStats,
		selectionMethod: result.selectionMethod,
		judgePickedNonTopFitness,
		aborted: result.aborted,
		candidates: result.allIndividuals.map((c) => ({
			id: c.id,
			fingerprint: c.fingerprint,
			churnLoc: c.churnLoc,
			filesTouched: c.filesTouched,
			passed: c.gate.passed,
		})),
	};
}

export function resolveTelemetryPath(repoRoot: string, relOrAbsPath: string = DEFAULT_TELEMETRY_REL_PATH): string {
	return path.isAbsolute(relOrAbsPath) ? relOrAbsPath : path.join(repoRoot, relOrAbsPath);
}

export function appendTelemetryEvent(
	repoRoot: string,
	event: SwarmTelemetryEvent,
	relOrAbsPath: string = DEFAULT_TELEMETRY_REL_PATH,
): string {
	const outPath = resolveTelemetryPath(repoRoot, relOrAbsPath);
	fs.mkdirSync(path.dirname(outPath), { recursive: true });
	fs.appendFileSync(outPath, `${JSON.stringify(event)}\n`, "utf-8");
	return outPath;
}

export function readTelemetryEvents(
	repoRoot: string,
	relOrAbsPath: string = DEFAULT_TELEMETRY_REL_PATH,
): SwarmTelemetryEvent[] {
	const filePath = resolveTelemetryPath(repoRoot, relOrAbsPath);
	if (!fs.existsSync(filePath)) return [];
	const events: SwarmTelemetryEvent[] = [];
	const lines = fs.readFileSync(filePath, "utf-8").split("\n");
	for (const raw of lines) {
		const trimmed = raw.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed) as SwarmTelemetryEvent;
			if (parsed && typeof parsed === "object" && "kind" in parsed && "runId" in parsed) {
				events.push(parsed);
			}
		} catch {
			// Skip malformed JSONL lines gracefully
		}
	}
	return events;
}

export interface AggregatedTelemetryStats {
	runsTotal: number;
	runsCompleted: number;
	totalCostUsd: number;
	avgWallSec: number;
	avgCacheHitPct: number;
	avgWastedOutputPct: number;
	avgPreEditTurns: number;
	avgStragglerRatio: number;
	avgHitMaxTurnsPct: number;
	avgOccupiedCells: number;
	avgTestFlatnessPct: number;
	avgCrossTestKillPct: number | null;
	avgCrossTestIncompatPct: number | null;
	phaseWallSharePct: {
		scout: number;
		workers: number;
		verifyGate: number;
		classifier: number;
		crossTest: number;
		agenticRubric: number;
		judge: number;
	};
	humanOutcomes: {
		appliedWinner: number;
		appliedAlternative: number;
		autoApplied: number;
		skipped: number;
		judgeAgreementPct: number | null;
	};
	ratings: {
		good: number;
		edited: number;
		reverted: number;
	};
	vcsOutcomes: {
		total: number;
		merged: number;
		closedUnmerged: number;
		open: number;
		ciPass: number;
		ciFail: number;
		medianHumanFixupLoc: number | null;
		topFailedChecks: Array<{ check: string; count: number }>;
	};
	winnerByOperator: Record<string, number>;
	chokepoints: string[];
}

export function computeTelemetryStats(
	events: readonly SwarmTelemetryEvent[],
	limitRuns?: number,
): AggregatedTelemetryStats {
	let runs = events.filter((e): e is SwarmRunTelemetryEvent => e.kind === "run");
	if (limitRuns && limitRuns > 0 && runs.length > limitRuns) {
		runs = runs.slice(-limitRuns);
	}
	const runIds = new Set(runs.map((r) => r.runId));
	const applies = events.filter((e): e is SwarmApplyTelemetryEvent => e.kind === "apply" && runIds.has(e.runId));
	const rates = events.filter((e): e is SwarmRateTelemetryEvent => e.kind === "rate" && runIds.has(e.runId));
	const outcomes = events.filter((e): e is SwarmOutcomeEvent => e.kind === "outcome" && runIds.has(e.runId));

	// Latest event per runId for apply / rate / outcome
	const latestApply = new Map<string, SwarmApplyTelemetryEvent>();
	for (const a of applies) latestApply.set(a.runId, a);
	const latestRate = new Map<string, SwarmRateTelemetryEvent>();
	for (const r of rates) latestRate.set(r.runId, r);
	const latestOutcome = new Map<string, SwarmOutcomeEvent>();
	for (const o of outcomes) latestOutcome.set(o.runId, o);

	const completed = runs.filter((r) => !r.aborted);
	const n = Math.max(1, completed.length);

	const totalCostUsd = round(runs.reduce((s, r) => s + r.totalCostUsd, 0), 4);
	const avgWallSec = completed.length > 0 ? round(completed.reduce((s, r) => s + r.phaseWallMs.totalMs, 0) / n / 1000, 1) : 0;
	const avgCacheHitPct = completed.length > 0 ? round(completed.reduce((s, r) => s + r.cacheHitByPhase.overall, 0) / n, 1) : 0;
	const avgWastedOutputPct =
		completed.length > 0 ? round((100 * completed.reduce((s, r) => s + r.wastedOutputTokenRatio, 0)) / n, 1) : 0;
	const avgPreEditTurns =
		completed.length > 0 ? round(completed.reduce((s, r) => s + r.avgPreEditWorkerTurns, 0) / n, 2) : 0;
	const allStragglers = completed.flatMap((r) => r.stragglerRatioByGen).filter((x) => x > 0);
	const avgStragglerRatio =
		allStragglers.length > 0 ? round(allStragglers.reduce((s, x) => s + x, 0) / allStragglers.length, 2) : 1;
	const avgHitMaxTurnsPct =
		completed.length > 0 ? round((100 * completed.reduce((s, r) => s + r.hitMaxTurnsRate.workers, 0)) / n, 1) : 0;
	const avgOccupiedCells =
		completed.length > 0 ? round(completed.reduce((s, r) => s + r.occupiedCells, 0) / n, 2) : 0;
	const avgTestFlatnessPct =
		completed.length > 0 ? round((100 * completed.reduce((s, r) => s + r.testGateFlatness, 0)) / n, 1) : 0;

	const withCt = completed.filter((r) => r.crossTestStats && r.crossTestStats.pairsExecuted > 0);
	const avgCrossTestKillPct =
		withCt.length > 0
			? round((100 * withCt.reduce((s, r) => s + (r.crossTestStats?.killRate ?? 0), 0)) / withCt.length, 1)
			: null;
	const avgCrossTestIncompatPct =
		withCt.length > 0
			? round((100 * withCt.reduce((s, r) => s + (r.crossTestStats?.incompatRate ?? 0), 0)) / withCt.length, 1)
			: null;

	// Phase wall shares
	let sumTotal = 0;
	let sumScout = 0;
	let sumWorkers = 0;
	let sumVerify = 0;
	let sumCls = 0;
	let sumCt = 0;
	let sumRub = 0;
	let sumJudge = 0;
	const winnerByOperator: Record<string, number> = {};

	for (const r of completed) {
		sumTotal += Math.max(1, r.phaseWallMs.totalMs);
		sumScout += r.phaseWallMs.scoutMs + r.phaseWallMs.hypothesesMs;
		sumWorkers += r.phaseWallMs.genWallMs.reduce((s, x) => s + x, 0);
		sumVerify += r.phaseWallMs.verifyGateMs;
		sumCls += r.phaseWallMs.classifierMs;
		sumCt += r.phaseWallMs.crossTestMs;
		sumRub += r.phaseWallMs.agenticRubricMs;
		sumJudge += r.phaseWallMs.judgeMs;
		if (r.winnerProvenance) {
			const opKey = r.winnerProvenance.wasUnseeded ? "unseeded_free" : r.winnerProvenance.operator;
			winnerByOperator[opKey] = (winnerByOperator[opKey] ?? 0) + 1;
		}
	}

	const pctOf = (part: number) => (sumTotal > 0 ? round((100 * part) / sumTotal, 1) : 0);

	// Human apply outcomes
	let appliedWinner = 0;
	let appliedAlternative = 0;
	let autoApplied = 0;
	let skipped = 0;
	for (const a of latestApply.values()) {
		if (a.userAction === "applied_winner") appliedWinner++;
		else if (a.userAction === "applied_alternative") appliedAlternative++;
		else if (a.userAction === "auto_applied") autoApplied++;
		else if (a.userAction === "skipped") skipped++;
	}
	const manualApplied = appliedWinner + appliedAlternative;
	const judgeAgreementPct = manualApplied > 0 ? round((100 * appliedWinner) / manualApplied, 1) : null;

	// Ratings
	const ratings = { good: 0, edited: 0, reverted: 0 };
	for (const r of latestRate.values()) ratings[r.rating]++;

	// VCS/CI outcomes
	let merged = 0;
	let closedUnmerged = 0;
	let open = 0;
	let ciPass = 0;
	let ciFail = 0;
	const fixups: number[] = [];
	const failedCheckCounts = new Map<string, number>();
	for (const o of latestOutcome.values()) {
		if (o.status === "merged") merged++;
		else if (o.status === "closed_unmerged") closedUnmerged++;
		else open++;
		if (o.ciStatus === "pass") ciPass++;
		else if (o.ciStatus === "fail") ciFail++;
		if (o.status === "merged" && Number.isFinite(o.humanFixupLoc)) fixups.push(o.humanFixupLoc);
		for (const chk of o.failedChecks) {
			failedCheckCounts.set(chk, (failedCheckCounts.get(chk) ?? 0) + 1);
		}
	}
	fixups.sort((a, b) => a - b);
	const medianHumanFixupLoc = fixups.length > 0 ? fixups[Math.floor(fixups.length / 2)] : null;
	const topFailedChecks = [...failedCheckCounts.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, 5)
		.map(([check, count]) => ({ check, count }));

	// Automatic Chokepoint Diagnostics
	const chokepoints: string[] = [];
	if (completed.length > 0) {
		if (avgStragglerRatio >= 1.8) {
			chokepoints.push(
				`Tail-latency stragglers: avg max/median worker ratio is ${avgStragglerRatio}× (1 slow worker or cold compile is holding sibling slots idle).`,
			);
		}
		if (avgHitMaxTurnsPct >= 25) {
			chokepoints.push(
				`Turn-budget truncation: ${avgHitMaxTurnsPct}% of workers hit maxTurns — raise \`maxWorkerTurns\` or sharpen Scout file hints.`,
			);
		}
		if (avgPreEditTurns >= 3.5) {
			chokepoints.push(
				`Post-Scout re-exploration: workers spend ${avgPreEditTurns} turns reading before their first edit — include target symbols/test paths in Scout.`,
			);
		}
		if (avgWastedOutputPct >= 35) {
			chokepoints.push(
				`High wasted output tokens: ${avgWastedOutputPct}% spent on compile-failed, duplicate, or no-diff workers.`,
			);
		}
		if (avgTestFlatnessPct >= 80 && (avgCrossTestKillPct === null || avgCrossTestKillPct === 0)) {
			chokepoints.push(
				`Flat verification cliff: ${avgTestFlatnessPct}% of candidates pass local tests with 0% cross-test kills — rely on J23 Agentic Rubric or tighten \`testCommand\`.`,
			);
		}
		if (avgCrossTestIncompatPct !== null && avgCrossTestIncompatPct >= 50) {
			chokepoints.push(
				`High cross-test incompatibility (${avgCrossTestIncompatPct}%): candidates are coupling tests to divergent private helpers.`,
			);
		}
		if (judgeAgreementPct !== null && judgeAgreementPct < 70) {
			chokepoints.push(
				`Judge overrides: humans picked a non-winner alternative ${round(100 - judgeAgreementPct, 1)}% of the time — review judge rubric or enable J23.`,
			);
		}
		if (topFailedChecks.length > 0) {
			chokepoints.push(
				`Local-vs-CI gap: top post-apply CI failure is \`${topFailedChecks[0].check}\` (${topFailedChecks[0].count}×) — add it to \`.pi/swarm.json\` \`commands.check\`.`,
			);
		}
	}

	return {
		runsTotal: runs.length,
		runsCompleted: completed.length,
		totalCostUsd,
		avgWallSec,
		avgCacheHitPct,
		avgWastedOutputPct,
		avgPreEditTurns,
		avgStragglerRatio,
		avgHitMaxTurnsPct,
		avgOccupiedCells,
		avgTestFlatnessPct,
		avgCrossTestKillPct,
		avgCrossTestIncompatPct,
		phaseWallSharePct: {
			scout: pctOf(sumScout),
			workers: pctOf(sumWorkers),
			verifyGate: pctOf(sumVerify),
			classifier: pctOf(sumCls),
			crossTest: pctOf(sumCt),
			agenticRubric: pctOf(sumRub),
			judge: pctOf(sumJudge),
		},
		humanOutcomes: {
			appliedWinner,
			appliedAlternative,
			autoApplied,
			skipped,
			judgeAgreementPct,
		},
		ratings,
		vcsOutcomes: {
			total: latestOutcome.size,
			merged,
			closedUnmerged,
			open,
			ciPass,
			ciFail,
			medianHumanFixupLoc,
			topFailedChecks,
		},
		winnerByOperator,
		chokepoints,
	};
}

export function formatTelemetryStatsMarkdown(stats: AggregatedTelemetryStats): string {
	if (stats.runsTotal === 0) {
		return "No swarm telemetry recorded yet (`.pi/swarm-telemetry.jsonl` is empty). Run `/swarm <task>` first.";
	}
	const p = stats.phaseWallSharePct;
	const lines: string[] = [
		`## Swarm Chokepoint Telemetry (${stats.runsCompleted}/${stats.runsTotal} completed runs)`,
		"",
		`- **Total Cost:** $${stats.totalCostUsd.toFixed(4)} | **Avg Wall:** ${stats.avgWallSec}s | **Cache Hit:** ${stats.avgCacheHitPct}%`,
		`- **Latency & Efficiency:** Straggler ratio **${stats.avgStragglerRatio}×** | Hit maxTurns **${stats.avgHitMaxTurnsPct}%** | Pre-edit turns **${stats.avgPreEditTurns}** | Wasted output **${stats.avgWastedOutputPct}%**`,
		`- **Phase Wall Split:** Scout ${p.scout}% · Workers ${p.workers}% · Verify ${p.verifyGate}% · Classifier ${p.classifier}% · CrossTest ${p.crossTest}% · Rubric ${p.agenticRubric}% · Judge ${p.judge}%`,
		`- **Archive & Verification:** Avg occupied cells **${stats.avgOccupiedCells}** | Test flatness **${stats.avgTestFlatnessPct}%**${stats.avgCrossTestKillPct !== null ? ` | CrossTest kill **${stats.avgCrossTestKillPct}%** (incompat ${stats.avgCrossTestIncompatPct}%)` : ""}`,
	];

	const opEntries = Object.entries(stats.winnerByOperator)
		.sort((a, b) => b[1] - a[1])
		.map(([k, v]) => `${k}=${v}`);
	if (opEntries.length > 0) {
		lines.push(`- **Winner Provenance:** ${opEntries.join(", ")}`);
	}

	const h = stats.humanOutcomes;
	lines.push(
		`- **Human Acceptance:** winner=${h.appliedWinner}, alternative=${h.appliedAlternative}, auto=${h.autoApplied}, skipped=${h.skipped}${h.judgeAgreementPct !== null ? ` (**Judge agreement: ${h.judgeAgreementPct}%**)` : ""}`,
	);

	if (stats.ratings.good + stats.ratings.edited + stats.ratings.reverted > 0) {
		lines.push(
			`- **Follow-Up Ratings:** good=${stats.ratings.good}, edited=${stats.ratings.edited}, reverted=${stats.ratings.reverted}`,
		);
	}

	if (stats.vcsOutcomes.total > 0) {
		const v = stats.vcsOutcomes;
		lines.push(
			`- **VCS / CI Outcomes (${v.total} synced):** merged=${v.merged}, closed=${v.closedUnmerged}, open=${v.open} | CI pass=${v.ciPass}, fail=${v.ciFail}${v.medianHumanFixupLoc !== null ? ` | Median human fixup: **${v.medianHumanFixupLoc} LOC**` : ""}`,
		);
		if (v.topFailedChecks.length > 0) {
			lines.push(
				`- **Top Post-Apply CI Failures:** ${v.topFailedChecks.map((c) => `\`${c.check}\` (${c.count})`).join(", ")}`,
			);
		}
	}

	lines.push("", "### Detected Chokepoints");
	if (stats.chokepoints.length === 0) {
		lines.push("- No major harness chokepoints detected across recorded runs.");
	} else {
		for (const cp of stats.chokepoints) lines.push(`- ${cp}`);
	}

	return lines.join("\n");
}
