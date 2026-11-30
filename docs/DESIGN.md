# OpenCode Governor ? Design

Runtime policy, budgets, delegation, inspection, evidence, and continuity for OpenCode v2.

## Goals

- Enforce model-independent execution budgets with deterministic, machine-readable rejections.
- Make delegation structured and bounded: depth, children, handoff size, task-total calls.
- Prefer reusable inspection scripts over ad-hoc exploration; keep destructive actions gated.
- Require evidence, not prose, before a task can be declared complete.
- Persist compact checkpoints that survive compaction and restart without replaying the transcript.
- Own concurrency and loop detection natively; integrate with DCP, opencode-mem, graphify, Context7 and Superpowers instead of replacing them.

## Non-goals

- No model, inference proxy, KV-cache, or tokenizer replacement.
- No duplicate compaction engine; DCP/OpenCode own compression.
- No global forced JSON output; only handoff blocks and policy files are structured.
- No replacement of native tool calling, MCP, or Code Mode.

## Verified runtime facts (OpenCode v2.4.2)

Source: `anomalyco/opencode` tag `v2.4.2`, plus the installed `@opencode/plugin` types.

1. **Single interception point.** `packages/core/src/tool.ts` `run()` calls `beforeExecute()` then `executeTool()`. `beforeExecute` triggers `tool.execute.before`; `executeTool` triggers `tool.execute.after` for both success and `Tool.Error`.
2. **Code Mode is covered.** `packages/core/src/codemode/tool.ts` gives every nested call its own `CallID` and calls the injected `executeTool` with `codemode: true`. That executor is the same `run()` path, so nested calls fire both hooks. The outer `execute` call also fires hooks with `codemode: false`.
3. **Only `execute.before` can reject.** A thrown/rejected Promise is adapted to `Tool.Error` and fails only that call (`packages/plugin/src/promise/adapter.ts`). `execute.after` can replace a completed result or an error, but cannot un-run the tool.
4. **Hook event shape.** `{ tool, info?, codemode, sessionID, agent, messageID, id, input }`; after adds `status: "completed" | "error"` and `result`/`error`. The call id is `id`, not `callID`.
5. **Session hierarchy.** `ctx.session.get({ sessionID })` returns `Session.Info` with `parentID`. Walking `parentID` yields depth and root task. `ctx.session.hook("experimental.idle", { sessionID, background })` fires before a session goes idle and lists running descendants' work.
6. **Durability.** `ctx.storage.get/set/remove/scan` stores JSON by key. `ctx.session.instructions.entry.put/list/remove` stores JSON rendered into system context as `<context key="...">...</context>` (max 256 KiB per entry). Entries survive compaction because they are instructions, not messages.
7. **Compaction.** `ctx.session.compact({ sessionID })` requests native compaction at the next step boundary. DCP (`opencode-dcp`) registers `context` and `compaction` hooks and also rewrites subagent results; the governor must not run a second compression engine.
8. **Evidence metadata.** The shell tool returns `result.output.exitCode` and `result.metadata.status`; file tools return `metadata.files`. These are the primary evidence inputs.

## Architecture

```
execute.before --> ExecutionGovernor --> reject (Tool.Error) or allow
                   +- resolve session tree (parentID walk)
                   +- count attempt (cycle, task total)
                   +- delegation checks (depth, children, handoff)
                   +- inspection/destructive policy
execute.after  --> ToolOutputGovernor (truncate + artifact ref)
                   HandoffGovernor (subagent result budget)
                   EvidenceRecorder (command, exit code, files)
execute.before --> ConcurrencyGuard (maxConcurrentSubagents, GOV_CONCURRENCY_LIMIT)
                    LoopDetector (repeat signatures, GOV_LOOP_DETECTED)
session.context --> AttentionPolicy (token estimate, nudge, compaction request)
                     CheckpointManager (inject resume checkpoint)
session.idle   --> child return => reset parent cycle
                   root completion => EvidenceValidator gate => synthetic continue
```

### Modules

