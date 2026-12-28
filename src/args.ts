/**
 * Pure CLI argument parser for `/swarm` and its subcommands:
 *   - `/swarm [flags] <task>` (or `/swarm --plan <slug-or-path>`)
 *   - `/swarm init [--preset bugfix|feature|refactor|perf] [--force]`
 *   - `/swarm plan [--preset ...] [--pack ...] <task>`
 *   - `/swarm prompts [role] [--pack <id>] [--preset <name>]`
 *   - `/swarm plans`
 *   - `/swarm cancel`
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { DEFAULT_EVOLUTION_CONFIG, DEFAULT_TRACE_DIR_REL_PATH } from "./config.ts";
import { DEFAULT_PROMPT_PACK_ID, type PromptRole, VALID_PRESET_NAMES } from "./prompts/index.ts";
import type { SwarmConfig, TaskPresetName, TrunkMode } from "./types.ts";

const VALID_THINKING: ReadonlySet<string> = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

const VALID_TRUNK: ReadonlySet<string> = new Set(["auto", "scout", "live"]);
const VALID_PRESETS: ReadonlySet<string> = new Set(VALID_PRESET_NAMES);
const VALID_ROLES: ReadonlySet<string> = new Set([
	"scout",
	"seed",
	"metaPromptGen",
	"metaPromptExec",
	"depthExploit",
	"inspirationCrossover",
	"judge",
]);

export const DEFAULT_SWARM_CONFIG: Omit<SwarmConfig, "task"> = {
	preset: "bugfix",
	promptPack: DEFAULT_PROMPT_PACK_ID,
	promptComponents: undefined,
	seedDirectives: undefined,
	constraints: [],
	focusPaths: [],
	branches: DEFAULT_EVOLUTION_CONFIG.branches,
	rounds: DEFAULT_EVOLUTION_CONFIG.rounds,
	evolution: { ...DEFAULT_EVOLUTION_CONFIG },
	maxWorkerTurns: 14,
	maxScoutTurns: 8,
	verification: {
		checkCommand: undefined,
		testCommand: undefined,
		benchCommand: undefined,
		benchMetricRegex: undefined,
		// Keep `undefined` so repo/plan `benchGoal: "lower"` is never clobbered by a default!
		benchGoal: undefined,
		timeoutMs: 120_000,
	},
	testCommand: undefined,
	testTimeoutMs: 120_000,
	trunkMode: "auto",
	modelOverride: undefined,
	thinkingOverride: undefined,
	autoApply: false,
	saveTrace: true,
	traceDir: DEFAULT_TRACE_DIR_REL_PATH,
};

/**
 * Shell-like tokenizer supporting single/double quotes and backslash escapes:
 *   - Preserves apostrophes inside words (`don't`, `user's`).
 *   - Inside double quotes, only unescapes `\"` and `\\` so regex escapes (`\d`, `\s`) survive intact.
 *   - Throws on unbalanced quotes (caught cleanly by `parseSwarmArgs`).
 */
export function tokenizeArgs(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaping = false;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (escaping) {
			if (quote === '"' && ch !== '"' && ch !== "\\") {
				current += `\\${ch}`;
			} else {
				current += ch;
			}
			escaping = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaping = true;
			continue;
		}
		if (quote !== null) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'") {
			// Treat apostrophes embedded inside words (`don't`, `user's`) as literal characters.
			const prev = i > 0 ? raw[i - 1] : "";
			const next = i + 1 < raw.length ? raw[i + 1] : "";
			if (/[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)) {
				current += ch;
				continue;
			}
			quote = "'";
			continue;
		}
		if (ch === '"') {
			quote = '"';
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (escaping) current += "\\";
	if (quote !== null) {
		throw new Error(`Unclosed ${quote} quote in /swarm arguments.`);
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

export type ParsedSwarmCommand =
	| { kind: "help"; help: true; config?: undefined; error?: undefined }
	| { kind: "error"; error: string; config?: undefined; help?: undefined }
	| { kind: "cancel"; config?: undefined; help?: undefined; error?: undefined }
	| {
			kind: "init";
			preset: TaskPresetName;
			force: boolean;
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "plan";
			task: string;
			preset?: TaskPresetName;
			promptPack?: string;
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "prompts";
			role?: PromptRole;
			promptPack?: string;
			preset?: TaskPresetName;
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "plans";
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "stats";
			sync: boolean;
			provider?: "git_local" | "github";
			limit?: number;
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "rate";
			rating: "good" | "edited" | "reverted";
			runId?: string;
			note?: string;
			config?: undefined;
			help?: undefined;
			error?: undefined;
	  }
	| {
			kind: "run";
			config: SwarmConfig;
			explicitKeys: Set<string>;
			help?: undefined;
			error?: undefined;
	  };

function parseIntOption(
	name: string,
	raw: string | undefined,
	min: number,
	max: number,
): { value?: number; error?: string } {
	if (raw === undefined) return { error: `Missing value for ${name}` };
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n) || String(n) !== raw.trim()) {
		return { error: `Invalid integer for ${name}: ${raw}` };
	}
	if (n < min || n > max) {
		return { error: `${name} must be between ${min} and ${max} (got ${n})` };
	}
	return { value: n };
}

