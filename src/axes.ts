/**
 * Pluggable MAP-Elites behavioral axes, schema validator, & evolutionary budget validator.
 */

import type { TaskPreset } from "./prompts/types.ts";
import type { AxisSpec, NicheKey } from "./types.ts";

const CONTROL_FLOW_RE = /\b(?:if|else\s+if|for|while|loop|match|switch|case|catch)\b|\?\?|&&|\|\|/g;
const TEST_FILE_RE = /(^|\/)(test|tests|__tests__|spec|specs)\/|\.(test|spec)\.[a-z0-9]+$|_test\.[a-z0-9]+$/i;
const FITNESS_LEAK_RE =
	/\b(fitness|score|pass\s*rate|tests?\s*pass|latency|throughput|speed|runtime|benchmark|perf\s*score|compile)\b/i;

const VALID_AXIS_KINDS = new Set([
	"churn",
	"scope",
	"complexity_delta",
	"test_delta",
	"subsystem",
	"diff_pattern",
]);

export interface DiffFeatures {
	diff: string;
	filesTouched: readonly string[];
	churnLoc: number;
}

/** Count net added minus removed control-flow branch keywords across unified diff lines. */
export function estimateComplexityDelta(diff: string): number {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) {
			const m = line.slice(1).match(CONTROL_FLOW_RE);
			if (m) added += m.length;
		} else if (line.startsWith("-")) {
			const m = line.slice(1).match(CONTROL_FLOW_RE);
			if (m) removed += m.length;
		}
	}
	return added - removed;
}

/** Determine whether any touched file looks like a test file or inline test block. */
export function touchesTests(diff: string, filesTouched: readonly string[]): boolean {
	if (filesTouched.some((f) => TEST_FILE_RE.test(f))) return true;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) {
			if (/#\[test\]|\b(it|test|describe)\s*\(|def\s+test_/.test(line)) return true;
		}
	}
	return false;
}

function matchesPattern(text: string, pattern: string): boolean {
	if (!pattern) return false;
	if (pattern.startsWith("/") && pattern.endsWith("/") && pattern.length > 2) {
		try {
			return new RegExp(pattern.slice(1, -1), "i").test(text);
		} catch {
			return false;
		}
	}
	return text.toLowerCase().includes(pattern.toLowerCase());
}

/** Strict runtime validator for user-supplied / LLM-supplied `AxisSpec[]`. */
export function validateAxisSpecs(axes: unknown): { ok: boolean; errors: string[] } {
	if (!Array.isArray(axes)) {
		return { ok: false, errors: ["`axes` must be an array of AxisSpec objects."] };
	}
	const errors: string[] = [];
	const seenIds = new Set<string>();

	for (let i = 0; i < axes.length; i++) {
		const ax = axes[i] as Record<string, unknown> | null;
		if (!ax || typeof ax !== "object") {
			errors.push(`axes[${i}] must be an object.`);
			continue;
		}
		const id = typeof ax.id === "string" ? ax.id.trim() : "";
		const label = typeof ax.label === "string" ? ax.label.trim() : "";
		const kind = typeof ax.kind === "string" ? ax.kind : "";
		if (!id) errors.push(`axes[${i}].id must be a non-empty string.`);
		else if (seenIds.has(id)) errors.push(`Duplicate axis id "${id}".`);
		else seenIds.add(id);

		if (!label) errors.push(`axes[${i}].label must be a non-empty string.`);
		if (!VALID_AXIS_KINDS.has(kind)) {
			errors.push(`axes[${i}].kind "${kind}" is invalid. Expected one of: ${[...VALID_AXIS_KINDS].join(", ")}.`);
			continue;
		}

		if (kind === "churn" && ax.thresholds !== undefined) {
			if (
				!Array.isArray(ax.thresholds) ||
				ax.thresholds.length === 0 ||
				ax.thresholds.some((t) => typeof t !== "number" || !Number.isFinite(t) || t < 0)
			) {
				errors.push(`axes[${i}] (${id}): churn.thresholds must be a non-empty array of finite non-negative numbers.`);
			} else {
				for (let j = 1; j < ax.thresholds.length; j++) {
					if ((ax.thresholds[j] as number) <= (ax.thresholds[j - 1] as number)) {
						errors.push(`axes[${i}] (${id}): churn.thresholds must be strictly ascending.`);
						break;
					}
				}
			}
		}

		if (kind === "subsystem") {
			if (!Array.isArray(ax.buckets) || ax.buckets.length === 0) {
				errors.push(`axes[${i}] (${id}): subsystem.buckets must be a non-empty array.`);
			} else {
				const bIds = new Set<string>();
				for (let b = 0; b < ax.buckets.length; b++) {
					const bucket = ax.buckets[b] as Record<string, unknown> | null;
					if (!bucket || typeof bucket !== "object") {
						errors.push(`axes[${i}].buckets[${b}] must be an object.`);
						continue;
					}
					if (typeof bucket.id !== "string" || !bucket.id.trim()) {
						errors.push(`axes[${i}].buckets[${b}].id must be a non-empty string.`);
					} else if (bIds.has(bucket.id)) {
						errors.push(`axes[${i}]: duplicate bucket id "${bucket.id}".`);
					} else {
						bIds.add(bucket.id);
					}
					if (!Array.isArray(bucket.patterns) || bucket.patterns.length === 0) {
						errors.push(`axes[${i}].buckets[${b}].patterns must be a non-empty string array.`);
					}
				}
			}
		}

		if (kind === "diff_pattern") {
			if (typeof ax.matchLabel !== "string" || !ax.matchLabel.trim()) {
				errors.push(`axes[${i}] (${id}): diff_pattern.matchLabel must be a non-empty string.`);
			}
			if (typeof ax.noMatchLabel !== "string" || !ax.noMatchLabel.trim()) {
				errors.push(`axes[${i}] (${id}): diff_pattern.noMatchLabel must be a non-empty string.`);
			}
			if (!Array.isArray(ax.patterns) || ax.patterns.length === 0) {
				errors.push(`axes[${i}] (${id}): diff_pattern.patterns must be a non-empty string array.`);
			}
		}
	}

	return { ok: errors.length === 0, errors };
}