| Module | Responsibility |
| --- | --- |
| `policy.ts` | Versioned JSON load, validation, defaults + agent/task overrides, immutable snapshot |
| `errors.ts` | Stable `GOV_*` codes, JSON payload in the thrown error message |
| `tokens.ts` | Tokenizer interface, approximate chars/4 default (labeled), truncation by token budget |
| `state.ts` | Task/session/cycle/delegation/evidence state, keyed mutex, memory + `ctx.storage` persistence |
| `budget.ts` | ExecutionGovernor: parent cycles, subagent task budget, task total, depth, children, delegation exemption, reset |
| `handoff.ts` | Structured handoff validation, size enforcement, prompt reduction, output cap |
| `output.ts` | Tool output truncation with artifact refs; never treats success as validation |
| `artifacts.ts` | Content-addressed artifact store under `.opencode/governor/artifacts` (test-injectable root) |
| `inspection.ts` | Script manifest discovery, read-only/destructive execution, timeouts, JSON compaction, temp cleanup, promotion |
| `evidence.ts` | Evidence records + workflow gates per task profile (Android build/test/AIDL/JNI/ADB/lifecycle/manual logs) |
| `checkpoint.ts` | Compact checkpoint build/render/save/resume; instruction entry + storage |
| `attention.ts` | Context token estimate, proactive nudge, compaction frequency, handoff to DCP/native compaction |
| `concurrency.ts` | Subagent concurrency guard; replaces `local.serial-subagents` |
| `loop.ts` | Text/tool-call repetition detection; replaces `local.loop-breaker` |
| `plugin.ts` | Promise plugin `setup(ctx)`: load policy, register hooks, durable state, idle gate, cleanup |

### Concurrency, loop and nudges

`concurrency.maxConcurrentSubagents` (default 1) is enforced in `execute.before`
with `GOV_CONCURRENCY_LIMIT`; locks release on idle/error. `loop` detects three
identical tool signatures or repeated text via the `context` hook (chat hook
disabled); stage 1 injects a STOP/objective prompt, stage 2 writes a checkpoint
plus handover and hands back. At `attention.nudgeAt` (0.6) the governor writes
`governor.context-nudge`, rate-limited by `nudgeCooldownCalls` (5). Approved
ruling: DCP is authoritative for compaction only; the nudge is informational
and is still emitted in DCP/external mode.

## Retirement and backups

The installer copies `global.opencode.zip`, `project.opencode.zip`,
`serial-subagents.ts` and `loop-breaker.ts` into
`.opencode/governor/backups/<timestamp>/` before changing anything. It is
idempotent and `-Force` overwrites the backup set; originals are never deleted.
The legacy plugins are disabled with `plugins: ["*", "-local.serial-subagents",
"-local.loop-breaker"]`. If a config disable proves ineffective, move the two
files into the backup folder as a fallback.

## Budget semantics

| Scope | Default | Counted | Exempt | Reset |
| --- | --- | --- | --- | --- |
| Parent cycle | 5 | every non-delegation tool attempt, including failures | `subagent`, `task` | child session idle (child "returns") |
| Subagent task | 5 | every tool attempt in that child session, including failures | none | never (new child = new budget) |
| Task total | 0 (unlimited) | every attempt in the root task tree | none | never |
| Delegation depth | 2 | child depth = parent depth + 1 | ? | ? |
| Children | 4 per parent | new delegation calls without a reused `sessionID` | ? | ? |

Rejected attempts are counted before the limit check, so a rejected sixth call is an attempted call. A rejection never executes the tool. Delegation is allowed after the normal cycle is exhausted; it still counts toward the task total. Depth is measured from the root session (root = 0). A self-recursive delegation (same agent + same objective hash as an ancestor) is rejected.

### Error format

`execute.before` throws `Error` whose message is:

```
GOV_BUDGET_EXCEEDED {"code":"GOV_BUDGET_EXCEEDED","scope":"parent-cycle","sessionID":"ses_...","limit":5,"used":5,"agent":"build","hint":"delegate or wait for a child to return"}
```

The prefix is stable and the JSON payload is machine-readable. No custom error classes cross the plugin boundary; the adapter only preserves the message.

### Handoff

Delegation prompts may include a fenced `handoff` JSON block:

```json
{"objective":"...","workPerformed":"...","filesChanged":["..."],"findings":["..."],"evidenceRefs":["..."],"tests":[{"command":"...","result":"..."}],"risks":["..."],"nextAction":"..."}
```

- `handoff.maxInputTokens` enforced on the whole prompt (default 1200).
- `handoff.requireFields` (`warn` default, `enforce` optional) checks the eight fields. `warn` appends a compact template reminder to the prompt; `enforce` rejects.
- `handoff.maxOutputTokens` caps the subagent result content (default 900). Mode `auto` leaves subagent result compression to DCP when DCP is active; `governor` always caps.
- Artifact refs (`artifact://`, file paths) are preserved in truncation.

### Inspection

