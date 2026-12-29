/**
 * Isolated, versioned prompt components for `@inkling/pi-fork-swarm`.
 *
 * Every component renders strictly for the trailing user turn (never mutating the
 * system prompt or shared trunk prefix), preserving KV/prompt cache reuse across
 * Scout, parallel forked Workers, Meta-Prompter, and Judge.
 */

import type { CandidateElite } from "../types.ts";
import type {
	DepthExploitPromptContext,
	InspirationCrossoverPromptContext,
	JudgePromptContext,
	MetaPromptExecContext,
	MetaPromptGenContext,
	PromptComponent,
	ScoutPromptContext,
	SeedPromptContext,
} from "./types.ts";

function formatVerifyLine(testCommand: string | null, checkCommand: string | null): string {
	const parts: string[] = [];
	if (checkCommand) parts.push(`compile/typecheck with \`${checkCommand}\``);
	if (testCommand) parts.push(`verify with \`${testCommand}\``);
	if (parts.length === 0) return "Verify your changes compile/typecheck cleanly if applicable.";
	return `Use \`bash\` to ${parts.join(" and ")}.`;
}

function formatConstraintsBlock(constraints: readonly string[]): string[] {
	if (constraints.length === 0) return [];
	return ["Hard constraints:", ...constraints.map((c) => `- ${c}`)];
}

function formatGateStatus(c: CandidateElite): string {
	if (!c.gate.executed) {
		return c.gate.checkExecuted
			? c.gate.compiled
				? "COMPILED (no auto-test)"
				: "COMPILE FAIL"
			: "NO AUTO-TEST";
	}
	if (c.gate.passed) {
		const bench =
			c.gate.benchExecuted && c.gate.benchMetric !== null ? `, bench=${c.gate.benchMetric}` : "";
		return `TESTS PASS (${c.gate.testsPassedCount} passed${bench})`;
	}
	if (!c.gate.compiled) {
		return "COMPILE FAIL";
	}
	const total = c.gate.testsPassedCount + c.gate.testsFailedCount;
	return total > 0
		? `TESTS FAIL (${c.gate.testsPassedCount}/${total} passed)`
		: `TESTS FAIL (exit ${c.gate.exitCode ?? "?"})`;
}

// ============================================================================
// 1. SCOUT TRUNK COMPONENTS
// ============================================================================

export const SCOUT_CODEEVOLVE_V1: PromptComponent<ScoutPromptContext> = {
	id: "scout.codeevolve.v1",
	role: "scout",
	description: "Structured read-only trunk exploration producing a compact handoff for all forked workers.",
	render(ctx) {
		const lines: string[] = [
			`Task (${ctx.preset.label}): ${ctx.task}`,
			ctx.checkCommand ? `Compile/check command: \`${ctx.checkCommand}\`` : "",
			ctx.testCommand
				? `Verification command: \`${ctx.testCommand}\``
				: "Verification: judge-only review (no automated test command)",
			ctx.benchCommand ? `Benchmark command: \`${ctx.benchCommand}\`` : "",
			ctx.focusPaths.length > 0 ? `Suggested focus paths: ${ctx.focusPaths.join(", ")}` : "",
			...formatConstraintsBlock(ctx.constraints),
			"",
			"PHASE 1 — SHARED READ-ONLY EXPLORATION TRUNK:",
			"Do NOT edit files or run bash yet. Every downstream worker forks directly from this conversation.",
			"Use `grep`, `find`, `ls`, and `read` efficiently (2–6 tool calls) to gather all facts once:",
			"1. Exact target file paths, symbol names, and line ranges relevant to the task.",
			"2. Key data structures, invariants, public interfaces, and callers.",
			"3. Root cause or design requirements, plus likely edge cases and pitfalls.",
			"",
			"End with a concise structured handoff block using these exact headings:",
			"- `FILES & LINES:`",
			"- `INVARIANTS & CALLERS:`",
			"- `ROOT CAUSE / PLAN:`",
			"- `EDGE CASES:`",
		];
		return lines.filter((l, i, arr) => l !== "" || (i > 0 && arr[i - 1] !== "")).join("\n");
	},
};

