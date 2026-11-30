# OpenCode Governor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Build a committed OpenCode v2 runtime plugin that enforces per-agent execution budgets, structured delegation, script-first inspection, evidence gates, and durable checkpoints without duplicating serial-subagents, DCP, or memory.

**Architecture:** A Promise plugin registers `execute.before`/`execute.after`, `session.context`, `session.compaction`, and `experimental.idle` hooks. Small modules own policy, state, budgets, handoffs, output truncation, inspection, evidence, checkpoints, and attention. All state is JSON in `ctx.storage`; all enforcement has an automated test through a fake hook harness before real wiring.

**Tech Stack:** TypeScript executed by Node 24 type stripping (no enums/namespaces/parameter properties), Node built-in `node:test`, OpenCode v2 Promise plugin API, JSON policy. No runtime npm dependencies.

**Spec:** `tools/opencode-governor/docs/DESIGN.md`

## Global Constraints

- OpenCode v2.4.2 or newer; Node 24 for tests.
- No new runtime npm dependencies; Node built-ins only.
- No duplicate compaction, scheduling, memory, or graph logic.
- `execute.before` is the only rejection point; errors are `GOV_*` + JSON message.
- Every enforcement claim has a test in `tools/opencode-governor/test/`.
- Committed source lives under `tools/opencode-governor/`; `.opencode/` stays gitignored.
- Do not modify unrelated working-tree changes.

## Review Focus

- A tool that fails after `execute.before` must still consume budget; a rejection must not execute.
- Nested Code Mode calls and MCP/native tools must reach the same counter; the outer `execute` call also counts.
- A child that never returns must not grant the parent an infinite fresh cycle; reset only on child idle.
- Truncation must preserve a retrievable full output ref and never treat script success as validation.
- Completion gates must not loop forever or fire for subagents/while background work is running.

---

### Task 1: Policy, tokens, errors, artifacts

**Files:**
- Create: `tools/opencode-governor/package.json`
- Create: `tools/opencode-governor/governor.policy.json`
- Create: `tools/opencode-governor/src/errors.ts`
- Create: `tools/opencode-governor/src/policy.ts`
- Create: `tools/opencode-governor/src/tokens.ts`
- Create: `tools/opencode-governor/src/artifacts.ts`
- Test: `tools/opencode-governor/test/policy.test.ts`

**Interfaces:**
- `type Policy = { version: 1; budgets: BudgetPolicy; handoff: HandoffPolicy; output: OutputPolicy; inspection: InspectionPolicy; evidence: EvidencePolicy; checkpoints: CheckpointPolicy; attention: AttentionPolicy; agents: Record<string, PartialPolicy>; tasks: Record<string, PartialPolicy> }`
- `loadPolicy(input?: { path?: string; overrides?: unknown }): Promise<Policy>`; throws `PolicyError`.
- `resolvePolicy(policy: Policy, agent: string, task?: string): Policy`; precedence defaults < task < agent.
- `GovernorError(code: GovernorCode, payload: object): Error`; message `CODE {json}`.
- `estimateTokens(text: string): number`, `truncateToTokens(text, limit, tokenizer?): { text, tokens, truncated }`.
- `ArtifactStore(rootDir)` with `save(kind, id, value): Promise<{path, bytes, tokens}>` and `read(path)`.

- [x] **Step 1: Write failing tests** for default budget values (5/5/2/4), unknown version rejection, agent override precedence, `GOV_` message JSON, approximate tokenizer label, artifact round-trip.
- [x] **Step 2: Run `node --test test/policy.test.ts`**; expect module-not-found failures.
- [x] **Step 3: Implement the modules** with erasable TypeScript and Node built-ins only. Default policy values exactly: parent 5, subagent 5, depth 2, children 4, reset true, failures count, handoff input 1200, output 900, output tool 800, checkpoint 600, compaction external/auto.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit scoped files** with `feat(governor): policy and token foundations`.

### Task 2: State and ExecutionGovernor (tests 1-6)

**Files:**
- Create: `tools/opencode-governor/src/state.ts`
- Create: `tools/opencode-governor/src/budget.ts`
- Test: `tools/opencode-governor/test/budget.test.ts`
- Test: `tools/opencode-governor/test/helpers.ts`

**Interfaces:**
- `StateStore` with `load(key)`, `save(key, value)`, `update(key, fn)` (keyed mutex), memory default + `StorageStateStore(ctx.storage)`.
- `SessionNode = { sessionID, parentID?, agent, depth, rootID }`.
- `ExecutionGovernor` constructor `{ policy, state, resolveSession(sessionID): Promise<SessionNode>, now? }`.
- `before(event): Promise<Decision>` where `Decision = { action: "allow" } | { action: "reject"; error: Error }`.
- `after(event): Promise<void>`; `onChildIdle(sessionID): Promise<void>`.
- Tool name sets: delegation = `subagent`, `task`; everything else normal.

