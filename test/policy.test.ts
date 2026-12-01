import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ArtifactStore, artifactMarker } from "../src/artifacts.ts";
import { governorError, parseGovernorError, PolicyError } from "../src/errors.ts";
import {
  DEFAULT_POLICY,
  deepMerge,
  loadPolicy,
  resolvePolicy,
  validatePolicy,
} from "../src/policy.ts";
import { countTokens, estimateTokenizer, truncateToTokens } from "../src/tokens.ts";

test("default budgets match the required initial policy", () => {
  assert.equal(DEFAULT_POLICY.budgets.parentCycle.limit, 30);
  assert.equal(DEFAULT_POLICY.budgets.subagent.limitPerTask, 0);
  assert.equal(DEFAULT_POLICY.budgets.taskTotal.limit, 300);
  assert.equal(DEFAULT_POLICY.budgets.delegation.maxDepth, 2);
  assert.equal(DEFAULT_POLICY.budgets.delegation.maxChildrenPerParent, 0);
  assert.equal(DEFAULT_POLICY.budgets.parentCycle.resetOnChildReturn, true);
  assert.equal(DEFAULT_POLICY.budgets.parentCycle.countFailures, true);
  assert.deepEqual(DEFAULT_POLICY.budgets.parentCycle.exemptTools, ["subagent", "task", "memory", "mcp__*"]);
});

test("unknown policy versions are rejected with machine-readable issues", () => {
  assert.throws(
    () => validatePolicy({ ...DEFAULT_POLICY, version: 2 }),
    (error: unknown) => error instanceof PolicyError && error.issues.some((issue) => issue.includes("version")),
  );
});

test("agent overrides win over task overrides", async () => {
  const policy = await loadPolicy({
    overrides: {
      tasks: { android: { budgets: { parentCycle: { limit: 3 } } } },
      agents: { build: { budgets: { parentCycle: { limit: 7 } } } },
    },
  });
  const resolved = resolvePolicy(policy, "build", "android");
  assert.equal(resolved.budgets.parentCycle.limit, 7);
  assert.equal(resolvePolicy(policy, "other", "android").budgets.parentCycle.limit, 3);
});

test("policy loads defaults when the file is absent", async () => {
  const policy = await loadPolicy({ path: path.join(os.tmpdir(), "definitely-missing-governor-policy.json") });
  assert.deepEqual(policy, DEFAULT_POLICY);
});

test("governor errors carry a parseable JSON payload", () => {
  const error = governorError("GOV_BUDGET_EXCEEDED", { scope: "parent-cycle", used: 5, limit: 5 });
  const parsed = parseGovernorError(error.message);
  assert.equal(parsed?.code, "GOV_BUDGET_EXCEEDED");
  assert.equal(parsed?.scope, "parent-cycle");
  assert.equal(parsed?.used, 5);
});

test("token estimates are labeled approximate and truncate within budget", () => {
  assert.equal(estimateTokenizer.id, "estimate:chars4");
  const text = "x".repeat(4000);
  assert.equal(countTokens(text), 1000);
  const truncated = truncateToTokens(text, 100);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.tokens, 100);
  assert.equal(truncated.tokenizer, "estimate:chars4");
});

test("artifacts round-trip and block path escapes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-artifacts-"));
  const store = new ArtifactStore(root);
  const ref = await store.save("tool", "call_1", { hello: "world" });
  assert.match(artifactMarker(ref), /full output saved to/);
  const text = await readFile(ref.path, "utf8");
  assert.match(text, /hello/);
  await assert.rejects(() => store.read(path.join(root, "..", "outside.json")));
});

test("delegation children default allows many fresh workers", () => {
  assert.equal(DEFAULT_POLICY.budgets.delegation.maxChildrenPerParent, 0);
});

test("concurrency defaults keep one active subagent", () => {
  assert.deepEqual(DEFAULT_POLICY.concurrency, {
    enabled: true,
    maxConcurrentSubagents: 1,
    subagentTools: ["subagent", "task"],
    releaseOnIdle: true,
    releaseOnError: true,
  });
});

test("loop defaults use the approved sane thresholds", () => {
  assert.deepEqual(DEFAULT_POLICY.loop, {
    enabled: true,
    maxIdenticalToolCalls: 5,
    maxSimilarTextRepeats: 3,
    historyWindow: 10,
    minTextChars: 120,
    minTextLines: 0,
    detectSingleLine: true,
    fingerprintChars: 300,
    maxChunks: 5,
    chatHookEnabled: false,
  });
});

