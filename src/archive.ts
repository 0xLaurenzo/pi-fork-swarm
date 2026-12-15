/**
 * MAP-Elites quality-diversity archive for evolutionary swarm search.
 *
 * Maintains a behavioral grid bucketed by `(churnTier, scopeTier)`, deduplicates
 * semantically identical diffs by normalized content fingerprint, and selects
 * diverse parents for mutation, polishing, and multi-parent recombination.
 */

import { createHash } from "node:crypto";
import type { CandidateElite, ChurnTier, NicheKey, ScopeTier, SeedSpec, TestGateResult } from "./types.ts";

export const DEFAULT_SEED_SPECS: readonly SeedSpec[] = [
	{
		name: "minimal",
		label: "Minimal",
		directive:
			"Implement the smallest, cleanest, most surgical change possible with minimal blast radius and zero unnecessary refactoring.",
	},
	{
		name: "idiomatic",
		label: "Idiomatic",
		directive:
			"Implement the most idiomatic solution matching the repository's existing patterns, abstractions, naming conventions, and style.",
	},
	{
		name: "edge_hardened",
		label: "Edge-Hardened",
		directive:
			"Implement a defensive, edge-case-hardened solution that explicitly handles boundary conditions, empty/invalid inputs, and error paths cleanly.",
	},
	{
		name: "structural",
		label: "Structural",
		directive:
			"Fix the root architectural cause directly rather than patching symptoms; extract or refine a small focused helper if it clarifies invariants.",
	},
	{
		name: "test_driven",
		label: "Test-First",
		directive:
			"Start by reproducing the bug or requirement with a focused test or verification check, then implement the cleanest fix that passes cleanly.",
	},
	{
		name: "performance",
		label: "Lean & Fast",
		directive:
			"Implement a clean fix avoiding unnecessary allocations, redundant scans, or O(n^2) paths while keeping readability high.",
	},
	{
		name: "explicit_types",
		label: "Type-Safe",
		directive:
			"Make illegal states unrepresentable using the language's type system and clear data flow, avoiding unsafe casts or unchecked unwraps.",
	},
	{
		name: "alternative",
		label: "Alternative",
		directive:
			"Explore a genuinely distinct algorithmic or control-flow approach that solves the task cleanly without copying the most obvious patch.",
	},
];

/** Return `count` diverse seed specifications for Generation 0. */
export function selectSeedSpecs(count: number): SeedSpec[] {
	const out: SeedSpec[] = [];
	for (let i = 0; i < count; i++) {
		const base = DEFAULT_SEED_SPECS[i % DEFAULT_SEED_SPECS.length];
		out.push(
			i < DEFAULT_SEED_SPECS.length
				? base
				: { ...base, name: `${base.name}_${i + 1}`, label: `${base.label} #${i + 1}` },
		);
	}
	return out;
}

/** Normalize a unified diff (strip hunk headers and whitespace noise) into a SHA-256 fingerprint. */
export function diffFingerprint(diff: string): string {
	const normalized: string[] = [];
	for (const line of diff.split("\n")) {
		if (line.startsWith("index ") || line.startsWith("@@ ")) continue;
		if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("+") || line.startsWith("-")) {
			const compact = line.trimEnd();
			if (compact === "+" || compact === "-") continue;
			normalized.push(compact);
		}
	}
	return createHash("sha256").update(normalized.join("\n")).digest("hex").slice(0, 16);
}

/** Classify a candidate into its `(churnTier, scopeTier)` behavioral niche. */
export function classifyNiche(churnLoc: number, filesTouched: readonly string[]): NicheKey {
	let churn: ChurnTier;
	if (churnLoc <= 12) churn = "tiny";
	else if (churnLoc <= 45) churn = "medium";
	else churn = "large";

	const scope: ScopeTier = filesTouched.length <= 1 ? "single_file" : "multi_file";
	return { churn, scope };
}

export function formatNiche(niche: NicheKey): string {
	return `${niche.churn}/${niche.scope}`;
}

