/**
 * Interactive Socratic planning engine for `@inkling/pi-fork-swarm` (`/swarm plan <task>`).
 *
 * Uses the exact same config defaults, budget-aware axis selector, and strict validator
 * as execution so preview, validation, saving, and running never disagree.
 */

import { selectDefaultAxes, validateEvolutionBudget } from "./axes.ts";
import {
	DEFAULT_EVOLUTION_CONFIG,
	listSwarmPlans,
	loadRepoSwarmConfig,
	REPO_CONFIG_REL_PATH,
	saveRepoSwarmConfig,
	saveSwarmPlan,
	slugifyPlanName,
	stripUndefined,
} from "./config.ts";
import {
	DEFAULT_PROMPT_PACK_ID,
	getTaskPreset,
	listPromptComponents,
	listPromptPacks,
	type PromptRole,
	renderPromptPreview,
	resolvePromptPack,
	VALID_PRESET_NAMES,
} from "./prompts/index.ts";
import { detectCheckCommand, detectTestCommand } from "./test-gate.ts";
import type {
	AxisSpec,
	EvolutionConfig,
	PromptComponentOverrides,
	RepoSwarmConfig,
	SeedSpec,
	SwarmPlanFile,
	TaskPresetName,
} from "./types.ts";

export interface PlanningStage {
	id: string;
	title: string;
	goal: string;
}

export const PLANNING_STAGES: readonly PlanningStage[] = [
	{
		id: "scope",
		title: "1. Scope, Files & Constraints",
		goal: "Inspect relevant repo files, clarify feature boundaries, focus paths, and hard constraints.",
	},
	{
		id: "fitness",
		title: "2. Verification & Execution Fitness",
		goal: "Establish checkCommand, testCommand, optional benchCommand/metric, and non-binary lexicographic tiers.",
	},
	{
		id: "topology",
		title: "3. Budget, Islands & CodeEvolve Params",
		goal: "Choose branches, rounds, islands, migration interval T, ancestor depth k, and inspiration count ι (verifying evals/cell >= 3).",
	},
	{
		id: "axes",
		title: "4. Custom MAP-Elites Behavioral Axes",
		goal: "Design 2 orthogonal non-fitness axes (e.g. subsystem, diff_pattern, complexity_delta, churn, scope) and validate no fitness leakage.",
	},
	{
		id: "prompts",
		title: "5. Prompt Components Walkthrough",
		goal: "Inspect and optionally customize every prompt component (scout, seed directives, metaPrompt, depthExploit, inspirationCrossover, judge).",
	},
	{
		id: "commit",
		title: "6. Save Plan & Launch",
		goal: "Persist `.pi/swarm-plans/<slug>.json` (and optionally update `.pi/swarm.json`), then run with `/swarm --plan <slug> --live`.",
	},
];

export function formatPlanningChecklist(currentStageIndex = 0): string {
	return [
		"Swarm Planning Checklist:",
		...PLANNING_STAGES.map((st, idx) => {
			const marker = idx < currentStageIndex ? "[x]" : idx === currentStageIndex ? "[>]" : "[ ]";
			return `  ${marker} ${st.title}`;
		}),
	].join("\n");
}

/**
 * Build the kick-off user message injected into the live Pi session when the user runs
 * `/swarm plan <task>`. Preserves any explicitly requested `--preset` or `--pack`.
 */
