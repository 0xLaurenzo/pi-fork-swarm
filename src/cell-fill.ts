/**
 * Active Cell-Filling & Generation Steering mechanisms for `@inkling/pi-fork-swarm`:
 *   - `explicit_grid`             (G3): Explicit empty-cell targeting on fixed axes (Bitter-Lesson contrast)
 *   - `anti_collision`            (G4a): Axis-free Diagnostics Cards — repel from all existing cells
 *   - `diagnostic_triangulation`  (G4b): Axis-free Diagnostics Cards — diverge from Card A, partially overlap with B (& C)
 *   - `scout_hypotheses`          (G5): PlanSearch-style upfront mutually-exclusive repo-grounded hypotheses
 *   - `hypotheses_anti_collision` (G5+G4a): Bitter-Lesson combo — K-1 hint-free Scout hypotheses + 1 unseeded worker at Gen 0, adaptive G4a anti-collision (+ reserve hypotheses) for empty cells in Gen 1..R-1
 *   - `adversarial_tests`         (G6): Adversarial counterexample synthesis targeting existing passing elites
 */

import { buildDiagnosticsCard } from "./dynamic-archive.ts";
import type { AxisSpec, CandidateElite, SeedSpec } from "./types.ts";

/** Unseeded wildcard seed preventing upfront-planner lock-in (Bitter-Lesson escape hatch). */
export const UNSEEDED_WILDCARD_SEED: SeedSpec = {
	name: "unseeded_free",
	label: "Unseeded (Free Exploration)",
	directive:
		"Solve the task directly from first principles using the codebase and test suite. No preconceived approach or style constraints are imposed — let the code and compiler guide your design.",
};

/** Enumerate all Cartesian cells of `axes` with human-readable numeric criteria. */
export function enumerateGridCells(
	axes: readonly AxisSpec[],
): Array<{ key: string; description: string }> {
	if (axes.length === 0) return [];

	const axisBins = axes.map((ax) => {
		if (ax.kind === "churn") {
			const thresholds = ax.thresholds ?? [60];
			const labels = ax.binLabels ?? (thresholds.length === 1 ? ["compact", "extensive"] : ["compact", "medium", "extensive"]);
			return labels.map((binId, i) => {
				const crit =
					i === 0
						? `total changed lines <= ${thresholds[0]} LOC`
						: i === thresholds.length
							? `total changed lines > ${thresholds[thresholds.length - 1]} LOC`
							: `${thresholds[i - 1]} < total changed lines <= ${thresholds[i]} LOC`;
				return { axisId: ax.id, binId, crit };
			});
		}
		if (ax.kind === "complexity_delta") {
			const th = ax.threshold ?? 2;
			const labels = ax.binLabels ?? ["low_branch", "high_branch"];
			return [
				{ axisId: ax.id, binId: labels[0] ?? "low_branch", crit: `net added control-flow branches <= ${th}` },
				{ axisId: ax.id, binId: labels[1] ?? "high_branch", crit: `net added control-flow branches > ${th}` },
			];
		}
		if (ax.kind === "scope") {
			const max = ax.singleFileMax ?? 1;
			const labels = ax.binLabels ?? ["narrow_scope", "wide_scope"];
			return [
				{ axisId: ax.id, binId: labels[0] ?? "narrow_scope", crit: `files touched <= ${max}` },
				{ axisId: ax.id, binId: labels[1] ?? "wide_scope", crit: `files touched > ${max}` },
			];
		}
		const labels = ax.binLabels ?? ["low", "high"];
		return labels.map((binId) => ({ axisId: ax.id, binId, crit: `${ax.label}=${binId}` }));
	});

	let combos: Array<Array<{ axisId: string; binId: string; crit: string }>> = [[]];
	for (const bins of axisBins) {
		const next: typeof combos = [];
		for (const prefix of combos) {
			for (const b of bins) {
				next.push([...prefix, b]);
			}
		}
		combos = next;
	}

	return combos.map((items) => ({
		key: items.map((x) => `${x.axisId}=${x.binId}`).join("|"),
		description: items.map((x) => `${x.axisId}=${x.binId} (${x.crit})`).join(" AND "),
	}));
}

/**
 * G3 (`explicit_grid`): Assign worker `slotIdx` to an empty grid cell (or cycle all cells if full)
 * with explicit numeric axis targets.
 */