/**
 * Compute scalar fitness for MAP-Elites ranking.
 *
 * - Passing verified tests dominates (`1000+`), with a gentle preference for leaner diffs.
 * - Failing tests score by pass fraction (`100..500`) so near-misses serve as stepping stones.
 * - Judge-only mode (`!gate.executed`) scores non-empty edits moderately (`300 - churn penalty`)
 *   so diverse candidates all reach the final judge.
 */
export function computeFitness(gate: TestGateResult, churnLoc: number): number {
	const churnPenalty = Math.min(churnLoc, 200) * 0.25;
	if (!gate.executed) {
		return Number((300 - churnPenalty).toFixed(2));
	}
	if (gate.passed) {
		return Number((1000 + Math.min(gate.testsPassedCount, 200) * 0.5 - churnPenalty).toFixed(2));
	}
	const total = gate.testsPassedCount + gate.testsFailedCount;
	const passRatio = total > 0 ? gate.testsPassedCount / total : 0;
	const partialBonus = gate.testsPassedCount > 0 ? 150 + passRatio * 350 : 50;
	return Number((partialBonus - churnPenalty).toFixed(2));
}

export class MapElitesArchive {
	private readonly seenFingerprints = new Set<string>();
	private readonly passingGrid = new Map<string, CandidateElite>();
	private readonly steppingGrid = new Map<string, CandidateElite>();
	readonly allCandidates: CandidateElite[] = [];
	readonly allPassing: CandidateElite[] = [];
	duplicatesSkipped = 0;

	isDuplicate(fingerprint: string): boolean {
		return this.seenFingerprints.has(fingerprint);
	}

	insert(elite: CandidateElite): boolean {
		if (this.seenFingerprints.has(elite.fingerprint)) {
			this.duplicatesSkipped++;
			return false;
		}
		this.seenFingerprints.add(elite.fingerprint);
		this.allCandidates.push(elite);

		const key = formatNiche(elite.niche);
		if (elite.gate.executed && elite.gate.passed) {
			this.allPassing.push(elite);
			const prev = this.passingGrid.get(key);
			if (!prev || elite.fitness > prev.fitness) {
				this.passingGrid.set(key, elite);
			}
		} else {
			const prev = this.steppingGrid.get(key);
			if (!prev || elite.fitness > prev.fitness) {
				this.steppingGrid.set(key, elite);
			}
		}
		return true;
	}

	/** Return up to `k` highest-fitness distinct passing elites (preferring distinct niches first). */
	topPassingDistinct(k = 2): CandidateElite[] {
		const gridSorted = [...this.passingGrid.values()].sort((a, b) => b.fitness - a.fitness);
		if (gridSorted.length >= k) return gridSorted.slice(0, k);
		const picked = new Set(gridSorted.map((e) => e.fingerprint));
		const rest = this.allPassing
			.filter((e) => !picked.has(e.fingerprint))
			.sort((a, b) => b.fitness - a.fitness);
		return [...gridSorted, ...rest].slice(0, k);
	}

	/** Return up to `k` highest-fitness stepping stones (or judge-only candidates). */
	topSteppingStones(k = 2): CandidateElite[] {
		const gridSorted = [...this.steppingGrid.values()].sort((a, b) => b.fitness - a.fitness);
		if (gridSorted.length >= k) return gridSorted.slice(0, k);
		const picked = new Set(gridSorted.map((e) => e.fingerprint));
		const rest = this.allCandidates
			.filter((e) => !(e.gate.executed && e.gate.passed) && !picked.has(e.fingerprint))
			.sort((a, b) => b.fitness - a.fitness);
		return [...gridSorted, ...rest].slice(0, k);
	}

	/** Return up to `k` best candidates overall for final judge comparison. */
	topForSelection(k = 3): CandidateElite[] {
		if (this.allPassing.length > 0) {
			return this.topPassingDistinct(k);
		}
		return this.topSteppingStones(k);
	}
}
