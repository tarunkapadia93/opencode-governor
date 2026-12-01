import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConcurrencyGuard } from "../src/concurrency.ts";
import { LoopDetector } from "../src/loop.ts";
import { DEFAULT_POLICY, deepMerge, validatePolicy } from "../src/policy.ts";
import { setup } from "../src/plugin.ts";
import { fakeContext, toolEvent, writePolicy, type FakeNode } from "./fake-ctx.ts";

const nodes: readonly FakeNode[] = [
  { sessionID: "ses_root", agent: "build" },
  { sessionID: "ses_child", parentID: "ses_root", agent: "explore" },
  { sessionID: "ses_grand", parentID: "ses_child", agent: "explore" },
];

async function harness(overrides: unknown) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-disabled-"));
  await writePolicy(directory, overrides);
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);
  return { ctx, cleanup };
}

test("disabled sentinels 0 and -1 are valid for every numeric limit", () => {
  assert.doesNotThrow(() =>
    validatePolicy(deepMerge(DEFAULT_POLICY, {
      budgets: {
        parentCycle: { limit: -1 },
        subagent: { limitPerTask: 0 },
        taskTotal: { limit: -1 },
        delegation: { maxDepth: 0, maxChildrenPerParent: -1 },
      },
      concurrency: { maxConcurrentSubagents: 0 },
      loop: { maxIdenticalToolCalls: 0, maxSimilarTextRepeats: -1 },
      handoff: { maxInputTokens: 0, maxOutputTokens: -1 },
      output: { maxToolTokens: -1 },
      inspection: { maxOutputTokens: 0 },
      checkpoints: { everyToolCalls: 0 },
      evidence: { maxContinuations: 0 },
      attention: { nudgeAt: 0, handoverAt: -1, compactAt: 0 },
    })),
  );
});

test("disabled budgets never reject calls or fresh child spawns", async () => {
  const { ctx, cleanup } = await harness({
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    budgets: {
      parentCycle: { limit: -1 },
      subagent: { limitPerTask: 0 },
      taskTotal: { limit: -1 },
      delegation: { maxDepth: 0, maxChildrenPerParent: -1 },
    },
  });

  for (let index = 0; index < 12; index += 1) {
    const event = toolEvent({
      tool: "read",
      sessionID: "ses_root",
      id: `disabled_read_${index}`,
      input: { path: `file_${index}` },
    });
    await ctx.emitTool("execute.before", event);
    await ctx.emitTool("execute.after", {
      ...event,
      status: "completed",
      result: { content: "ok" },
    });
  }

  for (let index = 0; index < 6; index += 1) {
    const event = toolEvent({
      tool: "subagent",
      sessionID: "ses_root",
      id: `disabled_child_${index}`,
      input: { prompt: `work ${index}`, agent: "explore" },
    });
    await ctx.emitTool("execute.before", event);
    await ctx.emitTool("execute.after", {
      ...event,
      status: "completed",
      result: { content: "ok", metadata: { sessionID: "ses_child" } },
    });
  }

  await cleanup();
});

test("concurrency cap 0 allows simultaneous subagents", () => {
  const guard = new ConcurrencyGuard({
    maxConcurrent: 0,
    subagentTools: ["subagent", "task"],
  });
  guard.before({ tool: "subagent", sessionID: "ses_root", id: "c1" });
  guard.before({ tool: "subagent", sessionID: "ses_root", id: "c2" });
  guard.before({ tool: "task", sessionID: "ses_root", id: "c3" });
});

test("loop thresholds at 0 and -1 disable detection", () => {
  const detector = new LoopDetector({
    enabled: true,
    maxIdenticalToolCalls: 0,
    maxSimilarTextRepeats: -1,
  });
  for (let index = 0; index < 10; index += 1) {
    detector.observeTool("read", { path: "same" }, "ses_root", `call_${index}`);
    detector.observeText("same assistant text", "ses_root", "assistant", `msg_${index}`);
  }
  assert.equal(detector.stage("ses_root"), 0);
});
