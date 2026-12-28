import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_SWARM_CONFIG, parseSwarmArgs } from "../src/args.ts";
import { validateRepoSwarmConfig } from "../src/config.ts";
import {
	createGitHubOutcomeProvider,
	createGitLocalOutcomeProvider,
	type ExecCommandFn,
	syncPendingOutcomes,
} from "../src/outcome-providers.ts";
import {
	appendTelemetryEvent,
	buildRunTelemetryEvent,
	computeTelemetryStats,
	formatTelemetryStatsMarkdown,
	readTelemetryEvents,
	type SwarmApplyTelemetryEvent,
} from "../src/telemetry.ts";
import type { CandidateElite, SwarmConfig, SwarmResult } from "../src/types.ts";

function makeCandidate(
	id: string,
	branchName: string,
	diffBody: string,
	fitness: number,
	passed: boolean,
	nicheKey: string,
): CandidateElite {
	return {
		id,
		islandId: 0,
		branchName,
		generation: 0,
		operator: "seed",
		parents: [],
		strategyPrompt: "solve cleanly",
		diff: `diff --git a/src/parser.rs b/src/parser.rs\nindex 1111111..2222222 100644\n--- a/src/parser.rs\n+++ b/src/parser.rs\n@@ -1,2 +1,3 @@\n fn parse() {}\n+${diffBody}\n`,
		fingerprint: `fp_${id}`,
		filesTouched: ["src/parser.rs"],
		churnLoc: 20,
		gate: {
			executed: true,
			command: "cargo test",
			checkExecuted: false,
			checkCommand: null,
			compiled: true,
			passed,
			exitCode: passed ? 0 : 1,
			durationMs: 1200,
			testsPassedCount: passed ? 10 : 8,
			testsFailedCount: passed ? 0 : 2,
			benchExecuted: false,
			benchMetric: null,
			outputTail: "",
			failureSignature: "",
		},
		fitness,
		niche: { bins: [], key: nicheKey },
		summary: "fixed parser",
		usage: { input: 2000, output: 1000, cacheRead: 18000, cacheWrite: 0, cost: 0.04, turns: 6 },
		wallMs: 15000,
	};
}

function makeSampleConfig(): SwarmConfig {
	return {
		...DEFAULT_SWARM_CONFIG,
		task: "Fix binary header suffix in lenient mode",
	};
}

