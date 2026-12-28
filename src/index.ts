/**
 * `@inkling/pi-fork-swarm` — Model-agnostic CodeEvolve shared-trunk session-fork swarm for Pi.
 *
 * Security & lifecycle invariants:
 *   - Enforces `ctx.isProjectTrusted()` before executing commands from `.pi/swarm.json` or saved plans.
 *   - Shares one concurrency guard across `/swarm` and `fork_swarm`, with `/swarm cancel`.
 *   - Requires `!result.aborted && result.winnerEligibleForAutoApply` + unchanged HEAD before auto-applying.
 *   - Uses lightweight `resolveGitRepoRoot()` (never creates a WorktreePool) for read-only commands.
 *   - Queues `/swarm plan` as a follow-up when `!ctx.isIdle()`.
 */

import * as fs from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { DEFAULT_SWARM_CONFIG, parseSwarmArgs, SWARM_HELP_TEXT } from "./args.ts";
import { selectDefaultAxes, validateEvolutionBudget } from "./axes.ts";
import {
	buildInitialRepoConfig,
	DEFAULT_EVOLUTION_CONFIG,
	getRepoConfigPath,
	listSwarmPlans,
	loadRepoSwarmConfig,
	loadSwarmPlan,
	REPO_CONFIG_REL_PATH,
	resolveEffectiveSwarmConfig,
	saveRepoSwarmConfig,
	stripUndefined,
} from "./config.ts";
import { syncPendingOutcomes } from "./outcome-providers.ts";
import {
	buildAndSaveSwarmPlan,
	buildInteractivePlanKickoffPrompt,
	formatPromptCatalogMarkdown,
	inspectRepoForPlanning,
} from "./planner.ts";
import {
	DEFAULT_PROMPT_PACK_ID,
	getTaskPreset,
	listPromptComponents,
	listPromptPacks,
	type PromptRole,
	renderPromptPreview,
} from "./prompts/index.ts";
import { runForkSwarm } from "./swarm.ts";
import {
	appendTelemetryEvent,
	computeTelemetryStats,
	DEFAULT_TELEMETRY_REL_PATH,
	formatTelemetryStatsMarkdown,
	readTelemetryEvents,
	type SwarmApplyTelemetryEvent,
	type SwarmRunTelemetryEvent,
	type TelemetryUserAction,
} from "./telemetry.ts";
import type {
	AxisSpec,
	CandidateElite,
	SwarmConfig,
	SwarmResult,
	TaskPresetName,
	TrunkMode,
} from "./types.ts";
import {
	buildProgressWidgetLines,
	formatCandidateChoice,
	formatDuration,
	formatSwarmMarkdownReport,
	renderSwarmToolResult,
} from "./ui.ts";
import { resolveGitRepoRoot, WorktreePool } from "./worktree.ts";

const STATUS_KEY = "pi-fork-swarm";
const WIDGET_KEY = "pi-fork-swarm-progress";

interface ForkSwarmToolDetails {
	result?: SwarmResult;
	appliedCandidateId?: string;
	applyError?: string;
	progressMessage?: string;
}

const ForkSwarmParams = Type.Object({
	task: Type.Optional(
		Type.String({
			description: "Task description to solve (optional when `planPath` is provided).",
		}),
	),
	planPath: Type.Optional(
		Type.String({
			description: "Optional saved plan slug or path under `.pi/swarm-plans/<slug>.json`.",
		}),
	),
	preset: Type.Optional(
		StringEnum(["bugfix", "feature", "refactor", "perf"] as const, {
			description: "Task preset controlling seed directives, fitness weights, axes, and judge rubric.",
		}),
	),
	promptPack: Type.Optional(
		Type.String({
			description: "Named prompt pack ID (`codeevolve-v1` or `compact-v1`) for controlled benchmarking.",
		}),
	),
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
			maximum: 8,
			description: "CodeEvolve refinement rounds after Generation 0 (default: 2).",
		}),
	),
	islands: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 4,
			description: "Number of islands for ring migration (default: 1).",
		}),
	),
	testCommand: Type.Optional(
		Type.String({
			description: "Optional shell test command (auto-detected if omitted; pass 'none' to skip tests).",
		}),
	),
	checkCommand: Type.Optional(
		Type.String({
			description: "Optional fast compile/typecheck command executed before tests.",
		}),
	),
	benchCommand: Type.Optional(
		Type.String({
			description: "Optional benchmark command run on passing candidates.",
		}),
	),
	benchMetricRegex: Type.Optional(
		Type.String({
			description: "Optional regex with capture group 1 extracting a numeric metric from `benchCommand`.",
		}),
	),
	benchGoal: Type.Optional(
		StringEnum(["higher", "lower"] as const, {
			description: "Optimization direction for `benchCommand` metric (`higher` or `lower`).",
		}),
	),
	constraints: Type.Optional(
		Type.Array(Type.String(), {
			description: "Hard constraints injected into the swarm.",
		}),
	),
	trunkMode: Type.Optional(
		StringEnum(["auto", "scout", "live"] as const, {
			description:
				"Shared trunk source: 'auto' (fork live session if non-empty else Scout), 'scout', or 'live'.",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional model override ('provider/id' or pattern) for Coordinator/default role. Defaults to active Pi model.",
		}),
	),
	workerModel: Type.Optional(
		Type.String({
			description: "Optional model override specifically for Implementor worker agents. Defaults to `model`.",
		}),
	),
	judgeModel: Type.Optional(
		Type.String({
			description: "Optional model override specifically for the Final Judge. Defaults to `model`.",
		}),
	),
	thinking: Type.Optional(
		StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
			description: "Optional thinking level override. Defaults to active Pi thinking level.",
		}),
	),
	maxWorkerTurns: Type.Optional(
		Type.Integer({
			minimum: 2,
			maximum: 40,
			description: "Maximum tool turns per worker branch (default: 14).",
		}),
	),
	maxScoutTurns: Type.Optional(
		Type.Integer({
			minimum: 1,
			maximum: 20,
			description: "Maximum read-only turns for the shared Scout trunk (default: 8).",
		}),
	),
	applyWinner: Type.Optional(
		Type.Boolean({
			description:
				"If true, apply winning diff directly ONLY if all configured mandatory gates pass (default: false).",
		}),
	),
});

