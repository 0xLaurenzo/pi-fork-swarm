/**
 * Dynamic MAP-Elites & semantic archive mechanisms for `@inkling/pi-fork-swarm`:
 *   1. Production-edit guard (`hasProductionFileEdit`) to prevent test-only diffs from winning bugfixes.
 *   2. Sliding Boundaries MAP-Elites (`computeSlidingAxesFromGen0` — MESB, Fontaine et al. 2019).
 *   3. Progressive Cell Resolution (`buildProgressiveInitialAxes` — coarse Gen 0–1 -> fine Gen 2+).
 *   4. Unstructured Diff-Distance Archive (`classifyUnstructuredNiche` — grid-free novelty clustering).
 *   5. AdaEvolve-style UCB1 Bandit Island Allocation (`allocateBanditIslands`).
 *   6. Axis-Free Diagnostics Cards + Semantic Cell Placement:
 *        - Variant A: Neutral 0-tool Diagnostic Classifier forked from Scout trunk (`semantic_classifier`)
 *        - Variant B: Blind Worker Self-Placement follow-up turn (`worker_self_place`)
 */

import { estimateComplexityDelta } from "./axes.ts";
import type { AxisSpec, CandidateElite, NicheKey } from "./types.ts";

const TEST_OR_SNAP_RE =
	/(^|\/)(test|tests|__tests__|spec|specs|snapshots|fixtures)\/|(^|\/)(tests?|specs?)\.[a-z0-9]+$|\.(test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$|\.snap$/i;

export function isTestOrSnapshotFile(filePath: string): boolean {
	return TEST_OR_SNAP_RE.test(filePath);
}

/** True iff at least one touched file is a non-test, non-snapshot production file. */
export function hasProductionFileEdit(filesTouched: readonly string[]): boolean {
	return filesTouched.some((f) => !isTestOrSnapshotFile(f));
}

function splitDiffByFile(diff: string): Array<{ file: string; added: number; removed: number; hunks: string[]; body: string }> {
	const sections: Array<{ file: string; added: number; removed: number; hunks: string[]; body: string }> = [];
	let current: { file: string; added: number; removed: number; hunks: string[]; lines: string[] } | null = null;

	for (const line of diff.split("\n")) {
		const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (m) {
			if (current) {
				sections.push({
					file: current.file,
					added: current.added,
					removed: current.removed,
					hunks: current.hunks,
					body: current.lines.join("\n"),
				});
			}
			current = { file: m[2], added: 0, removed: 0, hunks: [], lines: [] };
			continue;
		}
		if (!current) continue;
		if (line.startsWith("@@")) {
			const ctx = line.replace(/^@@[^@]+@@\s*/, "").trim();
			if (ctx && !current.hunks.includes(ctx)) current.hunks.push(ctx.slice(0, 80));
		} else if (line.startsWith("+") && !line.startsWith("+++")) {
			current.added++;
			current.lines.push(line.slice(1));
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			current.removed++;
			current.lines.push(line.slice(1));
		}
	}
	if (current) {
		sections.push({
			file: current.file,
			added: current.added,
			removed: current.removed,
			hunks: current.hunks,
			body: current.lines.join("\n"),
		});
	}
	return sections;
}

/**
 * Build a strictly axis-free, objective Diagnostics Card for a candidate patch.
 * Never mentions axis names, thresholds, or grid coordinates.
 */
export function buildDiagnosticsCard(candidate: CandidateElite, cellId?: string): string {
	const sections = splitDiffByFile(candidate.diff);
	const prodSections = sections.filter((s) => !isTestOrSnapshotFile(s.file));
	const testSections = sections.filter((s) => isTestOrSnapshotFile(s.file));

	const prodLoc = prodSections.reduce((sum, s) => sum + s.added + s.removed, 0);
	const testLoc = testSections.reduce((sum, s) => sum + s.added + s.removed, 0);
	const prodFiles = prodSections.map((s) => s.file);
	const testFiles = testSections.map((s) => s.file);
	const symbols = prodSections
		.flatMap((s) => s.hunks)
		.filter(Boolean)
		.slice(0, 6);
	const cfDelta = estimateComplexityDelta(candidate.diff);
	const prodBody = prodSections.map((s) => s.body).join("\n");
	const introducesHelper = /\b(fn|def|function|struct|enum|class|interface|type)\s+[A-Za-z_][A-Za-z0-9_]*/.test(prodBody);

	const gateLabel = !candidate.gate.executed
		? "NO_AUTO_TEST"
		: candidate.gate.passed
			? `PASS (${candidate.gate.testsPassedCount} tests)`
			: candidate.gate.compiled
				? `TESTS_FAIL (${candidate.gate.testsPassedCount} pass / ${candidate.gate.testsFailedCount} fail)`
				: "COMPILE_FAIL";

	const header = cellId
		? `Cell \`${cellId}\` (elite=${candidate.id}, fitness=${candidate.fitness}, gate=${gateLabel}):`
		: `Candidate \`${candidate.id}\` (fitness=${candidate.fitness}, gate=${gateLabel}):`;

	const lines = [
		header,
		`  - Prod edits: ${prodFiles.length > 0 ? `${prodFiles.join(", ")} (${prodLoc} LOC)` : "NONE (test-only!)"}`,
		`  - Test/snapshot edits: ${testFiles.length > 0 ? `${testFiles.join(", ")} (${testLoc} LOC)` : "none"}`,
		`  - Modified contexts/symbols: ${symbols.length > 0 ? symbols.join("; ") : "(file top-level)"}`,
		`  - Control-flow delta: ${cfDelta >= 0 ? `+${cfDelta}` : cfDelta} branches | Introduces new fn/type/helper: ${introducesHelper ? "yes" : "no"}`,
	];
	if (candidate.summary && candidate.summary.trim()) {
		lines.push(`  - Mechanism summary: ${candidate.summary.trim().replace(/\s+/g, " ").slice(0, 320)}`);
	}
	return lines.join("\n");
}

function tokenizeDiff(diff: string): Set<string> {
	const tokens = new Set<string>();
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (!line.startsWith("+") && !line.startsWith("-")) continue;
		const prefix = line[0];
		const words = line
			.slice(1)
			.replace(/[^A-Za-z0-9_]+/g, " ")
			.trim()
			.split(/\s+/)
			.filter((w) => w.length >= 2);
		for (const w of words) {
			tokens.add(`${prefix}${w}`);
		}
	}
	return tokens;
}

