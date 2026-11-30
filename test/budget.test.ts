import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionGovernor, type BudgetEvent } from "../src/budget.ts";
import { parseGovernorError } from "../src/errors.ts";
import { loadPolicy } from "../src/policy.ts";
import { MemoryStateStore, type SessionNode } from "../src/state.ts";

const policy = await loadPolicy({
  overrides: {
    budgets: {
      parentCycle: { limit: 5, resetOnChildReturn: true, countFailures: true, exemptTools: ["subagent", "task"] },
      subagent: { limitPerTask: 5, countFailures: true },
      taskTotal: { limit: 0 },
      delegation: { maxDepth: 2, maxChildrenPerParent: 4, tools: ["subagent", "task"], blockSelfRecursion: true },
    },
  },
});

function makeHarness() {
  const nodes = new Map<string, SessionNode>([
    ["ses_root", { sessionID: "ses_root", agent: "build", depth: 0, rootID: "ses_root" }],
    ["ses_child", { sessionID: "ses_child", parentID: "ses_root", agent: "explore", depth: 1, rootID: "ses_root" }],
    ["ses_grand", { sessionID: "ses_grand", parentID: "ses_child", agent: "explore", depth: 2, rootID: "ses_root" }],
  ]);
  const state = new MemoryStateStore();
  const governor = new ExecutionGovernor({
    policy,
    state,
    resolveSession: async (sessionID) => {
      const node = nodes.get(sessionID);
      if (!node) throw new Error(`unknown session ${sessionID}`);
      return node;
    },
    now: () => 1_000,
  });
  let executed = 0;
  const event = (sessionID: string, tool: string, id: string, input: unknown = {}): BudgetEvent => ({
    sessionID,
    tool,
    id,
    input,
    agent: nodes.get(sessionID)?.agent ?? "build",
  });
  const call = async (input: BudgetEvent) => {
    const decision = await governor.before(input);
    if (decision.action === "allow") {
      executed += 1;
      await governor.after({ ...input, status: "completed", result: { metadata: {} } });
    }
    return decision;
  };
  return { governor, state, nodes, event, call, executed: () => executed };
}

test("test 1: the sixth parent tool call is rejected before execution", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 5; index++) {
    const decision = await harness.call(harness.event("ses_root", "read", `call_${index}`));
    assert.equal(decision.action, "allow", `call ${index} should be allowed`);
  }
  const rejected = await harness.call(harness.event("ses_root", "read", "call_6"));
  assert.equal(rejected.action, "reject");
  if (rejected.action === "reject") {
    const payload = parseGovernorError(rejected.error.message);
    assert.equal(payload?.code, "GOV_BUDGET_EXCEEDED");
    assert.equal(payload?.scope, "parent-cycle");
    assert.equal(payload?.limit, 5);
    assert.equal(payload?.used, 6);
  }
  assert.equal(harness.executed(), 5, "the rejected call must never execute");
});

test("test 2: a failed tool call still consumes the budget", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 5; index++) {
    const decision = await harness.governor.before(harness.event("ses_root", "read", `call_${index}`));
    assert.equal(decision.action, "allow");
    await harness.governor.after({
      ...harness.event("ses_root", "read", `call_${index}`),
      status: index === 1 ? "error" : "completed",
      ...(index === 1 ? { error: new Error("boom") } : { result: {} }),
    });
  }
  const rejected = await harness.governor.before(harness.event("ses_root", "read", "call_6"));
  assert.equal(rejected.action, "reject");
});

test("test 3: a child return resets the parent cycle exactly once", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 5; index++) {
    await harness.call(harness.event("ses_root", "read", `call_${index}`));
  }
  assert.equal((await harness.governor.before(harness.event("ses_root", "read", "call_6"))).action, "reject");

  await harness.governor.onChildIdle("ses_child");
  const allowed = await harness.call(harness.event("ses_root", "read", "call_after_child"));
  assert.equal(allowed.action, "allow");

  // A duplicate idle must not reset the fresh cycle again.
  await harness.call(harness.event("ses_root", "read", "call_after_child_2"));
  await harness.governor.onChildIdle("ses_child");
  const state = await harness.state.load<any>("governor:v1:session:ses_root");
  assert.equal(state.cycleUsed, 2, "duplicate idle must not wipe the new cycle");
});

test("test 4: the fifth new child is rejected", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 4; index++) {
    const decision = await harness.governor.before(
      harness.event("ses_root", "subagent", `sub_${index}`, { prompt: `task ${index}`, agent: "explore" }),
    );
    assert.equal(decision.action, "allow", `child ${index} should be allowed`);
    await harness.governor.after({
      ...harness.event("ses_root", "subagent", `sub_${index}`, { prompt: `task ${index}`, agent: "explore" }),
      status: "completed",
      result: { metadata: { sessionID: `ses_root_child_${index}` } },
    });
  }
  const rejected = await harness.governor.before(
    harness.event("ses_root", "subagent", "sub_5", { prompt: "task 5", agent: "explore" }),
  );
  assert.equal(rejected.action, "reject");
  if (rejected.action === "reject") {
    assert.equal(parseGovernorError(rejected.error.message)?.code, "GOV_DELEGATION_CHILDREN");
  }
});

test("test 5: a subagent has an independent five-call task budget", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 5; index++) {
    const decision = await harness.call(harness.event("ses_child", "read", `child_${index}`));
    assert.equal(decision.action, "allow", `child call ${index} should be allowed`);
  }
  const rejected = await harness.call(harness.event("ses_child", "read", "child_6"));
  assert.equal(rejected.action, "reject");
  if (rejected.action === "reject") {
    assert.equal(parseGovernorError(rejected.error.message)?.scope, "subagent-task");
  }
  assert.equal((await harness.call(harness.event("ses_root", "read", "root_1"))).action, "allow");
});

test("test 6: a depth-2 session cannot delegate deeper", async () => {
  const harness = makeHarness();
  const rejected = await harness.governor.before(
    harness.event("ses_grand", "subagent", "deep_1", { prompt: "do a thing", agent: "explore" }),
  );
  assert.equal(rejected.action, "reject");
  if (rejected.action === "reject") {
    const payload = parseGovernorError(rejected.error.message);
    assert.equal(payload?.code, "GOV_DELEGATION_DEPTH");
    assert.equal(payload?.maxDepth, 2);
  }
});

test("delegation is allowed after the parent cycle is exhausted", async () => {
  const harness = makeHarness();
  for (let index = 1; index <= 5; index++) await harness.call(harness.event("ses_root", "read", `call_${index}`));
  const delegated = await harness.governor.before(
    harness.event("ses_root", "subagent", "delegate_1", { prompt: "take over", agent: "explore" }),
  );
  assert.equal(delegated.action, "allow");
});