const SwarmPlanParams = Type.Object({
	action: StringEnum(["inspect_repo", "list_prompts", "preview_prompt", "validate_evolution", "save_plan"] as const, {
		description:
			"Interactive planning action: inspect repo config & markers, list isolated prompt components, preview a rendered prompt role, validate evolutionary budget/axes, or save a finalized plan.",
	}),
	role: Type.Optional(
		StringEnum(
			["scout", "seed", "metaPromptGen", "metaPromptExec", "depthExploit", "inspirationCrossover", "judge"] as const,
			{ description: "Prompt component role (for `preview_prompt` or `list_prompts`)." },
		),
	),
	id: Type.Optional(Type.String({ description: "Plan slug/ID (for `save_plan`)." })),
	task: Type.Optional(Type.String({ description: "Task description (for `preview_prompt` or `save_plan`)." })),
	preset: Type.Optional(
		StringEnum(["bugfix", "feature", "refactor", "perf"] as const, {
			description: "Task preset (`bugfix`, `feature`, `refactor`, `perf`).",
		}),
	),
	promptPack: Type.Optional(Type.String({ description: "Prompt pack ID (default `codeevolve-v1`)." })),
	promptComponents: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description: "Optional per-role prompt component overrides (e.g. `{ depthExploit: 'depth_exploit.compact.v1' }`).",
		}),
	),
	seedDirectives: Type.Optional(
		Type.Array(
			Type.Object({
				name: Type.String(),
				label: Type.String(),
				directive: Type.String(),
			}),
			{ description: "Optional custom Generation 0 seed directives." },
		),
	),
	seedIndex: Type.Optional(Type.Integer({ minimum: 0, maximum: 16 })),
	constraints: Type.Optional(Type.Array(Type.String(), { description: "Hard constraints for the swarm." })),
	focusPaths: Type.Optional(Type.Array(Type.String(), { description: "Suggested repo paths for Scout focus." })),
	checkCommand: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	testCommand: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	benchCommand: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	benchMetricRegex: Type.Optional(Type.String()),
	benchGoal: Type.Optional(StringEnum(["higher", "lower"] as const)),
	branches: Type.Optional(Type.Integer({ minimum: 1, maximum: 8 })),
	rounds: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
	islands: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
	migrationInterval: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
	migrationCount: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
	ancestorDepthK: Type.Optional(Type.Integer({ minimum: 0, maximum: 8 })),
	inspirationCountIota: Type.Optional(Type.Integer({ minimum: 1, maximum: 4 })),
	stallMetaPrompt: Type.Optional(Type.Boolean()),
	axes: Type.Optional(
		Type.Array(Type.Any(), {
			description:
				"Custom MAP-Elites AxisSpec objects (kinds: churn, scope, complexity_delta, test_delta, subsystem, diff_pattern).",
		}),
	),
	notes: Type.Optional(Type.String({ description: "Optional planning notes saved in the plan file." })),
	updateRepoConfig: Type.Optional(
		Type.Boolean({ description: "If true during `save_plan`, also persist reusable defaults into `.pi/swarm.json`." }),
	),
});

function parsePositiveIntFlag(raw: string | boolean | undefined, min: number, max: number): number | undefined {
	if (typeof raw !== "string") return undefined;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n) || n < min || n > max) return undefined;
	return n;
}

