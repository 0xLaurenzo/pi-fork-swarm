/**
 * Formatting and Pi TUI helpers for `@inkling/pi-fork-swarm`.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { renderDiff } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { formatNiche } from "./archive.ts";
import type { CandidateElite, SwarmProgressEvent, SwarmResult, TokenUsageSummary } from "./types.ts";

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const mins = Math.floor(sec / 60);
	const rem = (sec % 60).toFixed(0).padStart(2, "0");
	return `${mins}m${rem}s`;
}

export function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
	return `${(count / 1_000_000).toFixed(2)}M`;
}

export function formatUsageLine(usage: TokenUsageSummary, cacheHitPct: number): string {
	const parts: string[] = [];
	if (usage.turns > 0) parts.push(`${usage.turns} turns`);
	if (usage.input > 0) parts.push(`in:${formatTokens(usage.input)}`);
	if (usage.cacheRead > 0) parts.push(`cached:${formatTokens(usage.cacheRead)} (${cacheHitPct}%)`);
	if (usage.output > 0) parts.push(`out:${formatTokens(usage.output)}`);
	if (usage.cost > 0) parts.push(`$${usage.cost.toFixed(4)}`);
	return parts.join(" · ");
}

/** Build compact widget lines displayed above the Pi editor while a swarm is running. */
export function buildProgressWidgetLines(event: SwarmProgressEvent): string[] {
	const lines = [`[fork-swarm] ${event.message}`];
	if (event.activeWorkers && event.activeWorkers.length > 0) {
		for (const w of event.activeWorkers) {
			const icon =
				w.status === "done"
					? "✓"
					: w.status === "failed"
						? "✗"
						: w.status === "running"
							? "●"
							: "○";
			const detail = w.lastTool ? ` (${w.lastTool})` : "";
			lines.push(`  ${icon} ${w.id} [${w.label}] — turn ${w.turns}${detail}`);
		}
	}
	return lines;
}

/** Build a concise Markdown summary suitable for LLM tool output or session custom messages. */
export function formatSwarmMarkdownReport(result: SwarmResult, appliedCandidateId?: string): string {
	const lines: string[] = [];
	lines.push(`## Fork Swarm Result (${result.modelId})`);
	lines.push(
		`- **Trunk:** \`${result.trunkSource}\`${result.trunkTurns > 0 ? ` (${result.trunkTurns} turns)` : ""} · **Workers:** ${result.workersTotal} across ${result.generationsRun} gen(s) · **Unique diffs:** ${result.uniqueCandidates} (${result.duplicatesSkipped} dupes skipped)`,
	);
	lines.push(
		`- **Verification:** ${result.testCommand ? `\`${result.testCommand}\` (${result.passingCount} passing)` : "judge-only (no test command)"} · **Wall:** ${formatDuration(result.wallMs)} · **Usage:** ${formatUsageLine(result.totalUsage, result.cacheHitPct)}`,
	);

	if (result.winner) {
		const w = result.winner;
		const statusTag = w.gate.executed ? (w.gate.passed ? "PASS" : "FAIL") : "EDITED";
		lines.push(
			`- **Winner:** \`${w.id}\` (${statusTag}, op=\`${w.operator}\`, niche=\`${formatNiche(w.niche)}\`, ${w.churnLoc} LOC, files: ${w.filesTouched.join(", ")}) via \`${result.selectionMethod}\``,
		);
		if (appliedCandidateId) {
			lines.push(`- **Applied to working tree:** \`${appliedCandidateId}\``);
		}
	} else {
		lines.push("- **Winner:** none (no worker produced a usable diff)");
	}

	if (result.judgeReasoning) {
		lines.push("", "### Judge Comparison", result.judgeReasoning);
	}

	if (result.winner) {
		lines.push("", `### Winning Diff (\`${result.winner.id}\`)`, "```diff", result.winner.diff.slice(0, 12_000), "```");
	}

	if (result.alternatives.length > 0) {
		lines.push("", "### Other Ranked Candidates");
		for (const alt of result.alternatives.slice(0, 4)) {
			const tag = alt.gate.executed ? (alt.gate.passed ? "PASS" : "FAIL") : "EDITED";
			lines.push(
				`- \`${alt.id}\` [${tag}] op=\`${alt.operator}\` niche=\`${formatNiche(alt.niche)}\` churn=${alt.churnLoc} LOC files=${alt.filesTouched.join(", ")}`,
			);
		}
	}

	return lines.join("\n");
}

/** Format a candidate label for interactive `ctx.ui.select(...)` review. */
export function formatCandidateChoice(c: CandidateElite, isWinner: boolean): string {
	const star = isWinner ? "★ " : "  ";
	const status = c.gate.executed ? (c.gate.passed ? "PASS" : "FAIL") : "EDITED";
	return `${star}${c.id} [${status}] ${c.churnLoc} LOC (${c.filesTouched.length} file${c.filesTouched.length === 1 ? "" : "s"}, ${c.operator}, ${formatNiche(c.niche)})`;
}

/** Render a rich Pi TUI component for `fork_swarm` tool results. */
export function renderSwarmToolResult(
	result: SwarmResult,
	expanded: boolean,
	theme: Theme,
	appliedCandidateId?: string,
): Container {
	const container = new Container();
	const headerIcon = result.winner ? theme.fg("success", "✓") : theme.fg("error", "✗");
	const headerText =
		`${headerIcon} ` +
		theme.fg("toolTitle", theme.bold("fork_swarm ")) +
		theme.fg("muted", `${result.modelId} · ${formatDuration(result.wallMs)} · cache ${result.cacheHitPct}%`);
	container.addChild(new Text(headerText, 0, 0));

	const summaryLine = result.winner
		? theme.fg("accent", `winner: ${result.winner.id}`) +
			theme.fg(
				"dim",
				` (${result.winner.churnLoc} LOC, ${result.winner.filesTouched.join(", ")}, ${result.passingCount}/${result.uniqueCandidates} passing${appliedCandidateId ? ", applied" : ""})`,
			)
		: theme.fg("warning", "No candidate diffs produced");
	container.addChild(new Text(summaryLine, 0, 0));

	if (expanded && result.winner) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(renderDiff(result.winner.diff.slice(0, 8000)), 0, 0));
	}

	return container;
}
