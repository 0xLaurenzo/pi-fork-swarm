/**
 * CodeEvolve quality-diversity archive & multi-island ring population.
 *
 * Implements:
 *   1. Pluggable MAP-Elites grid per island (challenging strictly within the same cell)
 *   2. Exact rank-based selection (`p(S) ∝ 1 / rk(S)`) with optional seeded PRNG
 *   3. Full lineage graph (`getAncestors(id, k)` for Depth Exploitation, complete ancestor
 *      ID + fingerprint exclusion for Inspiration-Based Crossover, and complete individual
 *      retention so cross-island deduplication never leaves dangling parent IDs)
 *   4. Multi-island ring migration (`0 → 1 → ... → M-1 → 0`) via within-cell insertion
 *   5. Canonical full-patch fingerprinting (preserving hunk locations, modes, & binary data)
 *   6. Lexicographic execution fitness ladder (all pass > partial tests > compiles > edit)
 *      plus benchmark-only and check+benchmark support.
 */

import { createHash } from "node:crypto";
import { classifyNicheWithAxes } from "./axes.ts";
import { countDiffChangedLines, splitDiffProdAndTest } from "./cross-test.ts";
import { getTaskPreset } from "./prompts/presets.ts";
import type { FitnessWeights } from "./prompts/types.ts";
import type { AxisSpec, CandidateElite, NicheKey, SeedSpec, TestGateResult, VerificationConfig } from "./types.ts";

export const DEFAULT_SEED_SPECS: readonly SeedSpec[] = getTaskPreset("bugfix").seedDirectives;

/** Deterministic Mulberry32 PRNG for reproducible evolutionary benchmarks. */
export function createSeededRng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Return `count` diverse seed specifications for Generation 0. */
export function selectSeedSpecs(count: number, source: readonly SeedSpec[] = DEFAULT_SEED_SPECS): SeedSpec[] {
	const pool = source.length > 0 ? source : DEFAULT_SEED_SPECS;
	const out: SeedSpec[] = [];
	for (let i = 0; i < count; i++) {
		const base = pool[i % pool.length];
		out.push(
			i < pool.length
				? base
				: { ...base, name: `${base.name}_${i + 1}`, label: `${base.label} #${i + 1}` },
		);
	}
	return out;
}

/**
 * Canonical patch fingerprint (SHA-256).
 *
 * Preserves file paths, hunk locations (`@@ ... @@`), context, file modes, and binary
 * payloads so identical textual edits at TWO DIFFERENT locations never collide and drop
 * a valid fix before verification. Strips only transient `index <oid>..<oid>` blob headers.
 */
