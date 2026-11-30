# Merge serial-subagents + loop-breaker into Governor - Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Absorb `serial-subagents` (concurrency) and `loop-breaker` (loop detection) into `tools/opencode-governor` as one install, policy-configurable, no duplicate/conflicting implementations, with proactive context nudges.

**Design rationale / exact values:** see `2026-11-30-merge-serial-loop.md` (approved). This file turns that design into bite-sized TDD tasks. All tasks live in `tools/opencode-governor/` (single-folder bundle). Node 24 type stripping + `node:test`, no runtime npm deps, all errors `GOV_*`, internal faults fail open.

**Execution order:** Tasks 1 -> 1b -> 2 -> 3 -> 4 -> 5 -> 6 -> 7 -> 8. One worker at a time; each task is a fresh narrow prompt. Every task MUST show red output before implementing and green after.

---

## Task 1 - Policy namespaces and config defaults

Files: `src/policy.ts`, `governor.policy.json`, `test/policy.test.ts` (create if absent).

- [ ] Write failing tests: default `budgets.delegation.maxChildrenPerParent === 50`; `concurrency` defaults `{enabled:true,maxConcurrentSubagents:1,subagentTools:["subagent","task"],releaseOnIdle:true,releaseOnError:true}`; `loop` defaults with `minTextChars:0`,`minTextLines:0`,`detectSingleLine:true`,`chatHookEnabled:false`; `attention.nudgeAt===0.6`, `attention.nudgeCooldownCalls===5`; invalid values produce `GOV_POLICY_INVALID`. Run `node --test test/policy.test.ts` and capture RED.
- [ ] Add `ConcurrencyPolicy`, `LoopPolicy` interfaces, extend `AttentionPolicy` with `nudgeAt`/`nudgeCooldownCalls`, add `concurrency`/`loop` to `PolicyCore` and `DEFAULT_POLICY`; keep `dependencies` out of `CORE_KEYS`; validation allows `activeContextTokens===0`. Change `maxChildrenPerParent` default 4 -> 50.
- [ ] Update `governor.policy.json` with new keys and `maxChildrenPerParent: 50`; preserve the actual raised `parentCycle`/`subagent` limits in the file (worker found 999/100, not the 200/50 stated in the handoff).
- [ ] Run `node --test test/policy.test.ts` -> GREEN; `node bin/governor.mjs policy validate` -> exit 0.

## Task 1b - Fix pre-existing integration test isolation

`integration.test.ts:164` ("checkpoint compaction is governor-owned only when DCP is absent") fails on baseline: `ctx.compacts` is `[]`, expected `['ses_root']`. Worker confirmed failure predates Task 1. Likely cause: the harness does not isolate `GOVERNOR_CONFIG_HOME`, so the real global config (which lists `opencode-dcp`) makes `dcpActive` true and compaction is suppressed - same isolation pattern already used in `test/dependencies.test.ts` / `test/fallback.test.ts`.

- [ ] Reproduce RED with `node --test test/integration.test.ts`; confirm failure is exactly this case.
- [ ] Isolate config in the `harness()` helper (set/restore `GOVERNOR_CONFIG_HOME` to an empty temp dir per test), matching the existing pattern; no source-logic changes.
- [ ] Targeted test -> GREEN; full `node --test test/*.test.ts` -> exit 0 with all tests passing.

## Task 2 - `src/concurrency.ts` concurrency guard

File: `src/concurrency.ts` (new), `test/concurrency.test.ts` (new).

- [ ] Write failing tests: first `subagent` call allowed, second while first active throws `GOV_CONCURRENCY_LIMIT` from `before()`; `callID` replay idempotent; `after()` releases; `releaseOnError`/`releaseOnIdle` clear stale locks; over-limit payload has `code`/`scope`/`limit:1`/`used`; internal fault throws nothing (fail-open). Run targeted test -> RED.
- [ ] Implement `ConcurrencyGuard` with `before(event)`, `after(event)`, `release(sessionID?)`, `Map<string,Set<string>>` keyed by parent sessionID + callID, no queue, `maxConcurrent` from policy clamped `>=1`, `OPENCODE_MAX_SUBAGENTS` override, message `CONCURRENCY_LIMIT (N): Maximum of N active subagent(s) allowed at once...` inside a `GOV_*` payload via existing error helper.
- [ ] Targeted test -> GREEN; full `node --test test/*.test.ts` still exit 0.

## Task 3 - `src/loop.ts` loop detector

File: `src/loop.ts` (new), `test/loop.test.ts` (new, detection-level cases only).