export function buildInteractivePlanKickoffPrompt(options: {
	task: string;
	repoRoot: string;
	preset?: TaskPresetName;
	promptPack?: string;
}): string {
	const repoCfg = loadRepoSwarmConfig(options.repoRoot);
	const detectedTest = detectTestCommand(options.repoRoot);
	const detectedCheck = detectCheckCommand(options.repoRoot);
	const requestedPack = options.promptPack ?? repoCfg.config?.promptPack ?? DEFAULT_PROMPT_PACK_ID;
	// Validate requested pack eagerly so typos fail immediately.
	resolvePromptPack(requestedPack);

	const packs = listPromptPacks()
		.map((p) => `\`${p.id}\``)
		.join(", ");

	return [
		`[SWARM INTERACTIVE PLANNER]`,
		`We are collaboratively planning a CodeEvolve fork-swarm run for this task:`,
		`> ${options.task}`,
		"",
		`Repository snapshot:`,
		`- Repo config (\`${REPO_CONFIG_REL_PATH}\`): ${repoCfg.config ? "found" : repoCfg.error ? `INVALID (${repoCfg.error})` : "not created yet"}`,
		`- Auto-detected check command: ${detectedCheck ? `\`${detectedCheck}\`` : "none"}`,
		`- Auto-detected test command: ${detectedTest ? `\`${detectedTest}\`` : "none"}`,
		`- Requested/default preset: \`${options.preset ?? repoCfg.config?.preset ?? "unset (let's choose)"}\` (available: ${VALID_PRESET_NAMES.join(", ")})`,
		`- Selected prompt pack: \`${requestedPack}\` (available: ${packs})`,
		"",
		"Planning protocol (follow strictly — interactive Socratic back-and-forth):",
		"1. Walk through the 6 stages IN ORDER, asking **ONE focused question at a time** and waiting for my answer before moving on.",
		"2. Before asking Stage 1's question, call `swarm_plan` (`action: \"inspect_repo\"`) and do a quick read-only scan (`find`/`grep`/`read`, 1–3 calls) of the relevant files so your questions are grounded in the real codebase.",
		"3. Let me ask questions, push back, or ask to inspect files or prompt templates at any time.",
		"4. In Stage 3 & Stage 4, ALWAYS call `swarm_plan` (`action: \"validate_evolution\"`) to verify `evals/cell >= 3`, island budget, and zero fitness-axis leakage before finalizing.",
		"5. In Stage 5, walk through the prompt components (`scout`, `seed`, `metaPromptGen`, `metaPromptExec`, `depthExploit`, `inspirationCrossover`, `judge`) and call `swarm_plan` (`action: \"preview_prompt\"`) whenever I want to examine or tweak a component.",
		"6. In Stage 6, show a concise final summary and ONLY call `swarm_plan` (`action: \"save_plan\"`) once I confirm — do NOT edit project source code or run `fork_swarm` until I explicitly say to launch.",
		"",
		formatPlanningChecklist(0),
		"",
		"Start now by inspecting the repo config and relevant files, then ask your Stage 1 question.",
	].join("\n");
}

export interface InspectRepoReport {
	repoRoot: string;
	repoConfigPath: string;
	repoConfig: RepoSwarmConfig | null;
	repoConfigError?: string;
	detectedCheckCommand: string | null;
	detectedTestCommand: string | null;
	presets: Array<{ name: TaskPresetName; label: string; description: string }>;
	promptPacks: ReturnType<typeof listPromptPacks>;
	savedPlans: ReturnType<typeof listSwarmPlans>;
}

export function inspectRepoForPlanning(repoRoot: string): InspectRepoReport {
	const loaded = loadRepoSwarmConfig(repoRoot);
	return {
		repoRoot,
		repoConfigPath: loaded.path,
		repoConfig: loaded.config,
		repoConfigError: loaded.error,
		detectedCheckCommand: detectCheckCommand(repoRoot),
		detectedTestCommand: detectTestCommand(repoRoot),
		presets: VALID_PRESET_NAMES.map((name) => {
			const p = getTaskPreset(name);
			return { name: p.name, label: p.label, description: p.description };
		}),
		promptPacks: listPromptPacks(),
		savedPlans: listSwarmPlans(repoRoot),
	};
}

