/**
 * `@inkling/pi-fork-swarm` — Model-agnostic shared-trunk session-fork swarm extension for Pi.
 *
 * Registers:
 *   - `/swarm [flags] <task>` slash command (with argument autocomplete and interactive diff review/apply)
 *   - `fork_swarm` LLM tool (so Pi can trigger parallel forked exploration & MAP-Elites refinement)
 *   - `--swarm-branches` and `--swarm-rounds` CLI flags for default sizing
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DEFAULT_SWARM_CONFIG, parseSwarmArgs, SWARM_HELP_TEXT } from "./args.ts";
import { runForkSwarm } from "./swarm.ts";
import type { CandidateElite, SwarmConfig, SwarmResult, TrunkMode } from "./types.ts";
import {
	buildProgressWidgetLines,
	formatCandidateChoice,
	formatDuration,
	formatSwarmMarkdownReport,
	renderSwarmToolResult,
} from "./ui.ts";
import { WorktreePool } from "./worktree.ts";

const STATUS_KEY = "pi-fork-swarm";
const WIDGET_KEY = "pi-fork-swarm-progress";

interface ForkSwarmToolDetails {
	result?: SwarmResult;
	appliedCandidateId?: string;
	progressMessage?: string;
}

const ForkSwarmParams = Type.Object({
	task: Type.String({
		description: "Clear description of the bug fix, feature, or refactor to explore in parallel.",
	}),
	branches: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 8,
			description: "Number of parallel forked workers per generation (default: 4).",
		}),
	),
	rounds: Type.Optional(
		Type.Integer({
			minimum: 0,
			maximum: 4,
			description: "MAP-Elites refinement rounds after Generation 0 (default: 1).",
		}),
	),
	testCommand: Type.Optional(
		Type.String({
			description:
				"Optional shell command to verify each candidate in its isolated worktree (auto-detected if omitted; pass 'none' to skip tests).",
		}),
	),
	trunkMode: Type.Optional(
		StringEnum(["auto", "scout", "live"] as const, {
			description:
				"Shared trunk source: 'auto' (fork live session if non-empty else run read-only Scout), 'scout' (fresh Scout), or 'live'.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override ('provider/id' or pattern). Defaults to the active Pi model.",
		}),
	),
	thinking: Type.Optional(
		StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
			description: "Optional thinking level override. Defaults to the active Pi thinking level.",
		}),
	),
	maxWorkerTurns: Type.Optional(
		Type.Integer({
			minimum: 2,
			maximum: 40,
			description: "Maximum tool turns per worker branch (default: 14).",
		}),
	),
	applyWinner: Type.Optional(
		Type.Boolean({
			description:
				"If true, apply the winning candidate diff directly to the working tree after verification (default: false; returns diff for review).",
		}),
	),
});

function parsePositiveIntFlag(raw: string | boolean | undefined, min: number, max: number): number | undefined {
	if (typeof raw !== "string") return undefined;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n) || n < min || n > max) return undefined;
	return n;
}

async function applyCandidatePatch(repoRoot: string, candidate: CandidateElite): Promise<{ ok: boolean; error?: string }> {
	const pool = await WorktreePool.create(repoRoot);
	try {
		return await pool.applyPatchToRepo(candidate.diff);
	} finally {
		await pool.dispose();
	}
}

export default function piForkSwarmExtension(pi: ExtensionAPI) {
	pi.registerFlag("swarm-branches", {
		description: "Default number of parallel forked workers for /swarm (1..8)",
		type: "string",
		default: String(DEFAULT_SWARM_CONFIG.branches),
	});
	pi.registerFlag("swarm-rounds", {
		description: "Default MAP-Elites refinement rounds for /swarm (0..4)",
		type: "string",
		default: String(DEFAULT_SWARM_CONFIG.rounds),
	});

	let activeController: AbortController | null = null;

	const getFlagDefaults = (): Partial<Omit<SwarmConfig, "task">> => ({
		branches:
			parsePositiveIntFlag(pi.getFlag("swarm-branches"), 1, 8) ?? DEFAULT_SWARM_CONFIG.branches,
		rounds: parsePositiveIntFlag(pi.getFlag("swarm-rounds"), 0, 4) ?? DEFAULT_SWARM_CONFIG.rounds,
	});

	const clearIndicators = (ctx: ExtensionContext) => {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	const recordSessionUsage = (result: SwarmResult) => {
		const u = result.totalUsage;
		if (u.input === 0 && u.output === 0 && u.cacheRead === 0) return;
		const slashIdx = result.modelId.indexOf("/");
		const provider = slashIdx > 0 ? result.modelId.slice(0, slashIdx) : "unknown";
		const model = slashIdx > 0 ? result.modelId.slice(slashIdx + 1) : result.modelId;
		try {
			pi.appendUsage({
				kind: "pi-fork-swarm",
				provider,
				model,
				usage: {
					input: u.input,
					output: u.output,
					cacheRead: u.cacheRead,
					cacheWrite: u.cacheWrite,
					totalTokens: u.input + u.output + u.cacheRead + u.cacheWrite,
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: u.cost,
					},
				},
				note: `${result.workersTotal} workers, ${result.passingCount}/${result.uniqueCandidates} passing`,
			});
		} catch {
			// Usage attribution is best-effort
		}
	};

	pi.on("session_shutdown", () => {
		if (activeController) {
			activeController.abort();
			activeController = null;
		}
	});

	// ------------------------------------------------------------------
	// 1. Slash Command: `/swarm [flags] <task>`
	// ------------------------------------------------------------------
	pi.registerCommand("swarm", {
		description: "Run a model-agnostic shared-trunk session-fork coding swarm",
		getArgumentCompletions: (prefix) => {
			const flagItems = [
				{ value: "--branches 4 ", label: "--branches <1..8> (parallel workers)" },
				{ value: "--rounds 1 ", label: "--rounds <0..4> (refinement rounds)" },
				{ value: "--test ", label: "--test <cmd> (verification command)" },
				{ value: "--no-test ", label: "--no-test (judge-only mode)" },
				{ value: "--fresh ", label: "--fresh (fresh Scout trunk)" },
				{ value: "--live ", label: "--live (fork current chat directly)" },
				{ value: "--model ", label: "--model <provider/id> (override model)" },
				{ value: "--thinking ", label: "--thinking <level> (override thinking)" },
				{ value: "--apply ", label: "--apply (auto-apply winning patch)" },
				{ value: "--help", label: "--help (show usage)" },
			];
			const trimmed = prefix.trimStart();
			if (!trimmed || trimmed.startsWith("-")) {
				return flagItems.filter((item) => item.value.startsWith(trimmed));
			}
			return null;
		},
		handler: async (rawArgs, ctx) => {
			const parsed = parseSwarmArgs(rawArgs, getFlagDefaults());
			if (parsed.help) {
				ctx.ui.notify(SWARM_HELP_TEXT, "info");
				return;
			}
			if (parsed.error || !parsed.config) {
				ctx.ui.notify(parsed.error ?? "Invalid /swarm arguments", "error");
				return;
			}
			if (activeController) {
				ctx.ui.notify("A fork swarm is already running in this session.", "warning");
				return;
			}

			const config = parsed.config;
			const controller = new AbortController();
			activeController = controller;

			try {
				ctx.ui.setStatus(STATUS_KEY, `swarm: starting (${config.branches} forks)...`);
				const result = await runForkSwarm({
					cwd: ctx.cwd,
					config,
					activeModel: ctx.model,
					activeThinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
					liveSessionManager: ctx.sessionManager,
					signal: controller.signal,
					onProgress: (ev) => {
						ctx.ui.setStatus(STATUS_KEY, `swarm: ${ev.message}`);
						ctx.ui.setWidget(WIDGET_KEY, buildProgressWidgetLines(ev));
					},
				});

				recordSessionUsage(result);
				clearIndicators(ctx);

				let appliedId: string | undefined;
				const ranked: CandidateElite[] = result.winner
					? [result.winner, ...result.alternatives]
					: [...result.alternatives];

				if (result.winner && config.autoApply) {
					const ap = await applyCandidatePatch(result.repoRoot, result.winner);
					if (ap.ok) {
						appliedId = result.winner.id;
						ctx.ui.notify(`Applied winning patch ${result.winner.id} (${result.winner.churnLoc} LOC).`, "info");
					} else {
						ctx.ui.notify(`Failed to auto-apply ${result.winner.id}: ${ap.error}`, "error");
					}
				} else if (ranked.length > 0 && ctx.hasUI) {
					const options = [
						...ranked.slice(0, 6).map((c) => formatCandidateChoice(c, c.id === result.winner?.id)),
						"Skip (do not apply — keep diff in chat)",
					];
					const picked = await ctx.ui.select(
						`Swarm finished in ${formatDuration(result.wallMs)} (${result.passingCount}/${result.uniqueCandidates} passing, cache ${result.cacheHitPct}%). Apply a candidate?`,
						options,
					);
					if (picked && !picked.startsWith("Skip")) {
						const idx = options.indexOf(picked);
						const chosen = ranked[idx];
						if (chosen) {
							const ap = await applyCandidatePatch(result.repoRoot, chosen);
							if (ap.ok) {
								appliedId = chosen.id;
								ctx.ui.notify(`Applied ${chosen.id} (${chosen.churnLoc} LOC) to working tree.`, "info");
							} else {
								ctx.ui.notify(`Could not apply ${chosen.id}: ${ap.error}`, "error");
							}
						}
					}
				}

				const report = formatSwarmMarkdownReport(result, appliedId);
				pi.sendMessage({
					customType: "pi-fork-swarm-result",
					content: report,
					display: true,
					details: {
						winnerId: result.winner?.id ?? null,
						appliedCandidateId: appliedId ?? null,
						passingCount: result.passingCount,
						uniqueCandidates: result.uniqueCandidates,
						cacheHitPct: result.cacheHitPct,
						wallMs: result.wallMs,
					},
				});
			} catch (err) {
				clearIndicators(ctx);
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Swarm failed: ${msg}`, "error");
			} finally {
				if (activeController === controller) {
					activeController = null;
				}
			}
		},
	});

	// ------------------------------------------------------------------
	// 2. LLM Tool: `fork_swarm`
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "fork_swarm",
		label: "Fork Swarm",
		description:
			"Explore multiple candidate implementations of a coding task in parallel using shared-trunk Pi session forks, isolated git worktrees, verification tests, MAP-Elites refinement, and a judge.",
		promptSnippet:
			"Run a parallel session-forked coding swarm in isolated git worktrees to search for, test, and select the best implementation of a task.",
		promptGuidelines: [
			"Use `fork_swarm` when the user wants multiple candidate implementations compared, or when a non-trivial bug/refactor benefits from parallel isolated search + test verification.",
			"Keep `applyWinner: false` unless the user explicitly asked to apply the winning patch automatically.",
		],
		parameters: ForkSwarmParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const defaults = getFlagDefaults();
			const testCommand =
				params.testCommand === undefined
					? undefined
					: params.testCommand.trim().toLowerCase() === "none"
						? null
						: params.testCommand.trim();

			const config: SwarmConfig = {
				...DEFAULT_SWARM_CONFIG,
				...defaults,
				task: params.task,
				branches: params.branches ?? defaults.branches ?? DEFAULT_SWARM_CONFIG.branches,
				rounds: params.rounds ?? defaults.rounds ?? DEFAULT_SWARM_CONFIG.rounds,
				maxWorkerTurns: params.maxWorkerTurns ?? DEFAULT_SWARM_CONFIG.maxWorkerTurns,
				testCommand,
				trunkMode: (params.trunkMode ?? DEFAULT_SWARM_CONFIG.trunkMode) as TrunkMode,
				modelOverride: params.model,
				thinkingOverride: params.thinking as ThinkingLevel | undefined,
				autoApply: Boolean(params.applyWinner),
			};

			const result = await runForkSwarm({
				cwd: ctx.cwd,
				config,
				activeModel: ctx.model,
				activeThinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
				liveSessionManager: ctx.sessionManager,
				signal,
				onProgress: (ev) => {
					onUpdate?.({
						content: [{ type: "text", text: buildProgressWidgetLines(ev).join("\n") }],
						details: { progressMessage: ev.message } satisfies ForkSwarmToolDetails,
					});
				},
			});

			recordSessionUsage(result);

			let appliedCandidateId: string | undefined;
			if (config.autoApply && result.winner) {
				const ap = await applyCandidatePatch(result.repoRoot, result.winner);
				if (ap.ok) {
					appliedCandidateId = result.winner.id;
				}
			}

			const markdown = formatSwarmMarkdownReport(result, appliedCandidateId);
			return {
				content: [{ type: "text", text: markdown }],
				details: {
					result,
					appliedCandidateId,
				} satisfies ForkSwarmToolDetails,
			};
		},
		renderCall(args, theme) {
			const branches = args.branches ?? DEFAULT_SWARM_CONFIG.branches;
			const rounds = args.rounds ?? DEFAULT_SWARM_CONFIG.rounds;
			const preview = args.task.length > 72 ? `${args.task.slice(0, 72)}...` : args.task;
			return new Text(
				theme.fg("toolTitle", theme.bold("fork_swarm ")) +
					theme.fg("accent", `${branches}×${rounds + 1} `) +
					theme.fg("dim", preview),
				0,
				0,
			);
		},
		renderResult(result, { expanded }, theme) {
			const details = result.details as ForkSwarmToolDetails | undefined;
			if (details?.result) {
				return renderSwarmToolResult(details.result, expanded, theme, details.appliedCandidateId);
			}
			const fallback =
				result.content[0]?.type === "text" ? result.content[0].text : details?.progressMessage ?? "(running...)";
			return new Text(theme.fg("muted", fallback), 0, 0);
		},
	});
}