export function parseSwarmArgs(
	rawArgs: string,
	defaults: Partial<Omit<SwarmConfig, "task">> = {},
): ParsedSwarmCommand {
	let tokens: string[];
	try {
		tokens = tokenizeArgs(rawArgs.trim());
	} catch (err) {
		return { kind: "error", error: err instanceof Error ? err.message : String(err) };
	}

	if (tokens.length === 0) {
		return { kind: "help", help: true };
	}

	const first = tokens[0];

	if (first === "cancel") {
		return { kind: "cancel" };
	}

	if (first === "init") {
		let preset: TaskPresetName = "bugfix";
		let force = false;
		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok === "--help" || tok === "-h") return { kind: "help", help: true };
			if (tok === "--force" || tok === "-f") {
				force = true;
				continue;
			}
			if (tok === "--preset" || tok === "-p") {
				const val = tokens[++i];
				if (!val || !VALID_PRESETS.has(val)) {
					return {
						kind: "error",
						error: `Invalid --preset: ${val ?? "(missing)"}. Expected: ${VALID_PRESET_NAMES.join(", ")}`,
					};
				}
				preset = val as TaskPresetName;
				continue;
			}
			return { kind: "error", error: `Unknown flag for /swarm init: ${tok}` };
		}
		return { kind: "init", preset, force };
	}

	if (first === "plans") {
		return { kind: "plans" };
	}

	if (first === "stats") {
		let sync = false;
		let provider: "git_local" | "github" | undefined;
		let limit: number | undefined;
		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok === "--help" || tok === "-h") return { kind: "help", help: true };
			if (tok === "--sync") {
				sync = true;
				continue;
			}
			if (tok === "--provider") {
				const val = tokens[++i];
				if (val !== "git_local" && val !== "github") {
					return { kind: "error", error: `Invalid --provider: ${val ?? "(missing)"}. Expected git_local or github.` };
				}
				provider = val;
				continue;
			}
			if (tok === "--limit" || tok === "-n") {
				const parsed = parseIntOption(tok, tokens[++i], 1, 1000);
				if (parsed.error) return { kind: "error", error: parsed.error };
				limit = parsed.value;
				continue;
			}
			return { kind: "error", error: `Unknown flag for /swarm stats: ${tok}` };
		}
		return { kind: "stats", sync, provider, limit };
	}

	if (first === "rate") {
		const rawRating = tokens[1];
		if (rawRating !== "good" && rawRating !== "edited" && rawRating !== "reverted") {
			return {
				kind: "error",
				error: "Usage: `/swarm rate <good|edited|reverted> [--run <runId>] [note]`.",
			};
		}
		let runId: string | undefined;
		const noteParts: string[] = [];
		for (let i = 2; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok === "--run") {
				runId = tokens[++i];
				if (!runId) return { kind: "error", error: "Missing value for --run" };
				continue;
			}
			noteParts.push(tok);
		}
		return {
			kind: "rate",
			rating: rawRating,
			runId,
			note: noteParts.length > 0 ? noteParts.join(" ") : undefined,
		};
	}

	if (first === "prompts") {
		let role: PromptRole | undefined;
		let promptPack: string | undefined;
		let preset: TaskPresetName | undefined;
		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i];
			if (tok === "--help" || tok === "-h") return { kind: "help", help: true };
			if (tok === "--pack") {
				promptPack = tokens[++i];
				if (!promptPack) return { kind: "error", error: "Missing value for --pack" };
				continue;
			}
			if (tok === "--preset" || tok === "-p") {
				const val = tokens[++i];
				if (!val || !VALID_PRESETS.has(val)) {
					return { kind: "error", error: `Invalid --preset: ${val ?? "(missing)"}.` };
				}
				preset = val as TaskPresetName;
				continue;
			}
			if (!tok.startsWith("-") && !role) {
				if (!VALID_ROLES.has(tok)) {
					return {
						kind: "error",
						error: `Unknown prompt role "${tok}". Valid roles: ${[...VALID_ROLES].join(", ")}`,
					};
				}
				role = tok as PromptRole;
				continue;
			}
			return { kind: "error", error: `Unknown argument for /swarm prompts: ${tok}` };
		}
		return { kind: "prompts", role, promptPack, preset };
	}

	if (first === "plan") {
		let preset: TaskPresetName | undefined;
		let promptPack: string | undefined;
		const taskParts: string[] = [];
		let stopFlags = false;
		for (let i = 1; i < tokens.length; i++) {
			const tok = tokens[i];
			if (stopFlags || !tok.startsWith("-")) {
				taskParts.push(tok);
				continue;
			}
			if (tok === "--") {
				stopFlags = true;
				continue;
			}
			if (tok === "--help" || tok === "-h") return { kind: "help", help: true };
			if (tok === "--preset" || tok === "-p") {
				const val = tokens[++i];
				if (!val || !VALID_PRESETS.has(val)) {
					return {
						kind: "error",
						error: `Invalid --preset: ${val ?? "(missing)"}. Expected: ${VALID_PRESET_NAMES.join(", ")}`,
					};
				}
				preset = val as TaskPresetName;
				continue;
			}
			if (tok === "--pack") {
				promptPack = tokens[++i];
				if (!promptPack) return { kind: "error", error: "Missing value for --pack" };
				continue;
			}
			return { kind: "error", error: `Unknown flag for /swarm plan: ${tok}` };
		}
		const task = taskParts.join(" ").trim();
		if (!task) {
			return { kind: "error", error: "Please provide a task to plan: `/swarm plan <task description>`." };
		}
		return { kind: "plan", task, preset, promptPack };
	}

	const cfg: SwarmConfig = {
		...DEFAULT_SWARM_CONFIG,
		...defaults,
		evolution: {
			...DEFAULT_EVOLUTION_CONFIG,
			...(defaults.evolution ?? {}),
			branches: defaults.branches ?? DEFAULT_EVOLUTION_CONFIG.branches,
			rounds: defaults.rounds ?? DEFAULT_EVOLUTION_CONFIG.rounds,
		},
		verification: {
			...DEFAULT_SWARM_CONFIG.verification,
			...(defaults.verification ?? {}),
			...(defaults.testCommand !== undefined ? { testCommand: defaults.testCommand } : {}),
			...(defaults.testTimeoutMs !== undefined ? { timeoutMs: defaults.testTimeoutMs } : {}),
		},
		constraints: [...(defaults.constraints ?? [])],
		focusPaths: [...(defaults.focusPaths ?? [])],
		task: "",
	};
	const explicitKeys = new Set<string>();
	const taskParts: string[] = [];
	let stopFlags = false;

	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i];
		if (stopFlags || !tok.startsWith("-")) {
			taskParts.push(tok);
			continue;
		}
		if (tok === "--") {
			stopFlags = true;
			continue;
		}
		if (tok === "--help" || tok === "-h") {
			return { kind: "help", help: true };
		}
		if (tok === "--plan") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing plan slug or path for --plan" };
			cfg.planPath = val;
			continue;
		}
		if (tok === "--preset" || tok === "-p") {
			const val = tokens[++i];
			if (!val || !VALID_PRESETS.has(val)) {
				return {
					kind: "error",
					error: `Invalid --preset: ${val ?? "(missing)"}. Expected: ${VALID_PRESET_NAMES.join(", ")}`,
				};
			}
			cfg.preset = val as TaskPresetName;
			explicitKeys.add("preset");
			continue;
		}
		if (tok === "--pack") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing prompt pack ID for --pack" };
			cfg.promptPack = val;
			explicitKeys.add("promptPack");
			continue;
		}
		if (tok === "--branches" || tok === "-b") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 8);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.branches = parsed.value!;
			cfg.evolution.branches = parsed.value!;
			explicitKeys.add("branches");
			continue;
		}
		if (tok === "--rounds" || tok === "-r") {
			const parsed = parseIntOption(tok, tokens[++i], 0, 8);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.rounds = parsed.value!;
			cfg.evolution.rounds = parsed.value!;
			explicitKeys.add("rounds");
			continue;
		}
		if (tok === "--islands") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 4);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.evolution.islands = parsed.value!;
			explicitKeys.add("islands");
			continue;
		}
		if (tok === "--migrate") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 20);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.evolution.migrationInterval = parsed.value!;
			explicitKeys.add("migrationInterval");
			continue;
		}
		if (tok === "--k") {
			const parsed = parseIntOption(tok, tokens[++i], 0, 8);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.evolution.ancestorDepthK = parsed.value!;
			explicitKeys.add("ancestorDepthK");
			continue;
		}
		if (tok === "--iota") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 4);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.evolution.inspirationCountIota = parsed.value!;
			explicitKeys.add("inspirationCountIota");
			continue;
		}
		if (tok === "--seed") {
			const parsed = parseIntOption(tok, tokens[++i], 0, 2_147_483_647);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.evolution.rngSeed = parsed.value!;
			explicitKeys.add("rngSeed");
			continue;
		}
		if (tok === "--turns") {
			const parsed = parseIntOption(tok, tokens[++i], 2, 40);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.maxWorkerTurns = parsed.value!;
			continue;
		}
		if (tok === "--scout-turns") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 20);
			if (parsed.error) return { kind: "error", error: parsed.error };
			cfg.maxScoutTurns = parsed.value!;
			continue;
		}
		if (tok === "--check") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing command for --check" };
			cfg.verification.checkCommand = val;
			explicitKeys.add("checkCommand");
			continue;
		}
		if (tok === "--test" || tok === "-t") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: `Missing command for ${tok}` };
			cfg.verification.testCommand = val;
			cfg.testCommand = val;
			explicitKeys.add("testCommand");
			continue;
		}
		if (tok === "--no-test") {
			cfg.verification.testCommand = null;
			cfg.testCommand = null;
			explicitKeys.add("testCommand");
			continue;
		}
		if (tok === "--bench") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing command for --bench" };
			cfg.verification.benchCommand = val;
			explicitKeys.add("benchCommand");
			continue;
		}
		if (tok === "--bench-regex") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing regex for --bench-regex" };
			try {
				new RegExp(val, "m");
			} catch (err) {
				return { kind: "error", error: `Invalid --bench-regex: ${err instanceof Error ? err.message : String(err)}` };
			}
			cfg.verification.benchMetricRegex = val;
			explicitKeys.add("benchMetricRegex");
			continue;
		}
		if (tok === "--bench-goal") {
			const val = tokens[++i];
			if (val !== "higher" && val !== "lower") {
				return { kind: "error", error: `Invalid --bench-goal: ${val ?? "(missing)"}. Expected higher or lower.` };
			}
			cfg.verification.benchGoal = val;
			explicitKeys.add("benchGoal");
			continue;
		}
		if (tok === "--constraint" || tok === "-c") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: `Missing constraint text for ${tok}` };
			cfg.constraints.push(val);
			continue;
		}
		if (tok === "--trunk") {
			const val = tokens[++i];
			if (!val || !VALID_TRUNK.has(val)) {
				return { kind: "error", error: `Invalid --trunk mode: ${val ?? "(missing)"}. Expected auto, scout, or live.` };
			}
			cfg.trunkMode = val as TrunkMode;
			continue;
		}
		if (tok === "--fresh") {
			cfg.trunkMode = "scout";
			continue;
		}
		if (tok === "--live") {
			cfg.trunkMode = "live";
			continue;
		}
		if (tok === "--model" || tok === "-m") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: `Missing model pattern for ${tok}` };
			cfg.modelOverride = val;
			continue;
		}
		if (tok === "--thinking") {
			const val = tokens[++i];
			if (!val || !VALID_THINKING.has(val)) {
				return { kind: "error", error: `Invalid --thinking level: ${val ?? "(missing)"}.` };
			}
			cfg.thinkingOverride = val as ThinkingLevel;
			continue;
		}
		if (tok === "--apply") {
			cfg.autoApply = true;
			continue;
		}
		if (tok === "--no-trace") {
			cfg.saveTrace = false;
			explicitKeys.add("saveTrace");
			continue;
		}
		if (tok === "--trace-dir") {
			const val = tokens[++i];
			if (!val) return { kind: "error", error: "Missing directory for --trace-dir" };
			cfg.traceDir = val;
			explicitKeys.add("traceDir");
			continue;
		}
		return { kind: "error", error: `Unknown flag: ${tok}. Run /swarm --help for usage.` };
	}

	cfg.task = taskParts.join(" ").trim();
	if (!cfg.task && !cfg.planPath) {
		return {
			kind: "error",
			error: "Please provide a task description or `--plan <slug>`. Run /swarm --help for usage.",
		};
	}
	return { kind: "run", config: cfg, explicitKeys };
}

