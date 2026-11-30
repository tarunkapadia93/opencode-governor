# Limitations and unsupported paths

## What the governor cannot enforce

- **Model reasoning or code quality.** It constrains tool execution and
  information flow, not correctness. Acceptance criteria still belong to the
  task and the reviewer.
- **Final user-facing completion.** OpenCode v2 has no "before completion"
  hook. On root idle the governor can inject a continuation and checkpoint, but
  a user can still stop the session. Evidence gates are enforced for the
  governor's own continuation/completion path, not as a veto over the user.
- **Non-hook execution paths.** Direct file edits by a human, or a custom tool
  that bypasses the OpenCode tool executor, cannot be counted. All built-in
  native tools, MCP tools, Code Mode nested calls, and the outer `execute` call
  do pass through `execute.before`/`execute.after`.
- **Token exactness.** The default tokenizer is `estimate:chars4` (characters
  / 4). It is labeled `estimate:*` in errors and artifact metadata. Integrators
  can supply a real tokenizer via the module constructors; the plugin keeps
  the estimate to stay dependency-free.
- **Delegation scheduling.** `serial-subagents` owns concurrency. The governor
  counts delegation events and child returns but does not queue or cancel
  children. Its installed copy still reads `input.callID` while v2 hooks expose
  `id`; concurrency still works via its fallback path, but the governor does
  not rely on that field.
- **Compaction implementation.** With DCP installed, `compactMode: "auto"`
  never requests or replaces compaction; DCP owns it. The governor only adds
  compact checkpoints as instruction entries and mirrors. In `request` mode it
  may request native compaction and provide a checkpoint summary when DCP is
  absent (or when explicitly overridden).
- **In-process state visibility.** State lives in `ctx.storage`. The CLI reads
  checkpoint mirrors written to `.opencode/governor/checkpoints/` rather than
  the live plugin state; if a mirror is missing, use `checkpoint show` from a
  session where the plugin has written one.

## Deliberate non-goals

- No reverse proxy, inference-process replacement, or KV-cache duplication.
- No global forced JSON output and no replacement of native tool calling.
- No second scheduler, memory system, graph analyser, or documentation engine.
- No new runtime npm dependencies.

## Failure modes handled

- The parent cycle resets on root idle as well as child return, so a small or
  mid-sized model cannot be permanently locked out after N tool calls.
- `memory`, `mcp__*` and other configured exempt tools never consume cycle or
  subagent budgets; a missing **required** plugin or an internal governor fault
  makes enforcement fail open (observe mode). Delegation-limit errors are not
  suppressed by exemptions.

- A tool that fails after `execute.before` still consumes budget; a rejected
  call does not execute.
- Duplicate idle events do not reset the parent cycle twice.
- A child with outstanding background work does not grant a fresh parent cycle.
- Truncated output always keeps a retrievable artifact ref and file parts.
- Manifest path traversal and unapproved destructive scripts are rejected.
- Completion continuations are capped and skipped while background work runs.

## Verification

All claims above that concern enforcement are covered by automated tests in
`tools/opencode-governor/test/`. Run `node --test test/*.test.ts` from that directory.
