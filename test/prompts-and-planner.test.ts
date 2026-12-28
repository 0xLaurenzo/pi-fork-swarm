import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { DEFAULT_SWARM_CONFIG } from "../src/args.ts";
import {
	buildInitialRepoConfig,
	loadRepoSwarmConfig,
	loadSwarmPlan,
	resolveEffectiveSwarmConfig,
	saveRepoSwarmConfig,
} from "../src/config.ts";
import {
	buildAndSaveSwarmPlan,
	buildInteractivePlanKickoffPrompt,
	formatPromptCatalogMarkdown,
} from "../src/planner.ts";
import {
	getPromptComponentIdMap,
	renderPromptPreview,
	resolvePromptPack,
} from "../src/prompts/index.ts";

test("PromptRegistry resolves packs, allows single-component overrides, and renders previews", () => {
	const full = resolvePromptPack("codeevolve-v1");
	assert.equal(full.depthExploit.id, "depth_exploit.codeevolve.v1");

	// Isolated single-variable override for A/B benchmarking
	const swapped = resolvePromptPack("codeevolve-v1", {
		depthExploit: "depth_exploit.compact.v1",
	});
	const map = getPromptComponentIdMap(swapped);
	assert.equal(map.scout, "scout.codeevolve.v1");
	assert.equal(map.depthExploit, "depth_exploit.compact.v1");

	// Role mismatch rejected cleanly
	assert.throws(() => resolvePromptPack("codeevolve-v1", { scout: "depth_exploit.compact.v1" }), /expected "scout"/);

	// Meta-Prompt execution preview must NOT embed ancestor diffs
	const metaExec = renderPromptPreview({
		role: "metaPromptExec",
		task: "Fix parser crash",
		presetName: "bugfix",
	});
	assert.match(metaExec, /META-PROMPTING EXPLORATION/);
	assert.doesNotMatch(metaExec, /Ancestor 1/);

	// Depth Exploitation preview includes lineage scores (default swarm-v2) and full trajectory (codeevolve-v1)
	const depthPreviewDefault = renderPromptPreview({
		role: "depthExploit",
		task: "Fix parser crash",
		presetName: "bugfix",
	});
	assert.match(depthPreviewDefault, /Lineage scores:/);

	const depthPreviewLegacy = renderPromptPreview({
		role: "depthExploit",
		task: "Fix parser crash",
		presetName: "bugfix",
		packId: "codeevolve-v1",
	});
	assert.match(depthPreviewLegacy, /LINEAGE TRAJECTORY/);

	// Prompt catalog markdown includes all packs and presets
	const catalog = formatPromptCatalogMarkdown();
	assert.match(catalog, /swarm-v2/);
	assert.match(catalog, /codeevolve-v1/);
	assert.match(catalog, /compact-v1/);
	assert.match(catalog, /perf/);
});

test("Repo config, saved plan, and precedence resolution work end-to-end", () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-swarm-cfg-"));
	try {
		fs.writeFileSync(path.join(tmp, "Cargo.toml"), "[package]\nname = 'demo'\n");

		// 1. Scaffold & save `.pi/swarm.json`
		const initCfg = buildInitialRepoConfig(tmp, "bugfix");
		assert.equal(initCfg.commands?.test, "cargo test");
		assert.equal(initCfg.commands?.check, "cargo check --tests");
		initCfg.constraints = ["no unsafe"];
		saveRepoSwarmConfig(tmp, initCfg);

		const loadedRepo = loadRepoSwarmConfig(tmp);
		assert.equal(loadedRepo.error, undefined);
		assert.equal(loadedRepo.config?.preset, "bugfix");

		// 2. Interactive planner saves a `.pi/swarm-plans/*.json` plan & optionally updates repo config
		const kickoff = buildInteractivePlanKickoffPrompt({
			task: "Add streaming JSON decoder",
			repoRoot: tmp,
			preset: "feature",
		});
		assert.match(kickoff, /SWARM INTERACTIVE PLANNER/);
		assert.match(kickoff, /validate_evolution/);
		assert.match(kickoff, /preview_prompt/);

		const saved = buildAndSaveSwarmPlan({
			repoRoot: tmp,
			id: "streaming-json",
			task: "Add streaming JSON decoder",
			preset: "feature",
			promptPack: "codeevolve-v1",
			promptComponents: { scout: "scout.compact.v1" },
			constraints: ["zero extra dependencies"],
			commands: { check: "cargo check --tests", test: "cargo test --lib" },
			evolution: { branches: 4, rounds: 2, islands: 1 },
			updateRepoConfig: false,
		});
		assert.equal(saved.validation.ok, true);
		assert.ok(fs.existsSync(saved.planPath));

		const loadedPlan = loadSwarmPlan(tmp, "streaming-json");
		assert.equal(loadedPlan.error, undefined);
		assert.equal(loadedPlan.plan?.preset, "feature");

		// 3. Merge precedence: defaults < repoConfig < plan < explicit CLI flags
		const merged = resolveEffectiveSwarmConfig({
			repoRoot: tmp,
			base: {
				...DEFAULT_SWARM_CONFIG,
				task: "",
				branches: 6,
			},
			repoConfig: loadedRepo.config,
			plan: loadedPlan.plan,
			explicitKeys: new Set(["branches"]),
		});

		assert.equal(merged.task, "Add streaming JSON decoder");
		assert.equal(merged.preset, "feature"); // plan overrides repoConfig
		assert.equal(merged.branches, 6); // explicit CLI overrides plan
		assert.equal(merged.verification.testCommand, "cargo test --lib"); // plan overrides repoConfig
		assert.equal(merged.promptComponents?.scout, "scout.compact.v1");
		assert.deepEqual(merged.constraints, ["no unsafe", "zero extra dependencies"]);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
});
