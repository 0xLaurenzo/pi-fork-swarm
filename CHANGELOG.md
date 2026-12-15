# Changelog

## [0.1.0] - 2026-12-15

- Initial standalone, model-agnostic Pi package (`@inkling/pi-fork-swarm`).
- Added `/swarm` slash command and `fork_swarm` LLM tool.
- Shared-trunk session forking (`--trunk auto|scout|live`) using Pi's in-memory `SessionManager` with bit-identical system-prompt & tool-schema prefix locking for maximum KV/prompt cache reuse across any model/provider.
- Parallel isolated git-worktree execution with dirty-tree snapshot support and guaranteed cleanup.
- Language-agnostic test verification (`cargo`, `npm`/`pnpm`/`bun`, `pytest`, `go test`, custom `--test`, or judge-only mode).
- MAP-Elites quality-diversity archive (Seed → Mutate / Polish / Multi-Parent Recombine) + forked judge selection + interactive TUI diff preview & apply.
