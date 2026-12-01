# Policy reference

Version 1 JSON. The canonical file is
`tools/opencode-governor/governor.policy.json` - the only shipped policy. Set the optional `GOVERNOR_POLICY` environment variable to override it. Invalid versions, unknown keys,
wrong types, values below `-1`, thresholds above `1`, and invalid enums are rejected with
`GOV_POLICY_INVALID` plus a list of issues.

**Disabled convention:** every numeric policy limit or threshold accepts `0` or `-1` to mean
DISABLED (unlimited / feature off). Only finite values greater than `0` are active limits;
ratios may also be `1` (100% of the context window). Values below `-1`, thresholds above `1`,
wrong types and non-finite numbers remain invalid. This applies to budget limits, delegation
depth/children, concurrency, loop thresholds, attention thresholds, output/handoff/inspection
token caps, checkpoint cadence and evidence continuations.

Precedence: built-in defaults < policy file < `tasks.<profile>` < `agents.<agent>`.
Agent overrides win over task overrides. Overrides are deep-merged; arrays are
replaced, not concatenated.

Active-model context lookup is location-aware: `model.list` is queried with the
plugin's `location.directory` so location-specific `limit.context` values win.
Attention thresholds resolve as: session metadata `governorContextTokens`, env
`GOVERNOR_CONTEXT_TOKENS`, active model `limit.context`, explicit policy, then
UNKNOWN (0). Config-file detection is debug-only, never authoritative; when
UNKNOWN, no nudge, handover or compaction is emitted and stale nudge text is
cleared.

## output artifacts

Oversized tool and handoff results are written under `output.artifactDir`. Scoped
writes use `<artifactDir>/<kind>/<safe(sessionID)>/<safe(title)>/<stamp>-<safe(id)>.<ext>`
so each session/title owns a folder. The title is a short slug of the first
recorded task objective, or `untitled`. Unscoped writes keep the legacy
`<artifactDir>/<kind>/<stamp>-<id>.<ext>` layout. Path segments are sanitized to
letters, digits, `.`, `_` and `-`, trimmed of underscores, capped at 120
characters, and checked for containment; traversal attempts are rejected.

```jsonc
"output": {
  "artifactPruning": {
    "enabled": true,          // false disables all pruning
    "maxAgeDays": 7,          // remove files older than this (1+)
    "maxFilesPerSession": 50, // per scoped folder, keep newest (1+)
    "maxFilesTotal": 500,     // store-wide cap, keep newest (1+)
    "runOnIdle": true,        // best-effort prune on root idle
    "dryRun": false           // report without deleting
  }
}
```

Pruning is retention-only: removed artifacts are not recoverable. It walks only
inside the store root, ignores symlinks, and fails open on internal faults, so a
pruning error never blocks a tool call or idle hook. Use `governor artifacts
prune [--dry-run]` to run it manually and `governor artifacts stats` to count
files by folder.

## budgets

```jsonc
"budgets": {
  "parentCycle": {
    "limit": 30,             // 0/-1 disables; parent normal tool calls per cycle
    "resetOnChildReturn": true,
    "countFailures": true,   // failed and rejected attempts still count
    "exemptTools": ["subagent", "task"]
  },
  "subagent": { "limitPerTask": 0, "countFailures": true }, // 0/-1 = unlimited
  "taskTotal": { "limit": 300 }, // 0/-1 = unlimited; cumulative across all sessions
  "delegation": {
    "maxDepth": 2,                // 0/-1 disables the depth cap
    "maxChildrenPerParent": 0,    // 0/-1 = unlimited children
    "tools": ["subagent", "task"],
    "blockSelfRecursion": true // same agent + objective hash in the chain
  }
}
```

Delegation tools are exempt from the parent cycle but count toward the task
total and are checked against depth/children/recursion limits. A child return
(the child session going idle with no background work) resets the parent cycle
exactly once per child.

## dependencies

