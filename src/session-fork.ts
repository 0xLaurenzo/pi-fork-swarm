/**
 * Model-agnostic Pi SDK session forker.
 *
 * Uses `@earendil-works/pi-coding-agent` in-process (`createAgentSession` +
 * `SessionManager.inMemory`) so every forked child:
 *   1. Works with models/providers configured in Pi's `auth.json` / `models.json`.
 *   2. Enforces worktree path containment on `edit` / `write` (blocking absolute
 *      or symlink escapes back into the user's real checkout).
 *   3. Assigns a unique child `sessionId` per fork so disposing one worker never
 *      closes another concurrent worker's or the live parent's transport resources.
 *   4. Locks `<cwd>` and the 7-tool schema across Scout, Workers, Meta-Prompter,
 *      and Judge for best-effort KV/prompt cache reuse.
 *   5. Captures ONLY fresh assistant output generated during this invocation (never
 *      falling back to stale trunk text on provider failure) and enforces turn
 *      budgets cleanly at `turn_end` after permitted tool calls complete.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	CURRENT_SESSION_VERSION,
	DefaultResourceLoader,
	type ExtensionFactory,
	type FileEntry,
	getAgentDir,
	ModelRuntime,
	type ReadonlySessionManager,
	type SessionHeader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { checkPathWithinWorktree, trimToCompleteTurnBoundary } from "./helpers.ts";
import type { TokenUsageSummary } from "./types.ts";

export { checkPathWithinWorktree, trimToCompleteTurnBoundary };

/** Canonical tool set kept identical across Scout, Workers, Meta-Prompter, and Judge. */
export const SWARM_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

const MUTATING_TOOLS = new Set(["edit", "write", "bash"]);
const WRITE_PATH_TOOLS = new Set(["edit", "write"]);
const ALL_PATH_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);
const HERMETIC_GLOBAL_SYMBOL = Symbol.for("pi-fork-swarm.hermeticConfig");

interface HermeticBenchConfig {
	enabled: boolean;
	sandboxProfilePath?: string | null;
}

function getHermeticBenchConfig(): HermeticBenchConfig | null {
	const cfg = (globalThis as Record<PropertyKey, unknown>)[HERMETIC_GLOBAL_SYMBOL] as
		| HermeticBenchConfig
		| undefined;
	return cfg?.enabled ? cfg : null;
}

const HERMETIC_STRIP_ENV_KEYS = [
	"BENCH_TARGETS_DIR",
	"PI_SDK_DIST_INDEX",
	"OLDPWD",
	"PWD",
	"INIT_CWD",
	"GH_TOKEN",
	"GITHUB_TOKEN",
	"GH_ENTERPRISE_TOKEN",
	"GIT_ASKPASS",
	"SSH_AUTH_SOCK",
];

const HERMETIC_DISALLOWED_BASH_RE =
	/\b(curl|wget|gh)\b|https?:\/\/|github\.com|\bgit\s+(fetch|pull|clone|ls-remote)\b|suite\.json|benchmarks\/repos/i;

export interface TrunkSnapshot {
	repoRoot: string;
	fileEntries: FileEntry[];
	source: "live" | "scout";
	turns: number;
	usage: TokenUsageSummary;
}

export interface ChildSteerHandle {
	/** Politely steer an in-flight worker to wrap up and clamp remaining turns (never hard-kills). */
	steer: (message: string, maxRemainingTurns?: number) => void;
}

export interface ChildRunOptions {
	repoRoot: string;
	worktreeDir: string;
	modelRuntime: ModelRuntime;
	model: Model<any>;
	thinkingLevel?: ThinkingLevel;
	projectTrusted?: boolean;
	mode: "scout" | "worker" | "judge" | "meta_prompt";
	prompt: string;
	maxTurns: number;
	trunk?: TrunkSnapshot;
	/** When true, snapshot and return the child's post-run `fileEntries` (used by Variant B worker self-placement). */
	captureBranchEntries?: boolean;
	/** Optional per-worker environment overrides injected into `bash` tool executions (e.g. per-slot `CARGO_TARGET_DIR`). */
	envOverrides?: Record<string, string>;
	signal?: AbortSignal;
	/** Optional hook exposing a soft-steer handle for pacing runaway stragglers without hard-killing. */
	onSteerHandle?: (handle: ChildSteerHandle) => void;
	onProgress?: (info: { turns: number; lastTool?: string }) => void;
}