/** Count how many discrete reachable bins one `AxisSpec` defines (including implicit multi/other bins). */
export function countAxisBins(axis: AxisSpec): number {
	switch (axis.kind) {
		case "churn": {
			const thresholds = axis.thresholds ?? [15];
			return thresholds.length + 1;
		}
		case "scope":
		case "complexity_delta":
		case "test_delta":
		case "diff_pattern":
			return 2;
		case "subsystem": {
			const buckets = Array.isArray(axis.buckets) ? axis.buckets.length : 0;
			let n = buckets;
			// `classifyAxis` emits `multiBucketLabel ?? "multi"` whenever >= 2 buckets match.
			if (buckets > 1 || axis.multiBucketLabel) n += 1;
			if (axis.otherLabel) n += 1;
			return Math.max(1, n);
		}
	}
}

/** Compute total MAP-Elites grid cells per island (`∏ bins(axis)`). */
export function countGridCells(axes: readonly AxisSpec[]): number {
	if (axes.length === 0) return 1;
	return axes.reduce((acc, ax) => acc * countAxisBins(ax), 1);
}

/** Classify a candidate diff on one behavioral axis. */
export function classifyAxis(axis: AxisSpec, features: DiffFeatures): string {
	switch (axis.kind) {
		case "churn": {
			const thresholds = axis.thresholds ?? [15];
			const labels = axis.binLabels;
			for (let i = 0; i < thresholds.length; i++) {
				if (features.churnLoc <= thresholds[i]) {
					return labels?.[i] ?? (i === 0 ? "tiny" : `tier_${i + 1}`);
				}
			}
			return labels?.[thresholds.length] ?? (thresholds.length === 1 ? "broad" : "large");
		}
		case "scope": {
			const maxSingle = axis.singleFileMax ?? 1;
			const [narrow, wide] = axis.binLabels ?? ["single_file", "multi_file"];
			return features.filesTouched.length <= maxSingle ? narrow : wide;
		}
		case "complexity_delta": {
			const threshold = axis.threshold ?? 2;
			const [low, high] = axis.binLabels ?? ["low_complexity", "high_complexity"];
			return estimateComplexityDelta(features.diff) <= threshold ? low : high;
		}
		case "test_delta": {
			const [withTests, codeOnly] = axis.binLabels ?? ["with_tests", "code_only"];
			return touchesTests(features.diff, features.filesTouched) ? withTests : codeOnly;
		}
		case "subsystem": {
			const matchedIds = new Set<string>();
			for (const file of features.filesTouched) {
				for (const bucket of axis.buckets) {
					if (bucket.patterns.some((p) => matchesPattern(file, p))) {
						matchedIds.add(bucket.id);
					}
				}
			}
			if (matchedIds.size === 0) {
				return axis.otherLabel ?? axis.buckets[axis.buckets.length - 1]?.id ?? "other";
			}
			if (matchedIds.size > 1) {
				return axis.multiBucketLabel ?? "multi";
			}
			return [...matchedIds][0];
		}
		case "diff_pattern": {
			const addedLines = features.diff
				.split("\n")
				.filter((l) => l.startsWith("+") && !l.startsWith("+++"))
				.map((l) => l.slice(1))
				.join("\n");
			const hit = axis.patterns.some((p) => matchesPattern(addedLines, p));
			return hit ? axis.matchLabel : axis.noMatchLabel;
		}
	}
}

/** Classify a candidate diff across all configured axes into a canonical `NicheKey`. */
export function classifyNicheWithAxes(features: DiffFeatures, axes: readonly AxisSpec[]): NicheKey {
	const bins = axes.map((ax) => ({
		axisId: ax.id,
		binId: classifyAxis(ax, features),
	}));
	const key = bins.length === 0 ? "default" : bins.map((b) => `${b.axisId}=${b.binId}`).join("|");
	return { bins, key };
}