```jsonc
"dependencies": {
  "enabled": true,
  "requiredPlugins": [],   // missing => observe mode (no hard rejections)
  "optionalPlugins": ["opencode-dcp", "opencode-mem", "superpowers"],
  "optionalMcp": ["graphify", "context7", "sequential-thinking"]
}
```

Dependencies come from live plugin/MCP lists plus global and project `opencode.json(c)`; `GOVERNOR_CONFIG_HOME` overrides the global config location (used by tests).
The governor probes `ctx.plugin.list()` and, when exposed by the host, the MCP
server list at setup. Results are normalized (version suffixes stripped),
cached in `ctx.storage`-independent state, and mirrored to
`.opencode/governor/dependencies.json` for `governor deps`. A failed or missing
listing API is treated as "unknown", never as a fatal error. If a **required**
plugin is absent, enforcement fails open: calls are still counted but never
rejected.

## concurrency and loop (governor-owned)

```jsonc
"concurrency": {
  "enabled": true,
  "maxConcurrentSubagents": 1, // 0/-1 disables the cap (unlimited); enforced by the governor
  "subagentTools": ["subagent", "task"],
  "releaseOnIdle": true,
  "releaseOnError": true
},
"loop": {
  "enabled": true,             // loop detection owned by the governor
  "maxIdenticalToolCalls": 5,  // 0/-1 disables identical-tool detection
  "maxSimilarTextRepeats": 3,  // 0/-1 disables similar-text detection
  "minTextChars": 120,          // assistant text must be at least 120 chars
  "minTextLines": 0,            // multiline text may substitute 30 lines
  "detectSingleLine": true,     // only assistant-authored text is observed
  "chatHookEnabled": false     // context hook is used instead
}
```

The old `local.serial-subagents` and `local.loop-breaker` plugins are retired
by config disable entries; all thresholds above come from this policy. Stage 1
injects a STOP/objective prompt; stage 2 writes a checkpoint and handover.

The identical-tool signature is the tool name plus its raw argument content;
per-call IDs are intentionally excluded so repeated calls still count even when
each call has a unique ID. Different argument content (for example, distinct
line/ranges of the same file) remains distinct and does not trip. Assistant text
is still deduplicated by message id, so re-walking old messages cannot create a
false repeat.

## handoff

```jsonc
"handoff": {
  "mode": "warn",           // off | warn | enforce
  "maxInputTokens": 1200,   // 0/-1 disables the cap
  "maxOutputTokens": 900,   // 0/-1 disables the cap
  "outputMode": "auto",     // auto | governor | external
  "requiredFields": [
    "objective", "workPerformed", "filesChanged", "findings",
    "evidenceRefs", "tests", "risks", "nextAction"
  ]
}
```

- Oversized prompts are rejected with `GOV_HANDOFF_TOO_LARGE` before execution.
- `warn` appends the handoff template to the prompt; `enforce` rejects missing
  fields with `GOV_HANDOFF_INVALID`.
- Accepted formats: a fenced ```handoff JSON block or `## Heading` sections.
- `outputMode: "external"` leaves DCP in charge of subagent result compaction;
  `auto` does the same when DCP is detected.

## output, inspection

```jsonc
"output": { "maxToolTokens": 20000, "preserveFileParts": true, "artifactDir": ".opencode/governor/artifacts" }, // 0/-1 disables truncation
"inspection": {
  "scriptsDir": "tools/opencode-governor/scripts",
  "tmpDir": ".opencode/governor/tmp",
  "defaultTimeoutMs": 60000,
  "allowDestructive": false,
  "maxOutputTokens": 500       // 0/-1 disables the output cap
}
```

Truncation stores the complete result as an artifact and appends a readable
`[governor: full output saved to ...]` marker. File/image parts are preserved.
A successful inspection script never counts as build/test validation.

## evidence