function makeSampleResult(runId: string, baseCommit: string): SwarmResult {
	const c1 = makeCandidate("g0_i0_unseeded_free", "unseeded_free", "let strict_mode = true;", 1080, true, "semantic=cell_1");
	const c2 = makeCandidate("g0_i0_hyp1", "hyp1", "let lenient_bytes = slice_tail();", 1095, true, "semantic=cell_2");
	return {
		runId,
		task: "Fix binary header suffix in lenient mode",
		repoRoot: "/tmp/demo",
		baselineHeadCommit: baseCommit,
		baselineFingerprint: "clean",
		modelId: "mistral/mistral-5-flash",
		preset: "bugfix",
		promptPack: "swarm-v2",
		promptComponentIds: {},
		trunkSource: "scout",
		trunkTurns: 6,
		testCommand: "cargo test",
		checkCommand: null,
		benchCommand: null,
		islandsUsed: 1,
		axesUsed: [],
		generationsRun: 2,
		generationSummaries: [],
		workersTotal: 3,
		uniqueCandidates: 2,
		duplicatesSkipped: 0,
		passingCount: 2,
		winner: c1,
		winnerEligibleForAutoApply: true,
		alternatives: [c2],
		allIndividuals: [c1, c2],
		selectionMethod: "judge",
		judgeReasoning: "WINNER: Candidate_A",
		outcomes: [
			{
				id: c1.id,
				islandId: 0,
				branchName: c1.branchName,
				generation: 0,
				operator: "seed",
				status: "passed",
				elite: c1,
				usage: c1.usage,
				wallMs: 15000,
				telemetry: {
					toolCounts: { read: 2, edit: 1, bash: 1 },
					bashMs: 3000,
					fileToolMs: 500,
					preEditTurns: 4,
					hitTurnLimit: false,
					steeredForBudget: false,
				},
			},
			{
				id: c2.id,
				islandId: 0,
				branchName: c2.branchName,
				generation: 0,
				operator: "seed",
				status: "passed",
				elite: c2,
				usage: c2.usage,
				wallMs: 30000,
				telemetry: {
					toolCounts: { read: 4, edit: 1, bash: 2 },
					bashMs: 6000,
					fileToolMs: 800,
					preEditTurns: 5,
					hitTurnLimit: true,
					steeredForBudget: true,
				},
			},
			{
				id: "g0_i0_fail",
				islandId: 0,
				branchName: "hyp2",
				generation: 0,
				operator: "seed",
				status: "compile_failed",
				usage: { input: 2000, output: 1500, cacheRead: 16000, cacheWrite: 0, cost: 0.05, turns: 8 },
				wallMs: 18000,
				telemetry: {
					toolCounts: { read: 3, edit: 1, bash: 1 },
					bashMs: 2000,
					fileToolMs: 400,
					preEditTurns: 3,
					hitTurnLimit: false,
					steeredForBudget: false,
				},
			},
		],
		totalUsage: { input: 10000, output: 4500, cacheRead: 90000, cacheWrite: 0, cost: 0.16, turns: 26 },
		cacheHitPct: 90,
		wallMs: 70000,
		aborted: false,
		diagnostics: {
			roleModels: {
				coordinator: "mistral/mistral-5-flash",
				worker: "mistral/mistral-5-nano",
				judge: "mistral/mistral-5-flash",
			},
			phaseWallMs: {
				scoutMs: 10000,
				hypothesesMs: 2000,
				genWallMs: [30000],
				verifyGateMs: 5000,
				classifierMs: 2000,
				crossTestMs: 8000,
				agenticRubricMs: 7000,
				judgeMs: 6000,
			},
			phaseUsage: {
				scout: { input: 2000, output: 500, cacheRead: 8000, cacheWrite: 0, cost: 0.02, turns: 6 },
				hypotheses: { input: 500, output: 300, cacheRead: 7000, cacheWrite: 0, cost: 0.01, turns: 1 },
				gen0: { input: 6000, output: 3500, cacheRead: 52000, cacheWrite: 0, cost: 0.11, turns: 14 },
				gen1Plus: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				classifier: { input: 500, output: 50, cacheRead: 5000, cacheWrite: 0, cost: 0.005, turns: 1 },
				metaPrompt: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
				agenticRubric: { input: 500, output: 100, cacheRead: 9000, cacheWrite: 0, cost: 0.01, turns: 3 },
				judge: { input: 500, output: 50, cacheRead: 9000, cacheWrite: 0, cost: 0.005, turns: 1 },
			},
			occupiedCellsByGen: [2],
			stragglerRatioByGen: [2.0],
			rubricHitTurnLimit: false,
			crossTestStats: {
				uniqueSuites: 2,
				pairsExecuted: 2,
				compatibleRuns: 2,
				siblingFailures: 0,
				incompatibleRuns: 0,
			},
		},
	};
}