async function applyCandidatePatch(
	repoRoot: string,
	candidate: CandidateElite,
	expectedHeadCommit?: string,
): Promise<{ ok: boolean; error?: string }> {
	const pool = await WorktreePool.create(repoRoot);
	try {
		return await pool.applyPatchToRepo(candidate.diff, expectedHeadCommit);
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
		description: "Default CodeEvolve refinement rounds for /swarm (0..8)",
		type: "string",
		default: String(DEFAULT_SWARM_CONFIG.rounds),
	});

	// Shared concurrency guard across BOTH `/swarm` slash command and `fork_swarm` tool!
	let activeController: AbortController | null = null;

	const getFlagDefaults = (): Partial<Omit<SwarmConfig, "task">> => ({
		branches:
			parsePositiveIntFlag(pi.getFlag("swarm-branches"), 1, 8) ?? DEFAULT_SWARM_CONFIG.branches,
		rounds: parsePositiveIntFlag(pi.getFlag("swarm-rounds"), 0, 8) ?? DEFAULT_SWARM_CONFIG.rounds,
	});

	const clearIndicators = (ctx: ExtensionContext) => {
		ctx.ui.setStatus(STATUS_KEY, undefined);
		ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	const recordSessionUsage = (result: SwarmResult) => {
		const u = result.totalUsage;
		if (u.input === 0 && u.output === 0 && u.cacheRead === 0 && u.cacheWrite === 0) return;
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
				note: `${result.preset}/${result.promptPack}, ${result.workersTotal} workers, ${result.passingCount}/${result.uniqueCandidates} passing`,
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
	// 1. Slash Command: `/swarm` (run, init, plan, prompts, plans, cancel)
	// ------------------------------------------------------------------
	pi.registerCommand("swarm", {
		description: "Run or plan a model-agnostic CodeEvolve shared-trunk session-fork coding swarm",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "plan ", label: "plan <task> (interactive Socratic planning walkthrough)" },
				{ value: "init ", label: "init [--preset ...] (scaffold .pi/swarm.json)" },
				{ value: "prompts ", label: "prompts [role] (inspect isolated prompt components)" },
				{ value: "plans", label: "plans (list saved plans in .pi/swarm-plans/)" },
				{ value: "cancel", label: "cancel (abort active swarm run)" },
				{ value: "--plan ", label: "--plan <slug> (run from saved plan)" },
				{ value: "--preset ", label: "--preset bugfix|feature|refactor|perf" },
				{ value: "--pack ", label: "--pack codeevolve-v1|compact-v1" },
				{ value: "--branches 4 ", label: "--branches <1..8> (parallel workers)" },
				{ value: "--rounds 2 ", label: "--rounds <0..8> (evolutionary rounds)" },
				{ value: "--islands 1 ", label: "--islands <1..4> (ring island count)" },
				{ value: "--test ", label: "--test <cmd> (verification command)" },
				{ value: "--no-test ", label: "--no-test (judge-only mode)" },
				{ value: "--fresh ", label: "--fresh (fresh Scout trunk)" },
				{ value: "--live ", label: "--live (fork current chat directly)" },
				{ value: "--model ", label: "--model <provider/id> (override model)" },
				{ value: "--apply ", label: "--apply (auto-apply verified winner)" },
				{ value: "--help", label: "--help (show usage)" },
			];
			const trimmed = prefix.trimStart();
			return items.filter((item) => item.value.startsWith(trimmed));
		},
		handler: async (rawArgs, ctx) => {
			const parsed = parseSwarmArgs(rawArgs, getFlagDefaults());
			if (parsed.kind === "help") {
				ctx.ui.notify(SWARM_HELP_TEXT, "info");
				return;
			}
			if (parsed.kind === "error") {
				ctx.ui.notify(parsed.error, "error");
				return;
			}

			if (parsed.kind === "cancel") {
				if (!activeController) {
					ctx.ui.notify("No fork swarm is currently running.", "info");
					return;
				}
				activeController.abort();
				ctx.ui.notify("Cancelling active fork swarm...", "warning");
				return;
			}

			// `/swarm prompts` needs NO git access at all!
			if (parsed.kind === "prompts") {
				try {
					const md = formatPromptCatalogMarkdown({
						role: parsed.role,
						packId: parsed.promptPack,
						presetName: parsed.preset,
					});
					pi.sendMessage({
						customType: "pi-fork-swarm-prompts",
						content: md,
						display: true,
					});
				} catch (err) {
					ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
				}
				return;
			}

			if (parsed.kind === "init") {
				try {
					const repoRoot = await resolveGitRepoRoot(ctx.cwd);
					const cfgPath = getRepoConfigPath(repoRoot);
					if (fs.existsSync(cfgPath) && !parsed.force) {
						ctx.ui.notify(
							`${REPO_CONFIG_REL_PATH} already exists at ${cfgPath}. Pass --force to overwrite.`,
							"warning",
						);
						return;
					}
					const cfg = buildInitialRepoConfig(repoRoot, parsed.preset);
					saveRepoSwarmConfig(repoRoot, cfg);
					pi.sendMessage({
						customType: "pi-fork-swarm-init",
						content: [
							`Created \`${REPO_CONFIG_REL_PATH}\` at \`${cfgPath}\`:`,
							"```json",
							JSON.stringify(cfg, null, 2),
							"```",
							"Edit constraints, commands, or custom axes anytime, or run `/swarm plan <task>` for an interactive walkthrough.",
						].join("\n"),
						display: true,
					});
				} catch (err) {
					ctx.ui.notify(`Failed to initialize repo config: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (parsed.kind === "plans") {
				try {
					const repoRoot = await resolveGitRepoRoot(ctx.cwd);
					const plans = listSwarmPlans(repoRoot);
					if (plans.length === 0) {
						ctx.ui.notify("No saved plans yet. Run `/swarm plan <task>` to build one interactively.", "info");
						return;
					}
					const md = [
						"## Saved Swarm Plans (`.pi/swarm-plans/`)",
						...plans.map(
							(p) => `- **\`${p.id}\`** (preset=\`${p.preset}\`, updated ${p.updatedAt || "n/a"}): ${p.task}\n  Run: \`/swarm --plan ${p.id}\``,
						),
					].join("\n");
					pi.sendMessage({ customType: "pi-fork-swarm-plans", content: md, display: true });
				} catch (err) {
					ctx.ui.notify(`Could not list plans: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (parsed.kind === "stats") {
				try {
					const repoRoot = await resolveGitRepoRoot(ctx.cwd);
					const repoCfg = loadRepoSwarmConfig(repoRoot).config;
					const telemetryPath = repoCfg?.trace?.telemetryPath ?? DEFAULT_TELEMETRY_REL_PATH;
					let syncNote = "";
					if (parsed.sync) {
						const providerName = parsed.provider ?? repoCfg?.trace?.outcomeProvider ?? "git_local";
						const syncRes = await syncPendingOutcomes({
							repoRoot,
							providerName,
							telemetryPath,
						});
						syncNote = `_Synced ${syncRes.synced.length}/${syncRes.pendingCount} pending run(s) via \`${syncRes.providerName}\`._\n\n`;
					}
					const events = readTelemetryEvents(repoRoot, telemetryPath);
					const stats = computeTelemetryStats(events, parsed.limit);
					pi.sendMessage({
						customType: "pi-fork-swarm-stats",
						content: `${syncNote}${formatTelemetryStatsMarkdown(stats)}`,
						display: true,
					});
				} catch (err) {
					ctx.ui.notify(`Could not load swarm stats: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			if (parsed.kind === "rate") {
				try {
					const repoRoot = await resolveGitRepoRoot(ctx.cwd);
					const repoCfg = loadRepoSwarmConfig(repoRoot).config;
					const telemetryPath = repoCfg?.trace?.telemetryPath ?? DEFAULT_TELEMETRY_REL_PATH;
					const events = readTelemetryEvents(repoRoot, telemetryPath);
					const runs = events.filter((e): e is SwarmRunTelemetryEvent => e.kind === "run");
					const targetRunId = parsed.runId ?? runs[runs.length - 1]?.runId;
					if (!targetRunId) {
						ctx.ui.notify("No recorded swarm run found to rate yet.", "warning");
						return;
					}
					appendTelemetryEvent(
						repoRoot,
						{
							kind: "rate",
							version: 3,
							runId: targetRunId,
							timestamp: new Date().toISOString(),
							rating: parsed.rating,
							...(parsed.note ? { note: parsed.note } : {}),
						},
						telemetryPath,
					);
					ctx.ui.notify(
						`Recorded rating "${parsed.rating}" for run ${targetRunId}${parsed.note ? ` (${parsed.note})` : ""}.`,
						"info",
					);
				} catch (err) {
					ctx.ui.notify(`Could not save rating: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			// `/swarm plan` -> Socratic back-and-forth in main Pi chat (queues as followUp if Pi is busy)
			if (parsed.kind === "plan") {
				try {
					const repoRoot = await resolveGitRepoRoot(ctx.cwd);
					const kickoff = buildInteractivePlanKickoffPrompt({
						task: parsed.task,
						repoRoot,
						preset: parsed.preset,
						promptPack: parsed.promptPack,
					});
					if (ctx.isIdle()) {
						pi.sendUserMessage(kickoff);
					} else {
						pi.sendUserMessage(kickoff, { deliverAs: "followUp" });
						ctx.ui.notify("Agent is currently streaming — queued interactive planner as follow-up.", "info");
					}
				} catch (err) {
					ctx.ui.notify(`Could not start interactive planner: ${err instanceof Error ? err.message : String(err)}`, "error");
				}
				return;
			}

			// Default: `/swarm [flags] <task>` (or `--plan <slug>`)
			if (activeController) {
				ctx.ui.notify("A fork swarm is already running. Run `/swarm cancel` to abort it.", "warning");
				return;
			}

			const controller = new AbortController();
			activeController = controller;

			try {
				const repoRoot = await resolveGitRepoRoot(ctx.cwd);
				const projectTrusted = ctx.isProjectTrusted();

				const repoCfgLoaded = loadRepoSwarmConfig(repoRoot);
				if (repoCfgLoaded.error) {
					ctx.ui.notify(repoCfgLoaded.error, "error");
					return;
				}
				let loadedPlan = null;
				if (parsed.config.planPath) {
					const pl = loadSwarmPlan(repoRoot, parsed.config.planPath);
					if (pl.error || !pl.plan) {
						ctx.ui.notify(pl.error ?? "Failed to load plan", "error");
						return;
					}
					loadedPlan = pl.plan;
					parsed.config.planPath = pl.resolvedPath;
				}

				// P0 #2: Warn clearly if untrusted repo/plan commands are being suppressed!
				const hasRepoOrPlanCommands = Boolean(
					repoCfgLoaded.config?.commands?.check ||
						repoCfgLoaded.config?.commands?.test ||
						repoCfgLoaded.config?.commands?.bench ||
						loadedPlan?.commands?.check ||
						loadedPlan?.commands?.test ||
						loadedPlan?.commands?.bench,
				);
				if (!projectTrusted && hasRepoOrPlanCommands) {
					ctx.ui.notify(
						"Project is not trusted — ignoring shell commands from `.pi/swarm.json` / plan. Pass `--test` explicitly or approve project trust (`pi --approve`).",
						"warning",
					);
				}

				const effectiveConfig = resolveEffectiveSwarmConfig({
					repoRoot,
					base: parsed.config,
					repoConfig: repoCfgLoaded.config,
					plan: loadedPlan,
					explicitKeys: parsed.explicitKeys,
					projectTrusted,
				});

				ctx.ui.setStatus(
					STATUS_KEY,
					`swarm: starting (${effectiveConfig.preset}/${effectiveConfig.promptPack}, ${effectiveConfig.branches}×${effectiveConfig.rounds + 1})...`,
				);

				const result = await runForkSwarm({
					cwd: ctx.cwd,
					config: effectiveConfig,
					activeModel: ctx.model,
					activeThinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
					projectTrusted,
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
				let appliedCandidate: CandidateElite | undefined;
				let applyError: string | undefined;
				let userAction: TelemetryUserAction = result.aborted || controller.signal.aborted ? "aborted" : "skipped";
				const ranked: CandidateElite[] = result.winner
					? [result.winner, ...result.alternatives]
					: [...result.alternatives];

				// P1 #4 & #10: Never auto-apply on abort or when a mandatory gate failed!
				if (!result.aborted && !controller.signal.aborted && result.winner && effectiveConfig.autoApply) {
					if (!result.winnerEligibleForAutoApply) {
						applyError = `Refused --apply for ${result.winner.id}: mandatory verification gate did not pass.`;
						ctx.ui.notify(applyError, "warning");
					} else {
						const ap = await applyCandidatePatch(result.repoRoot, result.winner, result.baselineHeadCommit);
						if (ap.ok) {
							appliedId = result.winner.id;
							appliedCandidate = result.winner;
							userAction = "auto_applied";
							ctx.ui.notify(`Applied verified winner ${result.winner.id} (${result.winner.churnLoc} LOC).`, "info");
						} else {
							applyError = ap.error;
							ctx.ui.notify(`Failed to auto-apply ${result.winner.id}: ${ap.error}`, "error");
						}
					}
				} else if (!result.aborted && !controller.signal.aborted && ranked.length > 0 && ctx.hasUI) {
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
							const ap = await applyCandidatePatch(result.repoRoot, chosen, result.baselineHeadCommit);
							if (ap.ok) {
								appliedId = chosen.id;
								appliedCandidate = chosen;
								userAction = chosen.id === result.winner?.id ? "applied_winner" : "applied_alternative";
								ctx.ui.notify(`Applied ${chosen.id} (${chosen.churnLoc} LOC) to working tree.`, "info");
							} else {
								applyError = ap.error;
								ctx.ui.notify(`Could not apply ${chosen.id}: ${ap.error}`, "error");
							}
						}
					}
				}

				if (effectiveConfig.saveTrace && result.runId) {
					try {
						const applyEvent: SwarmApplyTelemetryEvent = {
							kind: "apply",
							version: 3,
							runId: result.runId,
							timestamp: new Date().toISOString(),
							userAction,
							appliedCandidateId: appliedCandidate?.id ?? null,
							appliedFingerprint: appliedCandidate?.fingerprint ?? null,
							appliedChurnLoc: appliedCandidate?.churnLoc ?? null,
							appliedFiles: appliedCandidate?.filesTouched ?? [],
							userAgreedWithJudge: appliedCandidate
								? appliedCandidate.id === result.winner?.id
								: null,
						};
						appendTelemetryEvent(
							result.repoRoot,
							applyEvent,
							repoCfgLoaded.config?.trace?.telemetryPath ?? DEFAULT_TELEMETRY_REL_PATH,
						);
					} catch {
						// Best-effort telemetry logging
					}
				}

				const report = formatSwarmMarkdownReport(result, appliedId, applyError);
				pi.sendMessage({
					customType: "pi-fork-swarm-result",
					content: report,
					display: true,
					details: {
						winnerId: result.winner?.id ?? null,
						appliedCandidateId: appliedId ?? null,
						aborted: result.aborted,
						winnerEligibleForAutoApply: result.winnerEligibleForAutoApply,
						preset: result.preset,
						promptPack: result.promptPack,
						passingCount: result.passingCount,
						uniqueCandidates: result.uniqueCandidates,
						cacheHitPct: result.cacheHitPct,
						wallMs: result.wallMs,
						tracePath: result.tracePath ?? null,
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
	// 2. LLM Tool: `swarm_plan` (Interactive Socratic Planning Helpers)
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "swarm_plan",
		label: "Swarm Plan",
		description:
			"Helper tool for interactive `/swarm plan` sessions: inspect `.pi/swarm.json` & repo commands, list/preview isolated prompt components, validate evolutionary budget & custom MAP-Elites axes, and persist `.pi/swarm-plans/<slug>.json`.",
		promptSnippet:
			"Inspect repo swarm config, preview isolated prompt components, validate MAP-Elites budget/axes, or save a finalized swarm plan.",
		promptGuidelines: [
			"During `/swarm plan`, follow a one-question-at-a-time Socratic back-and-forth across the 6 stages.",
			"Always call `swarm_plan` with `action: 'validate_evolution'` before saving a plan to verify `evals/cell >= 3` and zero fitness-axis leakage.",
			"Use `action: 'preview_prompt'` whenever the user wants to inspect or customize a specific prompt component.",
		],
		parameters: SwarmPlanParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// Pure prompt inspection requires NO Git repository at all!
			if (params.action === "list_prompts") {
				const payload = {
					packs: listPromptPacks(),
					components: listPromptComponents(params.role as PromptRole | undefined),
				};
				return {
					content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
					details: payload,
				};
			}

			if (params.action === "preview_prompt") {
				const role = (params.role ?? "scout") as PromptRole;
				const rendered = renderPromptPreview({
					role,
					task: params.task ?? "Implement the planned feature cleanly",
					presetName: (params.preset ?? "bugfix") as TaskPresetName,
					packId: params.promptPack ?? DEFAULT_PROMPT_PACK_ID,
					overrides: params.promptComponents,
					seedDirectives: params.seedDirectives,
					seedIndex: params.seedIndex,
					testCommand: params.testCommand,
					checkCommand: params.checkCommand,
					benchCommand: params.benchCommand,
					constraints: params.constraints,
					focusPaths: params.focusPaths,
				});
				return {
					content: [{ type: "text", text: rendered }],
					details: { role, packId: params.promptPack ?? DEFAULT_PROMPT_PACK_ID },
				};
			}

			const repoRoot = await resolveGitRepoRoot(ctx.cwd);
			const repoCfg = loadRepoSwarmConfig(repoRoot).config;

			if (params.action === "inspect_repo") {
				const report = inspectRepoForPlanning(repoRoot);
				return {
					content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
					details: report,
				};
			}

			if (params.action === "validate_evolution") {
				const presetName: TaskPresetName = (params.preset ?? repoCfg?.preset ?? "bugfix") as TaskPresetName;
				const preset = getTaskPreset(presetName);
				const branches = params.branches ?? repoCfg?.evolution?.branches ?? DEFAULT_EVOLUTION_CONFIG.branches;
				const rounds = params.rounds ?? repoCfg?.evolution?.rounds ?? DEFAULT_EVOLUTION_CONFIG.rounds;
				const islands = params.islands ?? repoCfg?.evolution?.islands ?? DEFAULT_EVOLUTION_CONFIG.islands;
				const effectiveIslands = Math.max(1, Math.min(islands, branches));
				const axes: AxisSpec[] =
					params.axes && params.axes.length > 0
						? (params.axes as AxisSpec[])
						: repoCfg?.evolution?.axes ?? selectDefaultAxes(preset, branches * (rounds + 1), effectiveIslands);
				const report = validateEvolutionBudget({ branches, rounds, islands, axes });
				return {
					content: [{ type: "text", text: JSON.stringify({ ...report, preset: presetName, axes }, null, 2) }],
					details: report,
				};
			}

			// `save_plan`
			if (!params.task?.trim()) {
				return {
					content: [{ type: "text", text: "Error: `task` is required for `save_plan`." }],
					details: { error: "missing task" },
				};
			}

			// Strip undefined keys cleanly so defaults & repo config are NEVER overwritten with `undefined`!
			const evolutionInput = stripUndefined({
				branches: params.branches,
				rounds: params.rounds,
				islands: params.islands,
				migrationInterval: params.migrationInterval,
				migrationCount: params.migrationCount,
				ancestorDepthK: params.ancestorDepthK,
				inspirationCountIota: params.inspirationCountIota,
				stallMetaPrompt: params.stallMetaPrompt,
				axes: params.axes as AxisSpec[] | undefined,
			});

			const commandsInput = stripUndefined({
				check: params.checkCommand,
				test: params.testCommand,
				bench: params.benchCommand,
				benchMetricRegex: params.benchMetricRegex,
				benchGoal: params.benchGoal,
			});

			const saved = buildAndSaveSwarmPlan({
				repoRoot,
				id: params.id,
				task: params.task,
				preset: params.preset as TaskPresetName | undefined,
				promptPack: params.promptPack,
				promptComponents: params.promptComponents,
				seedDirectives: params.seedDirectives,
				constraints: params.constraints,
				focusPaths: params.focusPaths,
				commands: commandsInput,
				evolution: evolutionInput,
				notes: params.notes,
				updateRepoConfig: params.updateRepoConfig,
			});

			const summary = [
				`Saved swarm plan \`${saved.plan.id}\` to \`${saved.planPath}\`.`,
				saved.repoConfigPath ? `Updated repo config at \`${saved.repoConfigPath}\`.` : "",
				`Budget check: ${saved.validation.totalEvals} evals / ${saved.validation.totalCells} cells = ${saved.validation.evalsPerCell} evals/cell (${saved.validation.ok ? "OK" : "WARNINGS: " + saved.validation.warnings.join(" | ")})`,
				`Launch with: \`/swarm --plan ${saved.plan.id} --live\` (reuses this planning chat as the shared KV trunk) or \`/swarm --plan ${saved.plan.id} --fresh\`.`,
			]
				.filter(Boolean)
				.join("\n");

			return {
				content: [{ type: "text", text: summary }],
				details: saved,
			};
		},
	});

	// ------------------------------------------------------------------
	// 3. LLM Tool: `fork_swarm`
	// ------------------------------------------------------------------
	pi.registerTool({
		name: "fork_swarm",
		label: "Fork Swarm",
		description:
			"Explore multiple candidate implementations of a coding task in parallel using CodeEvolve shared-trunk Pi session forks, detached git worktrees, MAP-Elites/islands, verification tests, and a judge.",
		promptSnippet:
			"Run a parallel CodeEvolve session-forked coding swarm in detached git worktrees to search for, verify, and select the best implementation of a task.",
		promptGuidelines: [
			"Use `fork_swarm` when the user wants multiple candidate implementations compared, or when launching a saved `/swarm plan` via `planPath`.",
			"Keep `applyWinner: false` unless the user explicitly asked to apply the winning patch automatically.",
		],
		parameters: ForkSwarmParams,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (activeController) {
				throw new Error("A fork swarm is already running in this session. Cancel or wait for it to finish.");
			}

			const controller = new AbortController();
			activeController = controller;
			const forwardAbort = () => controller.abort();
			if (signal?.aborted) controller.abort();
			else signal?.addEventListener("abort", forwardAbort, { once: true });

			try {
				const repoRoot = await resolveGitRepoRoot(ctx.cwd);
				const projectTrusted = ctx.isProjectTrusted();
				const defaults = getFlagDefaults();
				const repoCfgLoaded = loadRepoSwarmConfig(repoRoot);
				if (repoCfgLoaded.error) {
					throw new Error(repoCfgLoaded.error);
				}

				let loadedPlan = null;
				let resolvedPlanPath: string | undefined;
				if (params.planPath) {
					const pl = loadSwarmPlan(repoRoot, params.planPath);
					if (pl.error || !pl.plan) {
						throw new Error(pl.error ?? `Could not load swarm plan "${params.planPath}"`);
					}
					loadedPlan = pl.plan;
					resolvedPlanPath = pl.resolvedPath;
				}

				const testCommand =
					params.testCommand === undefined
						? undefined
						: params.testCommand.trim().toLowerCase() === "none"
							? null
							: params.testCommand.trim();

				// Refuse model-supplied shell commands when project is untrusted!
				if (!projectTrusted && (params.checkCommand || testCommand || params.benchCommand)) {
					throw new Error(
						"Project is not trusted — refusing to execute shell verification commands from `fork_swarm` tool call. Ask the user to approve project trust or run `/swarm --test ...` directly.",
					);
				}

				const explicitKeys = new Set<string>();
				if (params.preset !== undefined) explicitKeys.add("preset");
				if (params.promptPack !== undefined) explicitKeys.add("promptPack");
				if (params.branches !== undefined) explicitKeys.add("branches");
				if (params.rounds !== undefined) explicitKeys.add("rounds");
				if (params.islands !== undefined) explicitKeys.add("islands");
				if (params.testCommand !== undefined) explicitKeys.add("testCommand");
				if (params.checkCommand !== undefined) explicitKeys.add("checkCommand");
				if (params.benchCommand !== undefined) explicitKeys.add("benchCommand");
				if (params.benchMetricRegex !== undefined) explicitKeys.add("benchMetricRegex");
				if (params.benchGoal !== undefined) explicitKeys.add("benchGoal");

				const baseConfig: SwarmConfig = {
					...DEFAULT_SWARM_CONFIG,
					...defaults,
					task: params.task ?? "",
					preset: (params.preset ?? DEFAULT_SWARM_CONFIG.preset) as TaskPresetName,
					promptPack: params.promptPack ?? DEFAULT_SWARM_CONFIG.promptPack,
					constraints: params.constraints ?? [],
					focusPaths: [],
					branches: params.branches ?? defaults.branches ?? DEFAULT_SWARM_CONFIG.branches,
					rounds: params.rounds ?? defaults.rounds ?? DEFAULT_SWARM_CONFIG.rounds,
					evolution: {
						...DEFAULT_SWARM_CONFIG.evolution,
						branches: params.branches ?? defaults.branches ?? DEFAULT_SWARM_CONFIG.branches,
						rounds: params.rounds ?? defaults.rounds ?? DEFAULT_SWARM_CONFIG.rounds,
						islands: params.islands ?? DEFAULT_SWARM_CONFIG.evolution.islands,
					},
					maxWorkerTurns: params.maxWorkerTurns ?? DEFAULT_SWARM_CONFIG.maxWorkerTurns,
					maxScoutTurns: params.maxScoutTurns ?? DEFAULT_SWARM_CONFIG.maxScoutTurns,
					verification: {
						...DEFAULT_SWARM_CONFIG.verification,
						checkCommand: params.checkCommand,
						testCommand,
						benchCommand: params.benchCommand,
						benchMetricRegex: params.benchMetricRegex,
						benchGoal: params.benchGoal,
					},
					testCommand,
					trunkMode: (params.trunkMode ?? DEFAULT_SWARM_CONFIG.trunkMode) as TrunkMode,
					modelOverride: params.model,
					workerModelOverride: params.workerModel,
					judgeModelOverride: params.judgeModel,
					thinkingOverride: params.thinking as ThinkingLevel | undefined,
					autoApply: Boolean(params.applyWinner),
					planPath: resolvedPlanPath,
				};

				const effectiveConfig = resolveEffectiveSwarmConfig({
					repoRoot,
					base: baseConfig,
					repoConfig: repoCfgLoaded.config,
					plan: loadedPlan,
					explicitKeys,
					projectTrusted,
				});

				if (!effectiveConfig.task) {
					throw new Error("`task` is required unless provided via `planPath`.");
				}

				const result = await runForkSwarm({
					cwd: ctx.cwd,
					config: effectiveConfig,
					activeModel: ctx.model,
					activeThinking: ctx.thinkingLevel ?? pi.getThinkingLevel(),
					projectTrusted,
					liveSessionManager: ctx.sessionManager,
					signal: controller.signal,
					onProgress: (ev) => {
						onUpdate?.({
							content: [{ type: "text", text: buildProgressWidgetLines(ev).join("\n") }],
							details: { progressMessage: ev.message } satisfies ForkSwarmToolDetails,
						});
					},
				});

				recordSessionUsage(result);

				let appliedCandidateId: string | undefined;
				let appliedToolCandidate: CandidateElite | undefined;
				let applyError: string | undefined;
				if (!result.aborted && !controller.signal.aborted && effectiveConfig.autoApply && result.winner) {
					if (!result.winnerEligibleForAutoApply) {
						applyError = `Refused applyWinner for ${result.winner.id}: mandatory verification gate did not pass.`;
					} else {
						const ap = await applyCandidatePatch(result.repoRoot, result.winner, result.baselineHeadCommit);
						if (ap.ok) {
							appliedCandidateId = result.winner.id;
							appliedToolCandidate = result.winner;
						} else {
							applyError = ap.error;
						}
					}
				}

				if (effectiveConfig.saveTrace && result.runId) {
					try {
						appendTelemetryEvent(
							result.repoRoot,
							{
								kind: "apply",
								version: 3,
								runId: result.runId,
								timestamp: new Date().toISOString(),
								userAction: result.aborted
									? "aborted"
									: appliedToolCandidate
										? "auto_applied"
										: "skipped",
								appliedCandidateId: appliedToolCandidate?.id ?? null,
								appliedFingerprint: appliedToolCandidate?.fingerprint ?? null,
								appliedChurnLoc: appliedToolCandidate?.churnLoc ?? null,
								appliedFiles: appliedToolCandidate?.filesTouched ?? [],
								userAgreedWithJudge: appliedToolCandidate ? true : null,
							},
							repoCfgLoaded.config?.trace?.telemetryPath ?? DEFAULT_TELEMETRY_REL_PATH,
						);
					} catch {
						// Best-effort telemetry logging
					}
				}

				const markdown = formatSwarmMarkdownReport(result, appliedCandidateId, applyError);
				return {
					content: [{ type: "text", text: markdown }],
					details: {
						result,
						appliedCandidateId,
						applyError,
					} satisfies ForkSwarmToolDetails,
				};
			} finally {
				signal?.removeEventListener("abort", forwardAbort);
				if (activeController === controller) {
					activeController = null;
				}
			}
		},
		renderCall(args, theme) {
			const branches = args.branches ?? DEFAULT_SWARM_CONFIG.branches;
			const rounds = args.rounds ?? DEFAULT_SWARM_CONFIG.rounds;
			const label = args.planPath ? `plan:${args.planPath}` : args.task ?? "";
			const preview = label.length > 72 ? `${label.slice(0, 72)}...` : label;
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