/** Structural Jaccard distance in [0, 1] between two unified diffs (0 = identical tokens, 1 = disjoint). */
export function computeDiffJaccardDistance(diffA: string, diffB: string): number {
	const a = tokenizeDiff(diffA);
	const b = tokenizeDiff(diffB);
	if (a.size === 0 && b.size === 0) return 0;
	if (a.size === 0 || b.size === 0) return 1;
	let intersection = 0;
	for (const tok of a) {
		if (b.has(tok)) intersection++;
	}
	const union = a.size + b.size - intersection;
	return union === 0 ? 0 : Number((1 - intersection / union).toFixed(4));
}

function medianNumber(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid];
	return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * MAP-Elites with Sliding Boundaries (MESB — Fontaine et al., 2019):
 * Recompute axis thresholds from the empirical Gen-0 distribution so every task
 * (whether 15-LOC lopdf fixes or 250-LOC harper linters) actually populates the grid.
 */
export function computeSlidingAxesFromGen0(
	gen0Candidates: readonly CandidateElite[],
	baseAxes: readonly AxisSpec[],
): AxisSpec[] {
	if (gen0Candidates.length < 2) {
		return structuredClone([...baseAxes]);
	}
	const churns = gen0Candidates.map((c) => c.churnLoc);
	const complexities = gen0Candidates.map((c) => estimateComplexityDelta(c.diff));
	const fileCounts = gen0Candidates.map((c) => c.filesTouched.length);

	return baseAxes.map((ax) => {
		const copy = structuredClone(ax);
		if (copy.kind === "churn") {
			const count = (copy.thresholds ?? [60]).length;
			const sorted = [...churns].sort((a, b) => a - b);
			const nextThresholds: number[] = [];
			for (let i = 1; i <= count; i++) {
				const qIdx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length * i) / (count + 1))));
				let val = Math.max(1, Math.floor(sorted[qIdx]));
				if (nextThresholds.length > 0 && val <= nextThresholds[nextThresholds.length - 1]) {
					val = nextThresholds[nextThresholds.length - 1] + 1;
				}
				nextThresholds.push(val);
			}
			copy.thresholds = nextThresholds;
		} else if (copy.kind === "complexity_delta") {
			copy.threshold = Math.floor(medianNumber(complexities));
		} else if (copy.kind === "scope") {
			copy.singleFileMax = Math.max(1, Math.floor(medianNumber(fileCounts)));
		}
		return copy;
	});
}

/** Progressive Resolution: coarse 1-axis grid (`C=2`) for early generations before expanding to `fullAxes`. */
export function buildProgressiveInitialAxes(fullAxes: readonly AxisSpec[]): AxisSpec[] {
	if (fullAxes.length <= 1) return structuredClone([...fullAxes]);
	return [structuredClone(fullAxes[0])];
}

