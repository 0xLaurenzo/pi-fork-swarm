/**
 * Model-agnostic Pi SDK session forker.
 *
 * Uses `@earendil-works/pi-coding-agent` in-process (`createAgentSession` +
 * `SessionManager.inMemory`) so every forked worker:
 *   1. Works with ANY model/provider configured in Pi (Anthropic, OpenAI, Gemini,
 *      Splash / splash-merkle, vLLM, llama.cpp, OpenRouter, etc.).
 *   2. Executes built-in tools strictly inside its own isolated `git worktree`.
 *   3. Locks `<cwd>` and the tool schema bit-for-bit identically across Scout,
 *      all parallel forked workers, and the Judge to maximize KV/prompt cache reuse.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	CURRENT_SESSION_VERSION,
	DefaultResourceLoader,
	type ExtensionFactory,
	type FileEntry,
	getAgentDir,
	ModelRuntime,
	type ReadonlySessionManager,
	type SessionEntry,
	type SessionHeader,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { TokenUsageSummary } from "./types.ts";

/** Canonical tool set kept identical across Scout, Workers, and Judge for 100% prefix stability. */
export const SWARM_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

const MUTATING_TOOLS = new Set(["edit", "write", "bash"]);

export interface TrunkSnapshot {
	repoRoot: string;
	fileEntries: FileEntry[];
	source: "live" | "scout";
	turns: number;
	usage: TokenUsageSummary;
}

export interface ChildRunOptions {
	repoRoot: string;
	worktreeDir: string;
	modelRuntime: ModelRuntime;
	model: Model<any>;
	thinkingLevel?: ThinkingLevel;
	mode: "scout" | "worker" | "judge";
	prompt: string;
	maxTurns: number;
	trunk?: TrunkSnapshot;
	signal?: AbortSignal;
	onProgress?: (info: { turns: number; lastTool?: string }) => void;
}

export interface ChildRunResult {
	finalText: string;
	turns: number;
	usage: TokenUsageSummary;
	fileEntries: FileEntry[];
	aborted: boolean;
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

/** Resolve the target model for the swarm (explicit override or inherited active Pi model). */
export async function resolveSwarmModel(
	modelRuntime: ModelRuntime,
	activeModel: Model<any> | undefined,
	override?: string,
): Promise<Model<any>> {
	if (!override) {
		if (activeModel) return activeModel;
		const available = await modelRuntime.getAvailable();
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

	const available = await modelRuntime.getAvailable();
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
 * Strips any trailing assistant message with pending unresolved tool calls so forked sessions
 * always resume on a valid turn boundary.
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
				id: `swarm-trunk-${Date.now()}`,
				timestamp: new Date().toISOString(),
				cwd: repoRoot,
			};

	const branch: SessionEntry[] = structuredClone(sessionManager.getBranch());
	// If the live session ended mid-tool-call (for example when `fork_swarm` itself was invoked
	// as a tool call inside the parent assistant turn!), trim the unfinished trailing assistant
	// turn so every forked child begins cleanly from the last completed turn.
	while (branch.length > 0) {
		const last = branch[branch.length - 1];
		if (last.type === "message" && last.message.role === "assistant") {
			const hasPendingToolCall = Array.isArray(last.message.content)
				? last.message.content.some((part) => part.type === "toolCall")
				: false;
			if (hasPendingToolCall) {
				branch.pop();
				continue;
			}
		}
		break;
	}

	return [header, ...branch];
}

/** Check whether a live Pi session already has meaningful conversation context to fork directly. */
export function hasSubstantialLiveContext(sessionManager: ReadonlySessionManager, repoRoot: string): boolean {
	const entries = snapshotBranchEntries(sessionManager, repoRoot);
	let messageCount = 0;
	for (const entry of entries) {
		if (entry.type === "message") {
			if (entry.message.role === "user" || entry.message.role === "assistant") {
				messageCount++;
			}
		}
	}
	return messageCount >= 2;
}

/**
 * Build an inline Pi extension that:
 * 1. Locks `<cwd>` in `systemPromptOptions` to `repoRoot` (identical across all worktrees).
 * 2. Enforces read-only tool guardrails on Scout and zero-tool guardrails on Judge while
 *    keeping the declared tool schema bit-identical for KV/prompt cache hits.
 * 3. Tracks edit activity so workers approaching their turn budget get a concise steering nudge.
 */
function createPrefixLockExtension(
	repoRoot: string,
	mode: "scout" | "worker" | "judge",
	maxTurns: number,
	state: { turns: number; hasEdited: boolean; hitTurnLimit: boolean },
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
			if (mode === "scout" && MUTATING_TOOLS.has(event.toolName)) {
				return {
					block: true,
					reason:
						"Scout exploration trunk is read-only. Use read, grep, find, or ls, then summarize your findings.",
				};
			}
			if (mode === "worker" && (event.toolName === "edit" || event.toolName === "write")) {
				state.hasEdited = true;
			}
			return undefined;
		});

		pi.on("turn_end", (_event, _ctx) => {
			state.turns++;
			if (state.turns >= maxTurns) {
				state.hitTurnLimit = true;
			}
		});
	};
}

