/**
 * Formatting and Pi TUI helpers for `@inkling/pi-fork-swarm`.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { renderDiff } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { formatNiche } from "./archive.ts";
import { formatDuration } from "./helpers.ts";
import type { CandidateElite, SwarmProgressEvent, SwarmResult, TokenUsageSummary } from "./types.ts";

export { formatDuration };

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
	if (usage.cacheWrite > 0) parts.push(`cacheW:${formatTokens(usage.cacheWrite)}`);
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
			lines.push(`  ${icon} ${w.id} [i${w.islandId} ${w.operator}: ${w.label}] — turn ${w.turns}${detail}`);
		}
	}
	return lines;
}

function statusTagFor(c: CandidateElite): string {
	if (c.gate.aborted) return "ABORTED";
	if (!c.gate.executed) {
		if (c.gate.checkExecuted) {
			if (!c.gate.compiled) return "COMPILE FAIL";
			return c.gate.benchExecuted && c.gate.benchMetric !== null
				? `COMPILED bench=${c.gate.benchMetric}`
				: "COMPILED";
		}
		return c.gate.benchExecuted && c.gate.benchMetric !== null
			? `BENCH=${c.gate.benchMetric}`
			: "EDITED";
	}
	if (c.gate.passed) {
		return c.gate.benchExecuted && c.gate.benchMetric !== null
			? `PASS bench=${c.gate.benchMetric}`
			: "PASS";
	}
	return c.gate.compiled ? "FAIL" : "COMPILE FAIL";
}

function formatVerificationLabel(result: SwarmResult): string {
	const parts: string[] = [];
	if (result.checkCommand) parts.push(`check=\`${result.checkCommand}\``);
	if (result.testCommand) parts.push(`test=\`${result.testCommand}\` (${result.passingCount} passing)`);
	if (result.benchCommand) parts.push(`bench=\`${result.benchCommand}\``);
	if (parts.length === 0) return "judge-only (no automated verification)";
	return parts.join(" · ");
}

/** Build a concise Markdown summary suitable for LLM tool output or session custom messages. */
export function formatSwarmMarkdownReport(
	result: SwarmResult,
	appliedCandidateId?: string,
	applyError?: string,
): string {
	const lines: string[] = [];
	lines.push(`## Fork Swarm Result (${result.modelId})${result.aborted ? " [CANCELLED]" : ""}`);
	lines.push(
		`- **Setup:** preset=\`${result.preset}\` · pack=\`${result.promptPack}\` · islands=${result.islandsUsed} · axes=${result.axesUsed.map((a) => `\`${a.id}\``).join(" × ")}`,
	);
	lines.push(
		`- **Trunk:** \`${result.trunkSource}\`${result.trunkTurns > 0 ? ` (${result.trunkTurns} turns)` : ""} · **Workers:** ${result.workersTotal} across ${result.generationsRun} gen(s) · **Unique diffs:** ${result.uniqueCandidates} (${result.duplicatesSkipped} dupes skipped)`,
	);
	lines.push(
		`- **Verification:** ${formatVerificationLabel(result)} · **Wall:** ${formatDuration(result.wallMs)} · **Usage:** ${formatUsageLine(result.totalUsage, result.cacheHitPct)}`,
	);

	if (result.aborted) {
		lines.push("- **Status:** Cancelled before completion — no winner selected or auto-applied.");
	} else if (result.winner) {
		const w = result.winner;
		lines.push(
			`- **Winner:** \`${w.id}\` (${statusTagFor(w)}, fit=${w.fitness}, op=\`${w.operator}\`, niche=\`${formatNiche(w.niche)}\`, ${w.churnLoc} LOC, files: ${w.filesTouched.join(", ")}) via \`${result.selectionMethod}\`${result.winnerEligibleForAutoApply ? "" : " *(not eligible for auto-apply: mandatory gate failed)*"}`,
		);
		if (appliedCandidateId) {
			lines.push(`- **Applied to working tree:** \`${appliedCandidateId}\``);
		}
		if (applyError) {
			lines.push(`- **Apply error:** ${applyError}`);
		}
	} else {
		lines.push("- **Winner:** none (no worker produced a usable diff)");
	}

	if (result.judgeError) {
		lines.push(`- **Judge note:** ${result.judgeError}`);
	}
	if (result.tracePath) {
		lines.push(`- **Run trace:** \`${result.tracePath}\``);
	}
	if (result.traceError) {
		lines.push(`- **Trace warning:** failed to write trace (${result.traceError})`);
	}

	if (result.generationSummaries.length > 0) {
		lines.push("", "### Generation Progression");
		for (const g of result.generationSummaries) {
			const ops = Object.entries(g.operatorsUsed)
				.map(([op, n]) => `${op}:${n}`)
				.join(", ");
			const mig = g.migrationsExecuted > 0 ? ` · migrated=${g.migrationsExecuted}` : "";
			const stall = g.stalled ? " · stalled" : "";
			lines.push(
				`- **Gen ${g.generation}:** best=${g.bestFitnessAfter} (${g.passingCount}/${g.uniqueCandidates} passing) · ops=[${ops}]${mig}${stall}`,
			);
		}
	}

	if (result.judgeReasoning) {
		lines.push("", "### Judge Comparison", result.judgeReasoning);
	}

	if (result.winner) {
		const maxPreview = 12_000;
		const truncated = result.winner.diff.length > maxPreview;
		lines.push(
			"",
			`### Winning Diff (\`${result.winner.id}\`${truncated ? ` — truncated to ${maxPreview} of ${result.winner.diff.length} chars` : ""})`,
			"```diff",
			result.winner.diff.slice(0, maxPreview),
			"```",
		);
	}

	if (result.alternatives.length > 0) {
		lines.push("", "### Other Ranked Candidates");
		for (const alt of result.alternatives.slice(0, 4)) {
			lines.push(
				`- \`${alt.id}\` [${statusTagFor(alt)}] fit=${alt.fitness} op=\`${alt.operator}\` niche=\`${formatNiche(alt.niche)}\` churn=${alt.churnLoc} LOC files=${alt.filesTouched.join(", ")}`,
			);
		}
	}

	return lines.join("\n");
}