export const SWARM_HELP_TEXT = [
	"Usage:",
	"  /swarm [flags] <task description>           Run CodeEvolve forked swarm",
	"  /swarm --plan <slug-or-path> [flags]        Run from a saved plan file",
	"  /swarm plan [--preset ...] [--pack ...] <t> Interactive Socratic planning walkthrough",
	"  /swarm init [--preset ...] [--force]        Scaffold `.pi/swarm.json` repo config",
	"  /swarm prompts [role] [--pack ...]          Inspect isolated prompt packs & previews",
	"  /swarm plans                                List saved plans in `.pi/swarm-plans/`",
	"  /swarm stats [--sync] [--provider github]   Show chokepoint telemetry & sync VCS/CI outcomes",
	"  /swarm rate <good|edited|reverted> [note]   Record follow-up rating for the latest swarm run",
	"  /swarm cancel                               Cancel an in-progress swarm run",
	"",
	"Flags:",
	"  -p, --preset bugfix|feature|refactor|perf   Task preset (default: bugfix)",
	"      --pack <id>                             Prompt pack ID (default: swarm-v2)",
	"  -b, --branches <1..8>                       Parallel forked workers per round (default: 4)",
	"  -r, --rounds <0..8>                         Evolutionary rounds after Gen 0 (default: 2)",
	"      --islands <1..4>                        Island count for ring migration (default: 1)",
	"      --migrate <T>                           Ring migration period in generations (default: 2)",
	"      --k <0..8>                              Ancestor depth for Depth Exploitation (default: 3)",
	"      --iota <1..4>                           Non-ancestor inspirations for Crossover (default: 2)",
	"      --seed <int>                            Deterministic RNG seed for reproducible benches",
	"      --turns <2..40>                         Max tool turns per worker (default: 14)",
	"      --scout-turns <1..20>                   Max read-only turns for Scout trunk (default: 8)",
	"      --check <cmd>                           Fast compile/typecheck command before tests",
	"  -t, --test <cmd>                            Verification test command (auto-detected if omitted)",
	"      --no-test                               Skip automated tests (judge-only ranking)",
	"      --bench <cmd>                           Optional benchmark command on passing candidates",
	"      --bench-regex <re>                      Regex with group 1 extracting metric from --bench",
	"      --bench-goal higher|lower               Direction for --bench metric (default: higher)",
	"  -c, --constraint <text>                     Add a hard constraint (repeatable)",
	"      --trunk auto|scout|live                 Shared trunk source (default: auto)",
	"      --fresh / --live                        Aliases for --trunk scout / --trunk live",
	"  -m, --model <provider/id>                   Override model (default: current active Pi model)",
	"      --thinking <level>                      Override thinking level",
	"      --apply                                 Auto-apply winner ONLY if all mandatory gates pass",
	"      --no-trace / --trace-dir <dir>          Disable or redirect JSON run traces",
].join("\n");