```jsonc
"evidence": {
  "enforce": true,
  "maxContinuations": 3,  // 0/-1 disables continuations
  "android": {
    "enabled": true, "requireBuild": true, "requireTests": true,
    "requireAidlOnAidlChange": true, "requireJniOnNativeChange": true,
    "requireAdb": false, "requireManualLogs": false
  },
  "requireGraphifyForArchitecture": false,
  "requireContext7ForLibraryWork": false,
  "requireMemoryForDebugging": false
}
```

 Gates are conditional: an Android task is inferred from changed files or
 commands. Changing an `.aidl` file adds the `aidl` gate; changing native/JNI
 sources adds the `jni` gate. Evidence comes from shell/command results with
 `exitCode === 0`, never from prose.

## checkpoints, attention

```jsonc
"checkpoints": { "maxTokens": 600, "instructionKey": "governor.checkpoint", "everyToolCalls": 10 }, // 0/-1 disables periodic checkpoints
"attention": {
  "activeContextTokens": 0, "compactMode": "auto",
  "compactAt": 0.85, "handoverEnabled": true, "handoverAt": 0.7,
  "minCallsBetweenCompactions": 8, "retries": 1,
  "nudgeAt": 0.6, "nudgeCooldownCalls": 5 // 0/-1 disables nudge, handover or compaction
}
```

`compactMode`:

- `external` ? never request compaction (use this when another plugin owns it).
- `auto` ? defer to DCP when detected; otherwise request native compaction.
- `request` ? governor may request compaction even when DCP is installed.

When `handoverEnabled` is true and estimated usage reaches `handoverAt` of the
limit, the governor emits `GOV_HANDOVER_REQUIRED`, writes a resume file to
`.opencode/governor/handovers/<sessionID>.md`, and makes **no** native compact
request. DCP owns context management in `auto` mode; OpenCode's built-in
compaction is a last-resort fallback the governor tries never to reach. Read a
saved handover with `governor handover <sessionID>` and start a new session from
its objective, acceptance criteria and next action.

The nudge is emitted at `nudgeAt` of the limit, at most once every
`nudgeCooldownCalls` tool calls, as `governor.context-nudge` with used/max,
remaining and a directive. Approved ruling: DCP is authoritative for
compaction only; in external/auto modes the governor still emits the nudge as
informational context and never forces a compaction.

Token counts use the labeled `estimate:chars4` tokenizer unless a real
tokenizer is supplied by an integrator; estimates are always marked as such in
errors and evidence.

## Example override

```json
{
  "version": 1,
  "agents": { "explore": { "budgets": { "subagent": { "limitPerTask": 3 } } } },
  "tasks": { "hotfix": { "budgets": { "parentCycle": { "limit": 8 }, "taskTotal": { "limit": 40 } } } }
}
```

When activeContextTokens is 0, the context window is resolved dynamically for every context evaluation, in this order: (1) the active session model's limit.context from the OpenCode V2 client (session.get then model.list, cached per providerID/modelID but re-checked on every evaluation), (2) the GOVERNOR_CONTEXT_TOKENS environment variable, (3) an explicit policy activeContextTokens greater than 0, (4) config-file detection, (5) no limit. Switching models mid-session immediately retargets nudge, handover and compaction thresholds, including to a smaller window, and resets the nudge latch/cooldown when the model ref changes. Client faults fail open to the next source. No guessed limit means no handover/compaction, leaving DCP in charge.
## File format hygiene

All changes and tool inputs are normalized to pure ASCII in place, so a tool call still executes with clean text. A BOM is dropped; dashes and arrows map to "-", "->" and "<-"; check marks map to "[OK]"; ellipses, bullets, curly quotes and non-breaking spaces map to sensible ASCII; and any other non-ASCII code point becomes "???". File writes additionally get CR/CRLF normalized to LF. GOV_FILE_FORMAT is reserved for invalid UTF-8 bytes, reported with a line number. The fixed convention lives in src/hygiene.ts and has no policy knobs. Internal faults in the hygiene helpers fail open.