export const SCOUT_COMPACT_V1: PromptComponent<ScoutPromptContext> = {
	id: "scout.compact.v1",
	role: "scout",
	description: "Minimal read-only Scout prompt tuned for low token overhead.",
	render(ctx) {
		const lines = [
			`Task: ${ctx.task}`,
			ctx.testCommand ? `Test: \`${ctx.testCommand}\`` : "Test: none",
			...formatConstraintsBlock(ctx.constraints),
			"",
			"Read-only exploration (no edits/bash): locate target files, exact line numbers, callers, and root cause in 2–5 tool calls, then write a brief structured summary.",
		];
		return lines.join("\n");
	},
};

// ============================================================================
// 2. GEN-0 SEED COMPONENTS
// ============================================================================

export const SEED_CODEEVOLVE_V1: PromptComponent<SeedPromptContext> = {
	id: "seed.codeevolve.v1",
	role: "seed",
	description: "Generation 0 diverse branch directive inheriting the shared Scout/live trunk.",
	render(ctx) {
		return [
			`PHASE 2 — GENERATION 0 BRANCH (${ctx.seed.label} | preset=${ctx.preset.name}):`,
			`Task: ${ctx.task}`,
			`Strategy directive: ${ctx.seed.directive}`,
			...formatConstraintsBlock(ctx.constraints),
			"",
			"Execution rules:",
			"- You inherit the repository context above. Avoid re-reading files already inspected unless verifying exact lines before editing.",
			"- Commit to this strategy cleanly so your patch occupies a genuinely distinct design point.",
			`- Apply edits with \`edit\` / \`write\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
			"- Finish with a 2–4 line summary of your exact design choice and verification outcome.",
		].join("\n");
	},
};

export const SEED_COMPACT_V1: PromptComponent<SeedPromptContext> = {
	id: "seed.compact.v1",
	role: "seed",
	description: "Short Generation 0 seed prompt for minimal suffix tokens.",
	render(ctx) {
		return [
			`Gen 0 (${ctx.seed.label}): ${ctx.task}`,
			`Directive: ${ctx.seed.directive}`,
			...formatConstraintsBlock(ctx.constraints),
			`Apply edits with \`edit\`/\`write\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)} Summarize in 2 lines.`,
		].join("\n");
	},
};

// ============================================================================
// 3. META-PROMPTING EXPLORATION (P -> P' GENERATOR + CLEAN EXECUTION)
// ============================================================================

export const META_PROMPT_GEN_CODEEVOLVE_V1: PromptComponent<MetaPromptGenContext> = {
	id: "meta_prompt_gen.codeevolve.v1",
	role: "metaPromptGen",
	description: "Zero-tool meta-prompter that mutates strategy prompt P -> P' to open a new conceptual avenue.",
	render(ctx) {
		const tried =
			ctx.existingStrategies.length > 0
				? [
						"Strategies already explored (propose something conceptually DIFFERENT):",
						...ctx.existingStrategies.slice(0, 6).map((s, i) => `${i + 1}. ${s.slice(0, 240)}`),
					]
				: [];

		return [
			`META-PROMPTING STEP (Gen ${ctx.generation}, preset=${ctx.preset.name}) — Do NOT call any tools.`,
			`Task: ${ctx.task}`,
			ctx.preset.defaultOperatorNotes.metaPrompt,
			...formatConstraintsBlock(ctx.constraints),
			"",
			`Parent strategy P to mutate:\n${ctx.parentPrompt}`,
			ctx.parentSummary ? `Outcome summary of P:\n${ctx.parentSummary.slice(0, 400)}` : "",
			ctx.stalledFailureSignature
				? `Current population stall / repeated failure signature:\n${ctx.stalledFailureSignature.slice(0, 500)}`
				: "",
			...tried,
			"",
			"Write ONE concrete, self-contained new engineering strategy prompt `P'` that pivots to a genuinely different mechanism, data flow, or invariant — NOT a minor wording tweak of P.",
			"Output format: start directly with `STRATEGY:` followed by 3–6 concise, actionable sentences.",
		]
			.filter(Boolean)
			.join("\n\n");
	},
};