/**
 * Unstructured Diff-Distance Archive (grid-free):
 * Opens a new niche up to `targetCells` when minimum Jaccard distance >= `noveltyRadius`;
 * otherwise maps the candidate to its nearest existing elite's cell for direct competition.
 */
export function classifyUnstructuredNiche(
	candidate: CandidateElite,
	existingElites: readonly CandidateElite[],
	targetCells: number,
	noveltyRadius = 0.25,
): { niche: NicheKey; distance: number; openedNew: boolean } {
	const cap = Math.max(1, targetCells);
	if (existingElites.length === 0) {
		return {
			niche: { bins: [{ axisId: "cluster", binId: "cell_1" }], key: "cluster=cell_1" },
			distance: 1,
			openedNew: true,
		};
	}

	let bestElite = existingElites[0];
	let minDist = Infinity;
	for (const elite of existingElites) {
		const d = computeDiffJaccardDistance(candidate.diff, elite.diff);
		if (d < minDist) {
			minDist = d;
			bestElite = elite;
		}
	}

	const uniqueCellKeys = new Set(existingElites.map((e) => e.niche.key));
	if (uniqueCellKeys.size < cap && minDist >= noveltyRadius) {
		const nextIdx = uniqueCellKeys.size + 1;
		const binId = `cell_${nextIdx}`;
		return {
			niche: { bins: [{ axisId: "cluster", binId }], key: `cluster=${binId}` },
			distance: minDist,
			openedNew: true,
		};
	}

	return {
		niche: structuredClone(bestElite.niche),
		distance: minDist,
		openedNew: false,
	};
}

/**
 * AdaEvolve-style UCB1 Bandit Island Allocation:
 * Routes `branches` worker slots across `islands` based on accumulated improvement signal,
 * while guaranteeing at least 1 worker to any under-sampled or stalled island when `branches >= islands`.
 */
