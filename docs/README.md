# OpenCode Governor

A model-independent runtime governor for OpenCode v2. It enforces execution and
attention budgets, structured delegation, script-first inspection, evidence
gates, and resumable checkpoints through the tool/session hook API. The model
still owns reasoning and implementation; the governor owns policy and
enforcement.

## What it enforces

| Area | Default | Enforcement point |
| --- | --- | --- |
| Parent tool calls per cycle | 30 | `execute.before` rejects the 31st call (0/-1 = disabled) |
| Subagent calls per task | unlimited (0) | no per-task subagent cap (0/-1 = disabled) |
| Delegation depth / children | 2 / unlimited (0) | `execute.before` rejects deeper; child cap disabled at 0/-1 |
| Cumulative task calls | 300 | `execute.before` rejects beyond 300 calls (0/-1 = off) |
| Handoff input / output | 1200 / 900 tokens | oversized input rejected; oversized output capped with an artifact ref |
| Tool output | 20000 tokens | truncation keeps an artifact path and file/image parts |
| Inspection scripts | manifest-only, read-only by default | destructive runs need policy + explicit flag |
| Completion evidence | Android build/test/AIDL/JNI by default | missing gates are injected as continuation text on root idle |
| Plugin/MCP dependencies | detected at setup, snapshot written | `src/dependencies.ts`; missing required plugin switches to observe mode |
| Checkpoint | every 10 tool calls, capped at 600 tokens | stored in `ctx.storage` + instruction entry + file mirror |

**Disabled convention:** any numeric policy limit or threshold set to `0` or `-1` is
DISABLED (unlimited / feature off). This covers budget limits, delegation depth and child
count, concurrency, loop thresholds, attention thresholds, output/handoff/inspection token
caps, checkpoint cadence and evidence continuations. Only finite values above `0` are active
limits; values below `-1`, thresholds above `1`, wrong types and non-finite numbers are rejected
as `GOV_POLICY_INVALID`.

Rejected calls never execute. Failed calls still consume budget. Native tools
and Code Mode calls reach the same `execute.before` counter; `memory` and
`mcp__*` calls are exempt so other plugins (notably open-mem) keep working.
The parent cycle also resets on root idle, so a small model is never locked out
after N calls. See
[`test/bypass.test.ts`](../test/bypass.test.ts) and
[`test/integration.test.ts`](../test/integration.test.ts).

## Install (single folder)

Everything you maintain is in this one directory - source, policy, sample
config, docs, tests and installer. See [`BUNDLE.md`](BUNDLE.md).

```powershell
pwsh tools/opencode-governor/install.ps1
# For another project, or a bundle stored elsewhere:
pwsh ./opencode-governor/install.ps1 -ProjectRoot D:\Code\MyApp
```

The installer generates the gitignored `.opencode/` tree: the plugin re-export,
a policy copy, a sample `opencode.jsonc` (only when absent), and runtime docs.
It never copies source out of this bundle. Restart OpenCode after installing.
It also writes an inactive `AGENTS.sample.md` at the project root; copy or rename it to `AGENTS.md` to activate the workflow.

Full details: [`docs/INSTALL.md`](INSTALL.md).

## Test and benchmark

```powershell
cd tools/opencode-governor
node --test test/*.test.ts
node bench/governor.bench.ts
```

Latest local benchmark (Node v24.14.0):

```text
execute.before decision: ops=10000 total=142.7ms p50=0.012ms p95=0.018ms throughput=70056/s
tool output truncation: ops=1000 total=0.3ms p50=0.000ms p95=0.000ms throughput=3326680/s
```

## Architecture

Small testable modules, one Promise plugin:

- `src/policy.ts` - versioned JSON policy, defaults, agent/task overrides.
- `src/dependencies.ts` - plugin/MCP detection, graceful degradation, `observe` mode.
- `src/state.ts` - keyed-mutex state store (`ctx.storage` backed in production).
- `src/budget.ts` - `ExecutionGovernor`, cycle/task/delegation counters.
- `src/handoff.ts`, `src/output.ts` - structured handoffs and bounded tool output.
- `src/inspection.ts` - manifest discovery, temp scripts, timeouts, promotion.
- `src/evidence.ts` - command classification, changed-file gates, completion gates.
- `src/checkpoint.ts`, `src/attention.ts` - compact checkpoints, DCP-aware compaction.
- `src/plugin.ts` - hook wiring, session resolution, idle handling, cleanup.

The governor does **not** duplicate serial-subagents concurrency, DCP
compaction, memory, or Graphify analysis. It coordinates with them. See
[`docs/DESIGN.md`](DESIGN.md) and [`docs/LIMITATIONS.md`](LIMITATIONS.md).

## Documentation

- [Install](INSTALL.md)
- [Policy reference](POLICY.md)
- [Android workflow example](ANDROID.md)
- [Limitations and unsupported paths](LIMITATIONS.md)
- [Design and verified runtime facts](DESIGN.md)
- [Implementation plan](plans/2026-11-30-opencode-governor.md)
