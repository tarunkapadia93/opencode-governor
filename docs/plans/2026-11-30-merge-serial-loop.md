# Merge serial-subagents and loop-breaker into Governor

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Absorb `.opencode/plugins/serial-subagents.ts` and `.opencode/plugins/loop-breaker.ts` into `tools/opencode-governor` as one install, with policy-driven values and no duplicate or conflicting implementations.

**Architecture:** Two small modules (`src/concurrency.ts`, `src/loop.ts`) wired into the governor's existing `execute.before`/`execute.after` and `session.context` hooks. Text/thinking repetition is detected through the `context` hook, which already receives messages; the chat hook stays disabled by default. Old plugins are retired by the installer, not deleted by hand.

**Tech Stack:** TypeScript executed by Node 24 type stripping, `node:test`, OpenCode v2 Promise plugin API, JSON policy, no runtime npm dependencies.

**Context:** `.opencode/plugins/*.ts` are auto-discovered and untracked; repo-root backups are `global.opencode.zip` and `project.opencode.zip`. The `context` hook (`src/plugin.ts:567`) is documented and verified; `ctx.chat.hook("message.after")` is not confirmed by current docs.

## Global Constraints

- One install; after merge, no second plugin implements concurrency or loop detection.
- No new runtime npm dependencies; Node built-ins only.
- All errors are `GOV_*` with a JSON payload; internal faults fail open (never block execution).
- Both `concurrency` and `loop` are fully configurable from `governor.policy.json`; no hardcoded thresholds outside policy.
- Every behavior claim has a test in `tools/opencode-governor/test/`.
- Context awareness reuses `detectContextLimit(rootDir)` and the existing tokenizer; there is no hardcoded context size.
- No source edits or installer runs during documentation; this plan is approval-only.

---

## Section 1 - Goal / non-goals

**Goal:** native, policy-configurable concurrency and loop detection in the governor, with two-stage escalation that preserves the objective before compaction, plus proactive context nudges that give the model awareness of remaining budget.

**Non-goals:** reimplementing budgets, delegation, or the existing attention limit/compaction logic; queueing subagents; changing CLI unless tests require; committing zips or `.opencode/` files; depending on an undocumented chat hook; claiming a nudge can force compaction or a v2 hook can end a session.

## Section 2 - Policy namespaces (non-colliding)

Add two top-level keys to `PolicyCore` (`src/policy.ts:100-109`) and expose them in `governor.policy.json`. Neither collides with `budgets`, `dependencies`, `handoff`, `output`, `inspection`, `evidence`, `checkpoints`, or `attention`, nor with `delegation` subkeys (`maxDepth`, `maxChildrenPerParent`, `tools`, `blockSelfRecursion`, `src/policy.ts:29-34`).

```jsonc
"budgets": {
  "delegation": { "maxChildrenPerParent": 50 }
},
"concurrency": {
  "enabled": true,
  "maxConcurrentSubagents": 1,
  "subagentTools": ["subagent", "task"],
  "releaseOnIdle": true,
  "releaseOnError": true
},
"loop": {
  "enabled": true,
  "maxIdenticalToolCalls": 3,
  "maxSimilarTextRepeats": 2,
  "historyWindow": 10,
  "minTextChars": 0,
  "minTextLines": 0,
  "detectSingleLine": true,
  "fingerprintChars": 300,
  "maxChunks": 5,
  "chatHookEnabled": false
},
"attention": {
  "nudgeAt": 0.6,
  "nudgeCooldownCalls": 5
}
```

`maxChildrenPerParent` rises from 4 to 50 so orchestration can spawn many fresh workers; it remains the **cumulative** delegation count, independent of active-call concurrency. Concurrency keeps the current `DEFAULT_MAX_CONCURRENT=1` and `OPENCODE_MAX_SUBAGENTS` override (bounded to >=1). Loop thresholds keep the current 3/2/10/300/5 values; `minTextChars`/`minTextLines` drop to `0` and `detectSingleLine` is `true` so a single repeated line can trip detection - the old 60-char/30-char minimums were blockers, not requirements. `chatHookEnabled: false` keeps the verified path authoritative. `attention.nudgeAt` (fraction, default `0.6`) and `attention.nudgeCooldownCalls` (default `5`) extend the existing `attention` namespace; they reuse the detected limit and tokenizer and introduce no hardcoded size.

## Section 3 - Module boundaries

- `src/concurrency.ts`: `ConcurrencyGuard` with `before(event)`, `after(event)`, `release(sessionID?)`. State is an in-memory `Map<string, Set<string>>` keyed by parent `sessionID`; `callID` makes repeat hooks idempotent. Over-limit throws `GOV_CONCURRENCY_LIMIT` carrying the current `CONCURRENCY_LIMIT (N): ...` message; **no queue**. Wire into `src/plugin.ts:467` (`execute.before`) and `:529` (`execute.after`).
- `src/loop.ts`: `LoopDetector` with `observeTool(tool, args, sessionID)`, `observeText(text, sessionID)`, `reset(sessionID)`, and `stage(sessionID)`. It covers three patterns: repeated tool calls (signature `` `${tool}::${JSON.stringify(args)}` ``, consecutive count over `historyWindow`), repeated paragraphs/thinking text, and a single repeated line. Tool signatures come from `execute.before`; text/thinking comes from the **existing `context` hook** (`src/plugin.ts:567`), which already supplies messages. On trip, clear detection history so the model can recover. `ctx.chat?.hook` is feature-detected only when `loop.chatHookEnabled` is true; the default baseline needs no chat hook.

