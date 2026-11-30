import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import { setup } from "../src/plugin.ts";
import { fakeContext, toolEvent, writePolicy, type FakeNode } from "./fake-ctx.ts";

const nodes: readonly FakeNode[] = [
  { sessionID: "ses_root", agent: "build" },
  { sessionID: "ses_child", parentID: "ses_root", agent: "explore" },
];

async function harness(overrides: unknown) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-bypass-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    ...(overrides as object),
  });
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);
  return { ctx, cleanup };
}

test("native and Code Mode events consume the budget; MCP and memory calls are exempt", async () => {
  const { ctx, cleanup } = await harness({ budgets: { parentCycle: { limit: 2 } } });
  for (const event of [
    toolEvent({ tool: "read", sessionID: "ses_root", id: "native_1" }),
    toolEvent({ tool: "grep", sessionID: "ses_root", id: "codemode_inner", codemode: true }),
    toolEvent({ tool: "mcp__server__tool", sessionID: "ses_root", id: "mcp_1" }),
    toolEvent({ tool: "memory", sessionID: "ses_root", id: "mem_1" }),
  ]) {
    await ctx.emitTool("execute.before", event);
    await ctx.emitTool("execute.after", { ...event, status: "completed", result: { content: "ok" } });
  }
  let error: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({ tool: "write", sessionID: "ses_root", id: "native_2" }));
  } catch (caught) {
    error = caught as Error;
  }
  assert.equal(parseGovernorError(error!.message)?.scope, "parent-cycle");
  await cleanup();
});

test("a Code Mode batch of delegation calls cannot exceed maxChildren", async () => {
  const { ctx, cleanup } = await harness({
    budgets: { delegation: { maxChildrenPerParent: 1 } },
    // This case isolates the cumulative delegation cap, not active-call concurrency.
    concurrency: { enabled: false },
  });
  await ctx.emitTool("execute.before", toolEvent({
    tool: "subagent",
    sessionID: "ses_root",
    id: "codemode_sub_1",
    codemode: true,
    input: { prompt: "first", agent: "explore" },
  }));
  let error: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({
      tool: "subagent",
      sessionID: "ses_root",
      id: "codemode_sub_2",
      codemode: true,
      input: { prompt: "second", agent: "explore" },
    }));
  } catch (caught) {
    error = caught as Error;
  }
  assert.equal(parseGovernorError(error!.message)?.code, "GOV_DELEGATION_CHILDREN");
  await cleanup();
});

test("the cumulative task-total budget spans a parent and its subagent", async () => {
  const { ctx, cleanup } = await harness({
    budgets: {
      parentCycle: { limit: 10 },
      subagent: { limitPerTask: 10 },
      taskTotal: { limit: 3 },
    },
  });
  for (const [index, sessionID] of ["ses_root", "ses_root", "ses_child"].entries()) {
    const event = toolEvent({ tool: "read", sessionID, id: `total_${index}` });
    await ctx.emitTool("execute.before", event);
    await ctx.emitTool("execute.after", { ...event, status: "completed", result: { content: "ok" } });
  }
  let error: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_child", id: "total_4" }));
  } catch (caught) {
    error = caught as Error;
  }
  assert.equal(parseGovernorError(error!.message)?.scope, "task-total");
  await cleanup();
});

test("the task tool is treated as delegation, not a normal cycle call", async () => {
  const { ctx, cleanup } = await harness({ budgets: { parentCycle: { limit: 1 } } });
  await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "normal_1" }));
  await ctx.emitTool("execute.before", toolEvent({
    tool: "task",
    sessionID: "ses_root",
    id: "task_1",
    input: { description: "delegated", agent: "explore" },
  }));
  let error: Error | undefined;
  try {
    await ctx.emitTool("execute.before", toolEvent({ tool: "read", sessionID: "ses_root", id: "normal_2" }));
  } catch (caught) {
    error = caught as Error;
  }
  assert.equal(parseGovernorError(error!.message)?.scope, "parent-cycle");
  await cleanup();
});