export function buildExplicitGridTargetDirective(
	axes: readonly AxisSpec[],
	existingElites: readonly CandidateElite[],
	slotIdx: number,
): string {
	const allCells = enumerateGridCells(axes);
	if (allCells.length === 0) return "";
	const occupied = new Set(existingElites.map((e) => e.niche.key));
	const emptyCells = allCells.filter((c) => !occupied.has(c.key));
	const pool = emptyCells.length > 0 ? emptyCells : allCells;
	const target = pool[Math.abs(slotIdx) % pool.length];

	return [
		`TARGET ARCHIVE CELL (\`${target.key}\` — ${emptyCells.length > 0 ? "currently EMPTY" : "reinforce"}):`,
		`- Shape your implementation so it lands in: ${target.description}.`,
		"- Stay faithful to fixing the root bug cleanly while deliberately matching this structural profile.",
	].join("\n");
}

/**
 * G4a (`anti_collision`): Axis-free novelty repulsion showing objective Diagnostics Cards of
 * existing archive cells and asking for a genuinely distinct engineering mechanism.
 * Optionally attaches a non-binding `reserveHypothesis` to break symmetry when multiple G4a
 * workers run in parallel in the same generation.
 */
export function buildAntiCollisionDirective(
	existingElites: readonly CandidateElite[],
	maxCards = 4,
	reserveHypothesis?: SeedSpec,
): string {
	if (existingElites.length === 0) return "";
	const shown = existingElites.slice(0, maxCards);
	const cards = shown
		.map((e, i) => buildDiagnosticsCard(e, `Existing_Cell_${String.fromCharCode(65 + i)}`))
		.join("\n\n");

	const reserveLines = reserveHypothesis
		? [
				"",
				"Optional unexplored direction to differentiate from parallel workers (feel free to deviate if the code suggests a better path):",
				`- [${reserveHypothesis.name}] ${reserveHypothesis.directive}`,
			]
		: [];

	return [
		"AXIS-FREE ANTI-COLLISION DIRECTIVE (do NOT repeat existing mechanisms):",
		"The population archive already contains the approaches summarized by these objective diagnostics:",
		"",
		cards,
		"",
		"Goal:",
		"- Build a solution in this clean worktree using a GENUINELY DIFFERENT engineering mechanism, code path, or invariant than ALL of the existing approaches above.",
		"- Do NOT merely tweak formatting, rename variables, or add minor guards on top of an existing approach.",
		...reserveLines,
	].join("\n");
}

/**
 * G4b (`diagnostic_triangulation`): Axis-free directional steering — tells the worker to
 * DIVERGE from Card A while PARTIALLY OVERLAPPING with Card B (and Card C when available),
 * steering search direction in semantic space without ever exposing numeric axes.
 */
export function buildDiagnosticTriangulationDirective(
	existingElites: readonly CandidateElite[],
	slotIdx: number,
): string {
	if (existingElites.length === 0) return "";

	// Deterministic rotation across slots so parallel workers triangulate different directions.
	const n = existingElites.length;
	const repelIdx = Math.abs(slotIdx) % n;
	const repelElite = existingElites[repelIdx];
	const overlapElites: CandidateElite[] = [];
	if (n >= 2) overlapElites.push(existingElites[(repelIdx + 1) % n]);
	if (n >= 3) overlapElites.push(existingElites[(repelIdx + 2) % n]);

	const repelCard = buildDiagnosticsCard(repelElite, "Card_A (DIVERGE FROM)");

	if (overlapElites.length === 0) {
		return [
			"AXIS-FREE DIRECTIONAL STEERING:",
			"Below is an objective diagnostic summary of an existing archive solution:",
			"",
			repelCard,
			"",
			"Direction:",
			"- Your solution MUST be fundamentally DIFFERENT from Card_A's core mechanism and control flow.",
			"- Stay anchored to the root bug and affected subsystem, but take a genuinely alternative design path (e.g., different abstraction boundary, data representation, or call-site vs callee fix).",
		].join("\n");
	}

	const overlapCards = overlapElites
		.map((e, i) => buildDiagnosticsCard(e, `Card_${String.fromCharCode(66 + i)} (PARTIALLY OVERLAP WITH)`))
		.join("\n\n");
	const overlapNames = overlapElites.map((_, i) => `Card_${String.fromCharCode(66 + i)}`).join(" and ");

	return [
		"AXIS-FREE DIRECTIONAL TRIANGULATION:",
		"Below are objective diagnostics of existing archive solutions (no predefined axes exist).",
		"",
		repelCard,
		"",
		overlapCards,
		"",
		"Direction:",
		`- Your solution MUST DIVERGE from Card_A: do NOT reuse Card_A's core mechanism or primary patch pattern.`,
		`- At the same time, PARTIALLY OVERLAP with ${overlapNames}: retain some of their structural direction (such as module/scope focus, helper boundaries, or edge-case posture) while solving the bug via a distinct mechanism that sits in a new region of the design space.`,
		"- Implement cleanly from scratch in this clean worktree.",
	].join("\n");
}

