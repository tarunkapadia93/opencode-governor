import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCommand,
  EvidenceRecorder,
  EvidenceValidator,
} from "../src/evidence.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { MemoryStateStore, stateKeys, type TaskState } from "../src/state.ts";

function fixture() {
  const state = new MemoryStateStore();
  const task: TaskState = {
    taskID: "ses_root",
    totalUsed: 0,
    changedFiles: [],
    acceptanceCriteria: ["build passes", "tests pass"],
    findings: [],
    questions: [],
    remaining: [],
    evidence: [],
    continuations: 0,
    updatedAt: 1_000,
  };
  return {
    state,
    task,
    recorder: new EvidenceRecorder({
      state,
      resolveRoot: async () => "ses_root",
      now: () => 1_000,
    }),
    validator: new EvidenceValidator({ policy: DEFAULT_POLICY.evidence, state }),
    saveTask: () => state.save(stateKeys.task("ses_root"), task),
  };
}

test("command classification recognizes build, test, aidl, jni, adb, lifecycle", () => {
  assert.deepEqual(classifyCommand("./gradlew :sdk:assembleDebug"), ["build"]);
  assert.deepEqual(classifyCommand("./gradlew testDebugUnitTest"), ["test"]);
  assert.ok(classifyCommand("aidl --lang=java ICustomSDK.aidl").includes("aidl"));
  assert.ok(classifyCommand("ndk-build").includes("jni"));
  assert.ok(classifyCommand("adb shell am start").includes("adb"));
  assert.ok(classifyCommand("adb shell am start").includes("lifecycle"));
});

test("test 15a: a failed build is recorded but does not satisfy the build gate", async () => {
  const harness = fixture();
  await harness.saveTask();
  const records = await harness.recorder.after({
    tool: "bash",
    sessionID: "ses_root",
    id: "call_fail",
    input: { command: "./gradlew :sdk:assembleDebug" },
    status: "error",
    error: new Error("build failed"),
  });
  assert.equal(records.length, 1);
  assert.equal(records[0]!.kind, "build");
  assert.equal(records[0]!.status, "failed");

  const task = await harness.state.load<TaskState>(stateKeys.task("ses_root"));
  assert.ok(task!.evidence.some((record) => record.kind === "build"));
  const missing = harness.validator.missing(task!);
  assert.ok(missing.some((gate) => gate.id === "build"));
});

test("test 15b: a zero-exit assembleDebug satisfies the build gate", async () => {
  const harness = fixture();
  await harness.saveTask();
  await harness.recorder.after({
    tool: "bash",
    sessionID: "ses_root",
    id: "call_ok",
    input: { command: "./gradlew :sdk:assembleDebug" },
    status: "completed",
    result: { output: { exitCode: 0 }, metadata: {} },
  });
  const task = await harness.state.load<TaskState>(stateKeys.task("ses_root"));
  assert.ok(!harness.validator.missing(task!).some((gate) => gate.id === "build"));
});

test("test 15c: prose-only work leaves build, test, and aidl gates missing", async () => {
  const harness = fixture();
  harness.task.changedFiles = ["sdk/src/main/aidl/ICustomSDK.aidl"];
  harness.task.objective = "Fix the binder interface";
  await harness.saveTask();
  const missing = harness.validator.missing(harness.task);
  const ids = missing.map((gate) => gate.id);
  assert.ok(ids.includes("build"));
  assert.ok(ids.includes("test"));
  assert.ok(ids.includes("aidl"));
  const message = harness.validator.completionMessage(harness.task, missing);
  assert.match(message, /GOV_EVIDENCE_MISSING/);
  assert.match(message, /aidl/);
  assert.match(message, /prose/i);
});

test("test 15d: .aidl and native changes add their conditional gates", () => {
  const harness = fixture();
  harness.task.changedFiles = [
    "sdk/src/main/aidl/ICustomSDK.aidl",
    "native/jni/module.cpp",
  ];
  const ids = harness.validator.requiredGates(harness.task).map((gate) => gate.id);
  assert.ok(ids.includes("aidl"));
  assert.ok(ids.includes("jni"));
  assert.ok(ids.includes("build"));
  assert.ok(ids.includes("test"));
  assert.ok(!ids.includes("adb"), "adb is optional by default");
});

test("test 15e: optional gates can be enabled by policy", () => {
  const validator = new EvidenceValidator({
    policy: {
      ...DEFAULT_POLICY.evidence,
      android: { ...DEFAULT_POLICY.evidence.android, requireAdb: true, requireManualLogs: true },
      requireGraphifyForArchitecture: true,
      requireContext7ForLibraryWork: true,
      requireMemoryForDebugging: true,
    },
    state: new MemoryStateStore(),
  });
  const task: TaskState = {
    ...fixture().task,
    objective: "Debug an Android library architecture regression",
    changedFiles: ["app/src/main/java/MainActivity.java"],
  };
  const ids = validator.requiredGates(task).map((gate) => gate.id);
  for (const gate of ["adb", "manual-log", "graphify", "context7", "memory"]) {
    assert.ok(ids.includes(gate), `${gate} should be required by the overridden policy`);
  }
});

test("test 15f: inspection-only success never satisfies validation gates", async () => {
  const harness = fixture();
  harness.task.changedFiles = ["sdk/src/main/java/CustomService.java", "app/src/main/AndroidManifest.xml"];
  await harness.saveTask();
  await harness.recorder.after({
    tool: "bash",
    sessionID: "ses_root",
    id: "call_inspect",
    input: { command: "node tools/opencode-governor/scripts/inspect/repo-status.mjs" },
    status: "completed",
    result: { output: { exitCode: 0 }, metadata: {} },
  });
  const task = await harness.state.load<TaskState>(stateKeys.task("ses_root"));
  const ids = harness.validator.missing(task!).map((gate) => gate.id);
  assert.ok(ids.includes("build"));
  assert.ok(ids.includes("test"));
  assert.ok(!ids.includes("inspection"));
});

test("assertComplete loads the task from durable state", async () => {
  const harness = fixture();
  assert.deepEqual((await harness.validator.assertComplete("ses_root")).missing, []);
  harness.task.changedFiles = ["app/src/main/java/MainActivity.java"];
  await harness.saveTask();
  const result = await harness.validator.assertComplete("ses_root");
  assert.ok(result.missing.some((gate) => gate.id === "build"));
});
