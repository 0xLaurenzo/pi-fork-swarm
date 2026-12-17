# `@inkling/pi-fork-swarm`

A **model-agnostic**, zero-dependency Pi package (`@earendil-works/pi-coding-agent`) implementing a **CodeEvolve**-inspired evolutionary coding swarm with **shared-trunk session forks**, **isolated git worktrees**, **pluggable MAP-Elites & multi-island ring migration**, **isolated benchmarkable prompt modules**, **repo config (`.pi/swarm.json`)**, and an **interactive Socratic planner (`/swarm plan`)**.

Works with **any model or provider configured in Pi** — Anthropic Claude, OpenAI, Google Gemini, OpenRouter, local Splash / `splash-merkle`, vLLM, llama.cpp, or Ollama — and locks the shared trunk's system prompt and tool schema so every forked branch maximizes prompt / KV cache reuse.

## Install or Try

```bash
# Try once without modifying settings
pi -e ./packages/pi-fork-swarm

# Install into ~/.pi/agent/settings.json (or add -l for project-local)
pi install ./packages/pi-fork-swarm
```

## Architecture & Workflow

1. **Repo Configuration (`.pi/swarm.json`):**
   - Run `/swarm init [--preset bugfix|feature|refactor|perf]` to scaffold defaults for your repo (`checkCommand`, `testCommand`, optional `benchCommand`, hard `constraints`, `focusPaths`, `evolution` settings, and `trace` output).
2. **Interactive Socratic Planning (`/swarm plan <task>`):**
   - Walks you one question at a time through 6 stages while Pi inspects the codebase:
     1. Scope, focus paths, and hard constraints
     2. Lexicographic execution fitness (`checkCommand` -> `testCommand` -> optional `benchCommand`)
     3. Budget math, islands, and CodeEvolve params (`evals/cell >= 3` verified live via `swarm_plan`)
     4. Custom orthogonal MAP-Elites behavioral axes (`churn`, `scope`, `complexity_delta`, `test_delta`, `subsystem`, `diff_pattern`) with automatic fitness-leak checks
     5. Isolated prompt component walkthrough & live rendered previews (`/swarm prompts <role>`)
     6. Save `.pi/swarm-plans/<slug>.json` (and optionally update `.pi/swarm.json`) -> launch with `/swarm --plan <slug> --live` (reusing the planning conversation as the shared KV trunk!).
3. **Isolated Prompt Modules (`src/prompts/`):**
   - Every prompt role (`scout`, `seed`, `metaPromptGen`, `metaPromptExec`, `depthExploit`, `inspirationCrossover`, `judge`) is an independently versioned component inside named packs (`codeevolve-v1`, `compact-v1`) paired with 4 task presets (`bugfix`, `feature`, `refactor`, `perf`).
   - Override a single component in `.pi/swarm.json` or a plan file to A/B-benchmark one prompt change at a time, with exact component IDs logged in every JSON run trace (`.pi/swarm-runs/`).
4. **CodeEvolve Evolutionary Loop:**
   - **Shared Trunk (`auto` | `scout` | `live`):** locks `<cwd>` and the 7-tool schema bit-for-bit across Scout, Workers, Meta-Prompter, and Judge so all operator prompts sit cleanly at the trailing `user` turn.
   - **Gen 0 Seeds:** launches `N` parallel isolated git-worktree forks across `1..M` islands.
   - **Gen 1..R Operators:**
     - **Depth Exploitation (`depth_exploit`):** exact `1/rk(S)` rank-selected parent + `$k$` ordered recent ancestors (text-space refinement gradient).
     - **Inspiration-Based Crossover (`inspiration_crossover`):** rank-selected parent + `$\iota$` rank-sampled **non-ancestor** inspirations (excluding the parent's entire lineage across cells).
     - **Stall-Triggered Meta-Prompting (`meta_prompt`):** uniformly selects a strategy `$P$`, forks a zero-tool meta-prompter (`$P \to P'$`), and executes `$P'$` in a clean worktree with **zero** ancestors or inspirations.
     - **Ring Migration:** copies top elites `0 → 1 → ... → M-1 → 0` every `$T$` rounds when `--islands > 1`, competing strictly within matching behavioral cells.
   - **Lexicographic Verification Gate & Forked Judge:** separates compile failures (`checkCommand`), partial test passes, full passes, and optional benchmark metrics, then runs a rubric-guided zero-tool Judge and writes a structured JSON trace.

## Usage

```text
/swarm init --preset bugfix
/swarm plan --preset feature Add streaming JSON decoder
/swarm prompts depthExploit --pack codeevolve-v1 --preset bugfix
/swarm plans
/swarm --plan add-streaming-json-decoder --live
/swarm --preset perf --pack compact-v1 --branches 4 --rounds 2 --bench "cargo bench" Speed up parser
```

## Development & Tests

```bash
cd packages/pi-fork-swarm
npm test
```