- Manifest: `tools/opencode-governor/scripts/manifest.json` lists scripts with `name`, `path`, `description`, `readOnly`, `timeoutMs`, `args`.
- Runner executes only manifest entries (no arbitrary paths), from the project root, with `child_process.spawn` and `shell: false` where possible. Destructive scripts require `inspection.allowDestructive: true` and are rejected otherwise.
- Output is parsed as JSON when possible; the runner returns a compact summary plus `stdoutPath`/`stderrPath` refs. Non-JSON output is truncated. Exit code and stderr are always reported.
- Temporary scripts live under `.opencode/governor/tmp`; `cleanup()` removes them at session idle. `promote(tmpPath, name)` copies a temp script into the scripts directory and updates the manifest; promotion is explicit.
- `success: true` from a script is recorded as `inspection` evidence only. Validation evidence requires a recognized build/test/AIDL/JNI/ADB command with a zero exit code or a script that emits `governorEvidence` with `kind: "validation"`.

### Evidence and completion

- `EvidenceRecorder` classifies shell results by command regex and exit code; file edits record changed paths.
- Workflow gates are conditional: `.aidl` changes ? AIDL consistency; `jni/`, `native/`, `.cpp/.c` ? JNI/build; Android profile ? build + test; `manualLogs` gate only when configured. Graphify/Context7/memory/skill use can be required by a gate when a task profile says so, but is never a fixed sequence.
- At `experimental.idle` on the root session, if required gates are missing and `evidence.enforce` is on, inject a synthetic continuation listing the missing gates (bounded by `evidence.maxContinuations`, default 3). If the limit is reached, persist a failed completion record and allow idle. Prose cannot satisfy a gate.

### Checkpoints and DCP

- Checkpoint JSON: `v`, `taskID`, `sessionID`, `objective`, `acceptanceCriteria`, `cycle`, `files`, `findings`, `evidence`, `tests`, `questions`, `remaining`, `nextAction`, `updatedAt`.
- Saved to `ctx.storage` under `governor:v1:checkpoint:<taskID>` and injected as instruction entry key `governor.checkpoint` (value is compact markdown, trimmed to `checkpoints.maxTokens`).
- Written on evidence changes and at idle; refreshed before a compaction request. `attention.compaction` defaults to `external` when DCP is active (`ctx.plugin.list()` contains `opencode-dcp`), otherwise `request` at the configured threshold and frequency.
- Resume: `bin/governor.mjs checkpoint show --task <id>` and `resume --task <id>` print a compact rehydration prompt. The plugin also restores the latest checkpoint into a new session when the task id is provided via `GOVERNOR_TASK_ID` or policy `taskID`.

### Security

- Default read-only inspection; destructive scripts require explicit policy and are logged.
- Script paths are resolved under the approved scripts directory; symlink escapes are rejected by `realpath` containment.
- Artifacts are written under the project `.opencode` directory with sanitized names; no user-controlled path joins without containment checks.
- Tool output truncation preserves file/image parts and artifact refs; it never silently deletes the only copy of evidence.
- Policy validation fails closed for unknown versions and invalid limits; a malformed policy falls back to safe defaults and logs a governor error.

### Bypass analysis

| Path | Covered? | Why |
| --- | --- | --- |
| Native tools (`read`, `edit`, `grep`, ...) | Yes | registered tools go through `run()` |
| MCP tools | Yes | MCP tools are registered in the same registry |
| Code Mode nested calls | Yes | `codemode/tool.ts` calls the same executor with `codemode: true` |
| Outer Code Mode script | Yes | the `execute` tool itself fires hooks |
| `subagent` / `task` | Yes, separately | hooks fire; delegation budgets apply; concurrency is governor-owned |
| Batch-style multi-call scripts | Yes | each nested call gets its own hook event |
| Tool retries | Yes | each attempt is a new hook event |
| Model-level text claims | No | no final-answer hook; mitigated by idle evidence gates + continuation |
| Tools invoked outside the plugin host | No | out of process; document as unsupported |

### Test map

1. sixth call rejected
2. failed calls count
3. parent cycle reset on child idle
4. delegation limits (children + depth)
5. independent child budget
6. depth limit
7. handoff size
8. tool output truncation with refs
9. script reuse
10. temp script cleanup
11. script failure reporting
12. destructive script block
13. checkpoint + recovery
14. MCP/native/Code Mode/subagent bypass prevention
15. completion gates (prose does not pass)
16. same workflow across model/agent profiles

## Limitations

- `experimental.idle` is experimental; if it is unavailable, completion gates degrade to advisory checkpoints.
- The governor cannot force a model to stop or change its final prose; it can only reject tools and continue the turn.
- Token counts are approximate unless a tokenizer is injected; the default is labeled `estimate:chars4`.
- DCP owns subagent-result compression when active; governor output caps are then limited to its own tool results.
- Policy is loaded at plugin setup; restart OpenCode after editing the policy file (a reload hook is future work).
