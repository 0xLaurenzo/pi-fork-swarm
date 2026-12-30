# `@0xlaurenzo/pi-fork-swarm`

A **model-agnostic**, zero-dependency Pi extension (`@earendil-works/pi-coding-agent`) implementing an empirically validated **evolutionary coding swarm** (`swarm-v2`) with **shared-trunk session forks**, **isolated git worktrees**, **axis-free semantic MAP-Elites**, **Cross-Test-First Parallel `J23` judging**, **AdaEvolve UCB1 bandit islands**, and **5-layer chokepoint telemetry**.

Works with **any model or provider configured in Pi** — Anthropic Claude, OpenAI, Mistral, Google Gemini, OpenRouter, local Splash / `splash-merkle`, vLLM, llama.cpp, or Ollama — and locks the shared trunk's system prompt and tool schema so every forked branch maximizes KV / prompt cache reuse (`~90–96%` hit rates).

## Install

```bash
# Install directly from GitHub into ~/.pi/agent/settings.json (add -l for project-local)
pi install git:github.com/0xLaurenzo/pi-fork-swarm

# Or install from a local clone
git clone git@github.com:0xLaurenzo/pi-fork-swarm.git ~/personal-projects/pi-fork-swarm
pi install ~/personal-projects/pi-fork-swarm

# Or try once without modifying Pi settings
pi -e ~/personal-projects/pi-fork-swarm
```

Requires Node.js `>= 22.6.0` (uses built-in TypeScript type stripping; zero runtime npm dependencies).

## When to Use `/swarm` vs. Single Agent

Empirical calibration across post-cutoff multi-file Rust SWE-bench tasks showed:
- **Use a normal single Pi agent** for straightforward, localized, or single-file fixes (~3× faster and ~3× cheaper at equal accuracy).
- **Use `/swarm`** for hard, multi-file, subtle, or stuck tasks (bugs where a single agent fails or gets trapped in a local minimum) — especially with `--live` to fork straight off your current exploration session.

## Production `swarm-v2` Architecture

1. **Shared KV Trunk (`auto` | `scout` | `live`):**
   - Locks `<cwd>` and the 7-tool schema bit-for-bit across Scout, Workers, Classifier, and Judge so operator prompts sit cleanly at the trailing `user` turn for maximal prompt-cache reuse.
2. **Active Cell Filling (`hypotheses_anti_collision`):**
   - Generates mutually-exclusive repo-grounded architectural hypotheses for `branches - 1` Gen-0 workers while keeping **1 worker completely unseeded** (preventing upfront-planner lock-in).
   - Triggers axis-free anti-collision in Gen 1 only when empty niches remain.
3. **Axis-Free Semantic Archive (`semantic_classifier`) + Bandit Islands (`bandit`):**
   - Neutral 0-tool classifier places solutions into distinct semantic niches (capped at `low` thinking and parallelized once cells saturate).
   - Multi-island runs (`--islands > 1`) route surplus worker slots via **AdaEvolve UCB1 bandit scheduling** plus periodic ring migration (`0 → 1 → ... → M-1 → 0`).
   - Production-only churn scoring ensures thorough regression tests never penalize fitness.
4. **Cross-Test-First Parallel `J23` Judge:**
   - Runs a **read-only 5-turn Agentic Rubric Verifier** eagerly in the background on a lightweight detached worktree (overlapped with Gen 0) to verify exact callers, invariants, and call-site conventions.
   - Runs a **Sibling Cross-Testing Tournament** across a spectrum-diverse pool (`topForCrossTest`, reserving slots for comprehensive/test-rich fixes) and ranks finalists by hard execution evidence (`TEST_FAIL` survival, public integration-test compile diagnostics like `E0599`/`E0277`, and own-suite kills) before blind de-anchored final judging.
5. **Heterogeneous Role Routing & Wall-Time Controls:**
   - Supports independent `model` (Coordinator), `workerModel` (Implementors), and `judgeModel` (Final Judge) — e.g., flagship coordinator/judge + fast workers.
   - Includes soft straggler steering (politely nudging runaway workers to wrap up once `>= 75%` of siblings finish & `>= 2` pass) and auxiliary thinking caps while preserving full reasoning effort on Scout, coding Workers, and the 5-turn Agentic Rubric Verifier.
6. **Diagnostics Logging v3 (`/swarm stats` & `/swarm rate`):**
   - Logs per-phase wall time, token/cost breakdown, worker tool timing, straggler ratios, archive saturation, and cross-test metrics to `.pi/swarm-telemetry.jsonl`.
   - Tracks real-world downstream outcomes via VCS-agnostic `OutcomeProvider` (`git_local` offline human-fixup/revert tracking + opt-in `github` PR merge/check sync via local `gh` CLI).

## Commands

```text
# Initialize repo defaults in .pi/swarm.json
/swarm init --preset bugfix

# Interactive 6-stage Socratic planner (saves reusable .pi/swarm-plans/<slug>.json)
/swarm plan --preset feature Add streaming JSON decoder

# Run a swarm (reusing live context as the KV trunk)
/swarm --live Fix race condition in connection pool
/swarm --plan add-streaming-json-decoder --live

# Inspect isolated prompt components & saved plans
/swarm prompts depthExploit --pack swarm-v2 --preset bugfix
/swarm plans

# Review live chokepoint diagnostics & rate the last run
/swarm stats
/swarm stats --sync --provider github
/swarm rate good
```

## Repo Configuration (`.pi/swarm.json`)

Run `/swarm init` to scaffold `.pi/swarm.json` with your repository's `checkCommand`, `testCommand`, optional `benchCommand`, hard `constraints`, `focusPaths`, `evolution` overrides, and `trace.outcomeProvider` (`"git_local"` | `"github"` | `"none"`).

## Development & Tests

```bash
npm test
```
