import assert from "node:assert/strict";
import test from "node:test";
import { AttentionPolicy } from "../src/attention.ts";
import { CheckpointManager, type InstructionSink } from "../src/checkpoint.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import {
  MemoryStateStore,
  newSessionState,
  newTaskState,
  type SessionState,
  type TaskState,
} from "../src/state.ts";

function fakeInstructions() {
  const entries: Array<{ sessionID: string; key: string; value: unknown }> = [];
  const sink: InstructionSink = {
    put: async (input) => {
      entries.push(input);
    },
    list: async () => entries.map(({ key, value }) => ({ key, value })),
  };
  return { entries, sink };
}

async function fixture() {
  const now = 1_000;
  const state = new MemoryStateStore();
  const task = newTaskState("ses_root", now);
  task.objective = "Fix AIDL parity for the sample service";
  task.acceptanceCriteria = ["build passes", "AIDL/JNI consistency checked", "recovery test passes"];
  task.changedFiles = ["sdk/src/main/aidl/ICustomSDK.aidl", "native/jni/module.cpp"];
  task.findings = ["AIDL method list differs from the Java stub"];
  task.questions = ["Does the binder survive process death?"];
  task.remaining = ["run assembleDebug", "collect logcat lifecycle evidence"];
  task.nextAction = "run ./gradlew :sdk:assembleDebug";
  task.evidence = [
    {
      id: "e1",
      kind: "build",
      status: "failed",
      command: "./gradlew assembleDebug",
      exitCode: 1,
      sessionID: "ses_root",
      callID: "call_1",
      artifactPath: ".opencode/governor/artifacts/tool/call_1.json",
      at: now,
    },
  ];
  await state.save("governor:v1:task:ses_root", task);
  const session = newSessionState({ sessionID: "ses_root", agent: "build", depth: 0, rootID: "ses_root" }, now);
  session.cycleUsed = 2;
  session.subagentUsed = 0;
  session.callsSinceCompact = 5;
  return { state, task, session };
}

test("test 13: checkpoint round-trips, renders compactly, and resumes without the transcript", async () => {
  const { state, task, session } = await fixture();
  const { entries, sink } = fakeInstructions();
  const manager = new CheckpointManager({
    state,
    instructions: sink,
    policy: { ...DEFAULT_POLICY.checkpoints, maxTokens: 300 },
    now: () => 2_000,
  });

  const checkpoint = manager.build({ task, session });
  assert.equal(checkpoint.taskID, "ses_root");
  assert.equal(checkpoint.objective, task.objective);
  assert.equal(checkpoint.cycle.parentUsed, 2);
  assert.equal(checkpoint.cycle.totalUsed, 0);
  assert.equal(checkpoint.files.length, 2);
  assert.equal(checkpoint.evidence.length, 1);

  const rendered = manager.render(checkpoint);
  assert.match(rendered, /Fix AIDL parity/);
  assert.match(rendered, /assembleDebug/);
  assert.match(rendered, /next action/);

  const saved = await manager.save(checkpoint);
  assert.equal(saved.instruction, true);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.key, "governor.checkpoint");
  assert.match(String(entries[0]!.value), /Fix AIDL parity/);

  const loaded = await manager.load("ses_root");
  assert.equal(loaded?.objective, task.objective);

  const resume = await manager.resumePrompt("ses_root");
  assert.match(resume!, /\[governor resume\]/);
  assert.match(resume!, /Do not replay the transcript/);
  assert.match(resume!, /assembleDebug/);
  assert.equal(await manager.resumePrompt("ses_missing"), undefined);
});

test("test 13b: an oversized checkpoint is trimmed to its token budget", async () => {
  const { state, task, session } = await fixture();
  const manager = new CheckpointManager({
    state,
    policy: { ...DEFAULT_POLICY.checkpoints, maxTokens: 40 },
    now: () => 2_000,
  });
  const rendered = manager.render(manager.build({ task, session }));
  assert.match(rendered, /checkpoint trimmed/);
  assert.ok(rendered.length < 1_000);
});

test("test 13c: objective capture is first-write-wins", async () => {
  const state = new MemoryStateStore();
  const task = newTaskState("task", 1);
  await state.save("governor:v1:task:task", task);
  const manager = new CheckpointManager({
    state,
    policy: DEFAULT_POLICY.checkpoints,
    now: () => 2,
  });
  await manager.captureObjective("task", "first objective");
  await manager.captureObjective("task", "second objective");
  const loaded = await state.load<TaskState>("governor:v1:task:task");
  assert.equal(loaded?.objective, "first objective");
});

test("attention defers to DCP in auto mode and respects frequency", async () => {
  const base = {
    ...DEFAULT_POLICY.attention,
    activeContextTokens: 100,
    compactAt: 0.5,
    handoverEnabled: false,
    minCallsBetweenCompactions: 3,
  };
  const context = { messages: [{ text: "x".repeat(400) }] };
  const session = { callsSinceCompact: 2 } as Pick<SessionState, "callsSinceCompact">;

  const external = new AttentionPolicy({ policy: { ...base, compactMode: "external" } });
  assert.equal(external.evaluate(context).reason, "external");

  const dcp = new AttentionPolicy({ policy: { ...base, compactMode: "auto" }, dcpActive: true });
  assert.equal(dcp.evaluate(context).reason, "dcp");

  const governor = new AttentionPolicy({ policy: { ...base, compactMode: "auto" }, dcpActive: false });
  assert.equal(governor.evaluate(context, session).reason, "frequency");
  assert.equal(governor.evaluate(context, { callsSinceCompact: 3 }).compact, true);

  const requested = new AttentionPolicy({ policy: { ...base, compactMode: "request" }, dcpActive: true });
  assert.equal(requested.evaluate(context, { callsSinceCompact: 10 }).compact, true);
});

test("attention emits a handover before OpenCode built-in compaction", async () => {
  const policy = {
    ...DEFAULT_POLICY.attention,
    activeContextTokens: 100,
    compactAt: 0.9,
    handoverAt: 0.5,
    handoverEnabled: true,
    compactMode: "auto" as const,
  };
  // DCP absent: auto mode still owns the handover threshold. With DCP present
  // the governor defers to it entirely (covered in attention.test.ts).
  const attention = new AttentionPolicy({ policy, dcpActive: false });
  const high = attention.evaluate({ messages: [{ text: "x".repeat(240) }] });
  assert.equal(high.handover, true);
  assert.equal(high.compact, false);
  assert.equal(high.reason, "handover");
  assert.equal(attention.evaluate({ messages: [{ text: "x".repeat(80) }] }).handover, false);
});

test("no known context limit means no handover and no compaction", () => {
  const policy = { ...DEFAULT_POLICY.attention, activeContextTokens: 0, handoverEnabled: true };
  const decision = new AttentionPolicy({ policy }).evaluate({ messages: [{ text: "x".repeat(1000) }] });
  assert.equal(decision.reason, "no-limit");
  assert.equal(decision.handover, false);
  assert.equal(decision.compact, false);
});