test("buildRunTelemetryEvent + computeTelemetryStats surface all 5 chokepoint layers cleanly", () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-tel-")));
	try {
		const runEv = buildRunTelemetryEvent(makeSampleConfig(), makeSampleResult("swm_20261228_abc123", "deadbeef"), "feat/header");
		assert.equal(runEv.kind, "run");
		assert.equal(runEv.version, 3);
		assert.equal(runEv.models.worker, "mistral/mistral-5-nano");
		assert.equal(runEv.winnerProvenance?.wasUnseeded, true);
		assert.equal(runEv.judgePickedNonTopFitness, true);
		assert.equal(runEv.testGateFlatness, 1);
		assert.ok((runEv.meanPairwiseProdJaccard ?? 0) > 0.5);
		assert.equal(runEv.avgPreEditWorkerTurns, 4);
		assert.ok(runEv.wastedOutputTokenRatio > 0.4);

		appendTelemetryEvent(tmp, runEv);
		const applyEv: SwarmApplyTelemetryEvent = {
			kind: "apply",
			version: 3,
			runId: runEv.runId,
			timestamp: new Date().toISOString(),
			userAction: "applied_alternative",
			appliedCandidateId: "g0_i0_hyp1",
			appliedFingerprint: "fp_g0_i0_hyp1",
			appliedChurnLoc: 20,
			appliedFiles: ["src/parser.rs"],
			userAgreedWithJudge: false,
		};
		appendTelemetryEvent(tmp, applyEv);
		appendTelemetryEvent(tmp, {
			kind: "rate",
			version: 3,
			runId: runEv.runId,
			timestamp: new Date().toISOString(),
			rating: "edited",
			note: "needed clippy fix",
		});

		const loaded = readTelemetryEvents(tmp);
		assert.equal(loaded.length, 3);

		const stats = computeTelemetryStats(loaded);
		assert.equal(stats.runsCompleted, 1);
		assert.equal(stats.humanOutcomes.appliedAlternative, 1);
		assert.equal(stats.humanOutcomes.judgeAgreementPct, 0);
		assert.equal(stats.ratings.edited, 1);
		assert.equal(stats.winnerByOperator.unseeded_free, 1);
		// Should detect straggler ratio (2.0x), turn-cap truncation (33%), pre-edit turns (4), wasted tokens, flat gate, and judge override!
		assert.ok(stats.chokepoints.some((c) => c.includes("Tail-latency stragglers")));
		assert.ok(stats.chokepoints.some((c) => c.includes("Turn-budget truncation")));
		assert.ok(stats.chokepoints.some((c) => c.includes("Post-Scout re-exploration")));
		assert.ok(stats.chokepoints.some((c) => c.includes("Flat verification cliff")));
		assert.ok(stats.chokepoints.some((c) => c.includes("Judge overrides")));

		const md = formatTelemetryStatsMarkdown(stats);
		assert.ok(md.includes("## Swarm Chokepoint Telemetry"));
		assert.ok(md.includes("### Detected Chokepoints"));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});

test("parseSwarmArgs parses /swarm stats & /swarm rate and config validator checks trace.outcomeProvider", () => {
	const s = parseSwarmArgs("stats --sync --provider github --limit 25");
	assert.equal(s.kind, "stats");
	if (s.kind === "stats") {
		assert.equal(s.sync, true);
		assert.equal(s.provider, "github");
		assert.equal(s.limit, 25);
	}

	const r = parseSwarmArgs('rate edited --run swm_20261228_abc123 "needed clippy tweak"');
	assert.equal(r.kind, "rate");
	if (r.kind === "rate") {
		assert.equal(r.rating, "edited");
		assert.equal(r.runId, "swm_20261228_abc123");
		assert.equal(r.note, "needed clippy tweak");
	}

	assert.equal(validateRepoSwarmConfig({ version: 1, trace: { outcomeProvider: "github" } }).ok, true);
	assert.equal(validateRepoSwarmConfig({ version: 1, trace: { outcomeProvider: "invalid" } }).ok, false);
});