export const META_PROMPT_EXEC_CODEEVOLVE_V1: PromptComponent<MetaPromptExecContext> = {
	id: "meta_prompt_exec.codeevolve.v1",
	role: "metaPromptExec",
	description: "Clean-slate execution of mutated meta-prompt P' with ZERO ancestor code or inspirations.",
	render(ctx) {
		// Deliberately excludes ALL ancestor diffs and crossover inspirations so the coding LLM
		// is not anchored to prior trajectories and genuinely explores P'.
		return [
			`META-PROMPTING EXPLORATION (Gen ${ctx.generation}, clean worktree):`,
			`Task: ${ctx.task}`,
			...formatConstraintsBlock(ctx.constraints),
			"",
			"New strategy P' (implement from scratch in this clean worktree — do NOT assume prior candidate edits exist):",
			ctx.mutatedPrompt,
			"",
			`Apply this strategy directly using \`edit\` / \`write\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
			"Finish with a 2–4 line summary of the mechanism you implemented and the verification outcome.",
		].join("\n");
	},
};

// ============================================================================
// 4. DEPTH EXPLOITATION (PARENT S + k RECENT ANCESTORS)
// ============================================================================

export const DEPTH_EXPLOIT_CODEEVOLVE_V1: PromptComponent<DepthExploitPromptContext> = {
	id: "depth_exploit.codeevolve.v1",
	role: "depthExploit",
	description: "Trajectory-guided refinement feeding parent S plus k ordered recent ancestors (text-space gradient).",
	render(ctx) {
		const ancestorBlocks = ctx.ancestors.map((a, idx) => {
			return [
				`--- Ancestor ${idx + 1}/${ctx.ancestors.length}: ${a.id} (gen=${a.generation}, fitness=${a.fitness}, ${formatGateStatus(a)}, ${a.churnLoc} LOC) ---`,
				`Strategy: ${a.strategyPrompt.slice(0, 260)}`,
				`\`\`\`diff\n${a.diff.slice(0, 1200)}\n\`\`\``,
			].join("\n");
		});

		const sections: string[] = [
			`DEPTH EXPLOITATION (Gen ${ctx.generation}, preset=${ctx.preset.name}):`,
			`Task: ${ctx.task}`,
			ctx.goal ?? ctx.preset.defaultOperatorNotes.depthExploit,
			...formatConstraintsBlock(ctx.constraints),
		];

		if (ancestorBlocks.length > 0) {
			sections.push(
				"=== LINEAGE TRAJECTORY (oldest → newest; inspect what moved fitness up) ===",
				...ancestorBlocks,
			);
		}

		sections.push(
			`=== CURRENT PARENT S (${ctx.parent.id}, fitness=${ctx.parent.fitness}, ${formatGateStatus(ctx.parent)}, niche=${ctx.parent.niche.key}, ${ctx.parent.churnLoc} LOC) ===`,
			"Parent S's patch is ALREADY applied in your isolated worktree:",
			`\`\`\`diff\n${ctx.parent.diff.slice(0, 2200)}\n\`\`\``,
		);

		if (ctx.parent.gate.executed && !ctx.parent.gate.passed && ctx.parent.gate.outputTail) {
			sections.push(`Exact compiler / test failure on Parent S:\n\`\`\`\n${ctx.parent.gate.outputTail}\n\`\`\``);
		}

		sections.push(
			[
				"Refinement instructions:",
				"- Continue the winning direction along this lineage without regressing working behavior.",
				ctx.parent.gate.passed
					? "- Parent S already passes tests: tighten edge cases, cleanliness, or performance while keeping every test green."
					: "- Diagnose and fix every compiler/test failure directly in the worktree.",
				`- Edit via \`edit\` / \`write\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
				"- End with a concise summary of what changed relative to Parent S and the verification result.",
			].join("\n"),
		);

		return sections.join("\n\n");
	},
};

export const DEPTH_EXPLOIT_COMPACT_V1: PromptComponent<DepthExploitPromptContext> = {
	id: "depth_exploit.compact.v1",
	role: "depthExploit",
	description: "Compact Depth Exploitation prompt with brief ancestor score trail.",
	render(ctx) {
		const trail =
			ctx.ancestors.length > 0
				? `Lineage scores: ${ctx.ancestors.map((a) => `${a.id}(${a.fitness})`).join(" → ")} → ${ctx.parent.id}(${ctx.parent.fitness})`
				: "";
		return [
			`Depth Exploit (Gen ${ctx.generation}): ${ctx.task}`,
			trail,
			`Current parent ${ctx.parent.id} (${formatGateStatus(ctx.parent)}) is applied in worktree:\n\`\`\`diff\n${ctx.parent.diff.slice(0, 1800)}\n\`\`\``,
			!ctx.parent.gate.passed && ctx.parent.gate.outputTail
				? `Error:\n\`\`\`\n${ctx.parent.gate.outputTail.slice(-1400)}\n\`\`\``
				: "",
			ctx.goal ?? ctx.preset.defaultOperatorNotes.depthExploit,
			...formatConstraintsBlock(ctx.constraints),
			`Refine with \`edit\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
		]
			.filter(Boolean)
			.join("\n\n");
	},
};

// ============================================================================
// 5. INSPIRATION-BASED CROSSOVER (PARENT S + ι NON-ANCESTOR INSPIRATIONS)
// ============================================================================

export const CROSSOVER_CODEEVOLVE_V1: PromptComponent<InspirationCrossoverPromptContext> = {
	id: "inspiration_crossover.codeevolve.v1",
	role: "inspirationCrossover",
	description: "CodeEvolve inspiration-based crossover combining Parent S with ι rank-sampled non-ancestor elites.",
	render(ctx) {
		const inspBlocks = ctx.inspirations.map((insp, idx) => {
			const errTail =
				insp.gate.executed && !insp.gate.passed && insp.gate.outputTail
					? `\nFailure note:\n\`\`\`\n${insp.gate.outputTail.slice(-700)}\n\`\`\``
					: "";
			return [
				`=== INSPIRATION ${idx + 1}: ${insp.id} (fitness=${insp.fitness}, ${formatGateStatus(insp)}, niche=${insp.niche.key}, ${insp.churnLoc} LOC) ===`,
				`Strategy: ${insp.strategyPrompt.slice(0, 260)}`,
				`\`\`\`diff\n${insp.diff.slice(0, 1800)}\n\`\`\`${errTail}`,
			].join("\n");
		});

		const parentErr =
			ctx.parent.gate.executed && !ctx.parent.gate.passed && ctx.parent.gate.outputTail
				? `\nParent S failure note:\n\`\`\`\n${ctx.parent.gate.outputTail.slice(-900)}\n\`\`\``
				: "";

		return [
			`INSPIRATION-BASED CROSSOVER (Gen ${ctx.generation}, preset=${ctx.preset.name}):`,
			`Task: ${ctx.task}`,
			ctx.goal ?? ctx.preset.defaultOperatorNotes.crossover,
			...formatConstraintsBlock(ctx.constraints),
			"",
			`=== BASE PARENT S: ${ctx.parent.id} (fitness=${ctx.parent.fitness}, ${formatGateStatus(ctx.parent)}, niche=${ctx.parent.niche.key}, ${ctx.parent.churnLoc} LOC) ===`,
			`Strategy: ${ctx.parent.strategyPrompt.slice(0, 260)}`,
			`\`\`\`diff\n${ctx.parent.diff.slice(0, 1900)}\n\`\`\`${parentErr}`,
			"",
			...inspBlocks,
			"",
			[
				"Synthesis rules:",
				"- Do NOT mechanically splice line ranges. Synthesize ONE cohesive, idiomatic implementation in this clean worktree.",
				"- Identify the strongest mechanism, edge-case guard, or simplification from each inspiration and integrate it cleanly with Parent S's strengths.",
				`- Apply directly via \`edit\` / \`write\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
				"- Summarize in 2–4 lines which ideas you combined and the verification result.",
			].join("\n"),
		].join("\n\n");
	},
};

export const CROSSOVER_COMPACT_V1: PromptComponent<InspirationCrossoverPromptContext> = {
	id: "inspiration_crossover.compact.v1",
	role: "inspirationCrossover",
	description: "Compact inspiration-based crossover prompt.",
	render(ctx) {
		const blocks = [ctx.parent, ...ctx.inspirations].map(
			(c, i) =>
				`=== ${i === 0 ? "PARENT S" : `INSPIRATION ${i}`} (${c.id}, ${formatGateStatus(c)}, ${c.churnLoc} LOC) ===\n\`\`\`diff\n${c.diff.slice(0, 1500)}\n\`\`\``,
		);
		return [
			`Inspiration Crossover (Gen ${ctx.generation}): ${ctx.task}`,
			...blocks,
			ctx.goal ?? ctx.preset.defaultOperatorNotes.crossover,
			...formatConstraintsBlock(ctx.constraints),
			`Synthesize one clean patch in this worktree with \`edit\`. ${formatVerifyLine(ctx.testCommand, ctx.checkCommand)}`,
		].join("\n\n");
	},
};