## Section 4 - Interaction, escalation, and rationale

- Active-call concurrency (1) and cumulative `maxChildrenPerParent` (50) measure different things; keep both, neither decrements the other. `subagent`/`task` stay exempt from cycle budgets; concurrency is the only active-call gate.
- Release on `execute.after` (success or error) and on idle/error per policy; stale locks must never latch a parent.
- **Stage 1:** reject the repeating tool call with `GOV_LOOP_DETECTED` and inject a `session.prompt` asking the model to STOP looping, restate the objective, and take a different action; clear detection history.
- **Stage 2:** on a further loop, write a checkpoint and handover preserving the first-write-wins objective, inject a prompt to stop and hand back to the user, and keep blocking the repeating pattern.
- Rationale: an unchecked loop consumes context until compaction erases the original objective. The checkpoint/handover is written **before** compaction and survives through the checkpoint instruction entry, so the resume objective is not lost.
- Honesty note: v2 exposes no hook that literally ends a session; "come back to me" is best-effort prompt injection plus the handover file. All internal faults are caught, logged to artifacts, and fail open.

## Section 4a - Context awareness / proactive nudge

Reuse existing behavior, do not redesign it: `detectContextLimit(rootDir)` reads `GOVERNOR_CONTEXT_TOKENS` then numeric context keys from global/project `opencode.json(c)`; the `context` hook (`src/plugin.ts:567`) estimates tokens with the existing tokenizer (label `estimate:chars4`); `attention.ts` already owns `handoverAt` (0.7) and `compactAt` (0.85), checkpoint instruction entries, and handover files.

- **Threshold:** when estimated usage reaches `attention.nudgeAt` (default 0.6) of the **detected** limit, emit one informational nudge. `limit <= 0` means unknown - never nudge, matching the existing no-limit guard.
- **Payload:** write a `session.instructions.entry.put` under its own key, e.g. `governor.context-nudge`, containing estimated used/max, remaining tokens, and a short directive: stay on the objective, checkpoint before drift, delegate, stop looping, be concise.
- **Rate limit / suppression:** respect `nudgeCooldownCalls`; suppress when a handover or compaction fires in the same window, so the model gets one clear signal. DCP/`compactMode` external stays authoritative - the nudge is informational only and never triggers compaction.
- **Safety:** internal faults are caught, logged to artifacts, and fail open; no new dependencies or hardcoded sizes.

## Section 5 - Installer / retirement

- Back up `global.opencode.zip`, `project.opencode.zip`, and both `.ts` plugins to `.opencode/governor/backups/<timestamp>/` before any change.
- Retire originals with config entries `-local.serial-subagents` and `-local.loop-breaker` in applicable `opencode.json(c)`; docs confirm `"plugins": ["*", "-name"]`. Do not delete source files during install.
- Installer must be idempotent and support `-Force` to overwrite an existing backup set.
- Update `docs/POLICY.md`, `docs/DESIGN.md`, and `config/AGENTS.sample.md` to point concurrency/loop ownership at the governor.

## Section 6 - Red-green verification

- `test/concurrency.test.ts`: second `subagent` call rejected while first active; `callID` replay idempotent; `execute.after` releases; error/idle release; over-limit emits `GOV_CONCURRENCY_LIMIT`; internal fault fails open.
- `test/loop.test.ts`: 3 identical signatures trip stage 1; different args within window do not; window evicts old signatures; single repeated line trips with `minTextChars: 0`/`detectSingleLine: true`; long-text repeat via `context` hook trips; stage 1 injects the STOP/objective prompt and clears history; stage 2 writes checkpoint + handover file (first-write-wins objective) and injects the hand-back prompt; no chat hook needed; internal fault fails open.
- `test/attention.test.ts`: nudge at threshold writes `governor.context-nudge` with used/max, remaining, and directive; no nudge when limit is 0/unknown; cooldown respected; not duplicated alongside a handover in the same window; DCP/external mode still emits the informational nudge; no hardcoded size; internal fault fails open.
- Commands (red first, then green):
  - `node --test test/concurrency.test.ts test/loop.test.ts test/attention.test.ts`
  - `node --test test/*.test.ts`
  - `node bin/governor.mjs policy validate`
  - `node bin/governor.mjs deps`

## Section 7 - Approval decisions

- Approve `maxChildrenPerParent` 4 -> 50 (cumulative) and both policy namespaces with the defaults above, including `detectSingleLine: true` and `chatHookEnabled: false`.
- Approve text detection through the existing `context` hook and three covered patterns (tool, paragraph/thinking, single line).
- Approve two-stage `GOV_LOOP_DETECTED` escalation with pre-compaction checkpoint/handover and best-effort prompts, acknowledging no v2 session-end hook.
- Approve config-only retirement of the two discovered plugins plus timestamped backups.
- Approve context-aware informational nudges via `attention.nudgeAt`/`nudgeCooldownCalls` and the `governor.context-nudge` instruction entry, reusing the detected context limit with no hardcoded size.
