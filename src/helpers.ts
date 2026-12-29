/**
 * Pure, Pi-SDK-independent helpers for `@inkling/pi-fork-swarm`.
 *
 * Kept free of `@earendil-works/pi-*` runtime imports so standalone unit tests can
 * verify containment, turn-boundary trimming, Judge parsing, cache-hit math,
 * per-island stall detection, and duration formatting with zero `node_modules`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { CandidateElite, TokenUsageSummary, WorkerOutcome } from "./types.ts";

/**
 * Canonicalize `rawPath` relative to `worktreeDir` (following existing symlinks along
 * ancestor directories) and verify that it stays strictly inside `worktreeDir`.
 */
export function checkPathWithinWorktree(
	rawPath: string,
	worktreeDir: string,
): { ok: boolean; resolved: string } {
	const realWorktree = fs.realpathSync(worktreeDir);
	const cleaned = rawPath.startsWith("@") ? rawPath.slice(1) : rawPath;
	const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(realWorktree, cleaned);

	let probe = abs;
	const suffix: string[] = [];
	while (!fs.existsSync(probe)) {
		const parent = path.dirname(probe);
		if (parent === probe) break;
		suffix.unshift(path.basename(probe));
		probe = parent;
	}

	let canonical = abs;
	try {
		const realBase = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
		canonical = suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
	} catch {
		canonical = abs;
	}

	const ok = canonical === realWorktree || canonical.startsWith(`${realWorktree}${path.sep}`);
	return { ok, resolved: canonical };
}

export interface MinimalBranchEntry {
	type: string;
	message?: {
		role?: string;
		toolCallId?: string;
		content?: unknown;
	};
}

/**
 * Trim a branch entry array back to the last complete, provider-valid conversation turn boundary:
 *   - Strips trailing non-message / metadata entries.
 *   - Strips an assistant turn whose `toolCall` IDs do not all have matching `toolResult` entries
 *     (including partial parallel tool batches).
 */
export function trimToCompleteTurnBoundary<T extends MinimalBranchEntry>(entries: readonly T[]): T[] {
	const branch = [...entries];

	while (branch.length > 0) {
		const last = branch[branch.length - 1];
		if (last.type !== "message" || !last.message) {
			branch.pop();
			continue;
		}

		if (last.message.role === "assistant") {
			const hasPendingToolCall = Array.isArray(last.message.content)
				? last.message.content.some(
						(part) => part && typeof part === "object" && (part as { type?: string }).type === "toolCall",
					)
				: false;
			if (hasPendingToolCall) {
				branch.pop();
				continue;
			}
			break;
		}

		if (last.message.role === "toolResult") {
			const seenResultIds = new Set<string>();
			let idx = branch.length - 1;
			while (idx >= 0) {
				const e = branch[idx];
				if (e.type === "message" && e.message?.role === "toolResult") {
					if (e.message.toolCallId) seenResultIds.add(e.message.toolCallId);
					idx--;
					continue;
				}
				break;
			}
			const preceding = idx >= 0 ? branch[idx] : undefined;
			if (preceding && preceding.type === "message" && preceding.message?.role === "assistant") {
				const requiredCallIds = Array.isArray(preceding.message.content)
					? preceding.message.content
							.filter(
								(part): part is { type: "toolCall"; id: string } =>
									Boolean(part && typeof part === "object" && (part as { type?: string }).type === "toolCall"),
							)
							.map((part) => part.id)
					: [];
				const allResolved =
					requiredCallIds.length > 0 && requiredCallIds.every((id) => seenResultIds.has(id));
				if (!allResolved) {
					branch.length = idx;
					continue;
				}
			} else {
				branch.length = idx + 1;
				continue;
			}
			break;
		}

		break;
	}

	return branch;
}

/**
 * Strictly parse `WINNER: <id>` from Judge output. Returns `null` if no valid explicit
 * winner line is found (never guesses from arbitrary candidate ID mentions in prose).
 */