test("OutcomeProviders: git_local computes offline humanFixupLoc and github adapter syncs PR checks & deduplicates", async () => {
	const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "swarm-out-")));
	try {
		const env = {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		};
		const git = (args: string[]) => execFileSync("git", ["-C", tmp, ...args], { encoding: "utf-8", env }).trim();
		fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
		git(["init", "-b", "feat/header"]);
		fs.writeFileSync(path.join(tmp, "src/parser.rs"), "fn parse() {}\n");
		git(["add", "."]);
		git(["commit", "-m", "base"]);
		const baseCommit = git(["rev-parse", "HEAD"]);

		// Simulate applied candidate (20 LOC recorded) + human commit landing 26 changed lines (fixup = 6 LOC)
		fs.writeFileSync(
			path.join(tmp, "src/parser.rs"),
			`fn parse() {}\n${Array.from({ length: 26 }, (_, i) => `// line ${i}`).join("\n")}\n`,
		);
		git(["add", "."]);
		git(["commit", "-m", "apply swarm fix + human tweak"]);
		const mergeCommit = git(["rev-parse", "HEAD"]);

		const runEv = buildRunTelemetryEvent(makeSampleConfig(), makeSampleResult("swm_20261228_111111", baseCommit), "feat/header");
		appendTelemetryEvent(tmp, runEv);
		appendTelemetryEvent(tmp, {
			kind: "apply",
			version: 3,
			runId: runEv.runId,
			timestamp: new Date().toISOString(),
			userAction: "applied_winner",
			appliedCandidateId: "g0_i0_unseeded_free",
			appliedFingerprint: "fp_g0_i0_unseeded_free",
			appliedChurnLoc: 20,
			appliedFiles: ["src/parser.rs"],
			userAgreedWithJudge: true,
		});

		// 1. Offline git_local sync
		const localSync = await syncPendingOutcomes({ repoRoot: tmp, providerName: "git_local" });
		assert.equal(localSync.synced.length, 1);
		assert.equal(localSync.synced[0].provider, "git_local");
		assert.equal(localSync.synced[0].status, "merged");
		assert.equal(localSync.synced[0].humanFixupLoc, 6);

		// Re-syncing finds 0 pending (terminal outcome already recorded)
		const localSync2 = await syncPendingOutcomes({ repoRoot: tmp, providerName: "git_local" });
		assert.equal(localSync2.pendingCount, 0);

		// 2. GitHub provider sync (mocked gh CLI + real git diff)
		const runEv2 = buildRunTelemetryEvent(makeSampleConfig(), makeSampleResult("swm_20261228_222222", baseCommit), "feat/header");
		appendTelemetryEvent(tmp, runEv2);
		appendTelemetryEvent(tmp, {
			kind: "apply",
			version: 3,
			runId: runEv2.runId,
			timestamp: new Date().toISOString(),
			userAction: "applied_winner",
			appliedCandidateId: "g0_i0_unseeded_free",
			appliedFingerprint: "fp_g0_i0_unseeded_free",
			appliedChurnLoc: 20,
			appliedFiles: ["src/parser.rs"],
			userAgreedWithJudge: true,
		});

		const mockExec: ExecCommandFn = async (cmd, args, cwd) => {
			if (cmd === "gh") {
				return {
					ok: true,
					stderr: "",
					stdout: JSON.stringify([
						{
							number: 42,
							state: "MERGED",
							mergedAt: "2026-12-28T10:00:00Z",
							mergeCommit: { oid: mergeCommit },
							headRefName: "feat/header",
							reviewThreads: { totalCount: 2 },
							statusCheckRollup: [
								{ name: "cargo-test", conclusion: "SUCCESS" },
								{ name: "cargo-clippy", conclusion: "FAILURE" },
							],
						},
					]),
				};
			}
			const out = execFileSync(cmd, args, { cwd, encoding: "utf-8", env });
			return { ok: true, stdout: out, stderr: "" };
		};

		const ghSync = await syncPendingOutcomes({
			repoRoot: tmp,
			provider: createGitHubOutcomeProvider(mockExec),
		});
		assert.equal(ghSync.synced.length, 1);
		assert.equal(ghSync.synced[0].provider, "github");
		assert.equal(ghSync.synced[0].ref, "PR #42");
		assert.equal(ghSync.synced[0].ciStatus, "fail");
		assert.deepEqual(ghSync.synced[0].failedChecks, ["cargo-clippy"]);
		assert.equal(ghSync.synced[0].reviewThreads, 2);
		assert.equal(ghSync.synced[0].humanFixupLoc, 6);

		// Stats report picks up top CI failure & median human fixup LOC
		const finalStats = computeTelemetryStats(readTelemetryEvents(tmp));
		assert.equal(finalStats.vcsOutcomes.merged, 2);
		assert.equal(finalStats.vcsOutcomes.medianHumanFixupLoc, 6);
		assert.deepEqual(finalStats.vcsOutcomes.topFailedChecks, [{ check: "cargo-clippy", count: 1 }]);
		assert.ok(finalStats.chokepoints.some((c) => c.includes("cargo-clippy")));
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