export interface ChildRunResult {
	/** Fresh assistant text emitted during THIS child run (empty if the call errored or produced no text). */
	finalText: string;
	turns: number;
	usage: TokenUsageSummary;
	/** Populated ONLY for `scout` mode (empty array for workers/judge/meta_prompt to avoid redundant clones). */
	fileEntries: FileEntry[];
	aborted: boolean;
	hitTurnLimit: boolean;
	steeredForBudget?: boolean;
	toolCounts?: Record<string, number>;
	bashMs?: number;
	fileToolMs?: number;
	preEditTurns?: number;
	error?: string;
}

export function emptyUsage(): TokenUsageSummary {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

export function addUsage(acc: TokenUsageSummary, delta: TokenUsageSummary): TokenUsageSummary {
	return {
		input: acc.input + delta.input,
		output: acc.output + delta.output,
		cacheRead: acc.cacheRead + delta.cacheRead,
		cacheWrite: acc.cacheWrite + delta.cacheWrite,
		cost: acc.cost + delta.cost,
		turns: acc.turns + delta.turns,
	};
}

/** Create a Pi `ModelRuntime` using valid `CreateModelRuntimeOptions` derived from `agentDir`. */
export async function createSwarmModelRuntime(
	agentDir: string = getAgentDir(),
	signal?: AbortSignal,
): Promise<ModelRuntime> {
	return ModelRuntime.create({
		authPath: path.join(agentDir, "auth.json"),
		modelsPath: path.join(agentDir, "models.json"),
		signal,
	});
}

/** Resolve and preflight-verify the target model for the swarm before allocating worktrees. */
export async function resolveSwarmModel(
	modelRuntime: ModelRuntime,
	activeModel: Model<any> | undefined,
	override?: string,
): Promise<Model<any>> {
	const available = await modelRuntime.getAvailable();

	if (!override) {
		if (activeModel) {
			const known =
				modelRuntime.getModel(activeModel.provider, activeModel.id) ??
				available.find((m) => m.provider === activeModel.provider && m.id === activeModel.id);
			if (!known) {
				throw new Error(
					`Active model "${activeModel.provider}/${activeModel.id}" is not registered in Pi's auth/models runtime (extension-only providers cannot be used by isolated swarm workers). Select a configured model or pass --model.`,
				);
			}
			return known;
		}
		if (available.length > 0) return available[0];
		throw new Error("No active or available Pi model found. Select a model with /model or pass --model.");
	}

	const trimmed = override.trim();
	const slashIdx = trimmed.indexOf("/");
	if (slashIdx > 0) {
		const provider = trimmed.slice(0, slashIdx);
		const modelId = trimmed.slice(slashIdx + 1);
		const exact = modelRuntime.getModel(provider, modelId);
		if (exact) return exact;
	}

	const lower = trimmed.toLowerCase();
	const match =
		available.find((m) => `${m.provider}/${m.id}`.toLowerCase() === lower) ??
		available.find((m) => m.id.toLowerCase() === lower) ??
		available.find((m) => `${m.provider}/${m.id}`.toLowerCase().includes(lower));

	if (match) return match;
	throw new Error(
		`Could not resolve --model "${override}". Check available models with \`pi --list-models\`.`,
	);
}

/**
 * Snapshot a clean, forkable array of `FileEntry` values from a live or Scout `SessionManager`.
 */
export function snapshotBranchEntries(
	sessionManager: ReadonlySessionManager,
	repoRoot: string,
): FileEntry[] {
	const existingHeader = sessionManager.getHeader();
	const header: SessionHeader = existingHeader
		? { ...structuredClone(existingHeader), cwd: repoRoot }
		: {
				type: "session",
				version: CURRENT_SESSION_VERSION,
				id: `swarm-trunk-${randomUUID()}`,
				timestamp: new Date().toISOString(),
				cwd: repoRoot,
			};

	const rawBranch = sessionManager.getBranch();
	const trimmed = trimToCompleteTurnBoundary(rawBranch);
	return [header, ...structuredClone(trimmed)];
}

/** Check whether a live Pi session already has meaningful conversation context WITHOUT cloning entries. */
export function hasSubstantialLiveContext(sessionManager: ReadonlySessionManager): boolean {
	const branch = sessionManager.getBranch();
	let messageCount = 0;
	for (const entry of branch) {
		if (entry.type === "message") {
			if (entry.message.role === "user" || entry.message.role === "assistant") {
				messageCount++;
				if (messageCount >= 2) return true;
			}
		}
	}
	return false;
}

/** Extract plain text blocks from an `AssistantMessage`. */
function extractAssistantText(msg: AssistantMessage): string {
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/**
 * Build an inline Pi extension that:
 * 1. Locks `<cwd>` in `systemPromptOptions` to `repoRoot` (uniform prompt prefix across sibling worktrees).
 * 2. Enforces worktree containment on `edit` and `write` so workers CANNOT modify files outside `worktreeDir`
 *    (even if an absolute `repoRoot/...` path appeared in a live planning conversation).
 * 3. Blocks mutating tools on Scout and all tools on Judge / Meta-Prompter while keeping the 7-tool schema identical.
 */
function createPrefixLockExtension(
	repoRoot: string,
	worktreeDir: string,
	mode: "scout" | "worker" | "judge" | "meta_prompt",
): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			event.systemPromptOptions.cwd = repoRoot;
		});

		pi.on("tool_call", (event) => {
			if (mode === "judge") {
				return {
					block: true,
					reason: "Judge phase is read-only text comparison. Do not call tools; output your verdict directly.",
				};
			}
			if (mode === "meta_prompt") {
				return {
					block: true,
					reason: "Meta-prompting is a text-only strategy rewrite. Do not call tools; output STRATEGY: directly.",
				};
			}
			if (mode === "scout" && MUTATING_TOOLS.has(event.toolName)) {
				return {
					block: true,
					reason:
						"Scout exploration trunk is read-only. Use read, grep, find, or ls, then summarize your findings.",
				};
			}
			// P0 Containment: block any `edit` or `write` targeting outside the isolated worktree
			// (including absolute paths into the user's real checkout or symlink escapes).
			const hermetic = getHermeticBenchConfig();
			const pathTools = hermetic ? ALL_PATH_TOOLS : WRITE_PATH_TOOLS;
			if ((mode === "worker" || (hermetic && mode === "scout")) && pathTools.has(event.toolName)) {
				const rawPath = (event.input as { path?: unknown } | undefined)?.path;
				if (typeof rawPath === "string" && rawPath.trim().length > 0) {
					const check = checkPathWithinWorktree(rawPath, worktreeDir);
					if (!check.ok) {
						return {
							block: true,
							reason: `Blocked ${event.toolName} targeting path outside isolated worktree ("${rawPath}"). Use paths relative to the repository root so access stays inside your isolated worktree.`,
						};
					}
				}
			}
			// Defense-in-depth in hermetic benchmark mode: block explicit network / host-leak shell commands.
			if (hermetic && mode === "worker" && event.toolName === "bash") {
				const cmd = (event.input as { command?: unknown } | undefined)?.command;
				if (typeof cmd === "string" && HERMETIC_DISALLOWED_BASH_RE.test(cmd)) {
					return {
						block: true,
						reason: "Blocked bash command attempting network access or external benchmark lookup in offline isolated mode.",
					};
				}
			}
			return undefined;
		});
	};
}

