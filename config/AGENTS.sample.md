# Agent workflow (sample)

Codebase-agnostic defaults for any OpenCode session -- Android, Linux, web, or
anything else. Copy or rename this file to `AGENTS.md` at the project root to
activate it. No model or context sizes are assumed.

## Why / when

- **sequential-thinking** - Use FIRST for root-cause analysis/debugging,
  multi-step planning, or multi-file edits. Map the root cause before proposing
  fixes; plan before touching code.
- **graphify** - For codebase, architecture or call-graph questions, query the
  knowledge graph before broad grep. Run `graphify update .` after code changes.
- **context7** - For library/framework/SDK/API docs, configuration and version
  migration, even for well-known libraries. Prefer it over generic web search.
- **superpowers skills** - Invoke via the `skill` tool, process skills first:
  `brainstorming` for new features, `systematic-debugging` for bugs,
  `test-driven-development` for code changes, and
  `verification-before-completion` before declaring work done.
- **governor / DCP / open-mem** - governor owns budgets, concurrency, loop
  detection, structured handoffs and evidence gates; DCP owns compaction only
  (the governor nudge is informational and still emitted); open-mem owns
  project memory. The old `local.serial-subagents` and `local.loop-breaker`
  plugins are retired and kept only in `governor/backups/<timestamp>/`.

## Default workflow

1. Load the relevant process skill before acting (brainstorm, debug, or TDD).
2. For bugs, think first: map the root cause, then propose a fix.
3. For codebase questions, query graphify before grep; refresh it after edits.
4. For library/API questions, fetch current docs with context7.
5. Make the smallest change that satisfies the task; keep handoffs structured.
6. Verify with real commands and cite evidence before saying "done".

Nothing here is Android-, Linux- or web-specific: it applies to any repository.