- [x] **Step 1: Write failing tests 1-6**: sixth call rejected; failed call still counted; child idle resets parent cycle; 5th child rejected when max 4; child has independent 5; depth 3 rejected when max 2. Also assert rejection does not call the fake executor.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement counter-before-check semantics**, delegation exemption, task-total, parent reset, child count, depth walk, self-recursion hash guard, and `GOV_` payloads.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): deterministic execution budgets`.

### Task 3: Handoff and tool output (tests 7-8)

**Files:**
- Create: `tools/opencode-governor/src/handoff.ts`
- Create: `tools/opencode-governor/src/output.ts`
- Test: `tools/opencode-governor/test/handoff.test.ts`
- Test: `tools/opencode-governor/test/output.test.ts`

**Interfaces:**
- `HandoffGovernor({ policy, tokenizer? }).before(event): Promise<{ action: "allow" | "reject"; error?; reducedPrompt? }>`.
- `parseHandoff(prompt): { present: boolean; fields: Record<string, unknown>; missing: string[] }`.
- `HandoffGovernor.afterSubagent(event, artifactStore): Promise<void>`; caps result content.
- `ToolOutputGovernor({ maxTokens, artifactStore, tokenizer? }).after(event): Promise<void>`; mutates `event.result.content`/`output`, returns ref marker.

- [x] **Step 1: Write failing tests**: oversized prompt rejected with `GOV_HANDOFF_TOO_LARGE`; missing fields warn-appends template; strict mode rejects; 4k-token tool output becomes bounded text + readable artifact path; file parts preserved.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement** fenced-JSON and heading parsing, size enforcement, artifact refs, content-array and string handling, image/file preservation.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): structured handoffs and output caps`.

### Task 4: InspectionRunner and CLI (tests 9-12)

**Files:**
- Create: `tools/opencode-governor/src/inspection.ts`
- Create: `tools/opencode-governor/scripts/manifest.json`
- Create: `tools/opencode-governor/scripts/android/inspect-aidl.mjs`
- Create: `tools/opencode-governor/scripts/android/inspect-jni.mjs`
- Create: `tools/opencode-governor/scripts/android/inspect-lifecycle.mjs`
- Create: `tools/opencode-governor/scripts/inspect/repo-status.mjs`
- Create: `tools/opencode-governor/bin/governor.mjs`
- Test: `tools/opencode-governor/test/inspection.test.ts`

**Interfaces:**
- `InspectionRunner({ rootDir, scriptsDir, tmpDir, policy, spawn? })` with `list()`, `run(name, args, { destructive? })`, `promote(tmpPath, name)`, `cleanup()`.
- Result: `{ name, exitCode, signal, timedOut, stdout, stderr, json?, stdoutPath, stderrPath, truncated, validation: false }`.
- CLI commands: `policy validate`, `inspect list|run|promote|cleanup`, `checkpoint show|resume`.

- [x] **Step 1: Write failing tests**: same manifest script reused across runs; temp script cleaned on `cleanup()`; failing script reports exit code + stderr; destructive script rejected unless policy allows; path traversal rejected.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement** manifest validation, spawn with timeout, JSON compaction, temp dir containment, promotion, CLI.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): script-first inspection runner`.

### Task 5: Checkpoints and attention (test 13)

**Files:**
- Create: `tools/opencode-governor/src/checkpoint.ts`
- Create: `tools/opencode-governor/src/attention.ts`
- Test: `tools/opencode-governor/test/checkpoint.test.ts`

**Interfaces:**
- `CheckpointManager({ state, storage, instructions?, policy, now? })` with `build(state)`, `save(checkpoint): Promise<void>`, `render(checkpoint): string`, `resumePrompt(taskID): Promise<string | undefined>`.
- Checkpoint fields exactly as DESIGN.md; trimmed to `checkpoints.maxTokens`.
- `AttentionPolicy({ policy, tokenizer?, dcpActive }).context(event): Promise<{ compact: boolean; tokens; limit }>`; `external` never compacts; `request` respects threshold + frequency.

- [x] **Step 1: Write failing tests**: checkpoint round-trip through storage; resume prompt contains objective, evidence, next action; instruction entry value is compact; external compaction does not call `compact`; request mode respects frequency.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement** checkpoint build/trim/render, storage key `governor:v1:checkpoint:<taskID>`, instruction entry key `governor.checkpoint`, attention decisions.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): durable checkpoints and attention policy`.