/**
 * G5 (`scout_hypotheses`): Zero-tool prompt asking the Coordinator (forked from Scout trunk)
 * to partition Gen 0 into `count` mutually exclusive, codebase-grounded hypotheses.
 */
export function buildScoutHypothesesPrompt(
	task: string,
	count: number,
	constraints: readonly string[],
): string {
	const constraintLines =
		constraints.length > 0 ? ["Hard constraints:", ...constraints.map((c) => `- ${c}`), ""] : [];
	return [
		`Do NOT call any tools. Based on the repository files and symbols you just inspected above, propose ${count} MUTUALLY EXCLUSIVE engineering hypotheses / solution architectures for this bug:`,
		`Task: ${task}`,
		"",
		...constraintLines,
		"Requirements:",
		`- Propose exactly ${count} genuinely distinct mechanisms grounded in the ACTUAL files, functions, and data structures of this repository (NOT generic personas like "minimal" or "idiomatic").`,
		"- Each hypothesis must differ meaningfully in its core mechanism, abstraction boundary, or invariant — let the repository itself dictate the alternatives.",
		"- Include any subtle or unstated edge cases that hypothesis specifically targets.",
		"",
		"Output format (exact prefix on each line):",
		...Array.from(
			{ length: count },
			(_, i) => `HYPOTHESIS ${i + 1} [short_slug]: <2-4 concise, concrete sentences>`,
		),
	].join("\n");
}

