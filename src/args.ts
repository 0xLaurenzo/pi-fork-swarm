/**
 * Pure CLI argument parser for the `/swarm` slash command.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { SwarmConfig, TrunkMode } from "./types.ts";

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

export const DEFAULT_SWARM_CONFIG: Omit<SwarmConfig, "task"> = {
	branches: 4,
	rounds: 1,
	maxWorkerTurns: 14,
	maxScoutTurns: 8,
	testCommand: undefined,
	testTimeoutMs: 120_000,
	trunkMode: "auto",
	modelOverride: undefined,
	thinkingOverride: undefined,
	autoApply: false,
};

/** Shell-like tokenizer supporting single/double quotes and backslash escapes. */
export function tokenizeArgs(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaping = false;

	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i];
		if (escaping) {
			current += ch;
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
		if (ch === "'" || ch === '"') {
			quote = ch;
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
	if (current.length > 0) tokens.push(current);
	return tokens;
}

export interface ParsedSwarmCommand {
	config?: SwarmConfig;
	help?: boolean;
	error?: string;
}

function parseIntOption(name: string, raw: string | undefined, min: number, max: number): { value?: number; error?: string } {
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
	const tokens = tokenizeArgs(rawArgs.trim());
	if (tokens.length === 0) {
		return { help: true };
	}

	const cfg: SwarmConfig = {
		...DEFAULT_SWARM_CONFIG,
		...defaults,
		task: "",
	};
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
			return { help: true };
		}
		if (tok === "--branches" || tok === "-b") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 8);
			if (parsed.error) return { error: parsed.error };
			cfg.branches = parsed.value!;
			continue;
		}
		if (tok === "--rounds" || tok === "-r") {
			const parsed = parseIntOption(tok, tokens[++i], 0, 4);
			if (parsed.error) return { error: parsed.error };
			cfg.rounds = parsed.value!;
			continue;
		}
		if (tok === "--turns") {
			const parsed = parseIntOption(tok, tokens[++i], 2, 40);
			if (parsed.error) return { error: parsed.error };
			cfg.maxWorkerTurns = parsed.value!;
			continue;
		}
		if (tok === "--scout-turns") {
			const parsed = parseIntOption(tok, tokens[++i], 1, 20);
			if (parsed.error) return { error: parsed.error };
			cfg.maxScoutTurns = parsed.value!;
			continue;
		}
		if (tok === "--test" || tok === "-t") {
			const val = tokens[++i];
			if (!val) return { error: `Missing command for ${tok}` };
			cfg.testCommand = val;
			continue;
		}
		if (tok === "--no-test") {
			cfg.testCommand = null;
			continue;
		}
		if (tok === "--trunk") {
			const val = tokens[++i];
			if (!val || !VALID_TRUNK.has(val)) {
				return { error: `Invalid --trunk mode: ${val ?? "(missing)"}. Expected auto, scout, or live.` };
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
			if (!val) return { error: `Missing model pattern for ${tok}` };
			cfg.modelOverride = val;
			continue;
		}
		if (tok === "--thinking") {
			const val = tokens[++i];
			if (!val || !VALID_THINKING.has(val)) {
				return { error: `Invalid --thinking level: ${val ?? "(missing)"}.` };
			}
			cfg.thinkingOverride = val as ThinkingLevel;
			continue;
		}
		if (tok === "--apply") {
			cfg.autoApply = true;
			continue;
		}
		return { error: `Unknown flag: ${tok}. Run /swarm --help for usage.` };
	}

	cfg.task = taskParts.join(" ").trim();
	if (!cfg.task) {
		return { error: "Please provide a task description after any flags. Run /swarm --help for usage." };
	}
	return { config: cfg };
}

export const SWARM_HELP_TEXT = [
	"Usage: /swarm [flags] <task description>",
	"",
	"Explores multiple candidate implementations in parallel using shared-trunk",
	"Pi session forks, isolated git worktrees, MAP-Elites refinement, and a judge.",
	"",
	"Flags:",
	"  -b, --branches <1..8>      Parallel forked workers per round (default: 4)",
	"  -r, --rounds <0..4>        Refinement rounds after Gen 0 (default: 1)",
	"      --turns <2..40>        Max tool turns per worker (default: 14)",
	"      --scout-turns <1..20>  Max read-only turns for Scout trunk (default: 8)",
	"  -t, --test <cmd>           Verification command (auto-detected if omitted)",
	"      --no-test              Skip automated tests (judge-only ranking)",
	"      --trunk auto|scout|live  Shared trunk source (default: auto)",
	"      --fresh                Alias for --trunk scout (ignore current chat)",
	"      --live                 Alias for --trunk live (fork current chat directly)",
	"  -m, --model <provider/id>  Override model (default: current active Pi model)",
	"      --thinking <level>     Override thinking level (default: current Pi level)",
	"      --apply                Apply winning patch to working tree without prompting",
].join("\n");
