import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import { stateKeys, type SessionState, type TaskState } from "../src/state.ts";
import { setup } from "../src/plugin.ts";
import { fakeContext, toolEvent, writePolicy, type FakeNode } from "./fake-ctx.ts";

const nodes: readonly FakeNode[] = [
  { sessionID: "ses_root", agent: "build" },
  { sessionID: "ses_child", parentID: "ses_root", agent: "explore" },
  { sessionID: "ses_grand", parentID: "ses_child", agent: "explore" },
];

async function harness(overrides: unknown = {}, plugins: readonly string[] = []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-integration-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "governor-config-home-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    ...(overrides as object),
  });
  const previousConfigHome = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = configHome;
  const restoreConfigHome = (): void => {
    if (previousConfigHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousConfigHome;
  };
  try {
    const ctx = await fakeContext({ directory, nodes, plugins });
    const cleanup = await setup(ctx);
    return {
      ctx,
      cleanup: async () => {
        await cleanup();
        restoreConfigHome();
      },
      directory,
    };
  } catch (error) {
    restoreConfigHome();
    throw error;
  }
}

test("test 14: every execution path reaches the same counter before the tool runs", async () => {
  const { ctx, cleanup } = await harness();
  let executed = 0;
  const run = async (event: ReturnType<typeof toolEvent>) => {
    await ctx.emitTool("execute.before", event);
    executed += 1;
    await ctx.emitTool("execute.after", {
      ...event,
      status: "completed",
      result: { content: "ok", output: {}, metadata: {} },
    });
  };

  const paths = [
    toolEvent({ tool: "read", sessionID: "ses_root", id: "native_1", input: { path: "step_1" } }),
    toolEvent({ tool: "glob", sessionID: "ses_root", id: "native_2", input: { path: "step_2" } }),
    toolEvent({ tool: "execute", sessionID: "ses_root", id: "outer_1", input: { command: "echo hi", path: "step_3" } }),
    toolEvent({ tool: "read", sessionID: "ses_root", id: "nested_1", codemode: true, input: { path: "step_4" } }),
    toolEvent({ tool: "grep", sessionID: "ses_root", id: "native_5", input: { path: "step_5" } }),
  ];
  for (let i = 6; i <= 30; i += 1) {
    paths.push(toolEvent({ tool: "read", sessionID: "ses_root", id: "extra_" + i, input: { path: "step_" + i } }));
  }
  for (const event of paths) await run(event);
  assert.equal(executed, 30);

  let rejected: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "native_3" }));
  } catch (error) {
    rejected = error as Error;
  }
  assert.ok(rejected, "the thirty-first call must be rejected by execute.before");
  assert.equal(parseGovernorError(rejected.message)?.scope, "parent-cycle");
  assert.equal(executed, 30, "a rejected call must never reach the tool");

  await ctx.emitTool("execute.before", toolEvent({
    tool: "subagent",
    sessionID: "ses_root",
    id: "sub_1",
    input: { prompt: "investigate", agent: "explore" },
  }));
  await ctx.emitTool("execute.after", {
    ...toolEvent({ tool: "subagent", sessionID: "ses_root", id: "sub_1", input: { prompt: "investigate" } }),
    status: "completed",
    result: { content: "done", output: {}, metadata: { sessionID: "ses_child" } },
  });
  const task = await ctx.storage.get(stateKeys.task("ses_root"));
  assert.equal((task as TaskState).totalUsed, 32, "rejected attempts and delegation count toward the cumulative task budget");

  let deep: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({
      tool: "subagent",
      sessionID: "ses_grand",
      id: "sub_deep",
      codemode: true,
      input: { prompt: "go deeper", agent: "explore" },
    }));
  } catch (error) {
    deep = error as Error;
  }
  assert.equal(parseGovernorError(deep!.message)?.code, "GOV_DELEGATION_DEPTH", "Code Mode delegation cannot bypass depth limits");
  await cleanup();
});