/** Choose budget-aware default axes from a preset so small budgets stay compact (e.g. 2×2). */
export function selectDefaultAxes(preset: TaskPreset, totalEvals: number, islands: number): AxisSpec[] {
	const evalsPerIsland = totalEvals / Math.max(1, islands);
	const chosen = evalsPerIsland <= 24 ? preset.defaultAxesSmall : preset.defaultAxesLarge;
	return structuredClone([...chosen]);
}

export interface BudgetValidationReport {
	totalEvals: number;
	islands: number;
	cellsPerIsland: number;
	totalCells: number;
	evalsPerCell: number;
	evalsPerIsland: number;
	errors: string[];
	warnings: string[];
	recommendations: string[];
	ok: boolean;
}

/**
 * Validate evolutionary budget & MAP-Elites axis hygiene against CodeEvolve invariants:
 *   0. Finite positive integer bounds + structurally valid `AxisSpec[]` (hard errors).
 *   1. `evalsPerCell >= 3` so cells see challengers & selection pressure.
 *   2. Multi-island runs need enough evals per island (`>= 6`) and `islands <= branches`.
 *   3. Heuristic check for fitness-like axis names (underscores/hyphens normalized to spaces).
 */
export function validateEvolutionBudget(options: {
	branches: number;
	rounds: number;
	islands: number;
	axes: readonly AxisSpec[];
}): BudgetValidationReport {
	const errors: string[] = [];
	const warnings: string[] = [];
	const recommendations: string[] = [];

	if (!Number.isInteger(options.branches) || options.branches < 1 || options.branches > 8) {
		errors.push(`Invalid branches: ${String(options.branches)} (expected integer 1..8).`);
	}
	if (!Number.isInteger(options.rounds) || options.rounds < 0 || options.rounds > 8) {
		errors.push(`Invalid rounds: ${String(options.rounds)} (expected integer 0..8).`);
	}
	if (!Number.isInteger(options.islands) || options.islands < 1 || options.islands > 4) {
		errors.push(`Invalid islands: ${String(options.islands)} (expected integer 1..4).`);
	}

	const axisCheck = validateAxisSpecs(options.axes);
	if (!axisCheck.ok) {
		errors.push(...axisCheck.errors);
	}

	if (errors.length > 0) {
		return {
			totalEvals: 0,
			islands: Number.isFinite(options.islands) ? options.islands : 0,
			cellsPerIsland: 0,
			totalCells: 0,
			evalsPerCell: 0,
			evalsPerIsland: 0,
			errors,
			warnings,
			recommendations,
			ok: false,
		};
	}

	const effectiveIslands = Math.min(options.islands, options.branches);
	if (options.islands > options.branches) {
		warnings.push(
			`Requested ${options.islands} islands > ${options.branches} branches; runtime clamps effective islands to ${effectiveIslands}.`,
		);
	}

	const totalEvals = options.branches * (options.rounds + 1);
	const cellsPerIsland = countGridCells(options.axes);
	const totalCells = effectiveIslands * cellsPerIsland;
	const evalsPerCell = Number((totalEvals / Math.max(1, totalCells)).toFixed(2));
	const evalsPerIsland = Number((totalEvals / effectiveIslands).toFixed(2));

	if (evalsPerCell < 3) {
		const maxCells = Math.max(1, Math.floor(totalEvals / 3));
		warnings.push(
			`Over-partitioned archive: ${effectiveIslands} island(s) × ${cellsPerIsland} cells = ${totalCells} cells for ${totalEvals} evals (${evalsPerCell} evals/cell < 3).`,
		);
		recommendations.push(
			`Keep total cells (islands × cells_per_island) ≤ ${maxCells} for ${totalEvals} evals (e.g. 1 island with a 2×2 grid = 4 cells).`,
		);
	}

	if (effectiveIslands > 1 && evalsPerIsland < 6) {
		warnings.push(
			`Island starvation: ${effectiveIslands} islands with ${totalEvals} total evals gives only ${evalsPerIsland} evals/island (< 6).`,
		);
		recommendations.push(
			`Drop to 1 island for small budgets, or raise branches/rounds so each island gets at least 6–8 evaluations.`,
		);
	}

	for (const ax of options.axes) {
		const normId = ax.id.replace(/[_-]+/g, " ");
		const normLabel = ax.label.replace(/[_-]+/g, " ");
		if (FITNESS_LEAK_RE.test(normId) || FITNESS_LEAK_RE.test(normLabel)) {
			warnings.push(
				`Heuristic warning: axis "${ax.label}" (${ax.id}) looks like a fitness metric rather than an orthogonal behavioral descriptor — putting fitness on a MAP-Elites axis protects low-scoring solutions in their own cells.`,
			);
		}
	}

	return {
		totalEvals,
		islands: effectiveIslands,
		cellsPerIsland,
		totalCells,
		evalsPerCell,
		evalsPerIsland,
		errors,
		warnings,
		recommendations,
		ok: errors.length === 0 && warnings.length === 0,
	};
}