// ============================================================================
// 6. FINAL JUDGE COMPONENTS
// ============================================================================

export const JUDGE_CODEEVOLVE_V1: PromptComponent<JudgePromptContext> = {
	id: "judge.codeevolve.v1",
	role: "judge",
	description: "Rubric-driven zero-tool judge forked from the shared trunk.",
	render(ctx) {
		const candBlocks = ctx.candidates.map(
			(c) =>
				`=== ${c.id} (op=${c.operator}, island=${c.islandId}, niche=${c.niche.key}, fitness=${c.fitness}, churn=${c.churnLoc} LOC, ${formatGateStatus(c)}) ===\n` +
				`Files: ${c.filesTouched.join(", ")}\n` +
				`\`\`\`diff\n${c.diff.slice(0, 2600)}\n\`\`\``,
		);
		const idList = ctx.candidates.map((c) => c.id);
		return [
			`Do NOT call any tools. Compare the ${ctx.candidates.length} candidate implementations for (${ctx.preset.label}): ${ctx.task}`,
			...formatConstraintsBlock(ctx.constraints),
			"",
			"Evaluation rubric (ordered by priority):",
			...ctx.preset.judgeRubric.map((r, i) => `${i + 1}. ${r}`),
			"",
			...candBlocks,
			"",
			`Start your very first line with: \`WINNER: <id>\` where <id> is one of: ${idList.join(", ")}.`,
			"Then give 2–4 concise bullet points comparing the candidates against the rubric.",
		].join("\n");
	},
};

