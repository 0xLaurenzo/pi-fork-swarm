# `@inkling/pi-fork-swarm`

A **model-agnostic**, zero-dependency Pi package (`@earendil-works/pi-coding-agent`) that explores the solution space of a coding task in parallel using **shared-trunk session forks**, **isolated git worktrees**, **MAP-Elites quality-diversity refinement**, and **judge-assisted selection**.

Works with **any model or provider configured in Pi** — Anthropic Claude, OpenAI, Google Gemini, OpenRouter, local Splash / `splash-merkle`, vLLM, llama.cpp, or Ollama — and locks the shared trunk's system prompt and tool schema so every forked branch maximizes prompt / KV cache reuse.

## Install or Try

```bash
# Try once without modifying settings
pi -e ./packages/pi-fork-swarm

# Install into ~/.pi/agent/settings.json (or add -l for project-local)
pi install ./packages/pi-fork-swarm
```

Once exported to its own git repository or published to npm:
```bash
pi install git:github.com/<you>/pi-fork-swarm
# or
pi install npm:@inkling/pi-fork-swarm
```

## How It Works

1. **Shared Exploration Trunk (`auto` | `scout` | `live`):**
   - On a fresh session (or `--fresh`), a single read-only Scout explores the repository (`read`, `grep`, `find`, `ls`) to build one shared conversation trunk.
   - Inside an active Pi session (`auto` or `--live`), the swarm forks directly off your live conversation branch with zero redundant re-exploration.
2. **Parallel Isolated Worktree Forks (Gen 0):**
   - Spawns `N` (default `4`) parallel in-process Pi sessions forked from the exact same trunk, each assigned a distinct engineering niche (`minimal`, `idiomatic`, `edge-hardened`, `structural`) and jailed to its own detached `git worktree` (preserving uncommitted changes as the base snapshot without touching your working tree).
   - Locks `<cwd>` and tool declarations in `before_agent_start` so all branches share a bit-identical prefix for ~90–99% KV/prompt cache hits.
3. **Verification Gate & MAP-Elites Refinement (Gen 1..R):**
   - Automatically detects and runs your project's test command (or uses `--test "<cmd>"`, or `--no-test` for judge-only tasks).
   - Stores passing and high-fitness stepping-stone candidates in a MAP-Elites archive bucketed by `(churn_tier, scope_tier)` with diff-fingerprint deduplication.
   - Runs follow-up rounds to **mutate** failing stepping stones, **polish** passing elites, or **recombine** two distinct passing implementations.
4. **Forked Judge & Safe Apply:**
   - Compares top elites in a zero-tool forked judge call and presents the winning unified diff (plus alternatives) for interactive review and one-click `git apply` into your working tree.

## Usage

### Slash command (`/swarm`)

```text
/swarm Fix the panic when parsing empty headers
/swarm --branches 4 --rounds 2 --test "cargo test -p my-crate" Fix empty header parsing
/swarm --fresh --model anthropic/claude-sonnet-4-5 --thinking medium Refactor auth middleware
/swarm --live --no-test Explore 4 alternative designs for the plugin API
```

| Flag | Default | Description |
|---|---:|---|
| `--branches, -b <n>` | `4` | Parallel forked workers per round (`1..8`) |
| `--rounds, -r <n>` | `1` | Refinement rounds after Gen 0 (`0..4`) |
| `--turns <n>` | `14` | Max tool turns per worker |
| `--scout-turns <n>` | `8` | Max read-only turns for Scout trunk |
| `--test <cmd>` | auto | Verification shell command (run inside each worker's worktree) |
| `--no-test` | `false` | Skip automated test gate (rank & judge by code quality + diff) |
| `--trunk <mode>` | `auto` | `auto` (use live session if non-empty else Scout), `scout` (`--fresh`), or `live` (`--live`) |
| `--model <provider/id>` | active | Override model for swarm workers & judge (inherits current Pi model by default) |
| `--thinking <level>` | active | Override thinking level (`off\|minimal\|low\|medium\|high\|xhigh`) |
| `--apply` | `false` | Automatically apply the winning patch to the working tree (interactive prompt otherwise) |

### LLM tool (`fork_swarm`)

Pi can also invoke the `fork_swarm` tool autonomously when you ask it to compare multiple implementations or run an evolutionary search over candidate fixes.

## Standalone Export

This directory is strictly compartmentalized — it imports **only** Node.js built-ins and Pi's host-provided peer packages (`@earendil-works/pi-*`, `typebox`), with zero references to the parent monorepo. To export it as a standalone repository:

```bash
git subtree split --prefix=packages/pi-fork-swarm -b export-pi-fork-swarm
```

## Development & Tests

```bash
cd packages/pi-fork-swarm
npm test
```
