# pi-fork-swarm

A [Pi](https://github.com/earendil-works/pi-coding-agent) extension that runs multiple coding agents in parallel on the same task, tests their patches against each other, and lets you inspect and apply the winner.

Works with any model configured in Pi (Claude, OpenAI, Mistral, Gemini, local servers). Zero npm dependencies. Requires Node >= 22.6.

## When to use it

Skip this for straightforward tasks. If a single agent solves your bug in one pass, a swarm is ~3× slower and ~3× more expensive for the same result.

Use it on multi-file bugs, refactors, or tasks where a single agent gets stuck in a loop or settles on a partial fix.

## How it works

1. **Shared prefix via Pi session forking:** Workers either fork from your current Pi session (`--live`) or from a short read-only scout pass. Because every branch starts from the same message history and tool schema, the provider reuses the prompt cache (~90%+ cache hit rate) instead of re-processing the repo for every worker.
2. **Isolated git worktrees:** Each worker runs in its own temporary detached git worktree. Your working tree is untouched until you review and apply a patch.
3. **CodeEvolve refinement & cross-testing:** The loop borrows from [CodeEvolve](https://arxiv.org/abs/2510.14150): instead of keeping only one best patch, it maintains an archive of distinct passing solutions across different approaches so search doesn't collapse onto a single local minimum. In follow-up rounds, workers either deepen an existing branch or combine ideas from separate lineages. Before a blind judge ranks the finalists, each candidate's production diff is run against the other candidates' newly written tests so behavioral regressions show up as concrete test failures.
4. **Review & apply:** Prints the winning diff, why it beat the other finalists, and prompts before applying anything to your checkout.

## Install

```bash
# From GitHub
pi install git:github.com/0xLaurenzo/pi-fork-swarm

# Or try once from a local clone without changing Pi settings
pi -e ~/personal-projects/pi-fork-swarm
```

## Quick start

```text
# Optional: generate .pi/swarm.json with your repo's test/check commands
/swarm init

# Run on a hard task (--live reuses your current session context)
/swarm --live Fix the race condition in connection pool teardown
```

To configure constraints, test commands, or worker budgets up front, run `/swarm plan <task>` to save a reusable plan in `.pi/swarm-plans/`, then run `/swarm --plan <name> --live`.

## Options & telemetry

- **Mixed models:** Configure separate `model` (scout/coordinator), `workerModel`, and `judgeModel` in `.pi/swarm.json` if you want a stronger judge with cheaper workers.
- **Run stats:** Runs append wall time, cost, cache hits, and git/PR outcomes to `.pi/swarm-telemetry.jsonl`.
  ```text
  /swarm stats
  /swarm stats --sync --provider github
  /swarm rate good   # or: edited | reverted
  ```
- **Cleanup:** Temporary worktrees are removed automatically on finish or Ctrl+C.

## Development

```bash
npm test
```
