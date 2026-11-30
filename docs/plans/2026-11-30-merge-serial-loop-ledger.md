# Execution ledger - merge serial-subagents + loop-breaker

Plan: `docs/plans/2026-11-30-merge-serial-loop-impl.md`
Design: `docs/plans/2026-11-30-merge-serial-loop.md`

Rules: fresh implementer per task; red output captured BEFORE implementation; green after; review after each; no commits (user commits).

| Task | Worker | Status | Evidence |
| --- | --- | --- | --- |
| 1 policy | ses_dd41f369cffe39ny8nkLs9GsSW | done | RED 8/15 fail -> GREEN 15/15; policy validate 0; limits 999/100 preserved |
| 1b test isolation | ses_dd41f369cffe39ny8nkLs9GsSW | done | RED 2/5 fail -> GREEN 5/5; full suite 75/75 exit 0 |
| 2 concurrency | ses_dd414a6e2ffe9kZ6LmGM5WDii7 | done | RED module missing -> GREEN 9/9; full suite 84/84 exit 0 |
| 3 loop | ses_dd412be1dffeBjS7eg4gAjwDDX | done | RED module missing -> GREEN targeted 0; full suite 0; policy validate 0 |
| 4 wiring | ses_dd410924cffe0VqHGor4X6PSHn | done | RED 5 fail/2 pass -> GREEN 7/7; full suite 102/102 exit 0; policy validate 0; 8 files format-verified |
| 5 nudge | ses_dd4094c42ffeBj4udYgmMOnc89 | done | RED missing export -> GREEN 7/7; DCP/external ruling fixed with RED 2 fails -> GREEN; full suite 0; policy validate 0 |
| 6 installer/docs | ses_dd405b844ffe7jWj1Gz29wHlaE | done | backups `20261130T102440099Z` (4 files); config disables set; docs updated; 109/109 tests exit 0; policy validate 0; format OK; restart needed to confirm `deps` |
| 7 file hygiene | ses_dd402cbdbffe0HMBdMQKDobmAJ | done | RED to GREEN 11/11; full suite 120/120 exit 0; policy validate 0; 5 files format-verified |
| 7b artifacts scope/prune | ses_dd40000b2ffezYHGVqAQMHY14J | done | RED 1/10 pass -> GREEN 10/10; full suite 130/130; policy validate 0; 9 files format-verified |
| 8 verify | parent | done | full suite exit 0; policy validate 0 maxChildrenPerParent 50; deps mode full; format BAD 0 after normalizing 8 legacy files |

## Rulings

- New request (Task 7b): user reported ~109 artifact files dumped into `artifacts/tool/` in one hour and asked for per-`sessionID`/title folders plus pruning. Ruling: additive `scope?: readonly string[]` on `ArtifactStore.save` (old callers unchanged), policy `output.artifactPruning` with age/per-session/total caps and idle-time best-effort pruning, plus `artifacts prune|stats` CLI. Cost if wrong: older artifacts are deleted by design (recoverability lost), which is the stated intent.
- Worker budget: the reused worker hit `GOV_BUDGET_EXCEEDED` (subagent-task, used 103/100) with no files written. Ruling: dispatch fresh-context workers per task rather than raising the user's limits; reuse only for tiny read-only follow-ups. Cost if wrong: slightly more orchestration overhead; avoids repeating the open-mem failure class.

- Pre-check (Task 6): OpenCode V2 docs confirm `plugins: ["*", "-<id>"]` disable syntax; the two auto-discovered files explicitly declare `id: "local.serial-subagents"` and `id: "local.loop-breaker"` (`.opencode/plugins/serial-subagents.ts:59`, `loop-breaker.ts:104`). Use `-local.serial-subagents` / `-local.loop-breaker` as planned. Fallback (move files into backup folder) retained if config disable proves ineffective. Cost if wrong: old plugins stay active briefly; caught by fallback + `deps` check.
- New request (Task 7, clarified by user): UTF-8 / no BOM / pure ASCII on EVERY change and tool input; LF line endings required ONLY for file writes. Ruling: fixed convention in one `src/hygiene.ts` module with NO policy knobs (user said "does not need tuning"), hooked into existing `execute.before` plus governor-owned writes; `assertToolInput` checks ASCII/UTF-8/no-BOM, `assertFileWrite` additionally checks LF; errors are `GOV_FILE_FORMAT`; internal faults fail open. Strict ASCII is literal per request (non-ASCII content rejected with line number). Cost if wrong: legitimate non-ASCII edits get blocked and need a future opt-out; easily added later.