/**
 * Run one isolated in-process Pi child session (Scout, Worker, Meta-Prompter, or Judge),
 * optionally forked from a shared `TrunkSnapshot` with a UNIQUE child `sessionId`.
 */
export async function runForkedPiSession(options: ChildRunOptions): Promise<ChildRunResult> {
	const {
		repoRoot,
		worktreeDir,
		modelRuntime,
		model,
		thinkingLevel,
		projectTrusted = false,
		mode,
		prompt,
		maxTurns,
		trunk,
		captureBranchEntries = false,
		envOverrides,
		signal,
		onProgress,
	} = options;

	if (signal?.aborted) {
		return {
			finalText: "",
			turns: 0,
			usage: emptyUsage(),
			fileEntries: [],
			aborted: true,
			hitTurnLimit: false,
		};
	}

	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.inMemory(
		{
			compaction: { enabled: false },
			retry: { enabled: true, maxRetries: 4, baseDelayMs: 1000, maxDelayMs: 15_000 },
		},
		{ projectTrusted },
	);

	const resourceLoader = new DefaultResourceLoader({
		cwd: repoRoot,
		agentDir,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [createPrefixLockExtension(repoRoot, worktreeDir, mode)],
	});
	await resourceLoader.reload();

	// Always mint a UNIQUE child `header.id` so disposing one forked worker NEVER runs
	// `cleanupSessionResources(sessionId)` against another concurrent worker or the live parent!
	let sessionManager: SessionManager;
	if (trunk && trunk.fileEntries.length > 0) {
		const cloned = structuredClone(trunk.fileEntries);
		if (cloned[0] && cloned[0].type === "session") {
			cloned[0].id = `swarm-${mode}-${randomUUID()}`;
			cloned[0].cwd = repoRoot;
		}
		sessionManager = SessionManager.inMemory(repoRoot, undefined, cloned);
	} else {
		sessionManager = SessionManager.inMemory(repoRoot);
	}

	const hermetic = getHermeticBenchConfig();
	const needsCustomBash = Boolean(hermetic) || Boolean(envOverrides && Object.keys(envOverrides).length > 0);
	const customTools = needsCustomBash
		? [
				createBashToolDefinition(worktreeDir, {
					spawnHook: (ctx) => {
						let env: Record<string, string | undefined> = { ...ctx.env };
						if (hermetic) {
							for (const k of HERMETIC_STRIP_ENV_KEYS) delete env[k];
							for (const k of Object.keys(env)) {
								if (k.startsWith("ANTIGRAVITY_")) delete env[k];
							}
							env = {
								...env,
								CARGO_NET_OFFLINE: "true",
								GIT_TERMINAL_PROMPT: "0",
								GIT_CONFIG_GLOBAL: "/dev/null",
								GIT_CONFIG_NOSYSTEM: "1",
								HTTP_PROXY: "http://127.0.0.1:1",
								HTTPS_PROXY: "http://127.0.0.1:1",
								ALL_PROXY: "http://127.0.0.1:1",
								http_proxy: "http://127.0.0.1:1",
								https_proxy: "http://127.0.0.1:1",
								all_proxy: "http://127.0.0.1:1",
								NO_PROXY: "",
								GH_HOST: "offline.invalid",
							};
						}
						if (envOverrides) {
							env = { ...env, ...envOverrides };
						}
						let command = ctx.command;
						if (
							hermetic?.sandboxProfilePath &&
							process.platform === "darwin" &&
							fs.existsSync("/usr/bin/sandbox-exec")
						) {
							const quotedProfile = `'${hermetic.sandboxProfilePath.replace(/'/g, `'\\''`)}'`;
							env.__PI_SANDBOX_CMD = command;
							command = `/usr/bin/sandbox-exec -f ${quotedProfile} /bin/bash -c 'cmd="$__PI_SANDBOX_CMD"; unset __PI_SANDBOX_CMD; exec /bin/bash -c "$cmd"'`;
						}
						return { ...ctx, command, env };
					},
				}),
			]
		: undefined;

	const { session } = await createAgentSession({
		cwd: worktreeDir,
		agentDir,
		modelRuntime,
		model,
		thinkingLevel,
		tools: [...SWARM_TOOLS],
		...(customTools ? { customTools } : {}),
		resourceLoader,
		sessionManager,
		settingsManager,
	});

	const usage = emptyUsage();
	let aborted = false;
	let hitTurnLimit = false;
	let effectiveMaxTurns = maxTurns;
	let hasEdited = false;
	let preEditTurns = 0;
	let steeredForBudget = false;
	let steeredExternal = false;
	let sessionDisposed = false;
	let errorMsg: string | undefined;
	let lastTool: string | undefined;
	const toolCounts: Record<string, number> = {};
	const toolStartTimes = new Map<string, number>();
	let bashMs = 0;
	let fileToolMs = 0;
	// Capture ONLY fresh assistant text produced during THIS invocation (never stale Scout text!).
	let freshAssistantText = "";

	options.onSteerHandle?.({
		steer: (message: string, maxRemainingTurns = 2) => {
			if (steeredExternal || sessionDisposed || aborted || hitTurnLimit) return;
			steeredExternal = true;
			steeredForBudget = true;
			effectiveMaxTurns = Math.min(effectiveMaxTurns, Math.max(usage.turns + 1, usage.turns + maxRemainingTurns));
			void session.steer(message).catch(() => {});
		},
	});

	const onAbort = () => {
		aborted = true;
		void session.abort();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			lastTool = event.toolName;
			toolCounts[event.toolName] = (toolCounts[event.toolName] ?? 0) + 1;
			const callKey = (event as { toolCallId?: string }).toolCallId ?? `${event.toolName}:${toolCounts[event.toolName]}`;
			toolStartTimes.set(callKey, Date.now());
			onProgress?.({ turns: usage.turns, lastTool });
		} else if (event.type === "tool_execution_end") {
			const callKey = (event as { toolCallId?: string }).toolCallId ?? `${event.toolName}:${toolCounts[event.toolName] ?? 1}`;
			const startedAt = toolStartTimes.get(callKey);
			if (startedAt !== undefined) {
				const dt = Math.max(0, Date.now() - startedAt);
				toolStartTimes.delete(callKey);
				if (event.toolName === "bash") bashMs += dt;
				else fileToolMs += dt;
			}
			if (
				mode === "worker" &&
				!event.isError &&
				(event.toolName === "edit" || event.toolName === "write")
			) {
				if (!hasEdited) {
					hasEdited = true;
					preEditTurns = usage.turns;
				}
			}
		} else if (event.type === "message_end" && event.message.role === "assistant") {
			const msg = event.message as AssistantMessage;
			usage.turns++;
			if (msg.usage) {
				usage.input += msg.usage.input ?? 0;
				usage.output += msg.usage.output ?? 0;
				usage.cacheRead += msg.usage.cacheRead ?? 0;
				usage.cacheWrite += msg.usage.cacheWrite ?? 0;
				usage.cost += msg.usage.cost?.total ?? 0;
			}
			if (msg.stopReason === "error") {
				errorMsg = msg.errorMessage || "Provider returned error stopReason";
			} else if (msg.stopReason === "aborted") {
				if (!hitTurnLimit) aborted = true;
			} else {
				const txt = extractAssistantText(msg);
				if (txt) freshAssistantText = txt;
			}
			onProgress?.({ turns: usage.turns, lastTool });

			// Budget steering: nudge when 2 turns remain so the worker commits its edit before turn limit.
			if (!steeredForBudget && mode === "worker" && !hasEdited && usage.turns === maxTurns - 2) {
				steeredForBudget = true;
				void session
					.steer(
						"[Budget notice: 2 turns left and no file edited yet. Stop exploring and apply your fix with `edit` now, then verify with `bash`.]",
					)
					.catch(() => {});
			} else if (!steeredForBudget && mode === "scout" && usage.turns === maxTurns - 1) {
				steeredForBudget = true;
				void session
					.steer(
						"[Budget notice: final exploration turn. Stop calling tools and output your concise structured summary now.]",
					)
					.catch(() => {});
			}
		} else if (event.type === "turn_end") {
			// Enforce effectiveMaxTurns AFTER the turn's tool calls have finished executing (never before!).
			// For single-turn tool-blocked modes (`judge` / `meta_prompt`), only stop if tools were attempted.
			const hadToolResults = Array.isArray(event.toolResults) && event.toolResults.length > 0;
			if (usage.turns >= effectiveMaxTurns && hadToolResults) {
				hitTurnLimit = true;
				void session.abort().catch(() => {});
			}
		}
	});

	try {
		await session.prompt(prompt);
	} catch (err) {
		if (!aborted && !hitTurnLimit) {
			errorMsg = err instanceof Error ? err.message : String(err);
		}
	} finally {
		sessionDisposed = true;
		unsubscribe();
		signal?.removeEventListener("abort", onAbort);
	}

	const fileEntries =
		mode === "scout" || captureBranchEntries ? snapshotBranchEntries(session.sessionManager, repoRoot) : [];
	session.dispose();

	return {
		finalText: errorMsg ? "" : freshAssistantText,
		turns: usage.turns,
		usage,
		fileEntries,
		aborted: aborted || Boolean(signal?.aborted),
		hitTurnLimit,
		steeredForBudget,
		toolCounts,
		bashMs,
		fileToolMs,
		preEditTurns: hasEdited ? preEditTurns : usage.turns,
		error: errorMsg,
	};
}
