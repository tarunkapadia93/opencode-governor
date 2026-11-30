import assert from "node:assert/strict";
import test from "node:test";
import { AttentionPolicy } from "../src/attention.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";
import type { Tokenizer } from "../src/tokens.ts";

function fixedTokenizer(tokens: number): Tokenizer {
  return { id: "fixed-test", count: () => tokens };
}

function attention(overrides: Partial<typeof DEFAULT_POLICY.attention> = {}) {
  return { ...DEFAULT_POLICY.attention, ...overrides };
}

// The handover decision must defer to an external context manager. OpenCode's
// native compaction reports a stale token estimate, so a handover latch that is
// already set keeps firing after DCP has compacted the session.
test("attention: auto + DCP does not handover even at 10x the handover threshold", () => {
  const limit = 1_000;
  const handoverAt = 0.5;
  const tokens = Math.floor(limit * handoverAt) * 10;
  const decision = new AttentionPolicy({
    policy: attention({ activeContextTokens: limit, compactMode: "auto", handoverAt, handoverEnabled: true }),
    tokenizer: fixedTokenizer(tokens),
    dcpActive: true,
  }).evaluate({ messages: "x" });
  assert.ok(tokens >= decision.handoverThreshold * 10);
  assert.equal(decision.handover, false);
  assert.equal(decision.compact, false);
  assert.equal(decision.reason, "dcp");
});

test("attention: external mode does not handover", () => {
  const limit = 1_000;
  const handoverAt = 0.5;
  const tokens = Math.floor(limit * handoverAt) * 10;
  const decision = new AttentionPolicy({
    policy: attention({ activeContextTokens: limit, compactMode: "external", handoverAt, handoverEnabled: true }),
    tokenizer: fixedTokenizer(tokens),
    dcpActive: false,
  }).evaluate({ messages: "x" });
  assert.equal(decision.handover, false);
  assert.equal(decision.compact, false);
  assert.equal(decision.reason, "external");
});

test("attention: request mode without DCP still handovers (guard against over-suppression)", () => {
  const limit = 1_000;
  const handoverAt = 0.5;
  const tokens = Math.floor(limit * handoverAt) * 10;
  const decision = new AttentionPolicy({
    policy: attention({ activeContextTokens: limit, compactMode: "request", handoverAt, handoverEnabled: true }),
    tokenizer: fixedTokenizer(tokens),
    dcpActive: false,
  }).evaluate({ messages: "x" });
  assert.equal(decision.handover, true);
  assert.equal(decision.reason, "handover");
});
