# Changelog

## [0.2.0] - 2026-12-30

### Highlights (`swarm-v2` Production Stack)
- **Standalone Distribution:** Extracted `@0xlaurenzo/pi-fork-swarm` into its own repository (`0xLaurenzo/pi-fork-swarm`) with CI, MIT license, and full git history preserved.
- **Cross-Test-First Parallel `J23` Judge:**
  - Combines sibling Cross-Testing Tournament execution with a 5-turn read-only Agentic Rubric Verifier (`buildAgenticRubricPrompt`) with explicit call-site convention checks.
  - Added spectrum-diverse `topForCrossTest` + `rankFinalistsByCrossTest` so slightly larger comprehensive fixes with discriminating tests are never crowded out by short partial patches.
  - Surfaces concise compiler error diagnostics (e.g. `error[E0599]`) on `COMPILE_INCOMPATIBLE` sibling suites under blind labels.
  - Scores fitness churn strictly on production diff lines (`countDiffChangedLines(prodDiff)`) so regression tests never penalize fitness.
- **Active Cell Filling & Dynamic Archive:**
  - Shipped `hypotheses_anti_collision` (`F6`: hint-free Scout hypotheses + 1 unseeded Gen-0 worker + adaptive Gen-1 anti-collision), Variant A `semantic_classifier`, and AdaEvolve UCB1 `bandit` island scheduling as defaults.
  - Added heterogeneous model routing (`model` / `workerModel` / `judgeModel`) and bugfix production-edit guard (`enforceProdEditForBugfix`).
- **Wall-Time Optimizations:**
  - Eager background Agentic Rubric Verifier on a lightweight detached read-only worktree (`allocateReadOnlySlot`).
  - Parallel low-thinking semantic classification on saturated archives, auxiliary thinking caps (`capAuxThinking`), and soft straggler steering (`onSteerHandle`).
- **Diagnostics Logging v3:**
  - Added 5-layer chokepoint JSONL telemetry (`.pi/swarm-telemetry.jsonl`), `/swarm stats [--sync] [--provider git_local|github]`, `/swarm rate <good|edited|reverted>`, and pluggable `OutcomeProvider` (`git_local` + `github`).

## [0.1.0] - 2026-12-15

- Initial standalone, model-agnostic Pi package (`@inkling/pi-fork-swarm`).
- Added `/swarm` slash command and `fork_swarm` LLM tool.
- Shared-trunk session forking (`--trunk auto|scout|live`) using Pi's in-memory `SessionManager` with bit-identical system-prompt & tool-schema prefix locking for maximum KV/prompt cache reuse across any model/provider.
- Parallel isolated git-worktree execution with dirty-tree snapshot support and guaranteed cleanup.
- Language-agnostic test verification (`cargo`, `npm`/`pnpm`/`bun`, `pytest`, `go test`, custom `--test`, or judge-only mode).
- MAP-Elites quality-diversity archive (Seed → Mutate / Polish / Multi-Parent Recombine) + forked judge selection + interactive TUI diff preview & apply.