- [ ] Write failing tests: 3 identical tool-call signatures in window trip stage 1; different args in window do not; window evicts old signatures; single repeated line trips with `minTextChars:0`/`detectSingleLine:true`; long-text repeat trips; `stage(sessionID)` increments escalation stage; `reset(sessionID)` clears history; internal fault returns no-trip (fail-open). Run targeted test -> RED.
- [ ] Implement `LoopDetector` with `observeTool(tool,args,sessionID)`, `observeText(text,sessionID)`, `reset(sessionID)`, `stage(sessionID)`. Signature `` `${tool}::${JSON.stringify(args)}` ``; text fingerprint `slice(0,fingerprintChars)` with `maxChunks` cap; thresholds entirely from policy; trip returns `{tripped:true,stage}` and clears detection history; `GOV_LOOP_DETECTED` payload emitted by caller (plugin), not the module.
- [ ] Targeted test -> GREEN; full suite exit 0.

## Task 4 - Wire concurrency + loop into plugin hooks

File: `src/plugin.ts`, `test/loop.test.ts` (extend with hook-level cases).

- [ ] Write failing tests using `fakeContext`: concurrency gate enforced via emitted `execute.before`/`execute.after`; loop stage 1 rejects repeating call with `GOV_LOOP_DETECTED` + injects `session.prompt` containing STOP + objective directive; stage 2 writes checkpoint + handover file with first-write-wins objective and injects hand-back prompt; text repetition detected via `context` hook messages; no chat hook required; internal fault fails open. Run targeted test -> RED.
- [ ] Import/initialize `ConcurrencyGuard` and `LoopDetector` in `setup`; call guard `before`/`after` at `execute.before`/`execute.after`; call loop `observeTool` in `execute.before` and `observeText` in `context` hook; on trip, reject with `GOV_LOOP_DETECTED`, inject prompt(s), and on stage 2 write checkpoint/handover via existing managers; clear history via detector; suppress loop check for exempt/internal-fault paths; `ctx.chat?.hook` stub only when `loop.chatHookEnabled===true` (feature-detected, optional).
- [ ] Targeted test -> GREEN; full suite exit 0.

## Task 5 - Proactive context nudge

Files: `src/plugin.ts` (or `src/attention.ts` if cleaner), `test/attention.test.ts`.

- [ ] Write failing tests: at `nudgeAt` fraction of **detected** limit, one `session.instructions.entry.put` under key `governor.context-nudge` with used/max, remaining, directive; no nudge when limit `<=0`/unknown; `nudgeCooldownCalls` respected; suppressed when handover/compact fires same window; DCP/external mode still emits informational nudge; no hardcoded size; internal fault fails open. Run targeted test -> RED.
- [ ] Implement nudge in `context` hook using existing `detectContextLimit` result + tokenizer estimate; track last-nudge call count per session; emit instruction entry only when above threshold and cooldown elapsed; never call `session.compact`; wrap in try/catch fail-open.
- [ ] Targeted test -> GREEN; full suite exit 0.

## Task 6 - Installer retirement, backups, docs

Files: `install.ps1`, `docs/BUNDLE.md`, `docs/POLICY.md`, `docs/DESIGN.md`, `config/AGENTS.sample.md`, `docs/INSTALL.md`.

- [ ] Pre-check (read-only): confirm exact disable key syntax for auto-discovered plugins by reading installed plugins and OpenCode V2 docs; choose working form, note fallback = move files into backup folder.
- [ ] Back up `global.opencode.zip`, `project.opencode.zip`, and the two `.ts` plugins to `.opencode/governor/backups/<timestamp>/`. Installer idempotent + `-Force` overwrites backup set. Retire originals via config disable entries (do not delete source). Verify installer in temp dir and real project with `powershell.exe -NoProfile -ExecutionPolicy Bypass -File`.
- [ ] Update all docs so concurrency/loop ownership points at the governor; document new policy keys, nudge behavior, retirement/backups. No source logic changes in this task.
- [ ] Verify generated plugin + config tree in temp dir; full suite exit 0.

## Task 7 - File-format hygiene (ASCII / UTF-8 / LF / no BOM)

User requirement (with clarification): "enforce pure ASCII utf-8 LF no BOM files... even in general change stick to utf-8 no bom pure ASCII" and "only file writes (the LF rule applies)". So: **UTF-8 / no BOM / pure ASCII on every change and tool input; LF line endings required only for file writes.** Fixed convention, NO policy tuning knobs, one small module on existing hooks.