test("attention nudge defaults are proactive", () => {
  assert.equal(DEFAULT_POLICY.attention.nudgeAt, 0.6);
  assert.equal(DEFAULT_POLICY.attention.nudgeCooldownCalls, 5);
});

test("invalid concurrency, loop, and nudge values fail with GOV_POLICY_INVALID", () => {
  const invalids: unknown[] = [
    { concurrency: { enabled: "yes" } },
    { concurrency: { subagentTools: "subagent" } },
    { loop: { enabled: 1 } },
    { loop: { detectSingleLine: "true" } },
    { attention: { nudgeAt: 2 } },
    { attention: { activeContextTokens: -1 } },
  ];
  for (const override of invalids) {
    assert.throws(
      () => validatePolicy(deepMerge(DEFAULT_POLICY, override)),
      (error: unknown) => parseGovernorError((error as Error).message)?.code === "GOV_POLICY_INVALID",
      `expected GOV_POLICY_INVALID for ${JSON.stringify(override)}`,
    );
  }
});

test("auto-detect context size and older policies without new namespaces stay valid", () => {
  assert.doesNotThrow(() =>
    validatePolicy(deepMerge(DEFAULT_POLICY, { attention: { activeContextTokens: 0 } })),
  );
  const older = structuredClone(DEFAULT_POLICY) as Record<string, unknown>;
  delete older.concurrency;
  delete older.loop;
  delete (older.attention as Record<string, unknown>).nudgeAt;
  delete (older.attention as Record<string, unknown>).nudgeCooldownCalls;
  assert.doesNotThrow(() => validatePolicy(older));
});

test("resolved policies retain the new namespaces", async () => {
  const resolved = resolvePolicy(await loadPolicy(), "build", "android");
  assert.deepEqual(resolved.concurrency, DEFAULT_POLICY.concurrency);
  assert.deepEqual(resolved.loop, DEFAULT_POLICY.loop);
});

test("checked-in policy exposes new namespaces and keeps approved limits", async () => {
  const policy = await loadPolicy({ path: path.join(import.meta.dirname, "..", "governor.policy.json") });
  assert.equal(policy.budgets.delegation.maxChildrenPerParent, 0);
  assert.equal(policy.budgets.parentCycle.limit, 30);
  assert.equal(policy.budgets.subagent.limitPerTask, 0);
  assert.deepEqual(policy.concurrency, DEFAULT_POLICY.concurrency);
  assert.deepEqual(policy.loop, DEFAULT_POLICY.loop);
  assert.equal(policy.attention.nudgeAt, 0.6);
  assert.equal(policy.attention.nudgeCooldownCalls, 5);
});

test("shipped defaults are sane and consistent between DEFAULT_POLICY and governor.policy.json", async () => {
  const assertApproved = (p: typeof DEFAULT_POLICY, label: string) => {
    assert.equal(p.budgets.parentCycle.limit, 30, `${label}: budgets.parentCycle.limit`);
    assert.equal(p.budgets.subagent.limitPerTask, 0, `${label}: budgets.subagent.limitPerTask`);
    assert.equal(p.budgets.taskTotal.limit, 300, `${label}: budgets.taskTotal.limit`);
    assert.equal(p.budgets.delegation.maxChildrenPerParent, 0, `${label}: maxChildrenPerParent`);
    assert.equal(p.concurrency.maxConcurrentSubagents, 1, `${label}: maxConcurrentSubagents`);
    assert.equal(p.loop.maxIdenticalToolCalls, 5, `${label}: maxIdenticalToolCalls`);
    assert.equal(p.loop.maxSimilarTextRepeats, 3, `${label}: maxSimilarTextRepeats`);
    assert.equal(p.loop.minTextChars, 120, `${label}: minTextChars`);
    assert.equal(p.attention.nudgeAt, 0.6, `${label}: nudgeAt`);
    assert.equal(p.attention.handoverAt, 0.7, `${label}: handoverAt`);
    assert.equal(p.attention.compactAt, 0.85, `${label}: compactAt`);
    assert.equal(p.attention.activeContextTokens, 0, `${label}: activeContextTokens`);
    assert.equal(p.attention.nudgeCooldownCalls, 5, `${label}: nudgeCooldownCalls`);
    assert.equal(p.checkpoints.everyToolCalls, 10, `${label}: everyToolCalls`);
    assert.equal(p.output.maxToolTokens, 20000, `${label}: maxToolTokens`);
  };
  assertApproved(DEFAULT_POLICY, "DEFAULT_POLICY");
  assertApproved(
    await loadPolicy({ path: path.join(import.meta.dirname, "..", "governor.policy.json") }),
    "governor.policy.json",
  );
});