export function parseJudgeChoice(responseText: string, candidateIds: readonly string[]): string | null {
	const lines = responseText.split("\n");
	for (const line of lines.slice(0, 8)) {
		const m = line.match(/^\s*(?:[*_`>\-\s]*)WINNER\s*:\s*`?([A-Za-z0-9_.-]+(?:\s+[A-Za-z0-9_.-]+)?)`?/i);
		if (m) {
			const picked = m[1].trim();
			const norm = picked.replace(/\s+/g, "_").toLowerCase();
			const exact = candidateIds.find(
				(id) => id.toLowerCase() === picked.toLowerCase() || id.replace(/\s+/g, "_").toLowerCase() === norm,
			);
			if (exact) return exact;
		}
	}
	return null;
}

/** Match Pi's `cache-stats.js` prompt token denominator: `input + cacheRead + cacheWrite`. */
export function computeCacheHitPct(usage: Pick<TokenUsageSummary, "input" | "cacheRead" | "cacheWrite">): number {
	const total = usage.input + usage.cacheRead + usage.cacheWrite;
	if (total <= 0) return 0;
	return Number(((100 * usage.cacheRead) / total).toFixed(1));
}

/**
 * Detect whether a specific island stalled:
 *   - Gen 0: stalled if nothing compiled, all attempts failed/duped, or >= 75% hit identical failure signature.
 *   - Gen >= 1: stalled if best fitness did NOT strictly improve (covers passing-but-flat perf plateaus too!).
 */
export function detectIslandStall(options: {
	generation: number;
	bestBefore: number;
	bestAfter: number;
	islandOutcomes: readonly WorkerOutcome[];
}): { stalled: boolean; dominantFailure?: string } {
	const { generation, bestBefore, bestAfter, islandOutcomes } = options;
	if (islandOutcomes.length === 0) {
		return { stalled: false };
	}

	const elites = islandOutcomes.map((o) => o.elite).filter((e): e is CandidateElite => Boolean(e));

	const failSigs = new Map<string, number>();
	for (const e of elites) {
		if ((e.gate.executed || e.gate.checkExecuted) && !e.gate.passed && e.gate.failureSignature) {
			failSigs.set(e.gate.failureSignature, (failSigs.get(e.gate.failureSignature) ?? 0) + 1);
		}
	}
	let dominantFailure: string | undefined;
	let dominantCount = 0;
	for (const [sig, count] of failSigs.entries()) {
		if (count > dominantCount) {
			dominantFailure = sig;
			dominantCount = count;
		}
	}

	if (elites.length === 0) {
		return { stalled: true, dominantFailure };
	}

	if (generation === 0) {
		const anyPassed = elites.some((e) => e.gate.executed && e.gate.passed);
		if (anyPassed) return { stalled: false };
		const noneCompiled = elites.every((e) => !e.gate.compiled);
		const sameFailure = elites.length >= 2 && dominantCount >= Math.ceil(elites.length * 0.75);
		return { stalled: noneCompiled || sameFailure, dominantFailure };
	}

	return { stalled: bestAfter <= bestBefore, dominantFailure };
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
	const totalSec = Math.round(ms / 1000);
	const mins = Math.floor(totalSec / 60);
	const rem = String(totalSec % 60).padStart(2, "0");
	return `${mins}m${rem}s`;
}

const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * Cap thinking effort for fast auxiliary non-coding LLM calls (semantic classifier,
 * hypothesis brainstormer, final 1-turn judge) while keeping full `thinkingLevel`
 * on Scout, all coding Workers, and the 5-turn Agentic Rubric Verifier.
 */
export function capAuxThinking<T extends string>(level: T | undefined, cap: "low" | "medium"): T | undefined {
	if (!level) return level;
	const curIdx = THINKING_ORDER.indexOf(level as (typeof THINKING_ORDER)[number]);
	const capIdx = THINKING_ORDER.indexOf(cap);
	if (curIdx < 0 || capIdx < 0) return level;
	return (curIdx > capIdx ? cap : level) as T;
}
