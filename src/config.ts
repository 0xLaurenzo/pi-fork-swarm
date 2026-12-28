/**
 * Repository config (`.pi/swarm.json`) and saved plan (`.pi/swarm-plans/*.json`)
 * loader, strict runtime validator, scaffolder, and single config merger.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { selectDefaultAxes, validateAxisSpecs } from "./axes.ts";
import {
	DEFAULT_PROMPT_PACK_ID,
	getTaskPreset,
	resolvePromptPack,
	VALID_PRESET_NAMES,
} from "./prompts/index.ts";
import { detectCheckCommand, detectTestCommand } from "./test-gate.ts";
import type {
	EvolutionConfig,
	RepoSwarmConfig,
	SwarmConfig,
	SwarmPlanFile,
	TaskPresetName,
} from "./types.ts";

export const REPO_CONFIG_REL_PATH = ".pi/swarm.json";
export const PLANS_DIR_REL_PATH = ".pi/swarm-plans";
export const DEFAULT_TRACE_DIR_REL_PATH = ".pi/swarm-runs";

export const DEFAULT_EVOLUTION_CONFIG: EvolutionConfig = {
	branches: 4,
	rounds: 2,
	islands: 1,
	migrationInterval: 2,
	migrationCount: 1,
	ancestorDepthK: 3,
	inspirationCountIota: 2,
	stallMetaPrompt: false,
	archiveMode: "semantic_classifier",
	targetCells: 4,
	islandScheduler: "bandit",
	cellFillMode: "hypotheses_anti_collision",
	enforceProdEditForBugfix: true,
	judgeFinalists: 5,
	crossTestJudge: true,
	agenticRubricJudge: true,
	agenticRubricTurns: 5,
	axes: undefined,
	rngSeed: undefined,
};

/** Remove keys whose value is `undefined` so object spreads never clobber defaults. */
export function stripUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (v !== undefined) out[k] = v;
	}
	return out as Partial<T>;
}

export function getRepoConfigPath(repoRoot: string): string {
	return path.join(repoRoot, REPO_CONFIG_REL_PATH);
}

export function getPlansDirPath(repoRoot: string): string {
	return path.join(repoRoot, PLANS_DIR_REL_PATH);
}

export function slugifyPlanName(input: string): string {
	const cleaned = input
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return cleaned || `plan-${Date.now()}`;
}

function validateIntBound(
	errors: string[],
	label: string,
	value: unknown,
	min: number,
	max: number,
): void {
	if (value === undefined) return;
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		errors.push(`${label} must be an integer between ${min} and ${max} (got ${String(value)}).`);
	}
}

function validateBenchRegex(errors: string[], regexStr: unknown, label: string): void {
	if (regexStr === undefined) return;
	if (typeof regexStr !== "string" || !regexStr.trim()) {
		errors.push(`${label} must be a non-empty regex string.`);
		return;
	}
	try {
		new RegExp(regexStr, "m");
	} catch (err) {
		errors.push(`${label} is not a valid regex: ${err instanceof Error ? err.message : String(err)}`);
	}
}

const VALID_ARCHIVE_MODES = new Set([
	"static",
	"sliding",
	"progressive",
	"unstructured",
	"semantic_classifier",
	"worker_self_place",
]);
const VALID_ISLAND_SCHEDULERS = new Set(["static", "bandit"]);
const VALID_CELL_FILL_MODES = new Set([
	"none",
	"explicit_grid",
	"anti_collision",
	"diagnostic_triangulation",
	"scout_hypotheses",
	"hypotheses_anti_collision",
	"adversarial_tests",
]);

