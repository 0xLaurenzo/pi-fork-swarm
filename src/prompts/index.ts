/**
 * Prompt registry for `@inkling/pi-fork-swarm`.
 *
 * Isolates every prompt pack and individual prompt component so they can be:
 *   1. Selected via `--pack <id>` or `.pi/swarm.json`
 *   2. Overridden one component at a time for controlled A/B benchmarking (rejecting unknown role keys!)
 *   3. Inspected and previewed live during `/swarm plan` or `/swarm prompts`
 */

import type { PromptComponentOverrides, SeedSpec, TaskPresetName } from "../types.ts";
import {
	ALL_PROMPT_COMPONENTS,
	CROSSOVER_CODEEVOLVE_V1,
	CROSSOVER_COMPACT_V1,
	DEPTH_EXPLOIT_CODEEVOLVE_V1,
	DEPTH_EXPLOIT_COMPACT_V1,
	JUDGE_BLIND_TOURNAMENT_V1,
	JUDGE_CODEEVOLVE_V1,
	META_PROMPT_EXEC_CODEEVOLVE_V1,
	META_PROMPT_GEN_CODEEVOLVE_V1,
	SCOUT_CODEEVOLVE_V1,
	SCOUT_COMPACT_V1,
	SEED_CODEEVOLVE_V1,
	SEED_COMPACT_V1,
} from "./components.ts";
import { getTaskPreset, TASK_PRESETS, VALID_PRESET_NAMES } from "./presets.ts";
import type { PromptComponent, PromptRole, ResolvedPromptPack } from "./types.ts";

export { getTaskPreset, TASK_PRESETS, VALID_PRESET_NAMES };
export * from "./components.ts";
export * from "./types.ts";

export const DEFAULT_PROMPT_PACK_ID = "swarm-v2";

export const VALID_PROMPT_ROLES: readonly PromptRole[] = [
	"scout",
	"seed",
	"metaPromptGen",
	"metaPromptExec",
	"depthExploit",
	"inspirationCrossover",
	"judge",
];

const VALID_ROLE_SET = new Set<string>(VALID_PROMPT_ROLES);

export const PROMPT_PACKS: Record<string, ResolvedPromptPack> = {
	"swarm-v2": {
		id: "swarm-v2",
		description:
			"Empirically validated production pack: token-lean compact-v1 worker prompts + blind de-anchored tournament/rubric judge (J23).",
		scout: SCOUT_COMPACT_V1,
		seed: SEED_COMPACT_V1,
		metaPromptGen: META_PROMPT_GEN_CODEEVOLVE_V1,
		metaPromptExec: META_PROMPT_EXEC_CODEEVOLVE_V1,
		depthExploit: DEPTH_EXPLOIT_COMPACT_V1,
		inspirationCrossover: CROSSOVER_COMPACT_V1,
		judge: JUDGE_BLIND_TOURNAMENT_V1,
	},
	"codeevolve-v1": {
		id: "codeevolve-v1",
		description:
			"Full structured CodeEvolve prompts (structured Scout, k-ancestor Depth, ι-inspiration Crossover, clean Meta-Prompting, rubric Judge).",
		scout: SCOUT_CODEEVOLVE_V1,
		seed: SEED_CODEEVOLVE_V1,
		metaPromptGen: META_PROMPT_GEN_CODEEVOLVE_V1,
		metaPromptExec: META_PROMPT_EXEC_CODEEVOLVE_V1,
		depthExploit: DEPTH_EXPLOIT_CODEEVOLVE_V1,
		inspirationCrossover: CROSSOVER_CODEEVOLVE_V1,
		judge: JUDGE_CODEEVOLVE_V1,
	},
	"compact-v1": {
		id: "compact-v1",
		description:
			"Token-lean ablation pack (shorter Scout/Seed/Crossover + score-trail Depth Exploitation) for controlled prompt-length A/B benchmarks.",
		scout: SCOUT_COMPACT_V1,
		seed: SEED_COMPACT_V1,
		metaPromptGen: META_PROMPT_GEN_CODEEVOLVE_V1,
		metaPromptExec: META_PROMPT_EXEC_CODEEVOLVE_V1,
		depthExploit: DEPTH_EXPLOIT_COMPACT_V1,
		inspirationCrossover: CROSSOVER_COMPACT_V1,
		judge: JUDGE_CODEEVOLVE_V1,
	},
};