export function diffFingerprint(diff: string): string {
	const canonical = diff
		.split("\n")
		.filter((line) => !line.startsWith("index "))
		.join("\n");
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

/** Default 2×2 niche classifier (back-compat helper when no custom axes are provided). */
export function classifyNiche(
	churnLoc: number,
	filesTouched: readonly string[],
	diff = "",
	axes?: readonly AxisSpec[],
): NicheKey {
	const activeAxes: readonly AxisSpec[] = axes ?? getTaskPreset("bugfix").defaultAxesSmall;
	return classifyNicheWithAxes({ diff, filesTouched, churnLoc }, activeAxes);
}

export function formatNiche(niche: NicheKey): string {
	return niche.key;
}

function computeBenchBonus(gate: TestGateResult, weights: FitnessWeights): number {
	if (!gate.benchExecuted || gate.benchMetric === null) return 0;
	const w = weights.benchWeight > 0 ? weights.benchWeight : 10;
	const normalizedMetric =
		gate.benchGoal === "lower"
			? 1000 / Math.max(0.001, Math.abs(gate.benchMetric))
			: gate.benchMetric;
	return Math.log1p(Math.max(0, normalizedMetric)) * w;
}

/**
 * Lexicographic scalar execution fitness for MAP-Elites & rank selection:
 *   - Tier 4 (`1000+`): All tests pass (+ test count + optional benchmark bonus - churn penalty)
 *   - Tier 3 (`250..650`): Compiles and passes a non-zero fraction of tests
 *   - Tier 2 (`320` check-only / `150` tests ran with 0 passes): Compiles cleanly
 *   - Tier 1 (`<= 50`): Fails to compile (lowest stepping stone)
 *   - Judge-only (`!executed && !checkExecuted`): `300 + optional bench bonus - churn penalty`
 */
export function computeFitness(
	gate: TestGateResult,
	churnLoc: number,
	weights: FitnessWeights = getTaskPreset("bugfix").fitnessWeights,
	smoothChurnTiebreak = false,
): number {
	if (gate.aborted) {
		return 0;
	}

	const baseChurnPenalty = Math.min(churnLoc, weights.maxChurnPenaltyLoc) * weights.churnPenaltyPerLoc;
	const overflowChurn = smoothChurnTiebreak ? Math.max(0, churnLoc - weights.maxChurnPenaltyLoc) : 0;
	const churnPenalty = baseChurnPenalty + (overflowChurn > 0 ? Math.log2(1 + overflowChurn) * 0.5 : 0);

	// Judge-only or benchmark-only mode (no check or test command configured)
	if (!gate.executed && !gate.checkExecuted) {
		const benchBonus = computeBenchBonus(gate, weights);
		return Number((300 + benchBonus - churnPenalty).toFixed(2));
	}

	if (!gate.compiled) {
		return Number(Math.max(1, 50 - churnPenalty * 0.25).toFixed(2));
	}

	if (gate.executed && gate.passed) {
		const score =
			1000 +
			Math.min(gate.testsPassedCount, 200) * 0.5 +
			computeBenchBonus(gate, weights) -
			churnPenalty;
		return Number(score.toFixed(2));
	}

	// Check-only (or check + benchmark) with no test command
	if (!gate.executed && gate.checkExecuted && gate.compiled) {
		const score = 320 + computeBenchBonus(gate, weights) - churnPenalty;
		return Number(score.toFixed(2));
	}

	const total = gate.testsPassedCount + gate.testsFailedCount;
	const passRatio = total > 0 ? gate.testsPassedCount / total : 0;
	if (gate.testsPassedCount > 0) {
		return Number((250 + passRatio * 400 - churnPenalty).toFixed(2));
	}

	// Compiles cleanly, 0 tests passed yet
	return Number((150 - churnPenalty * 0.5).toFixed(2));
}

/**
 * Determine whether a candidate passed EVERY configured mandatory verification gate
 * and is safe for automatic application (`--apply` / `applyWinner: true`).
 */
export function isEligibleForAutoApply(
	candidate: CandidateElite | null,
	verification: Pick<VerificationConfig, "checkCommand" | "testCommand" | "benchCommand">,
): boolean {
	if (!candidate) return false;
	const g = candidate.gate;
	if (g.aborted) return false;
	if (verification.checkCommand && (!g.checkExecuted || !g.compiled)) return false;
	if (verification.testCommand && (!g.executed || !g.passed)) return false;
	if (verification.benchCommand && (!g.benchExecuted || !g.benchPassed)) return false;
	return true;
}

/**
 * Compute exact normalized harmonic rank probabilities (`p(S) ∝ 1 / rk(S)`).
 * Input must be ordered best-first (rank 1 = index 0).
 */
export function computeRankProbabilities(count: number): number[] {
	if (count <= 0) return [];
	let harmonic = 0;
	for (let r = 1; r <= count; r++) {
		harmonic += 1 / r;
	}
	const probs: number[] = [];
	for (let r = 1; r <= count; r++) {
		probs.push(1 / r / harmonic);
	}
	return probs;
}

/**
 * Sample up to `k` distinct candidates without replacement using CodeEvolve's
 * scale-invariant rank distribution `p(S) ∝ 1 / rk(S)`.
 */
export function sampleByRank<T extends { fitness: number; id: string }>(
	candidates: readonly T[],
	k: number,
	rng: () => number = Math.random,
): T[] {
	if (candidates.length === 0 || k <= 0) return [];
	const remaining = [...candidates].sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
	const picked: T[] = [];
	const target = Math.min(k, remaining.length);

	for (let step = 0; step < target; step++) {
		const probs = computeRankProbabilities(remaining.length);
		const u = rng();
		let acc = 0;
		let chosenIdx = remaining.length - 1;
		for (let i = 0; i < probs.length; i++) {
			acc += probs[i];
			if (u <= acc) {
				chosenIdx = i;
				break;
			}
		}
		picked.push(remaining[chosenIdx]);
		remaining.splice(chosenIdx, 1);
	}

	return picked;
}

/**
 * Single-island MAP-Elites archive with full lineage lookups.
 */
export class MapElitesArchive {
	private readonly seenFingerprints = new Set<string>();
	private readonly grid = new Map<string, CandidateElite>();
	private readonly byId = new Map<string, CandidateElite>();
	readonly allCandidates: CandidateElite[] = [];
	readonly allPassing: CandidateElite[] = [];
	duplicatesSkipped = 0;

	isDuplicate(fingerprint: string): boolean {
		return this.seenFingerprints.has(fingerprint);
	}

	getById(id: string): CandidateElite | undefined {
		return this.byId.get(id);
	}

	/**
	 * Insert candidate into its behavioral cell; replaces existing cell elite iff strictly higher fitness.
	 * Returns `true` if the candidate was novel (non-duplicate fingerprint on this island).
	 */
	insert(elite: CandidateElite): boolean {
		if (this.seenFingerprints.has(elite.fingerprint)) {
			this.duplicatesSkipped++;
			return false;
		}
		this.seenFingerprints.add(elite.fingerprint);
		this.byId.set(elite.id, elite);
		this.allCandidates.push(elite);
		if (elite.gate.executed && elite.gate.passed) {
			this.allPassing.push(elite);
		}

		const key = elite.niche.key;
		const prev = this.grid.get(key);
		if (!prev || elite.fitness > prev.fitness) {
			this.grid.set(key, elite);
		}
		return true;
	}

	/**
	 * Insert a migrant from another island into its behavioral cell (within-cell competition).
	 * Returns `true` if the migrant became the new elite of its cell on this island.
	 */
	receiveMigrant(migrant: CandidateElite): boolean {
		this.byId.set(migrant.id, migrant);
		const key = migrant.niche.key;
		const prev = this.grid.get(key);
		if (prev && prev.fingerprint === migrant.fingerprint) {
			return false;
		}
		if (!prev || migrant.fitness > prev.fitness) {
			this.seenFingerprints.add(migrant.fingerprint);
			this.grid.set(key, migrant);
			if (!this.allCandidates.some((c) => c.fingerprint === migrant.fingerprint)) {
				this.allCandidates.push(migrant);
				if (migrant.gate.executed && migrant.gate.passed) {
					this.allPassing.push(migrant);
				}
			}
			return true;
		}
		return false;
	}

	/** Active MAP-Elites cell elites sorted by fitness descending (stable tie-break by id). */
	elites(): CandidateElite[] {
		return [...this.grid.values()].sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
	}

	/** Sample `k` parents from active elites (or all candidates if grid is sparse) using `1 / rk(S)`. */
	sampleParentsByRank(k: number, rng: () => number = Math.random): CandidateElite[] {
		const pool = this.elites().length > 0 ? this.elites() : this.allCandidates;
		return sampleByRank(pool, k, rng);
	}

	/** Uniformly sample one elite across DISTINCT strategy prompts to avoid overweighting one strategy. */
	sampleUniform(rng: () => number = Math.random): CandidateElite | undefined {
		const pool = this.elites().length > 0 ? this.elites() : this.allCandidates;
		if (pool.length === 0) return undefined;
		// Deduplicate by strategyPrompt so repeated descendants of one strategy don't dominate uniform sampling.
		const byStrategy = new Map<string, CandidateElite>();
		for (const c of pool) {
			const prev = byStrategy.get(c.strategyPrompt);
			if (!prev || c.fitness > prev.fitness) {
				byStrategy.set(c.strategyPrompt, c);
			}
		}
		const unique = [...byStrategy.values()];
		const idx = Math.min(unique.length - 1, Math.floor(rng() * unique.length));
		return unique[idx];
	}

	/** Return up to `k` highest-fitness distinct passing elites (preferring distinct cells first). */
	topPassingDistinct(k = 2): CandidateElite[] {
		const cellPassing = this.elites().filter((e) => e.gate.executed && e.gate.passed);
		if (cellPassing.length >= k) return cellPassing.slice(0, k);
		const picked = new Set(cellPassing.map((e) => e.fingerprint));
		const rest = this.allPassing
			.filter((e) => !picked.has(e.fingerprint))
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		return [...cellPassing, ...rest].slice(0, k);
	}

	/** Return up to `k` highest-fitness non-passing stepping stones (preferring distinct cells first). */
	topSteppingStones(k = 2): CandidateElite[] {
		const cellStepping = this.elites().filter((e) => !(e.gate.executed && e.gate.passed));
		if (cellStepping.length >= k) return cellStepping.slice(0, k);
		const picked = new Set(cellStepping.map((e) => e.fingerprint));
		const rest = this.allCandidates
			.filter((e) => !(e.gate.executed && e.gate.passed) && !picked.has(e.fingerprint))
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		return [...cellStepping, ...rest].slice(0, k);
	}

	/** Return up to `k` best candidates overall for final judge comparison. */
	topForSelection(k = 3): CandidateElite[] {
		if (this.allPassing.length > 0) {
			return this.topPassingDistinct(k);
		}
		return this.topSteppingStones(k);
	}

	bestFitness(): number {
		let best = -Infinity;
		for (const c of this.allCandidates) {
			if (c.fitness > best) best = c.fitness;
		}
		return best === -Infinity ? 0 : best;
	}

	/** Re-classify all existing candidates under updated axes (used by MESB sliding boundaries & progressive resolution). */
	rebinAll(axes: readonly AxisSpec[]): void {
		this.grid.clear();
		for (const c of this.allCandidates) {
			c.niche = classifyNicheWithAxes(
				{ diff: c.diff, filesTouched: c.filesTouched, churnLoc: c.churnLoc },
				axes,
			);
			const key = c.niche.key;
			const prev = this.grid.get(key);
			if (!prev || c.fitness > prev.fitness) {
				this.grid.set(key, c);
			}
		}
	}
}

/**
 * Multi-island CodeEvolve population managing 1..N islands in a ring topology,
 * complete individual retention (preventing dangling trace lineage IDs), and
 * ancestor-free rank-based inspiration sampling.
 */
export class IslandPopulation {
	readonly islands: MapElitesArchive[];
	private readonly globalById = new Map<string, CandidateElite>();
	private readonly globalFingerprints = new Map<string, CandidateElite>();
	/** Globally deduplicated unique implementations. */
	readonly allCandidates: CandidateElite[] = [];
	/** Every accepted individual ID across all islands (ensures complete trace lineage). */
	readonly allIndividuals: CandidateElite[] = [];
	readonly allPassing: CandidateElite[] = [];
	duplicatesSkipped = 0;

	constructor(islandCount = 1) {
		const n = Math.max(1, Math.floor(islandCount));
		this.islands = Array.from({ length: n }, () => new MapElitesArchive());
	}

	get islandCount(): number {
		return this.islands.length;
	}

	island(islandId: number): MapElitesArchive {
		return this.islands[islandId % this.islands.length];
	}

	isDuplicateOnIsland(islandId: number, fingerprint: string): boolean {
		return this.island(islandId).isDuplicate(fingerprint);
	}

	findByFingerprint(fingerprint: string): CandidateElite | undefined {
		return this.globalFingerprints.get(fingerprint);
	}

	insert(elite: CandidateElite): boolean {
		const isl = this.island(elite.islandId);
		const inserted = isl.insert(elite);
		if (!inserted) {
			this.duplicatesSkipped++;
			return false;
		}
		this.globalById.set(elite.id, elite);
		this.allIndividuals.push(elite);

		if (!this.globalFingerprints.has(elite.fingerprint)) {
			this.globalFingerprints.set(elite.fingerprint, elite);
			this.allCandidates.push(elite);
			if (elite.gate.executed && elite.gate.passed) {
				this.allPassing.push(elite);
			}
		}
		return true;
	}

	/**
	 * Walk the primary parent chain backwards and return up to `k` recent ancestors
	 * ordered oldest → newest (for Depth Exploitation text-space gradient).
	 */
	getAncestors(candidateId: string, k: number): CandidateElite[] {
		if (k <= 0) return [];
		const chain: CandidateElite[] = [];
		const visited = new Set<string>([candidateId]);
		let curr = this.globalById.get(candidateId);

		while (curr && chain.length < k && curr.parents.length > 0) {
			const primaryParentId = curr.parents[0];
			if (visited.has(primaryParentId)) break;
			visited.add(primaryParentId);
			const parent = this.globalById.get(primaryParentId);
			if (!parent) break;
			chain.push(parent);
			curr = parent;
		}

		return chain.reverse();
	}

	/** Compute the complete ancestor closure (self + all recursive parents) of `candidateId`. */
	getLineageClosure(candidateId: string): { ids: Set<string>; fingerprints: Set<string> } {
		const ids = new Set<string>([candidateId]);
		const fingerprints = new Set<string>();
		const queue = [candidateId];

		while (queue.length > 0) {
			const id = queue.shift()!;
			const node = this.globalById.get(id);
			if (!node) continue;
			fingerprints.add(node.fingerprint);
			for (const pId of node.parents) {
				if (!ids.has(pId)) {
					ids.add(pId);
					queue.push(pId);
				}
			}
		}
		return { ids, fingerprints };
	}

	/**
	 * Select up to `iota` inspirations on `islandId` for parent `parentId`:
	 *   Step 1: Exclude `parentId` AND its entire ancestor closure (by both ID and fingerprint!).
	 *   Step 2: Sample from active MAP-Elites cells via `1 / rk(S)`. Only fill remaining slots
	 *           from non-elite historical candidates if fewer than `iota` active elites exist
	 *           (so eliminated non-elites NEVER displace active elites).
	 */
	sampleInspirations(
		islandId: number,
		parentId: string,
		iota: number,
		rng: () => number = Math.random,
	): CandidateElite[] {
		if (iota <= 0) return [];
		const { ids: lineageIds, fingerprints: lineageFps } = this.getLineageClosure(parentId);
		const isl = this.island(islandId);

		const isEligible = (c: CandidateElite) =>
			!lineageIds.has(c.id) && !lineageFps.has(c.fingerprint);

		const elitePool = isl.elites().filter(isEligible);
		if (elitePool.length >= iota) {
			return sampleByRank(elitePool, iota, rng);
		}

		// Retain all eligible active elites first; fill only the remaining shortage from historical candidates.
		const picked = [...elitePool];
		const seenFps = new Set(picked.map((c) => c.fingerprint));
		const historical = isl.allCandidates.filter((c) => isEligible(c) && !seenFps.has(c.fingerprint));
		const fill = sampleByRank(historical, iota - picked.length, rng);
		return [...picked, ...fill];
	}

	/**
	 * Ring migration (`0 → 1 → ... → M-1 → 0`): copy up to `count` top elites from each island
	 * into the next island's MAP-Elites grid (competing strictly inside the matching cell).
	 * Returns total number of elites accepted on destination islands.
	 */
	migrateRing(count = 1): number {
		if (this.islands.length <= 1 || count <= 0) return 0;
		const snapshots = this.islands.map((isl) => isl.elites().slice(0, count));
		let accepted = 0;
		for (let i = 0; i < this.islands.length; i++) {
			const dest = this.islands[(i + 1) % this.islands.length];
			for (const migrant of snapshots[i]) {
				if (dest.receiveMigrant(migrant)) {
					accepted++;
				}
			}
		}
		return accepted;
	}

	bestFitness(): number {
		let best = -Infinity;
		for (const c of this.allCandidates) {
			if (c.fitness > best) best = c.fitness;
		}
		return best === -Infinity ? 0 : best;
	}

	/** Re-classify every island archive under updated axes (MESB / progressive resolution). */
	rebinAll(axes: readonly AxisSpec[]): void {
		for (const isl of this.islands) {
			isl.rebinAll(axes);
		}
	}

	/** Trace primary ancestor chain back to the root candidate ID (for lineage-diverse finalist selection). */
	private rootLineageId(id: string): string {
		const visited = new Set<string>();
		let cur = id;
		while (!visited.has(cur)) {
			visited.add(cur);
			const node = this.globalById.get(cur);
			if (!node || node.parents.length === 0) return cur;
			cur = node.parents[0];
		}
		return cur;
	}

	/**
	 * Return top `k` global finalists (distinct passing elites across all islands, or compiling/stepping stones).
	 * Priority order:
	 *   1. Distinct active MAP-Elites cell elites (sorted by fitness descending).
	 *   2. When fewer than `k` cells are occupied, prefer candidates from distinct root lineages first
	 *      so the Judge compares genuinely different solutions rather than near-identical clones.
	 *   3. Fill any remaining slots by raw fitness descending.
	 */
	topForSelection(k = 3): CandidateElite[] {
		const seen = new Set<string>();
		const seenRoots = new Set<string>();
		const pool = this.allPassing.length > 0 ? this.allPassing : this.allCandidates;
		const cellElites: CandidateElite[] = [];
		for (const isl of this.islands) {
			for (const e of isl.elites()) {
				const isPass = e.gate.executed && e.gate.passed;
				if (this.allPassing.length > 0 && !isPass) continue;
				if (!seen.has(e.fingerprint)) {
					seen.add(e.fingerprint);
					cellElites.push(e);
				}
			}
		}
		cellElites.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		if (cellElites.length >= k) return cellElites.slice(0, k);

		const picked = [...cellElites];
		for (const c of picked) seenRoots.add(this.rootLineageId(c.id));

		const rest = pool
			.filter((c) => !seen.has(c.fingerprint))
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));

		// Prefer distinct root lineages before taking multiple descendants of the same seed
		for (const c of rest) {
			if (picked.length >= k) break;
			const root = this.rootLineageId(c.id);
			if (!seenRoots.has(root)) {
				seenRoots.add(root);
				seen.add(c.fingerprint);
				picked.push(c);
			}
		}
		for (const c of rest) {
			if (picked.length >= k) break;
			if (!seen.has(c.fingerprint)) {
				seen.add(c.fingerprint);
				picked.push(c);
			}
		}
		return picked.slice(0, k);
	}

	/**
	 * Select a broader spectrum-diverse candidate pool (default up to `maxPool = 10`) for
	 * Cross-Test-first execution screening BEFORE shrinking to `judgeFinalists`.
	 *
	 * Prevents scalar churn penalties (`-prodChurnLoc`) from crowding out slightly larger,
	 * more complete fixes at higher eval budgets (`E=12..24`):
	 *   - When `uniquePassing <= maxPool`, returns ALL unique passing candidates.
	 *   - When `uniquePassing > maxPool`, reserves slots for BOTH distinct compact cell elites
	 *     AND test-rich / late-generation / comprehensive candidates across the churn spectrum.
	 */
	topForCrossTest(maxPool = 10): CandidateElite[] {
		if (maxPool <= 0) return [];
		const rawPool = this.allPassing.length > 0 ? this.allPassing : this.allCandidates;
		// Deduplicate globally by fingerprint (keeping highest-fitness instance)
		const byFp = new Map<string, CandidateElite>();
		for (const c of rawPool) {
			const prev = byFp.get(c.fingerprint);
			if (!prev || c.fitness > prev.fitness || (c.fitness === prev.fitness && c.generation > prev.generation)) {
				byFp.set(c.fingerprint, c);
			}
		}
		const uniqueAll = [...byFp.values()];
		if (uniqueAll.length <= maxPool) {
			return uniqueAll.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		}

		const picked: CandidateElite[] = [];
		const seenFp = new Set<string>();
		const seenRoots = new Set<string>();
		const add = (c: CandidateElite) => {
			if (picked.length >= maxPool || seenFp.has(c.fingerprint)) return;
			seenFp.add(c.fingerprint);
			seenRoots.add(this.rootLineageId(c.id));
			picked.push(c);
		};

		// Reserve dedicated slots for comprehensive / test-rich / late-generation fixes so
		// compact cell elites + root lineages can NEVER crowd out larger complete solutions.
		const comprehensiveReserve = maxPool >= 4 ? Math.max(2, Math.floor(maxPool * 0.3)) : 0;
		const compactAndRootCap = Math.max(1, maxPool - comprehensiveReserve);

		// 1. Distinct active MAP-Elites cell elites (within compactAndRootCap)
		const cellCap = Math.min(compactAndRootCap, Math.max(1, Math.ceil(maxPool * 0.6)));
		const cellElites: CandidateElite[] = [];
		const seenCellFp = new Set<string>();
		for (const isl of this.islands) {
			for (const e of isl.elites()) {
				const isPass = e.gate.executed && e.gate.passed;
				if (this.allPassing.length > 0 && !isPass) continue;
				if (!seenCellFp.has(e.fingerprint)) {
					seenCellFp.add(e.fingerprint);
					cellElites.push(e);
				}
			}
		}
		cellElites.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		for (const e of cellElites.slice(0, cellCap)) add(e);

		// 2. Distinct root lineages not yet represented (still respecting comprehensiveReserve!)
		const byFitness = uniqueAll
			.filter((c) => !seenFp.has(c.fingerprint))
			.sort((a, b) => b.fitness - a.fitness || a.id.localeCompare(b.id));
		for (const c of byFitness) {
			if (picked.length >= compactAndRootCap) break;
			if (!seenRoots.has(this.rootLineageId(c.id))) add(c);
		}

		// 3. Interleave comprehensive / test-rich / late-generation fixes with remaining top-fitness candidates
		const metaCache = new Map<string, { testLoc: number; prodLoc: number }>();
		const getMeta = (c: CandidateElite) => {
			let m = metaCache.get(c.fingerprint);
			if (!m) {
				const sp = splitDiffProdAndTest(c.diff);
				m = { testLoc: countDiffChangedLines(sp.testDiff), prodLoc: countDiffChangedLines(sp.prodDiff) };
				metaCache.set(c.fingerprint, m);
			}
			return m;
		};
		const byComprehensive = uniqueAll
			.filter((c) => !seenFp.has(c.fingerprint))
			.sort((a, b) => {
				const ma = getMeta(a);
				const mb = getMeta(b);
				const aHasTest = ma.testLoc > 0 ? 1 : 0;
				const bHasTest = mb.testLoc > 0 ? 1 : 0;
				if (bHasTest !== aHasTest) return bHasTest - aHasTest;
				if (b.generation !== a.generation) return b.generation - a.generation;
				if (mb.prodLoc !== ma.prodLoc) return mb.prodLoc - ma.prodLoc;
				return b.fitness - a.fitness || a.id.localeCompare(b.id);
			});

		let ci = 0;
		let fi = 0;
		while (picked.length < maxPool && (ci < byComprehensive.length || fi < byFitness.length)) {
			while (ci < byComprehensive.length && seenFp.has(byComprehensive[ci].fingerprint)) ci++;
			if (ci < byComprehensive.length) add(byComprehensive[ci++]);
			while (fi < byFitness.length && seenFp.has(byFitness[fi].fingerprint)) fi++;
			if (fi < byFitness.length) add(byFitness[fi++]);
		}

		return picked.slice(0, maxPool);
	}
}