function validateEvolutionFields(errors: string[], evo: Record<string, unknown>, prefix: string): void {
	validateIntBound(errors, `${prefix}.branches`, evo.branches, 1, 8);
	validateIntBound(errors, `${prefix}.rounds`, evo.rounds, 0, 8);
	validateIntBound(errors, `${prefix}.islands`, evo.islands, 1, 4);
	validateIntBound(errors, `${prefix}.migrationInterval`, evo.migrationInterval, 1, 20);
	validateIntBound(errors, `${prefix}.migrationCount`, evo.migrationCount, 1, 4);
	validateIntBound(errors, `${prefix}.ancestorDepthK`, evo.ancestorDepthK, 0, 8);
	validateIntBound(errors, `${prefix}.inspirationCountIota`, evo.inspirationCountIota, 1, 4);
	validateIntBound(errors, `${prefix}.rngSeed`, evo.rngSeed, 0, 2_147_483_647);
	validateIntBound(errors, `${prefix}.targetCells`, evo.targetCells, 1, 16);
	validateIntBound(errors, `${prefix}.judgeFinalists`, evo.judgeFinalists, 2, 8);
	if (evo.stallMetaPrompt !== undefined && typeof evo.stallMetaPrompt !== "boolean") {
		errors.push(`${prefix}.stallMetaPrompt must be a boolean.`);
	}
	if (evo.enforceProdEditForBugfix !== undefined && typeof evo.enforceProdEditForBugfix !== "boolean") {
		errors.push(`${prefix}.enforceProdEditForBugfix must be a boolean.`);
	}
	if (evo.crossTestJudge !== undefined && typeof evo.crossTestJudge !== "boolean") {
		errors.push(`${prefix}.crossTestJudge must be a boolean.`);
	}
	if (evo.agenticRubricJudge !== undefined && typeof evo.agenticRubricJudge !== "boolean") {
		errors.push(`${prefix}.agenticRubricJudge must be a boolean.`);
	}
	validateIntBound(errors, `${prefix}.agenticRubricTurns`, evo.agenticRubricTurns, 1, 12);
	if (evo.archiveMode !== undefined && !VALID_ARCHIVE_MODES.has(String(evo.archiveMode))) {
		errors.push(`${prefix}.archiveMode "${String(evo.archiveMode)}" is invalid.`);
	}
	if (evo.islandScheduler !== undefined && !VALID_ISLAND_SCHEDULERS.has(String(evo.islandScheduler))) {
		errors.push(`${prefix}.islandScheduler "${String(evo.islandScheduler)}" is invalid.`);
	}
	if (evo.cellFillMode !== undefined && !VALID_CELL_FILL_MODES.has(String(evo.cellFillMode))) {
		errors.push(`${prefix}.cellFillMode "${String(evo.cellFillMode)}" is invalid.`);
	}
	if (evo.axes !== undefined) {
		const check = validateAxisSpecs(evo.axes);
		if (!check.ok) errors.push(...check.errors.map((e) => `${prefix}.${e}`));
	}
}

