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
  { sessionID: "ses_alt", agent: "explore" },
];

async function runProfile(agent: string, limit: number) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-profile-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    // Profile equivalence is about budget decisions, not repeated-call detection.
    loop: { enabled: false },
    budgets: { parentCycle: { limit } },
    agents: {
      build: { budgets: { parentCycle: { limit } } },
      explore: { budgets: { parentCycle: { limit } } },
    },
  });
  const sessionID = agent === "build" ? "ses_root" : "ses_alt";
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);
  const decisions: Array<{ action: string; code?: string; scope?: string; limit?: number; used?: number }> = [];

  for (let index = 1; index <= limit + 1; index++) {
    const event = toolEvent({ tool: "read", sessionID, agent, id: `${agent}_${index}` });
    try {
      await ctx.emitTool("execute.before", event);
      decisions.push({ action: "allow" });
      await ctx.emitTool("execute.after", { ...event, status: "completed", result: { content: "ok" } });
    } catch (error) {
      const payload = parseGovernorError((error as Error).message);
      decisions.push({
        action: "reject",
        code: payload?.code,
        scope: String(payload?.scope),
        limit: Number(payload?.limit),
        used: Number(payload?.used),
      });
    }
  }
  await cleanup();
  return decisions;
}

test("test 16: identical hook sequences yield identical decisions across agent profiles", async () => {
  const build = await runProfile("build", 3);
  const explore = await runProfile("explore", 3);
  assert.deepEqual(build, explore);
  assert.deepEqual(build, [
    { action: "allow" },
    { action: "allow" },
    { action: "allow" },
    {
      action: "reject",
      code: "GOV_BUDGET_EXCEEDED",
      scope: "parent-cycle",
      limit: 3,
      used: 4,
    },
  ]);
});

test("an agent override changes the same sequence deterministically", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-override-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    budgets: { parentCycle: { limit: 5 } },
    agents: { build: { budgets: { parentCycle: { limit: 2 } } } },
  });
  const ctx = await fakeContext({ directory, nodes });
  const cleanup = await setup(ctx);
  const decisions: string[] = [];
  for (let index = 1; index <= 3; index++) {
    const event = toolEvent({ tool: "read", sessionID: "ses_root", agent: "build", id: `override_${index}` });
    try {
      await ctx.emitTool("execute.before", event);
      decisions.push("allow");
      await ctx.emitTool("execute.after", { ...event, status: "completed", result: { content: "ok" } });
    } catch {
      decisions.push("reject");
    }
  }
  assert.deepEqual(decisions, ["allow", "allow", "reject"]);
  await cleanup();
});