export function allocateBanditIslands(params: {
	branches: number;
	islands: number;
	islandRewards: readonly number[];
	islandPulls: readonly number[];
	totalPulls: number;
	explorationC?: number;
}): number[] {
	const { branches, islands, islandRewards, islandPulls, totalPulls, explorationC = 1.0 } = params;
	const M = Math.max(1, islands);
	if (M === 1) return Array.from({ length: branches }, () => 0);

	const scores = Array.from({ length: M }, (_, i) => {
		const pulls = Math.max(0, islandPulls[i] ?? 0);
		if (pulls === 0) return Infinity;
		const mean = (islandRewards[i] ?? 0) / pulls;
		const bonus = explorationC * Math.sqrt(Math.log(Math.max(2, totalPulls)) / pulls);
		return mean + bonus;
	});

	const ranked = Array.from({ length: M }, (_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
	const assignment: number[] = [];

	// Keep every island alive with 1 slot first when branches >= islands, then allocate remaining
	// surplus workers greedily to the highest-UCB1 improving island (e.g. 3+1 instead of rigid 2+2).
	if (branches >= M) {
		for (let i = 0; i < M; i++) assignment.push(i);
	}
	const topIsland = ranked[0];
	while (assignment.length < branches) {
		assignment.push(topIsland);
	}
	return assignment;
}

/** Variant A: Neutral 0-tool Diagnostic Classifier prompt (workers stayed blind while coding). */
export function buildNeutralClassifierPrompt(
	task: string,
	existingElites: readonly CandidateElite[],
	candidate: CandidateElite,
	maxCells: number,
): string {
	const cellIds = existingElites.map((e) => e.niche.key);
	const canOpenNew = cellIds.length < maxCells;
	const cellCards = existingElites.map((e) => buildDiagnosticsCard(e, e.niche.key)).join("\n\n");
	const candCard = buildDiagnosticsCard(candidate);

	return [
		"Do NOT call any tools. You are a neutral archive classifier grouping candidate patches by engineering mechanism.",
		`Task summary: ${task.slice(0, 600)}`,
		"",
		`Current archive cells (${cellIds.length}/${maxCells} used):`,
		cellCards,
		"",
		"New candidate to place:",
		candCard,
		"",
		"Placement rules:",
		"- If the new candidate uses fundamentally the SAME mechanism/approach as an existing cell (e.g. refining, trimming, or adding guards to the same code path), assign it to that existing cell so they compete on fitness.",
		canOpenNew
			? `- ONLY open a NEW cell if it uses a genuinely distinct mechanism, data flow, or architectural approach (remaining capacity: ${maxCells - cellIds.length}).`
			: `- Archive cell budget is FULL (${maxCells}/${maxCells}). You MUST assign the candidate to the closest existing cell.`,
		"",
		canOpenNew
			? `Start your very first line with EITHER \`CELL: <existing_cell_id>\` (one of: ${cellIds.join(", ")}) OR \`CELL: NEW <short_slug>\`.`
			: `Start your very first line with \`CELL: <existing_cell_id>\` where <existing_cell_id> is one of: ${cellIds.join(", ")}.`,
		"Then add 1 brief sentence explaining why.",
	].join("\n");
}

/** Variant B: Blind Worker Self-Placement follow-up prompt (appended after coding + test gate). */
export function buildWorkerSelfPlacePrompt(
	existingElites: readonly CandidateElite[],
	candidate: CandidateElite,
	maxCells: number,
): string {
	const cellIds = existingElites.map((e) => e.niche.key);
	const canOpenNew = cellIds.length < maxCells;
	const cellCards = existingElites.map((e) => buildDiagnosticsCard(e, e.niche.key)).join("\n\n");
	const ownCard = buildDiagnosticsCard(candidate);

	return [
		"Do NOT call any tools. Your implementation above has already been evaluated.",
		"Below are the diagnostics of the existing solution cells in our population archive and your own patch:",
		"",
		`Existing archive cells (${cellIds.length}/${maxCells} used):`,
		cellCards,
		"",
		"Your solution's diagnostics:",
		ownCard,
		"",
		"Guess which cell your solution belongs in:",
		"- If your patch follows fundamentally the SAME approach/mechanism as an existing cell, assign it to that cell so the stronger version wins.",
		canOpenNew
			? `- ONLY claim a NEW cell if your patch uses a genuinely distinct mechanism or architectural strategy (remaining capacity: ${maxCells - cellIds.length}).`
			: `- Archive cell budget is FULL (${maxCells}/${maxCells}). You MUST assign your patch to the closest existing cell.`,
		"",
		canOpenNew
			? `Start your very first line with EITHER \`CELL: <existing_cell_id>\` (one of: ${cellIds.join(", ")}) OR \`CELL: NEW <short_slug>\`.`
			: `Start your very first line with \`CELL: <existing_cell_id>\` where <existing_cell_id> is one of: ${cellIds.join(", ")}.`,
		"Then add 1 brief sentence explaining why.",
	].join("\n");
}

export interface ParsedCellPlacement {
	niche: NicheKey;
	claimedNew: boolean;
	openedNew: boolean;
	usedFallback: boolean;
}

/** Parse `CELL: ...` from Variant A or Variant B output with strict cell-cap enforcement and Jaccard fallback. */
export function parseCellPlacement(
	responseText: string,
	existingElites: readonly CandidateElite[],
	candidate: CandidateElite,
	maxCells: number,
): ParsedCellPlacement {
	const cap = Math.max(1, maxCells);
	const validMap = new Map<string, CandidateElite>();
	for (const e of existingElites) {
		validMap.set(e.niche.key.toLowerCase(), e);
	}

	const firstMatch = responseText.match(/^\s*(?:[`*_\s]*)?CELL\s*:\s*([^\r\n]+)/im);
	const rawVal = firstMatch ? firstMatch[1].replace(/[`*]/g, "").trim() : "";

	if (rawVal) {
		// Direct match against an existing cell key
		const token = rawVal.split(/\s+/)[0].replace(/[.,;:]+$/, "");
		const matched = validMap.get(token.toLowerCase());
		if (matched) {
			return {
				niche: structuredClone(matched.niche),
				claimedNew: false,
				openedNew: false,
				usedFallback: false,
			};
		}

		// Explicit `NEW <slug>` claim
		const newMatch = rawVal.match(/^NEW(?:\s+(.+))?$/i);
		if (newMatch) {
			if (validMap.size < cap) {
				const rawSlug = (newMatch[1] || `niche_${validMap.size + 1}`)
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "_")
					.replace(/^_+|_+$/g, "")
					.slice(0, 32);
				let binId = rawSlug || `niche_${validMap.size + 1}`;
				let key = `semantic=${binId}`;
				if (validMap.has(key.toLowerCase())) {
					binId = `${binId}_${validMap.size + 1}`;
					key = `semantic=${binId}`;
				}
				return {
					niche: { bins: [{ axisId: "semantic", binId }], key },
					claimedNew: true,
					openedNew: true,
					usedFallback: false,
				};
			}
			// Claimed NEW when archive is already full -> force competition in nearest existing cell
			const nearest = classifyUnstructuredNiche(candidate, existingElites, cap, 2.0);
			return {
				niche: nearest.niche,
				claimedNew: true,
				openedNew: false,
				usedFallback: true,
			};
		}
	}

	// Unparseable output -> deterministic Jaccard fallback
	const fallback = classifyUnstructuredNiche(candidate, existingElites, cap, 0.35);
	return {
		niche: fallback.niche,
		claimedNew: false,
		openedNew: fallback.openedNew,
		usedFallback: true,
	};
}