/** Strict runtime validator for `.pi/swarm.json`. */
export function validateRepoSwarmConfig(raw: unknown): { ok: boolean; errors: string[] } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, errors: [`${REPO_CONFIG_REL_PATH} must be a JSON object.`] };
	}
	const cfg = raw as Record<string, unknown>;
	const errors: string[] = [];

	if (cfg.version !== undefined && cfg.version !== 1) {
		errors.push(`Unsupported ${REPO_CONFIG_REL_PATH} version: ${String(cfg.version)} (expected 1).`);
	}
	if (cfg.preset !== undefined && !VALID_PRESET_NAMES.includes(cfg.preset as TaskPresetName)) {
		errors.push(`Invalid preset "${String(cfg.preset)}". Expected: ${VALID_PRESET_NAMES.join(", ")}.`);
	}
	if (cfg.promptPack !== undefined || cfg.promptComponents !== undefined) {
		try {
			resolvePromptPack(
				typeof cfg.promptPack === "string" ? cfg.promptPack : DEFAULT_PROMPT_PACK_ID,
				cfg.promptComponents as Record<string, string> | undefined,
			);
		} catch (err) {
			errors.push(err instanceof Error ? err.message : String(err));
		}
	}
	if (cfg.commands !== undefined) {
		if (!cfg.commands || typeof cfg.commands !== "object" || Array.isArray(cfg.commands)) {
			errors.push("commands must be an object.");
		} else {
			const cmds = cfg.commands as Record<string, unknown>;
			for (const k of ["check", "test", "bench"] as const) {
				if (cmds[k] !== undefined && cmds[k] !== null && typeof cmds[k] !== "string") {
					errors.push(`commands.${k} must be a string or null.`);
				}
			}
			validateBenchRegex(errors, cmds.benchMetricRegex, "commands.benchMetricRegex");
			if (cmds.benchGoal !== undefined && cmds.benchGoal !== "higher" && cmds.benchGoal !== "lower") {
				errors.push(`commands.benchGoal must be "higher" or "lower".`);
			}
			validateIntBound(errors, "commands.timeoutMs", cmds.timeoutMs, 1000, 3_600_000);
			if (cmds.cargoTargetSeedDir !== undefined && typeof cmds.cargoTargetSeedDir !== "string") {
				errors.push("commands.cargoTargetSeedDir must be a string.");
			}
		}
	}
	if (cfg.evolution !== undefined) {
		if (!cfg.evolution || typeof cfg.evolution !== "object" || Array.isArray(cfg.evolution)) {
			errors.push("evolution must be an object.");
		} else {
			validateEvolutionFields(errors, cfg.evolution as Record<string, unknown>, "evolution");
		}
	}
	if (cfg.constraints !== undefined && (!Array.isArray(cfg.constraints) || cfg.constraints.some((c) => typeof c !== "string"))) {
		errors.push("constraints must be an array of strings.");
	}
	if (cfg.focusPaths !== undefined && (!Array.isArray(cfg.focusPaths) || cfg.focusPaths.some((p) => typeof p !== "string"))) {
		errors.push("focusPaths must be an array of strings.");
	}
	if (cfg.trace !== undefined) {
		if (!cfg.trace || typeof cfg.trace !== "object" || Array.isArray(cfg.trace)) {
			errors.push("trace must be an object.");
		} else {
			const t = cfg.trace as Record<string, unknown>;
			if (t.enabled !== undefined && typeof t.enabled !== "boolean") {
				errors.push("trace.enabled must be a boolean.");
			}
			if (t.dir !== undefined && (typeof t.dir !== "string" || !t.dir.trim())) {
				errors.push("trace.dir must be a non-empty string.");
			}
			if (t.telemetryPath !== undefined && (typeof t.telemetryPath !== "string" || !t.telemetryPath.trim())) {
				errors.push("trace.telemetryPath must be a non-empty string.");
			}
			if (t.outcomeProvider !== undefined && t.outcomeProvider !== "git_local" && t.outcomeProvider !== "github") {
				errors.push(`trace.outcomeProvider must be "git_local" or "github" (got ${String(t.outcomeProvider)}).`);
			}
		}
	}
	return { ok: errors.length === 0, errors };
}