/** Parse `HYPOTHESIS N [slug]: directive` lines into `SeedSpec[]`, falling back cleanly for any missing slot. */
export function parseScoutHypotheses(
	responseText: string,
	count: number,
	fallbackSeeds: readonly SeedSpec[],
): SeedSpec[] {
	const parsed: SeedSpec[] = [];
	const usedNames = new Set<string>();

	const lines = responseText.split("\n");
	let current: { name: string; label: string; parts: string[] } | null = null;

	const flush = () => {
		if (!current) return;
		const directive = current.parts.join(" ").replace(/\s+/g, " ").trim();
		if (directive.length >= 15) {
			let uniqueName = current.name;
			let suffix = 2;
			while (usedNames.has(uniqueName)) {
				uniqueName = `${current.name}_${suffix++}`;
			}
			usedNames.add(uniqueName);
			parsed.push({
				name: uniqueName,
				label: current.label,
				directive: directive.slice(0, 800),
			});
		}
		current = null;
	};

	for (const rawLine of lines) {
		const m = rawLine.match(
			/^\s*(?:[*_`>\-\s]*)HYPOTHESIS\s+(\d+)\s*(?:\[\s*([A-Za-z0-9_-]+)\s*\])?\s*:\s*(.*)$/i,
		);
		if (m) {
			flush();
			const num = m[1];
			const rawSlug = (m[2] || `hyp_${num}`)
				.toLowerCase()
				.replace(/[^a-z0-9_]+/g, "_")
				.replace(/^_+|_+$/g, "")
				.slice(0, 28);
			const slug = rawSlug || `hyp_${num}`;
			current = {
				name: slug,
				label: `Hypothesis ${num} (${slug})`,
				parts: m[3] ? [m[3].trim()] : [],
			};
		} else if (current && rawLine.trim()) {
			current.parts.push(rawLine.trim());
		}
	}
	flush();

	const result: SeedSpec[] = parsed.slice(0, count);
	for (let i = result.length; i < count; i++) {
		const fb = fallbackSeeds[i % fallbackSeeds.length];
		let name = fb.name;
		let suffix = 2;
		while (usedNames.has(name)) {
			name = `${fb.name}_${suffix++}`;
		}
		usedNames.add(name);
		result.push({ ...fb, name });
	}
	return result;
}

/**
 * Partition `branches` Gen-0 slots for `hypotheses_anti_collision` (G5 + G4a):
 *   - First `branches - 1` slots receive mutually-exclusive Scout hypotheses (hint-free).
 *   - Final slot (`1` worker) is always `UNSEEDED_WILDCARD_SEED` so upfront planning cannot lock in the swarm.
 *   - Any extra hypotheses beyond `branches - 1` become reserves for Gen 1+ G4a symmetry breaking.
 */
export function buildHybridGen0Seeds(
	allHypotheses: readonly SeedSpec[],
	branches: number,
	fallbackSeeds: readonly SeedSpec[],
): { gen0Seeds: SeedSpec[]; reserveHypotheses: SeedSpec[] } {
	if (branches <= 1) {
		return { gen0Seeds: [UNSEEDED_WILDCARD_SEED], reserveHypotheses: [...allHypotheses] };
	}
	const seededCount = branches - 1;
	const gen0Seeds: SeedSpec[] = [];
	const usedNames = new Set<string>([UNSEEDED_WILDCARD_SEED.name]);

	for (let i = 0; i < seededCount; i++) {
		const src = allHypotheses[i] ?? fallbackSeeds[i % fallbackSeeds.length];
		let name = src.name;
		let suffix = 2;
		while (usedNames.has(name)) {
			name = `${src.name}_${suffix++}`;
		}
		usedNames.add(name);
		gen0Seeds.push({ ...src, name });
	}
	gen0Seeds.push(UNSEEDED_WILDCARD_SEED);

	const reserveHypotheses = allHypotheses.slice(seededCount).map((h) => ({ ...h }));
	return { gen0Seeds, reserveHypotheses };
}

/**
 * G6 (`adversarial_tests`): Zero-tool prompt asking the Coordinator (forked from Scout trunk)
 * to synthesize concrete adversarial edge-case counterexamples that could falsify existing
 * passing archive solutions.
 */
export function buildAdversarialCounterexamplePrompt(
	task: string,
	passingElites: readonly CandidateElite[],
	constraints: readonly string[],
): string {
	const top = passingElites.slice(0, 2);
	const blocks = top.map((e, i) => {
		const card = buildDiagnosticsCard(e, `Passing_Solution_${i + 1}`);
		return `${card}\n\`\`\`diff\n${e.diff.slice(0, 3200)}\n\`\`\``;
	});

	return [
		"Do NOT call any tools. You are an adversarial test designer trying to expose subtle bugs or missed edge cases in existing solutions that ALREADY pass the repository's current test suite.",
		`Task: ${task}`,
		...(constraints.length > 0 ? ["Constraints:", ...constraints.map((c) => `- ${c}`)] : []),
		"",
		"Existing solutions that pass current tests:",
		...blocks,
		"",
		"Identify 2–3 CONCRETE adversarial test scenarios / edge cases implied by the bug report or codebase invariants that these passing solutions might STILL handle incorrectly (for example: discarded aliases, strict vs lenient modes, boundary tokens, inflections/word boundaries, fallback paths, or non-ASCII/binary inputs).",
		"Format each as:",
		"COUNTEREXAMPLE 1: <exact input/setup, expected behavior, and why existing patches likely fail it>",
		"COUNTEREXAMPLE 2: <...>",
	].join("\n\n");
}

/** Parse adversarial counterexample prompt response into a clean worker directive block. */
export function buildAdversarialWorkerDirective(counterexampleText: string): string {
	const cleaned = counterexampleText.trim().slice(0, 1600);
	if (!cleaned) return "";
	return [
		"ADVERSARIAL COUNTEREXAMPLE CHALLENGE:",
		"Existing candidates pass the repository's old tests, but an adversarial review flagged these potential missed edge cases:",
		"",
		cleaned,
		"",
		"Instructions:",
		"- FIRST add concrete unit test(s) in the repository's test file(s) covering the valid counterexample(s) above.",
		"- Verify your fix passes BOTH all existing tests AND your new adversarial edge-case test(s).",
		"- Do NOT rely on brittle fallbacks that break under these edge cases.",
	].join("\n");
}