export function formatPromptCatalogMarkdown(options?: {
	role?: PromptRole;
	packId?: string;
	presetName?: TaskPresetName;
	task?: string;
}): string {
	const lines: string[] = [];

	if (options?.role) {
		const preview = renderPromptPreview({
			role: options.role,
			task: options.task || "Example task: implement feature cleanly",
			packId: options.packId ?? DEFAULT_PROMPT_PACK_ID,
			presetName: options.presetName ?? "bugfix",
		});
		const comps = listPromptComponents(options.role);
		lines.push(
			`## Prompt Component Preview: \`${options.role}\` (pack=\`${options.packId ?? DEFAULT_PROMPT_PACK_ID}\`, preset=\`${options.presetName ?? "bugfix"}\`)`,
		);
		lines.push(`Available variants for \`${options.role}\`: ${comps.map((c) => `\`${c.id}\``).join(", ")}`);
		lines.push("", "```markdown", preview, "```");
		return lines.join("\n");
	}

	lines.push("## Isolated Prompt Packs");
	for (const pack of listPromptPacks()) {
		lines.push(`- **\`${pack.id}\`**: ${pack.description}`);
		const entries = Object.entries(pack.components)
			.map(([role, id]) => `${role}=\`${id}\``)
			.join(", ");
		lines.push(`  - ${entries}`);
	}

	lines.push("", "## Standard Task Presets");
	for (const name of VALID_PRESET_NAMES) {
		const p = getTaskPreset(name);
		lines.push(`- **\`${p.name}\`** (${p.label}): ${p.description}`);
		lines.push(`  - Seeds: ${p.seedDirectives.map((s) => s.name).join(", ")}`);
	}

	lines.push("", "## All Swappable Components");
	for (const comp of listPromptComponents()) {
		lines.push(`- \`${comp.id}\` (${comp.role}): ${comp.description}`);
	}

	lines.push("", "Tip: run `/swarm prompts <role> --pack <id> --preset <name>` to preview any rendered component.");
	return lines.join("\n");
}

export interface SavePlanInput {
	repoRoot: string;
	id?: string;
	task: string;
	preset?: TaskPresetName;
	promptPack?: string;
	promptComponents?: PromptComponentOverrides;
	seedDirectives?: SeedSpec[];
	constraints?: string[];
	focusPaths?: string[];
	commands?: {
		check?: string | null;
		test?: string | null;
		bench?: string | null;
		benchMetricRegex?: string;
		benchGoal?: "higher" | "lower";
	};
	evolution?: Partial<EvolutionConfig>;
	notes?: string;
	updateRepoConfig?: boolean;
}