/** Strict runtime validator for `.pi/swarm-plans/<slug>.json`. */
export function validateSwarmPlan(raw: unknown): { ok: boolean; errors: string[] } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, errors: ["Plan file must be a JSON object."] };
	}
	const plan = raw as Record<string, unknown>;
	const errors: string[] = [];

	if (plan.version !== 1) {
		errors.push(`Unsupported plan version: ${String(plan.version)} (expected 1).`);
	}
	if (typeof plan.task !== "string" || !plan.task.trim()) {
		errors.push("Plan missing non-empty `task` string.");
	}
	if (!VALID_PRESET_NAMES.includes(plan.preset as TaskPresetName)) {
		errors.push(`Invalid plan preset "${String(plan.preset)}". Expected: ${VALID_PRESET_NAMES.join(", ")}.`);
	}
	try {
		resolvePromptPack(
			typeof plan.promptPack === "string" ? plan.promptPack : DEFAULT_PROMPT_PACK_ID,
			plan.promptComponents as Record<string, string> | undefined,
		);
	} catch (err) {
		errors.push(err instanceof Error ? err.message : String(err));
	}
	if (!plan.evolution || typeof plan.evolution !== "object" || Array.isArray(plan.evolution)) {
		errors.push("Plan missing required `evolution` object.");
	} else {
		validateEvolutionFields(errors, plan.evolution as Record<string, unknown>, "evolution");
	}
	if (!plan.commands || typeof plan.commands !== "object" || Array.isArray(plan.commands)) {
		errors.push("Plan missing required `commands` object.");
	} else {
		const cmds = plan.commands as Record<string, unknown>;
		validateBenchRegex(errors, cmds.benchMetricRegex, "commands.benchMetricRegex");
		if (cmds.benchGoal !== undefined && cmds.benchGoal !== "higher" && cmds.benchGoal !== "lower") {
			errors.push(`commands.benchGoal must be "higher" or "lower".`);
		}
	}
	if (plan.seedDirectives !== undefined) {
		if (!Array.isArray(plan.seedDirectives)) {
			errors.push("seedDirectives must be an array.");
		} else {
			const names = new Set<string>();
			for (let i = 0; i < plan.seedDirectives.length; i++) {
				const s = plan.seedDirectives[i] as Record<string, unknown> | null;
				const name = typeof s?.name === "string" ? s.name.trim() : "";
				if (!name) errors.push(`seedDirectives[${i}].name must be non-empty.`);
				else if (names.has(name)) errors.push(`Duplicate seedDirective name "${name}".`);
				else names.add(name);
			}
		}
	}
	return { ok: errors.length === 0, errors };
}

