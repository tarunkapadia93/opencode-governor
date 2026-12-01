import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadPolicy } from "../src/policy.ts";
import { resolvePolicyPath } from "../src/plugin.ts";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import { setup } from "../src/plugin.ts";
import { stateKeys, type SessionState } from "../src/state.ts";
import { fakeContext, toolEvent, writePolicy, type FakeNode } from "./fake-ctx.ts";

const nodes: readonly FakeNode[] = [
  { sessionID: "ses_root", agent: "build" },
  { sessionID: "ses_child", parentID: "ses_root", agent: "explore" },
];

async function harness(overrides: unknown) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-fallback-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    ...(overrides as object),
  });
  const previousConfigHome = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = directory;
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);
  return {
    ctx,
    cleanup: async () => {
      await cleanup();
      if (previousConfigHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
      else process.env.GOVERNOR_CONFIG_HOME = previousConfigHome;
    },
    directory,
  };
}

async function call(ctx: Awaited<ReturnType<typeof harness>>["ctx"], tool: string, sessionID: string, id: string) {
  const event = toolEvent({ tool, sessionID, id });
  await ctx.emitTool("execute.before", event);
  await ctx.emitTool("execute.after", { ...event, status: "completed", result: { content: "ok" } });
}

test("root idle resets the parent cycle so a small model cannot get locked out", async () => {
  const { ctx, cleanup } = await harness({ budgets: { parentCycle: { limit: 1 } } });
  await call(ctx, "read", "ses_root", "r1");
  let rejected: Error | undefined;
  try {
    await call(ctx, "read", "ses_root", "r2");
  } catch (error) {
    rejected = error as Error;
  }
  assert.equal(parseGovernorError(rejected!.message)?.scope, "parent-cycle");

  await ctx.emit("experimental.idle", { sessionID: "ses_root", background: [] });
  const state = await ctx.storage.get(stateKeys.session("ses_root"));
  assert.equal((state as SessionState).cycleUsed, 0);
  await call(ctx, "read", "ses_root", "r3");
  await cleanup();
});

test("memory and MCP tools do not consume the subagent task budget", async () => {
  const { ctx, cleanup } = await harness({
    budgets: { subagent: { limitPerTask: 1 } },
    // Repeated exempt calls are intentional here; loop detection is not the subject.
    loop: { enabled: false },
  });
  for (let index = 0; index < 3; index++) await call(ctx, "memory", "ses_child", `mem_${index}`);
  for (let index = 0; index < 3; index++) await call(ctx, "mcp__graphify__query", "ses_child", `mcp_${index}`);
  const state = await ctx.storage.get(stateKeys.session("ses_child"));
  assert.equal((state as SessionState).subagentUsed, 0);
  await call(ctx, "read", "ses_child", "sub_1");
  let rejected: Error | undefined;
  try {
    await call(ctx, "read", "ses_child", "sub_2");
  } catch (error) {
    rejected = error as Error;
  }
  assert.equal(parseGovernorError(rejected!.message)?.scope, "subagent-task");
  await cleanup();
});

test("a near-limit context produces a resumable handover instead of compaction", async () => {
  const { ctx, cleanup, directory } = await harness({
    attention: {
      compactMode: "auto",
      activeContextTokens: 10,
      compactAt: 0.9,
      handoverAt: 0.5,
      handoverEnabled: true,
    },
  });
  await ctx.emitTool("execute.before", toolEvent({
    tool: "read",
    sessionID: "ses_root",
    id: "handover_1",
    input: { prompt: "Objective: verify AIDL parity" },
  }));
  await ctx.emit("context", {
    sessionID: "ses_root",
    agent: "build",
    messages: [{ role: "user", content: "x".repeat(1000) }],
  });
  assert.equal(ctx.prompts.length, 1);
  assert.match(ctx.prompts[0]!.text, /GOV_HANDOVER_REQUIRED/);
  const handover = await readFile(
    path.join(directory, ".opencode", "governor", "handovers", "ses_root.md"),
    "utf8",
  );
  assert.match(handover, /AIDL parity/);
  assert.deepEqual(ctx.compacts, []);
  await cleanup();
});

test("DCP declared in config suppresses handover even when plugin.list is empty", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-dcp-config-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    checkpoints: { everyToolCalls: 0 },
    attention: {
      compactMode: "auto",
      activeContextTokens: 10,
      compactAt: 0.9,
      handoverAt: 0.5,
      handoverEnabled: true,
    },
  });
  const configDir = path.join(directory, ".opencode");
  await mkdir(configDir, { recursive: true });
  await writeFile(
    path.join(configDir, "opencode.jsonc"),
    '{ "plugins": ["@tarquinen/opencode-dcp@latest"] }\n',
    "utf8",
  );
  const previousConfigHome = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = directory;
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);

  const snapshot = JSON.parse(
    await readFile(path.join(directory, ".opencode", "governor", "dependencies.json"), "utf8"),
  );
  assert.ok(snapshot.plugins.includes("opencode-dcp"), "config-declared DCP must be detected");

  await ctx.emit("context", {
    sessionID: "ses_root",
    agent: "build",
    messages: [{ role: "user", content: "x".repeat(1000) }],
  });
  assert.equal(ctx.prompts.length, 0, "DCP owns compaction, so no handover is emitted");
  assert.deepEqual(ctx.compacts, []);
  await cleanup();
  if (previousConfigHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
  else process.env.GOVERNOR_CONFIG_HOME = previousConfigHome;
});

test("a missing required dependency switches the governor to observe mode", async () => {
  const { ctx, cleanup, directory } = await harness({
    dependencies: { requiredPlugins: ["opencode-mem"] },
    budgets: { parentCycle: { limit: 1 } },
  });
  for (let index = 0; index < 4; index++) await call(ctx, "read", "ses_root", `obs_${index}`);
  const state = await ctx.storage.get(stateKeys.session("ses_root"));
  assert.equal((state as SessionState).cycleUsed, 4, "counting continues but enforcement fails open");
  const snapshot = JSON.parse(await readFile(path.join(directory, ".opencode", "governor", "dependencies.json"), "utf8"));
  assert.equal(snapshot.mode, "observe");
  assert.ok(snapshot.missing.includes("mem"));
  await cleanup();
});

test("single bundled policy is used; runtime copy under .opencode/governor is ignored", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-policy-path-"));
  const runtimeDir = path.join(directory, ".opencode", "governor");
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    path.join(runtimeDir, "governor.policy.json"),
    JSON.stringify({ version: 1, budgets: { parentCycle: { limit: 99 } } }),
    "utf8",
  );
  const previousHome = process.env.GOVERNOR_CONFIG_HOME;
  const previousOverride = process.env.GOVERNOR_POLICY;
  process.env.GOVERNOR_CONFIG_HOME = directory;
  delete process.env.GOVERNOR_POLICY;
  try {
    const ctx = { location: { directory } } as unknown as Parameters<typeof resolvePolicyPath>[0];
    const resolved = await resolvePolicyPath(ctx);
    const bundled = fileURLToPath(new URL("../governor.policy.json", import.meta.url));
    assert.equal(path.resolve(resolved), path.resolve(bundled));
    const policy = await loadPolicy({ path: resolved });
    assert.notEqual(policy.budgets.parentCycle.limit, 99);
  } finally {
    if (previousHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousHome;
    if (previousOverride === undefined) delete process.env.GOVERNOR_POLICY;
    else process.env.GOVERNOR_POLICY = previousOverride;
  }
});