Files: `src/hygiene.ts` (new), `test/hygiene.test.ts` (new), `src/plugin.ts` (wire only), one docs note in `docs/POLICY.md` / `docs/BUNDLE.md`.

- [ ] Write failing tests FIRST: BOM (`\uFEFF`) rejected and non-ASCII code point (`>0x7F`) rejected with line number in **every** tool input including prompts/commands; `\r` (CRLF or lone CR) rejected **only** for file writes, not for general tool inputs; clean ASCII + LF accepted for writes; UTF-8 byte validation of existing files; write-like tool events (`write`, `edit`, `patch`) validated at `execute.before` with `GOV_FILE_FORMAT` payload; nested Code Mode write events validated; internal fault fails open. Run `node --test test/hygiene.test.ts` and capture RED.
- [ ] Implement `src/hygiene.ts`: `checkText(text, label, requireLf = false)`, `checkFile(path, requireLf = false)`, `assertToolInput(input)` (ASCII/UTF-8/no-BOM only), `assertFileWrite(input)` (adds LF check), all fixed defaults, all errors `GOV_FILE_FORMAT`, no new deps, fail-open on internal faults. Reuse existing `governorError` helper for structured payloads.
- [ ] Wire `assertToolInput` into `src/plugin.ts` `execute.before` for every tool call before counters; call `assertFileWrite` only for write-like tools; use `checkText`/`checkFile` for governor-written text (mirrors, handovers, generated plugin) so the governor follows its own rule.
- [ ] Targeted test -> GREEN; full suite exit 0.

## Task 7b - Artifact scoping and pruning

User request: "add a artifacts pruning and also keep it under per session_id/title folder rather then dumping it like that this single run has 109 files generated in last hour or so". The 109 files are all in `.opencode/governor/artifacts/tool/`.

Files: `src/artifacts.ts`, `src/output.ts`, `src/handoff.ts`, `src/plugin.ts`, `src/policy.ts`, `governor.policy.json`, `test/artifacts.test.ts` (new), `bin/governor.mjs`, one docs note in `docs/POLICY.md`.

- [ ] Write failing tests FIRST in `test/artifacts.test.ts` using temp dirs: scoped save writes to `<artifactDir>/<kind>/<sessionID>/<title>/<stamp>-<id>.<ext>`; unscoped `save()` keeps the existing path (backward compatible); `safe()` sanitization of sessionID/title; traversal attempt rejected; age-based pruning removes only files older than `maxAgeDays`; per-session folder capped at `maxFilesPerSession` keeping newest; total cap `maxFilesTotal`; `dryRun` reports without deleting; disabled pruning is a no-op; internal faults fail open. Run targeted tests and capture RED.
- [ ] Extend `ArtifactStore.save(kind, id, value, scope?: readonly string[])` to append sanitized scope segments under `kind`; extend `ArtifactStore.prune(options)` to walk only inside the store root and return `{ removed, kept, dryRun, byFolder }` with a `now` override for tests. Add `output.artifactPruning` policy defaults `{ enabled: true, maxAgeDays: 7, maxFilesPerSession: 50, maxFilesTotal: 500, runOnIdle: true, dryRun: false }` plus validation, and preserve existing policy limits.
- [ ] Pass a session scope from `src/plugin.ts` to `ToolOutputGovernor`/`HandoffGovernor` (optional `sessionScope` callback): `[sessionID, title]` where title is a short slug of the first-write-wins task objective from state, or `untitled` when absent. Call `artifactStore.prune(...)` best-effort on root idle when `runOnIdle` is true; never let pruning faults block a tool or idle hook.
- [ ] Add CLI `artifacts prune [--dry-run]` (and `artifacts stats`) reading the same policy; document the layout and retention in `docs/POLICY.md`.
- [ ] Targeted test -> GREEN; full `node --test test/*.test.ts` exit 0; `node bin/governor.mjs policy validate` exit 0; CLI smoke test in a temp dir.

Ruling: pruning is retention-only (recoverability is lost by design, matching the user's intent); no automatic pruning existed before, and `inspect cleanup` remains scoped to inspection temp files.

## Task 8 - Final verification

- [ ] `node --test test/*.test.ts` -> exit 0 (all tests, including hygiene).
- [ ] `node bin/governor.mjs policy validate` -> exit 0; `node bin/governor.mjs deps` -> lists `mem`, `opencode-dcp`, MCP servers.
- [ ] `node bench/governor.bench.ts` -> no regression.
- [ ] `graphify update .` -> completes; confirm no unrelated tracked files changed.
- [ ] Report exact files changed + evidence; no commit (user commits).
