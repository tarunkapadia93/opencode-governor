import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AttentionPolicy, CONTEXT_NUDGE_KEY, evaluateNudge } from "../src/attention.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import { setup } from "../src/plugin.ts";
import type { Tokenizer } from "../src/tokens.ts";
import { fakeContext, writePolicy } from "./fake-ctx.ts";

function fixedTokenizer(tokens: number): Tokenizer {
  return { id: "fixed-test", count: () => tokens };
}

function attention(overrides: Record<string, unknown> = {}) {
  return { ...DEFAULT_POLICY.attention, ...overrides };
}

function decided(tokens: number, overrides: Record<string, unknown> = {}) {
  const limit = (overrides.limit as number) ?? 1000;
  return new AttentionPolicy({
    policy: attention({ activeContextTokens: limit, ...overrides }),
    tokenizer: fixedTokenizer(tokens),
    dcpActive: overrides.dcpActive === true,
  }).evaluate({ messages: "x" });
}

test("nudge: fires at nudgeAt with used/max, remaining and directive", () => {
  assert.equal(CONTEXT_NUDGE_KEY, "governor.context-nudge");
  const at = evaluateNudge({ policy: attention(), decision: decided(600) });
  assert.ok(at);
  assert.equal(at.used, 600);
  assert.equal(at.max, 1000);
  assert.equal(at.remaining, 400);
  assert.match(at.text, /600\/1000/);
  assert.match(at.text, /400/);
  assert.match(at.text, /objective|checkpoint|delegate|concise/i);
  assert.equal(evaluateNudge({ policy: attention(), decision: decided(599) }), undefined);
});

test("nudge: no fire when limit unknown", () => {
  const decision = decided(600, { limit: 0 });
  assert.equal(decision.reason, "no-limit");
  assert.equal(evaluateNudge({ policy: attention(), decision }), undefined);
});

test("nudge: cooldown respected across calls", () => {
  const decision = decided(600);
  assert.equal(evaluateNudge({ policy: attention(), decision, calls: { calls: 5, lastNudgeCalls: 1 } }), undefined);
  assert.ok(evaluateNudge({ policy: attention(), decision, calls: { calls: 6, lastNudgeCalls: 1 } }));
  assert.ok(evaluateNudge({ policy: attention(), decision, calls: { calls: 5 } }));
});

test("nudge: suppressed when handover or compact fires", () => {
  const handover = decided(900, { handoverAt: 0.5, handoverEnabled: true });
  assert.equal(handover.handover, true);
  assert.equal(evaluateNudge({ policy: attention(), decision: handover }), undefined);
  const compact = decided(700, { compactAt: 0.6, handoverEnabled: false, minCallsBetweenCompactions: 0 });
  assert.equal(compact.compact, true);
  assert.equal(evaluateNudge({ policy: attention(), decision: compact }), undefined);
});

test("nudge: DCP active still emits informational nudge; handover/compact stay suppressed", () => {
  const dcp = decided(700, { compactMode: "auto", dcpActive: true });
  assert.equal(dcp.reason, "dcp");
  assert.equal(dcp.handover, false);
  assert.equal(dcp.compact, false);
  assert.equal(CONTEXT_NUDGE_KEY, "governor.context-nudge");
  const nudge = evaluateNudge({ policy: attention(), decision: dcp, dcpActive: true });
  assert.ok(nudge);
  assert.equal(nudge.max, 1000);
  const external = decided(700, { compactMode: "external" });
  assert.equal(external.reason, "external");
  assert.ok(evaluateNudge({ policy: attention(), decision: external, dcpActive: true }));
});

test("nudge: internal faults fail open", () => {
  assert.equal(evaluateNudge({ policy: attention({ nudgeAt: Number.NaN, nudgeCooldownCalls: Number.NaN }), decision: decided(600) }), undefined);
  assert.doesNotThrow(() => evaluateNudge({ policy: attention(), decision: decided(600), calls: { calls: Number.NaN, lastNudgeCalls: Number.NaN } }));
});

test("nudge: context hook writes one instruction entry under governor.context-nudge", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-nudge-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "governor-nudge-cfg-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { activeContextTokens: 0, compactMode: "external", nudgeAt: 0.001, nudgeCooldownCalls: 5 },
    checkpoints: { everyToolCalls: 0 },
  });
  const previousHome = process.env.GOVERNOR_CONFIG_HOME;
  const previousTokens = process.env.GOVERNOR_CONTEXT_TOKENS;
  process.env.GOVERNOR_CONFIG_HOME = configHome;
  process.env.GOVERNOR_CONTEXT_TOKENS = "1000";
  try {
    const ctx = await fakeContext({ directory, nodes: [{ sessionID: "ses_root", agent: "build" }], plugins: ["dcp"] });
    const dispose = await setup(ctx);
    await ctx.emit("context", { sessionID: "ses_root", messages: "hello world" });
    const entries = ctx.instructions.filter((entry) => entry.key === CONTEXT_NUDGE_KEY);
    assert.equal(entries.length, 1);
    assert.equal((entries[0].value as { max: number }).max, 1000);
    assert.equal(ctx.compacts.length, 0);
    await dispose();
  } finally {
    if (previousHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousHome;
    if (previousTokens === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previousTokens;
  }
});