export const JUDGE_FULL_DIFF_V1: PromptComponent<JudgePromptContext> = {
	id: "judge.full_diff.v1",
	role: "judge",
	description: "Full-diff rubric-driven zero-tool judge (8k char diff budget, anti-churn-bias).",
	render(ctx) {
		const candBlocks = ctx.candidates.map(
			(c) =>
				`=== ${c.id} (op=${c.operator}, island=${c.islandId}, niche=${c.niche.key}, fitness=${c.fitness}, churn=${c.churnLoc} LOC, ${formatGateStatus(c)}) ===\n` +
				`Files: ${c.filesTouched.join(", ")}\n` +
				`\`\`\`diff\n${c.diff.slice(0, 8000)}\n\`\`\``,
		);
		const idList = ctx.candidates.map((c) => c.id);
		return [
			`Do NOT call any tools. Compare the ${ctx.candidates.length} candidate implementations for (${ctx.preset.label}): ${ctx.task}`,
			...formatConstraintsBlock(ctx.constraints),
			"",
			"Evaluation rubric (ordered by priority):",
			...ctx.preset.judgeRubric.map((r, i) => `${i + 1}. ${r}`),
			"",
			"Judging rules:",
			"- Inspect BOTH production code changes and test coverage across each full diff.",
			"- Do NOT pick a candidate solely because its diff is shorter when another handles the root cause or edge cases more completely.",
			"- Penalize brittle workarounds, missed code paths, or unrequested behavioral changes.",
			"",
			...candBlocks,
			"",
			`Start your very first line with: \`WINNER: <id>\` where <id> is one of: ${idList.join(", ")}.`,
			"Then give 2–4 concise bullet points comparing the candidates against the rubric.",
		].join("\n");
	},
};

/**
 * Read-only Agentic Verifier prompt (J3 / J23, inspired by Agentic Rubrics arXiv:2601.04171).
 * Forked from the shared Scout trunk in read-only mode so the verifier inspects exact callers,
 * invariants, and edge cases before synthesizing a 5-criterion repo-grounded rubric.
 */