### Task 6: Evidence and completion gates (test 15)

**Files:**
- Create: `tools/opencode-governor/src/evidence.ts`
- Test: `tools/opencode-governor/test/evidence.test.ts`

**Interfaces:**
- `EvidenceRecorder({ state })` with `after(event)`, `recordFileChanges(event)`, `evidenceFor(taskID)`.
- `EvidenceValidator({ policy, state })` with `requiredGates(node, changedFiles)`, `missing(taskID, node)`, `completionMessage(missing, node)`.
- Gate ids: `build`, `test`, `aidl`, `jni`, `lifecycle`, `adb`, `manual-log`, `graphify`, `context7`, `memory`, `skill`.
- Detection uses shell `command` + `result.output.exitCode === 0`; inspection-only success never satisfies `build`/`test`.

- [x] **Step 1: Write failing tests**: failed build is recorded but does not satisfy build; zero-exit `gradlew assembleDebug` satisfies build; prose-only leaves test+aidl missing; `.aidl` change adds aidl gate; root completion message lists gates and is injected; subagent idle does not trigger root gate.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement** command classification, changed-file tracking, conditional Android gates, bounded continuation text.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): evidence-backed completion gates`.

### Task 7: Plugin wiring and bypass/profiles (tests 14, 16)

**Files:**
- Create: `tools/opencode-governor/src/plugin.ts`
- Create: `tools/opencode-governor/install.ps1`
- Test: `tools/opencode-governor/test/integration.test.ts`
- Test: `tools/opencode-governor/test/bypass.test.ts`
- Test: `tools/opencode-governor/test/profiles.test.ts`

**Interfaces:**
- Default export `{ id: "opencode-governor", setup(ctx): Promise<cleanup> }`.
- Setup registers `execute.before`, `execute.after`, `session.context`, `session.compaction`, `experimental.idle`; loads policy from `GOVERNOR_POLICY` or `tools/opencode-governor/governor.policy.json`; detects DCP via `ctx.plugin.list()`; resolves sessions via `ctx.session.get`; persists via `ctx.storage`.
- Installer writes `.opencode/plugins/opencode-governor.ts` re-exporting `../../tools/opencode-governor/src/plugin.ts` and prints next steps.

- [x] **Step 1: Write failing tests 14/16** using a fake ctx: native `read`, MCP `mcp__server__tool`, nested `codemode: true`, outer `execute`, and `subagent` all increment the expected counter; same event sequence under two agent/model profiles yields identical decisions.
- [x] **Step 2: Run tests**; expect failures.
- [x] **Step 3: Implement wiring, session resolution with fallback, idle child reset + root completion continuation, cleanup, installer.
- [x] **Step 4: Run tests**; expect pass.
- [x] **Step 5: Commit** `feat(governor): OpenCode v2 plugin wiring`.

### Task 8: Docs, Android example, benchmark, final verification

**Files:**
- Create: `tools/opencode-governor/docs/README.md`
- Create: `tools/opencode-governor/docs/INSTALL.md`
- Create: `tools/opencode-governor/docs/POLICY.md`
- Create: `tools/opencode-governor/docs/ANDROID.md`
- Create: `tools/opencode-governor/docs/LIMITATIONS.md`
- Create: `tools/opencode-governor/bench/governor.bench.ts`
- Create: `tools/opencode-governor/scripts/manifest.json` (final entries)

- [x] **Step 1: Write a benchmark** measuring 10k `before` decisions and 1k truncations; print p50/p95/ops.
- [x] **Step 2: Write install/policy/Android/limitations docs** with exact commands and policy keys.
- [x] **Step 3: Run `node --test`** for the whole suite; expect all pass.
- [x] **Step 4: Run the benchmark**; record results in README.
- [x] **Step 5: Run `graphify update .`** to refresh the knowledge graph; verify no unrelated files changed.
- [x] **Step 6: Commit** `docs(governor): install, policy, Android workflow, benchmark`.

## Self-review

- Spec coverage: budgets (Task 2), handoff (3), output (3), inspection (4), checkpoints/DCP (5), evidence/Android (6), policy/versioning (1), plugin wiring/install (7), docs/benchmark (8), tests 1-16 (2-7).
- Type consistency: `Policy`, `StateStore`, `SessionNode`, `Decision`, `ArtifactStore`, `Checkpoint` names are used consistently across tasks.
- Uncovered edge cases pinned in tests: rejected call must not execute; failed call counts; child idle only resets parent; file parts survive truncation; destructive/path traversal; prose-only completion.