/** Format a candidate label for interactive `ctx.ui.select(...)` review. */
export function formatCandidateChoice(c: CandidateElite, isWinner: boolean): string {
	const star = isWinner ? "★ " : "  ";
	return `${star}${c.id} [${statusTagFor(c)}] fit=${c.fitness} ${c.churnLoc} LOC (${c.filesTouched.length} file${c.filesTouched.length === 1 ? "" : "s"}, ${c.operator}, ${formatNiche(c.niche)})`;
}

/** Render a rich Pi TUI component for `fork_swarm` tool results. */
export function renderSwarmToolResult(
	result: SwarmResult,
	expanded: boolean,
	theme: Theme,
	appliedCandidateId?: string,
): Container {
	const container = new Container();
	const verifiedWin = Boolean(result.winner && !result.aborted && result.winnerEligibleForAutoApply);
	const headerIcon = result.aborted
		? theme.fg("warning", "■")
		: verifiedWin
			? theme.fg("success", "✓")
			: result.winner
				? theme.fg("warning", "!")
				: theme.fg("error", "✗");

	const headerText =
		`${headerIcon} ` +
		theme.fg("toolTitle", theme.bold("fork_swarm ")) +
		theme.fg(
			"muted",
			`${result.modelId} · ${result.preset}/${result.promptPack} · ${formatDuration(result.wallMs)} · cache ${result.cacheHitPct}%`,
		);
	container.addChild(new Text(headerText, 0, 0));

	const summaryLine = result.aborted
		? theme.fg("warning", "Cancelled before completion (no patch applied)")
		: result.winner
			? theme.fg(verifiedWin ? "accent" : "warning", `winner: ${result.winner.id}`) +
				theme.fg(
					"dim",
					` (${statusTagFor(result.winner)}, fit=${result.winner.fitness}, ${result.winner.churnLoc} LOC, ${result.winner.filesTouched.join(", ")}, ${result.passingCount}/${result.uniqueCandidates} passing${appliedCandidateId ? ", applied" : ""})`,
				)
			: theme.fg("warning", "No candidate diffs produced");
	container.addChild(new Text(summaryLine, 0, 0));

	if (expanded && result.winner) {
		container.addChild(new Spacer(1));
		container.addChild(new Text(renderDiff(result.winner.diff.slice(0, 8000)), 0, 0));
	}

	return container;
}