/**
 * Run one isolated in-process Pi child session (Scout, Worker, or Judge), optionally forked
 * directly from a shared `TrunkSnapshot`.
 */
export async function runForkedPiSession(options: ChildRunOptions): Promise<ChildRunResult> {
	const {
		repoRoot,
		worktreeDir,
		modelRuntime,
		model,
		thinkingLevel,
		mode,
		prompt,
		maxTurns,
		trunk,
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
		};
	}

	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.inMemory({
		compaction: { enabled: false },
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 10_000 },
	});

	const state = { turns: 0, hasEdited: false, hitTurnLimit: false };

	// Load project context files (AGENTS.md) from canonical `repoRoot` and disable external
	// extensions so child workers never recursively load pi-fork-swarm or mutate the prefix.
	const resourceLoader = new DefaultResourceLoader({
		cwd: repoRoot,
		agentDir,
		settingsManager,
		noExtensions: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [createPrefixLockExtension(repoRoot, mode, maxTurns, state)],
	});
	await resourceLoader.reload();

	const sessionManager = trunk
		? SessionManager.inMemory(repoRoot, undefined, structuredClone(trunk.fileEntries))
		: SessionManager.inMemory(repoRoot);

	const { session } = await createAgentSession({
		cwd: worktreeDir,
		agentDir,
		modelRuntime,
		model,
		thinkingLevel,
		tools: [...SWARM_TOOLS],
		resourceLoader,
		sessionManager,
		settingsManager,
	});

	const usage = emptyUsage();
	let aborted = false;
	let errorMsg: string | undefined;
	let steeredForBudget = false;
	let lastTool: string | undefined;

	const onAbort = () => {
		aborted = true;
		void session.abort();
	};
	signal?.addEventListener("abort", onAbort, { once: true });

	const unsubscribe = session.subscribe((event) => {
		if (event.type === "tool_execution_start") {
			lastTool = event.toolName;
			onProgress?.({ turns: usage.turns, lastTool });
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
			if (msg.stopReason === "error" && msg.errorMessage) {
				errorMsg = msg.errorMessage;
			}
			onProgress?.({ turns: usage.turns, lastTool });

			// Gentle budget steering when 2 turns remain so workers commit their edit before hitting maxTurns.
			if (!steeredForBudget && mode === "worker" && !state.hasEdited && usage.turns === maxTurns - 2) {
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

			if (usage.turns >= maxTurns) {
				state.hitTurnLimit = true;
				void session.abort().catch(() => {});
			}
		}
	});

	try {
		await session.prompt(prompt);
	} catch (err) {
		if (!aborted && !state.hitTurnLimit) {
			errorMsg = err instanceof Error ? err.message : String(err);
		}
	} finally {
		unsubscribe();
		signal?.removeEventListener("abort", onAbort);
	}

	const finalText = session.getLastAssistantText() ?? "";
	const fileEntries = snapshotBranchEntries(session.sessionManager, repoRoot);
	session.dispose();

	return {
		finalText,
		turns: usage.turns,
		usage,
		fileEntries,
		aborted,
		error: errorMsg,
	};
}