test("integration: checkpoints, child-return reset, and evidence continuation work through real hooks", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-lifecycle-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    checkpoints: { everyToolCalls: 1 },
    evidence: { enforce: true, maxContinuations: 1 },
    attention: { compactMode: "external" },
  });
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);

  await ctx.emitTool("execute.before", toolEvent({
    tool: "read",
    sessionID: "ses_root",
    id: "life_1",
    input: { prompt: "Investigate AIDL parity for the sample service" },
  }));
  await ctx.emitTool("execute.after", {
    ...toolEvent({ tool: "read", sessionID: "ses_root", id: "life_1" }),
    status: "completed",
    result: { content: "ok", output: {}, metadata: { files: ["app/src/main/aidl/ICustomSDK.aidl"] } },
  });
  assert.ok(ctx.instructions.length >= 1, "a checkpoint is injected as an instruction entry");
  assert.equal(ctx.instructions[0]!.key, "governor.checkpoint");
  const mirror = await readFile(path.join(directory, ".opencode", "governor", "checkpoints", "ses_root.json"), "utf8");
  assert.match(mirror, /AIDL parity/);

  const beforeReset = await ctx.storage.get(stateKeys.session("ses_root"));
  assert.equal((beforeReset as SessionState).cycleUsed, 1);
  await ctx.emit("experimental.idle", { sessionID: "ses_child", background: [] });
  const afterReset = await ctx.storage.get(stateKeys.session("ses_root"));
  assert.equal((afterReset as SessionState).cycleUsed, 0, "child idle resets the parent cycle");

  await ctx.emit("experimental.idle", { sessionID: "ses_root", background: [] });
  assert.equal(ctx.prompts.length, 1);
  assert.match(ctx.prompts[0]!.text, /GOV_EVIDENCE_MISSING/);
  assert.match(ctx.prompts[0]!.text, /aidl/);
  await ctx.emit("experimental.idle", { sessionID: "ses_root", background: [] });
  assert.equal(ctx.prompts.length, 1, "continuations are capped by policy");

  await cleanup();
  assert.equal(ctx.disposals.length, 5, "all five hook registrations are disposed");
});

test("checkpoint compaction is governor-owned only when DCP is absent", async () => {
  const attention = {
    compactMode: "auto",
    activeContextTokens: 10,
    compactAt: 0.5,
    handoverEnabled: false,
    minCallsBetweenCompactions: 0,
    retries: 1,
  };
  const withDcp = await harness({ attention }, ["opencode-dcp"]);
  await withDcp.ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "dcp_1" }));
  await withDcp.ctx.emit("context", {
    sessionID: "ses_root",
    agent: "build",
    messages: [{ role: "user", content: "x".repeat(1000) }],
  });
  assert.deepEqual(withDcp.ctx.compacts, [], "DCP owns compaction when it is installed");
  await withDcp.cleanup();

  const withoutDcp = await harness({ attention });
  await withoutDcp.ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "local_1" }));
  await withoutDcp.ctx.emit("context", {
    sessionID: "ses_root",
    agent: "build",
    messages: [{ role: "user", content: "x".repeat(1000) }],
  });
  assert.deepEqual(withoutDcp.ctx.compacts, ["ses_root"]);
  const compaction: { sessionID: string; result?: { summary?: string } } = { sessionID: "ses_root" };
  await withoutDcp.ctx.emit("compaction", compaction);
  assert.match(compaction.result!.summary!, /# Governor checkpoint/);
  await withoutDcp.cleanup();
});

test("global DCP config does not suppress local compaction", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "governor-global-dcp-"));
  const configDir = path.join(home, ".config", "opencode");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    path.join(configDir, "opencode.json"),
    `${JSON.stringify({ plugin: ["opencode-dcp"] })}\n`,
    "utf8",
  );
  const previousConfigHome = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = home;
  try {
    const { ctx, cleanup } = await harness({
      attention: {
        compactMode: "auto",
        activeContextTokens: 10,
        compactAt: 0.5,
        handoverEnabled: false,
        minCallsBetweenCompactions: 0,
        retries: 1,
      },
    });
    await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "isolated_1" }));
    await ctx.emit("context", {
      sessionID: "ses_root",
      agent: "build",
      messages: [{ role: "user", content: "x".repeat(1000) }],
    });
    assert.deepEqual(ctx.compacts, ["ses_root"], "global DCP config must not suppress local compaction");
    await cleanup();
  } finally {
    if (previousConfigHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousConfigHome;
  }
});

test("a subagent still running background work does not reset the parent", async () => {
  const { ctx, cleanup } = await harness({
    budgets: { parentCycle: { limit: 5 } },
    checkpoints: { everyToolCalls: 0 },
  });
  await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "bg_1" }));
  await ctx.emit("experimental.idle", {
    sessionID: "ses_child",
    background: [{ kind: "subagent", sessionID: "ses_child", childSessionID: "ses_grand" }],
  });
  const state = await ctx.storage.get(stateKeys.session("ses_root"));
  assert.equal((state as SessionState).cycleUsed, 1);
  await cleanup();
});
