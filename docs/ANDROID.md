# Android workflow example

This example shows a model-independent flow for an AIDL/JNI change. The
governor does not replace the model's judgment; it bounds the loop and requires
evidence before treating the task as complete.

## 1. Start with a checkpointable objective

The first prompt on a task is captured (first write wins) and rendered into
every checkpoint:

> Fix `:sdk` AIDL parity for `ICustomSDK`, rebuild the native JNI layer,
> and verify binder recovery after process death.

Agent overrides can be selected with `GOVERNOR_TASK=hotfix` or session metadata
`governorTask`.

## 2. Inspect before editing (script first)

```powershell
node tools/opencode-governor/bin/governor.mjs inspect list
node tools/opencode-governor/bin/governor.mjs inspect run android-aidl
node tools/opencode-governor/bin/governor.mjs inspect run android-jni
node tools/opencode-governor/bin/governor.mjs inspect run android-lifecycle
```

Each script prints compact JSON with an explicit note that it is an inventory
only. To inspect an anomaly, expand just that field or write a temporary script:

```powershell
node tools/opencode-governor/bin/governor.mjs inspect run repo-status
```

Temp scripts live under `.opencode/governor/tmp`, are deleted by
`inspect cleanup`, and can be promoted with `inspect promote <tmp> <name>` when
reusable. Destructive scripts are blocked unless
`inspection.allowDestructive` is true and the caller passes `--destructive`.
Script success is never recorded as build or test evidence.

## 3. Budgeted work and structured delegation

The parent gets 5 normal tool calls per cycle. When exhausted, it may either
wait for a child to return (which resets the cycle once) or delegate:

> Delegate AIDL parity review to `explore` with a handoff containing:
> objective, work performed, files changed, findings, evidence refs, tests,
> risks, next action.

Delegation is exempt from the parent cycle but limited to depth 2, 4 children
per parent, and 5 calls per child task. The cumulative task budget is
unlimited by default; set `budgets.taskTotal.limit` to bound it.

## 4. Evidence gates

For an Android task, completion requires:

| Gate | Satisfied by |
| --- | --- |
| `build` | `./gradlew :sdk:assembleDebug` (or NDK/CMake build) with exit 0 |
| `test` | `./gradlew :sdk:testDebugUnitTest` or connected test with exit 0 |
| `aidl` | an AIDL consistency check after changing `.aidl` files |
| `jni` | native build/test after changing JNI sources |
| `adb` | optional; enable `android.requireAdb` |
| `manual-log` | optional; enable `android.requireManualLogs` for lifecycle logs |

Graphify, Context7, and memory gates are optional and can be enabled for
architecture-, library-, or debugging-oriented tasks.

If the root session goes idle with missing gates, the governor injects a
`GOV_EVIDENCE_MISSING` continuation (bounded by `maxContinuations`) and saves a
checkpoint. Prose alone never clears a gate.

## 5. Resume

```powershell
node tools/opencode-governor/bin/governor.mjs checkpoint show ses_root
node tools/opencode-governor/bin/governor.mjs checkpoint resume ses_root
```

The resume prompt contains the objective, acceptance criteria, files, findings,
evidence, tests, open questions, remaining work, and the next action. It does
not replay the transcript. Checkpoints are also injected into the session as
`<context key="governor.checkpoint">` and survive compaction.