const COMPONENT_BY_ID = new Map<string, PromptComponent<any>>(
	ALL_PROMPT_COMPONENTS.map((c) => [c.id, c]),
);

export function listPromptPacks(): Array<{ id: string; description: string; components: Record<PromptRole, string> }> {
	return Object.values(PROMPT_PACKS).map((p) => ({
		id: p.id,
		description: p.description,
		components: getPromptComponentIdMap(p),
	}));
}

export function listPromptComponents(role?: PromptRole): Array<{ id: string; role: PromptRole; description: string }> {
	return ALL_PROMPT_COMPONENTS.filter((c) => !role || c.role === role).map((c) => ({
		id: c.id,
		role: c.role,
		description: c.description,
	}));
}

export function getPromptComponentIdMap(pack: ResolvedPromptPack): Record<PromptRole, string> {
	return {
		scout: pack.scout.id,
		seed: pack.seed.id,
		metaPromptGen: pack.metaPromptGen.id,
		metaPromptExec: pack.metaPromptExec.id,
		depthExploit: pack.depthExploit.id,
		inspirationCrossover: pack.inspirationCrossover.id,
		judge: pack.judge.id,
	};
}

/**
 * Resolve a named `PromptPack` plus any per-component overrides (rejects unknown role keys and mismatched roles).
 */
export function resolvePromptPack(
	packId: string = DEFAULT_PROMPT_PACK_ID,
	overrides?: PromptComponentOverrides,
): ResolvedPromptPack {
	const base = PROMPT_PACKS[packId];
	if (!base) {
		throw new Error(
			`Unknown prompt pack "${packId}". Available packs: ${Object.keys(PROMPT_PACKS).join(", ")}`,
		);
	}
	if (!overrides) return base;

	// P3 #45: Reject typos / unknown override role keys instead of silently keeping the default!
	for (const key of Object.keys(overrides)) {
		if (!VALID_ROLE_SET.has(key)) {
			throw new Error(
				`Unknown prompt component role override "${key}". Valid roles: ${VALID_PROMPT_ROLES.join(", ")}`,
			);
		}
	}

	const pick = <T>(role: PromptRole, fallback: PromptComponent<T>, overrideId?: string): PromptComponent<T> => {
		if (!overrideId) return fallback;
		const found = COMPONENT_BY_ID.get(overrideId);
		if (!found) {
			const validForRole = listPromptComponents(role)
				.map((c) => c.id)
				.join(", ");
			throw new Error(`Unknown prompt component "${overrideId}" for role "${role}". Available: ${validForRole}`);
		}
		if (found.role !== role) {
			throw new Error(`Prompt component "${overrideId}" has role "${found.role}", expected "${role}".`);
		}
		return found as PromptComponent<T>;
	};

	return {
		id: base.id,
		description: base.description,
		scout: pick("scout", base.scout, overrides.scout),
		seed: pick("seed", base.seed, overrides.seed),
		metaPromptGen: pick("metaPromptGen", base.metaPromptGen, overrides.metaPromptGen),
		metaPromptExec: pick("metaPromptExec", base.metaPromptExec, overrides.metaPromptExec),
		depthExploit: pick("depthExploit", base.depthExploit, overrides.depthExploit),
		inspirationCrossover: pick("inspirationCrossover", base.inspirationCrossover, overrides.inspirationCrossover),
		judge: pick("judge", base.judge, overrides.judge),
	};
}

/**
 * Render a live preview of any prompt component using resolved task/plan settings.
 * Preserves explicit `testCommand: null` (judge-only) and custom `seedDirectives`.
 */