export function loadRepoSwarmConfig(repoRoot: string): {
	config: RepoSwarmConfig | null;
	path: string;
	error?: string;
} {
	const cfgPath = getRepoConfigPath(repoRoot);
	if (!fs.existsSync(cfgPath)) {
		return { config: null, path: cfgPath };
	}
	try {
		const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8")) as unknown;
		const validation = validateRepoSwarmConfig(raw);
		if (!validation.ok) {
			return {
				config: null,
				path: cfgPath,
				error: `Invalid ${REPO_CONFIG_REL_PATH}: ${validation.errors.join("; ")}`,
			};
		}
		return { config: raw as RepoSwarmConfig, path: cfgPath };
	} catch (err) {
		return {
			config: null,
			path: cfgPath,
			error: `Failed to parse ${REPO_CONFIG_REL_PATH}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export function saveRepoSwarmConfig(repoRoot: string, config: RepoSwarmConfig): string {
	const check = validateRepoSwarmConfig(config);
	if (!check.ok) {
		throw new Error(`Refusing to save invalid ${REPO_CONFIG_REL_PATH}: ${check.errors.join("; ")}`);
	}
	const cfgPath = getRepoConfigPath(repoRoot);
	fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
	const tmpPath = `${cfgPath}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	fs.renameSync(tmpPath, cfgPath);
	return cfgPath;
}

/** Scaffold a clean `.pi/swarm.json` from auto-detected repository markers. */
export function buildInitialRepoConfig(repoRoot: string, preset: TaskPresetName = "bugfix"): RepoSwarmConfig {
	const testCmd = detectTestCommand(repoRoot);
	const checkCmd = detectCheckCommand(repoRoot);
	return {
		version: 1,
		preset,
		promptPack: DEFAULT_PROMPT_PACK_ID,
		commands: {
			check: checkCmd,
			test: testCmd,
			bench: null,
			benchGoal: "higher",
			timeoutMs: 120_000,
		},
		constraints: [],
		focusPaths: [],
		evolution: {
			branches: DEFAULT_EVOLUTION_CONFIG.branches,
			rounds: DEFAULT_EVOLUTION_CONFIG.rounds,
			islands: DEFAULT_EVOLUTION_CONFIG.islands,
			migrationInterval: DEFAULT_EVOLUTION_CONFIG.migrationInterval,
			migrationCount: DEFAULT_EVOLUTION_CONFIG.migrationCount,
			ancestorDepthK: DEFAULT_EVOLUTION_CONFIG.ancestorDepthK,
			inspirationCountIota: DEFAULT_EVOLUTION_CONFIG.inspirationCountIota,
			stallMetaPrompt: DEFAULT_EVOLUTION_CONFIG.stallMetaPrompt,
			archiveMode: DEFAULT_EVOLUTION_CONFIG.archiveMode,
			targetCells: DEFAULT_EVOLUTION_CONFIG.targetCells,
			islandScheduler: DEFAULT_EVOLUTION_CONFIG.islandScheduler,
			cellFillMode: DEFAULT_EVOLUTION_CONFIG.cellFillMode,
			enforceProdEditForBugfix: DEFAULT_EVOLUTION_CONFIG.enforceProdEditForBugfix,
			judgeFinalists: DEFAULT_EVOLUTION_CONFIG.judgeFinalists,
			crossTestJudge: DEFAULT_EVOLUTION_CONFIG.crossTestJudge,
			agenticRubricJudge: DEFAULT_EVOLUTION_CONFIG.agenticRubricJudge,
			agenticRubricTurns: DEFAULT_EVOLUTION_CONFIG.agenticRubricTurns,
		},
		trace: {
			enabled: true,
			dir: DEFAULT_TRACE_DIR_REL_PATH,
		},
	};
}

export function loadSwarmPlan(repoRoot: string, planPathOrSlug: string): {
	plan: SwarmPlanFile | null;
	resolvedPath: string;
	error?: string;
} {
	const direct = path.isAbsolute(planPathOrSlug)
		? planPathOrSlug
		: path.resolve(repoRoot, planPathOrSlug);
	const bySlug = path.join(
		getPlansDirPath(repoRoot),
		planPathOrSlug.endsWith(".json") ? planPathOrSlug : `${planPathOrSlug}.json`,
	);
	const resolvedPath = fs.existsSync(direct) ? direct : bySlug;

	if (!fs.existsSync(resolvedPath)) {
		return {
			plan: null,
			resolvedPath,
			error: `Swarm plan not found at "${planPathOrSlug}" (checked ${direct} and ${bySlug}).`,
		};
	}

	try {
		const parsed = JSON.parse(fs.readFileSync(resolvedPath, "utf-8")) as unknown;
		const validation = validateSwarmPlan(parsed);
		if (!validation.ok) {
			return {
				plan: null,
				resolvedPath,
				error: `Invalid swarm plan at ${resolvedPath}: ${validation.errors.join("; ")}`,
			};
		}
		return { plan: parsed as SwarmPlanFile, resolvedPath };
	} catch (err) {
		return {
			plan: null,
			resolvedPath,
			error: `Failed to read swarm plan ${resolvedPath}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
}

export function saveSwarmPlan(repoRoot: string, plan: SwarmPlanFile): string {
	const check = validateSwarmPlan(plan);
	if (!check.ok) {
		throw new Error(`Refusing to save invalid swarm plan: ${check.errors.join("; ")}`);
	}
	const dir = getPlansDirPath(repoRoot);
	fs.mkdirSync(dir, { recursive: true });
	const filename = `${slugifyPlanName(plan.id)}.json`;
	const outPath = path.join(dir, filename);

	// Preserve original `createdAt` when updating an existing plan with the same slug.
	let finalPlan = plan;
	if (fs.existsSync(outPath)) {
		try {
			const prev = JSON.parse(fs.readFileSync(outPath, "utf-8")) as Partial<SwarmPlanFile>;
			if (typeof prev.createdAt === "string" && prev.createdAt) {
				finalPlan = { ...plan, createdAt: prev.createdAt };
			}
		} catch {
			// ignore unreadable prior file
		}
	}

	const tmpPath = `${outPath}.tmp-${process.pid}-${Date.now()}`;
	fs.writeFileSync(tmpPath, `${JSON.stringify(finalPlan, null, 2)}\n`, "utf-8");
	fs.renameSync(tmpPath, outPath);
	return outPath;
}

export function listSwarmPlans(repoRoot: string): Array<{
	id: string;
	path: string;
	task: string;
	preset: TaskPresetName;
	updatedAt: string;
}> {
	const dir = getPlansDirPath(repoRoot);
	if (!fs.existsSync(dir)) return [];
	const results: Array<{ id: string; path: string; task: string; preset: TaskPresetName; updatedAt: string }> = [];
	for (const entry of fs.readdirSync(dir)) {
		if (!entry.endsWith(".json")) continue;
		const full = path.join(dir, entry);
		try {
			const parsed = JSON.parse(fs.readFileSync(full, "utf-8")) as SwarmPlanFile;
			if (parsed?.task) {
				results.push({
					id: parsed.id ?? entry.replace(/\.json$/, ""),
					path: full,
					task: parsed.task,
					preset: parsed.preset ?? "bugfix",
					updatedAt: parsed.updatedAt ?? "",
				});
			}
		} catch {
			// Skip unreadable plan files
		}
	}
	return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Single canonical config merger using strict precedence:
 *   defaults < `.pi/swarm.json` < `SwarmPlanFile` < explicit CLI / tool overrides
 */
export function resolveEffectiveSwarmConfig(options: {
	repoRoot: string;
	base: SwarmConfig;
	repoConfig?: RepoSwarmConfig | null;
	plan?: SwarmPlanFile | null;
	explicitKeys?: ReadonlySet<string>;
	/** When false (untrusted project), repo/plan shell commands are NOT automatically inherited. */
	projectTrusted?: boolean;
}): SwarmConfig {
	const { base, repoConfig, plan, explicitKeys = new Set(), projectTrusted = true } = options;

	const preset: TaskPresetName = explicitKeys.has("preset")
		? base.preset
		: plan?.preset ?? repoConfig?.preset ?? base.preset ?? "bugfix";

	const promptPack = explicitKeys.has("promptPack")
		? base.promptPack
		: plan?.promptPack ?? repoConfig?.promptPack ?? base.promptPack ?? DEFAULT_PROMPT_PACK_ID;

	const promptComponents = {
		...stripUndefined((repoConfig?.promptComponents ?? {}) as Record<string, unknown>),
		...stripUndefined((plan?.promptComponents ?? {}) as Record<string, unknown>),
		...stripUndefined((base.promptComponents ?? {}) as Record<string, unknown>),
	};

	const branches = explicitKeys.has("branches")
		? base.branches
		: plan?.evolution.branches ?? repoConfig?.evolution?.branches ?? base.branches ?? DEFAULT_EVOLUTION_CONFIG.branches;

	const rounds = explicitKeys.has("rounds")
		? base.rounds
		: plan?.evolution.rounds ?? repoConfig?.evolution?.rounds ?? base.rounds ?? DEFAULT_EVOLUTION_CONFIG.rounds;

	const islands = explicitKeys.has("islands")
		? base.evolution.islands
		: plan?.evolution.islands ?? repoConfig?.evolution?.islands ?? base.evolution.islands ?? DEFAULT_EVOLUTION_CONFIG.islands;

	const migrationInterval = explicitKeys.has("migrationInterval")
		? base.evolution.migrationInterval
		: plan?.evolution.migrationInterval ??
			repoConfig?.evolution?.migrationInterval ??
			base.evolution.migrationInterval ??
			DEFAULT_EVOLUTION_CONFIG.migrationInterval;

	const migrationCount =
		plan?.evolution.migrationCount ??
		repoConfig?.evolution?.migrationCount ??
		base.evolution.migrationCount ??
		DEFAULT_EVOLUTION_CONFIG.migrationCount;

	const ancestorDepthK = explicitKeys.has("ancestorDepthK")
		? base.evolution.ancestorDepthK
		: plan?.evolution.ancestorDepthK ??
			repoConfig?.evolution?.ancestorDepthK ??
			base.evolution.ancestorDepthK ??
			DEFAULT_EVOLUTION_CONFIG.ancestorDepthK;

	const inspirationCountIota = explicitKeys.has("inspirationCountIota")
		? base.evolution.inspirationCountIota
		: plan?.evolution.inspirationCountIota ??
			repoConfig?.evolution?.inspirationCountIota ??
			base.evolution.inspirationCountIota ??
			DEFAULT_EVOLUTION_CONFIG.inspirationCountIota;

	const stallMetaPrompt =
		plan?.evolution.stallMetaPrompt ??
		repoConfig?.evolution?.stallMetaPrompt ??
		base.evolution.stallMetaPrompt ??
		DEFAULT_EVOLUTION_CONFIG.stallMetaPrompt;

	const rngSeed = explicitKeys.has("rngSeed")
		? base.evolution.rngSeed
		: plan?.evolution.rngSeed ?? repoConfig?.evolution?.rngSeed ?? base.evolution.rngSeed;

	const archiveMode =
		plan?.evolution.archiveMode ??
		repoConfig?.evolution?.archiveMode ??
		base.evolution.archiveMode ??
		DEFAULT_EVOLUTION_CONFIG.archiveMode;
	const targetCells =
		plan?.evolution.targetCells ??
		repoConfig?.evolution?.targetCells ??
		base.evolution.targetCells ??
		DEFAULT_EVOLUTION_CONFIG.targetCells;
	const islandScheduler =
		plan?.evolution.islandScheduler ??
		repoConfig?.evolution?.islandScheduler ??
		base.evolution.islandScheduler ??
		DEFAULT_EVOLUTION_CONFIG.islandScheduler;
	const cellFillMode =
		plan?.evolution.cellFillMode ??
		repoConfig?.evolution?.cellFillMode ??
		base.evolution.cellFillMode ??
		DEFAULT_EVOLUTION_CONFIG.cellFillMode;
	const enforceProdEditForBugfix =
		plan?.evolution.enforceProdEditForBugfix ??
		repoConfig?.evolution?.enforceProdEditForBugfix ??
		base.evolution.enforceProdEditForBugfix ??
		DEFAULT_EVOLUTION_CONFIG.enforceProdEditForBugfix;
	const judgeFinalists =
		plan?.evolution.judgeFinalists ??
		repoConfig?.evolution?.judgeFinalists ??
		base.evolution.judgeFinalists ??
		DEFAULT_EVOLUTION_CONFIG.judgeFinalists;
	const crossTestJudge =
		plan?.evolution.crossTestJudge ??
		repoConfig?.evolution?.crossTestJudge ??
		base.evolution.crossTestJudge ??
		DEFAULT_EVOLUTION_CONFIG.crossTestJudge;
	const agenticRubricJudge =
		plan?.evolution.agenticRubricJudge ??
		repoConfig?.evolution?.agenticRubricJudge ??
		base.evolution.agenticRubricJudge ??
		DEFAULT_EVOLUTION_CONFIG.agenticRubricJudge;
	const agenticRubricTurns =
		plan?.evolution.agenticRubricTurns ??
		repoConfig?.evolution?.agenticRubricTurns ??
		base.evolution.agenticRubricTurns ??
		DEFAULT_EVOLUTION_CONFIG.agenticRubricTurns;

	const presetObj = getTaskPreset(preset);
	const totalEvals = branches * (rounds + 1);
	const effectiveIslands = Math.max(1, Math.min(islands, branches));
	const axes =
		base.evolution.axes ??
		plan?.evolution.axes ??
		repoConfig?.evolution?.axes ??
		selectDefaultAxes(presetObj, totalEvals, effectiveIslands);

	// Security P0 #2: Never inherit shell commands from `.pi/swarm.json` or saved plans when the
	// project is untrusted! Explicitly passed user CLI flags remain respected.
	const trustedPlanCmds = projectTrusted ? plan?.commands : undefined;
	const trustedRepoCmds = projectTrusted ? repoConfig?.commands : undefined;

	const testCommand = explicitKeys.has("testCommand")
		? base.verification.testCommand
		: trustedPlanCmds?.test !== undefined
			? trustedPlanCmds.test
			: trustedRepoCmds?.test !== undefined
				? trustedRepoCmds.test
				: base.verification.testCommand;

	const checkCommand = explicitKeys.has("checkCommand")
		? base.verification.checkCommand
		: trustedPlanCmds?.check !== undefined
			? trustedPlanCmds.check
			: trustedRepoCmds?.check !== undefined
				? trustedRepoCmds.check
				: base.verification.checkCommand;

	const benchCommand = explicitKeys.has("benchCommand")
		? base.verification.benchCommand
		: trustedPlanCmds?.bench !== undefined
			? trustedPlanCmds.bench
			: trustedRepoCmds?.bench !== undefined
				? trustedRepoCmds.bench
				: base.verification.benchCommand;

	// P1 #15: Respect explicitKeys so default `benchGoal` never silently overrides repo/plan `"lower"`.
	const benchMetricRegex = explicitKeys.has("benchMetricRegex")
		? base.verification.benchMetricRegex
		: plan?.commands.benchMetricRegex ??
			repoConfig?.commands?.benchMetricRegex ??
			base.verification.benchMetricRegex;

	const benchGoal = explicitKeys.has("benchGoal")
		? (base.verification.benchGoal ?? "higher")
		: plan?.commands.benchGoal ??
			repoConfig?.commands?.benchGoal ??
			base.verification.benchGoal ??
			"higher";

	const timeoutMs = explicitKeys.has("testTimeoutMs")
		? base.verification.timeoutMs
		: repoConfig?.commands?.timeoutMs ?? base.verification.timeoutMs ?? 120_000;

	const cargoTargetSeedDir = trustedRepoCmds?.cargoTargetSeedDir ?? base.verification.cargoTargetSeedDir;

	const constraints = Array.from(
		new Set([
			...(repoConfig?.constraints ?? []),
			...(plan?.constraints ?? []),
			...(base.constraints ?? []),
		]),
	);

	const focusPaths = Array.from(
		new Set([
			...(repoConfig?.focusPaths ?? []),
			...(plan?.focusPaths ?? []),
			...(base.focusPaths ?? []),
		]),
	);

	const saveTrace = explicitKeys.has("saveTrace")
		? base.saveTrace
		: repoConfig?.trace?.enabled ?? base.saveTrace;

	const traceDir = explicitKeys.has("traceDir")
		? base.traceDir
		: repoConfig?.trace?.dir ?? base.traceDir ?? DEFAULT_TRACE_DIR_REL_PATH;

	return {
		...base,
		task: base.task || plan?.task || "",
		preset,
		promptPack,
		promptComponents: Object.keys(promptComponents).length > 0 ? promptComponents : undefined,
		seedDirectives: base.seedDirectives ?? plan?.seedDirectives,
		constraints,
		focusPaths,
		branches,
		rounds,
		evolution: {
			branches,
			rounds,
			islands: effectiveIslands,
			migrationInterval,
			migrationCount,
			ancestorDepthK,
			inspirationCountIota,
			stallMetaPrompt,
			axes,
			...(archiveMode ? { archiveMode } : {}),
			...(targetCells !== undefined ? { targetCells } : {}),
			...(islandScheduler ? { islandScheduler } : {}),
			...(cellFillMode ? { cellFillMode } : {}),
			...(enforceProdEditForBugfix !== undefined ? { enforceProdEditForBugfix } : {}),
			...(judgeFinalists !== undefined ? { judgeFinalists } : {}),
			...(crossTestJudge !== undefined ? { crossTestJudge } : {}),
			...(agenticRubricJudge !== undefined ? { agenticRubricJudge } : {}),
			...(agenticRubricTurns !== undefined ? { agenticRubricTurns } : {}),
			rngSeed,
		},
		verification: {
			checkCommand,
			testCommand,
			benchCommand,
			benchMetricRegex,
			benchGoal,
			timeoutMs,
			...(cargoTargetSeedDir ? { cargoTargetSeedDir } : {}),
		},
		testCommand,
		testTimeoutMs: timeoutMs,
		saveTrace,
		traceDir,
	};
}