export function buildAgenticRubricPrompt(
	task: string,
	preset: TaskPreset,
	constraints: readonly string[],
): string {
	return [
		`You are an expert read-only code verifier preparing to judge candidate fixes (${preset.label}).`,
		"Use `read`, `grep`, `find`, or `ls` (do NOT edit files or run bash) to verify the exact callers, invariants, strict/lenient boundaries, and subtle edge cases in this repository.",
		"Explicitly inspect existing call sites in this repository for any shared structs, formatters, flags, or helpers involved in the task so your rubric captures exact field/formatting/behavior conventions rather than assuming.",
		"Then synthesize a concrete, repo-grounded verification rubric: **5 specific yes/no criteria** (R1–R5) that separate a truly complete fix from a superficial or partial one.",
		"",
		`Task: ${task}`,
		...formatConstraintsBlock(constraints),
		"",
		"Keep your final output concise: list R1–R5 with the exact file/symbol/invariant each criterion checks.",
	].join("\n");
}

export const JUDGE_BLIND_TOURNAMENT_V1: PromptComponent<JudgePromptContext> = {
	id: "judge.blind_tournament.v1",
	role: "judge",
	description:
		"Blind, de-anchored full-diff judge (shuffled order, anonymous Candidate_A/B/C labels, stripped fitness/churn headers, cross-testing tournament + agentic rubric evidence).",
	render(ctx) {
		const labels =
			ctx.blindLabels && ctx.blindLabels.length === ctx.candidates.length
				? ctx.blindLabels
				: ctx.candidates.map((_, i) => `Candidate_${String.fromCharCode(65 + i)}`);

		const candBlocks = ctx.candidates.map((c, i) => {
			const label = labels[i];
			return (
				`=== ${label} (${formatGateStatus(c)}) ===\n` +
				`Files: ${c.filesTouched.join(", ")}\n` +
				`\`\`\`diff\n${c.diff.slice(0, 8000)}\n\`\`\``
			);
		});

		const rubricBlock =
			ctx.rubricContext && ctx.rubricContext.trim()
				? [
						"",
						"Repo-grounded verification rubric (score EVERY candidate against each criterion R1–R5):",
						ctx.rubricContext.trim(),
					]
				: [];

		const tournamentBlock =
			ctx.crossTestSummary && ctx.crossTestSummary.trim()
				? ["", ctx.crossTestSummary.trim(), ""]
				: [""];

		return [
			`Do NOT call any tools. Compare the ${ctx.candidates.length} anonymized candidate implementations (presented in random order) for (${ctx.preset.label}): ${ctx.task}`,
			...formatConstraintsBlock(ctx.constraints),
			"",
			"Evaluation rubric (ordered by priority):",
			...ctx.preset.judgeRubric.map((r, i) => `${i + 1}. ${r}`),
			...rubricBlock,
			"",
			"Judging rules:",
			"- Inspect BOTH production code changes and test coverage across each full diff (and check that newly added test files are actually registered/runnable by the test harness).",
			"- Weight hard execution evidence from the Cross-Testing Tournament (if present) heavily: an explicit `TEST_FAIL` on a sibling's compiled test suite proves a runtime behavioral defect; for `INCOMPATIBLE` suites, inspect the compiler error — ignore differing private helper names, but treat compile errors against public APIs, macros, or trait bounds (e.g. `E0599` / `E0277`) as real compile-time evidence.",
			"- Do NOT reject a candidate solely because it removes, narrows, or alters an existing fallback when that fallback is itself the root cause of the reported bug.",
			"- Do NOT favor a candidate solely because its diff is shorter when another handles the root cause or edge cases more completely.",
			...tournamentBlock,
			...candBlocks,
			"",
			`Start your very first line with: \`WINNER: <label>\` where <label> is one of: ${labels.join(", ")}.`,
			"Then give 2–4 concise bullet points comparing the candidates against the rubric and tournament evidence.",
		].join("\n");
	},
};

export const ALL_PROMPT_COMPONENTS = [
	SCOUT_CODEEVOLVE_V1,
	SCOUT_COMPACT_V1,
	SEED_CODEEVOLVE_V1,
	SEED_COMPACT_V1,
	META_PROMPT_GEN_CODEEVOLVE_V1,
	META_PROMPT_EXEC_CODEEVOLVE_V1,
	DEPTH_EXPLOIT_CODEEVOLVE_V1,
	DEPTH_EXPLOIT_COMPACT_V1,
	CROSSOVER_CODEEVOLVE_V1,
	CROSSOVER_COMPACT_V1,
	JUDGE_CODEEVOLVE_V1,
	JUDGE_FULL_DIFF_V1,
	JUDGE_BLIND_TOURNAMENT_V1,
] as const;