export function renderPromptPreview(options: {
	role: PromptRole;
	task: string;
	presetName?: TaskPresetName;
	packId?: string;
	overrides?: PromptComponentOverrides;
	seedDirectives?: readonly SeedSpec[];
	seedIndex?: number;
	testCommand?: string | null;
	checkCommand?: string | null;
	benchCommand?: string | null;
	constraints?: readonly string[];
	focusPaths?: readonly string[];
}): string {
	const preset = getTaskPreset(options.presetName ?? "bugfix");
	const pack = resolvePromptPack(options.packId ?? DEFAULT_PROMPT_PACK_ID, options.overrides);
	const constraints = options.constraints ?? [];
	// Preserve explicit `null` (judge-only mode); default to `"npm test"` only when `undefined`.
	const testCommand = options.testCommand === undefined ? "npm test" : options.testCommand;
	const checkCommand = options.checkCommand ?? null;
	const benchCommand = options.benchCommand ?? null;
	const activeSeeds =
		options.seedDirectives && options.seedDirectives.length > 0
			? options.seedDirectives
			: preset.seedDirectives;
	const seedIdx = Math.max(0, Math.min(options.seedIndex ?? 0, activeSeeds.length - 1));

	const sampleElite = (id: string, fitness: number, passed: boolean, nicheKey: string) => ({
		id,
		islandId: 0,
		branchName: activeSeeds[seedIdx].name,
		generation: 0,
		operator: "seed" as const,
		parents: [],
		strategyPrompt: activeSeeds[seedIdx].directive,
		diff: "--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,2 +1,2 @@\n-return oldVal;\n+return newVal;",
		fingerprint: "samplefp",
		filesTouched: ["src/example.ts"],
		churnLoc: 4,
		gate: {
			executed: testCommand !== null,
			command: testCommand,
			checkExecuted: Boolean(checkCommand),
			checkCommand,
			compiled: true,
			passed: testCommand !== null ? passed : false,
			aborted: false,
			exitCode: passed ? 0 : 1,
			durationMs: 420,
			testsPassedCount: passed ? 10 : 7,
			testsFailedCount: passed ? 0 : 3,
			benchExecuted: false,
			benchPassed: false,
			benchMetric: null,
			outputTail: passed ? "" : "AssertionError: expected 42, received 41",
			failureSignature: passed ? "" : "assertionerror_expected_42",
		},
		fitness,
		niche: { bins: [{ axisId: "sample", binId: nicheKey }], key: nicheKey },
		summary: "Sample candidate summary.",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
		wallMs: 1000,
	});

	switch (options.role) {
		case "scout":
			return pack.scout.render({
				task: options.task,
				preset,
				testCommand,
				checkCommand,
				benchCommand,
				constraints,
				focusPaths: options.focusPaths ?? [],
			});
		case "seed":
			return pack.seed.render({
				task: options.task,
				preset,
				seed: activeSeeds[seedIdx],
				testCommand,
				checkCommand,
				constraints,
			});
		case "metaPromptGen":
			return pack.metaPromptGen.render({
				task: options.task,
				preset,
				generation: 1,
				parentPrompt: activeSeeds[seedIdx].directive,
				parentSummary: "Passed 7/10 tests; stalled on edge case.",
				stalledFailureSignature: "AssertionError: expected 42, received 41",
				existingStrategies: activeSeeds.slice(0, 2).map((s) => s.directive),
				constraints,
			});
		case "metaPromptExec":
			return pack.metaPromptExec.render({
				task: options.task,
				preset,
				generation: 1,
				mutatedPrompt: "STRATEGY: Replace the greedy single-pass parser with a two-phase token-stream validator.",
				testCommand,
				checkCommand,
				constraints,
			});
		case "depthExploit":
			return pack.depthExploit.render({
				task: options.task,
				preset,
				generation: 1,
				parent: sampleElite("g1_parent", 395, false, "tiny/single_file"),
				ancestors: [sampleElite("g0_seed", 260, false, "tiny/single_file")],
				testCommand,
				checkCommand,
				constraints,
			});
		case "inspirationCrossover":
			return pack.inspirationCrossover.render({
				task: options.task,
				preset,
				generation: 1,
				parent: sampleElite("g0_a", 410, false, "tiny/single_file"),
				inspirations: [sampleElite("g0_b", 380, false, "broad/multi_file")],
				testCommand,
				checkCommand,
				constraints,
			});
		case "judge":
			return pack.judge.render({
				task: options.task,
				preset,
				candidates: [
					sampleElite("g1_a", 1004, true, "tiny/single_file"),
					sampleElite("g1_b", 1001, true, "broad/multi_file"),
				],
				constraints,
			});
	}
}