export function buildAndSaveSwarmPlan(input: SavePlanInput): {
	plan: SwarmPlanFile;
	planPath: string;
	repoConfigPath?: string;
	validation: ReturnType<typeof validateEvolutionBudget>;
} {
	const loadedRepo = loadRepoSwarmConfig(input.repoRoot);
	const repoCfg = loadedRepo.config;

	// Use one unified preset/pack/evolution resolution chain matching validate & run.
	const presetName: TaskPresetName = input.preset ?? repoCfg?.preset ?? "bugfix";
	const preset = getTaskPreset(presetName);
	const packId = input.promptPack ?? repoCfg?.promptPack ?? DEFAULT_PROMPT_PACK_ID;

	const cleanOverrides = input.promptComponents
		? (stripUndefined(input.promptComponents as Record<string, unknown>) as PromptComponentOverrides)
		: undefined;
	resolvePromptPack(packId, cleanOverrides);

	// P1 #16: Strip all `undefined` properties before merging over defaults!
	const evolution: EvolutionConfig = {
		...DEFAULT_EVOLUTION_CONFIG,
		...stripUndefined((repoCfg?.evolution ?? {}) as Record<string, unknown>),
		...stripUndefined((input.evolution ?? {}) as Record<string, unknown>),
	} as EvolutionConfig;

	const totalEvals = evolution.branches * (evolution.rounds + 1);
	const effectiveIslands = Math.max(1, Math.min(evolution.islands, evolution.branches));
	const axes: AxisSpec[] =
		evolution.axes && evolution.axes.length > 0
			? evolution.axes
			: selectDefaultAxes(preset, totalEvals, effectiveIslands);
	evolution.axes = axes;

	const validation = validateEvolutionBudget({
		branches: evolution.branches,
		rounds: evolution.rounds,
		islands: evolution.islands,
		axes,
	});
	if (validation.errors.length > 0) {
		throw new Error(`Invalid evolution configuration: ${validation.errors.join("; ")}`);
	}
	evolution.islands = effectiveIslands;

	const cleanCommands = stripUndefined((input.commands ?? {}) as Record<string, unknown>);
	const now = new Date().toISOString();
	const id = slugifyPlanName(input.id || input.task);

	const plan: SwarmPlanFile = {
		version: 1,
		id,
		createdAt: now,
		updatedAt: now,
		task: input.task.trim(),
		preset: presetName,
		promptPack: packId,
		promptComponents: cleanOverrides && Object.keys(cleanOverrides).length > 0 ? cleanOverrides : undefined,
		seedDirectives: input.seedDirectives && input.seedDirectives.length > 0 ? input.seedDirectives : undefined,
		constraints: input.constraints ?? [],
		focusPaths: input.focusPaths ?? [],
		commands: {
			...(repoCfg?.commands?.check !== undefined ? { check: repoCfg.commands.check } : {}),
			...(repoCfg?.commands?.test !== undefined ? { test: repoCfg.commands.test } : {}),
			...(repoCfg?.commands?.bench !== undefined ? { bench: repoCfg.commands.bench } : {}),
			...(repoCfg?.commands?.benchMetricRegex !== undefined
				? { benchMetricRegex: repoCfg.commands.benchMetricRegex }
				: {}),
			...(repoCfg?.commands?.benchGoal !== undefined ? { benchGoal: repoCfg.commands.benchGoal } : {}),
			...cleanCommands,
		},
		evolution,
		notes: input.notes,
	};

	const planPath = saveSwarmPlan(input.repoRoot, plan);
	let repoConfigPath: string | undefined;

	if (input.updateRepoConfig) {
		if (loadedRepo.error) {
			throw new Error(`Refusing to overwrite malformed ${REPO_CONFIG_REL_PATH}: ${loadedRepo.error}`);
		}
		const mergedComponents = {
			...stripUndefined((repoCfg?.promptComponents ?? {}) as Record<string, unknown>),
			...(cleanOverrides ?? {}),
		};
		const nextRepoCfg: RepoSwarmConfig = {
			version: 1,
			preset: plan.preset,
			promptPack: plan.promptPack,
			promptComponents: Object.keys(mergedComponents).length > 0 ? mergedComponents : undefined,
			commands: {
				...(repoCfg?.commands ?? {}),
				...cleanCommands,
			},
			constraints: Array.from(new Set([...(repoCfg?.constraints ?? []), ...plan.constraints])),
			focusPaths: Array.from(new Set([...(repoCfg?.focusPaths ?? []), ...plan.focusPaths])),
			evolution: {
				...(repoCfg?.evolution ?? {}),
				branches: plan.evolution.branches,
				rounds: plan.evolution.rounds,
				islands: plan.evolution.islands,
				migrationInterval: plan.evolution.migrationInterval,
				migrationCount: plan.evolution.migrationCount,
				ancestorDepthK: plan.evolution.ancestorDepthK,
				inspirationCountIota: plan.evolution.inspirationCountIota,
				stallMetaPrompt: plan.evolution.stallMetaPrompt,
			},
			trace: repoCfg?.trace ?? { enabled: true, dir: ".pi/swarm-runs" },
		};
		repoConfigPath = saveRepoSwarmConfig(input.repoRoot, nextRepoCfg);
	}

	return { plan, planPath, repoConfigPath, validation };
}
