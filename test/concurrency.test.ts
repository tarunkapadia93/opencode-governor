import assert from "node:assert/strict";
import test from "node:test";
import { ConcurrencyGuard } from "../src/concurrency.ts";
import { parseGovernorError } from "../src/errors.ts";

function event(tool: string, callID: string, sessionID = "ses_parent") {
  return { tool, callID, sessionID };
}

function limitPayload(error: unknown) {
  const payload = parseGovernorError((error as Error).message);
  assert.ok(payload, "expected a GOV_* payload");
  return payload;
}

test("first subagent call is allowed and a second is rejected", () => {
  const guard = new ConcurrencyGuard();
  assert.doesNotThrow(() => guard.before(event("subagent", "call-1")));
  assert.throws(
    () => guard.before(event("task", "call-2")),
    (error: unknown) => {
      const payload = limitPayload(error);
      assert.equal(payload.code, "GOV_CONCURRENCY_LIMIT");
      assert.equal(payload.scope, "subagent-concurrency");
      assert.equal(payload.limit, 1);
      assert.equal(payload.used, 1);
      assert.match(
        (error as Error).message,
        /CONCURRENCY_LIMIT \(1\): Maximum of 1 active subagent\(s\) allowed at once/
      );
      return true;
    }
  );
});

test("distinct sessions are independent", () => {
  const guard = new ConcurrencyGuard();
  assert.doesNotThrow(() => guard.before(event("subagent", "a-1", "ses-a")));
  assert.doesNotThrow(() => guard.before(event("subagent", "b-1", "ses-b")));
  assert.throws(() => guard.before(event("subagent", "a-2", "ses-a")), /GOV_CONCURRENCY_LIMIT/);
});

test("replaying the same callID is idempotent", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "call-1"));
  assert.doesNotThrow(() => guard.before(event("subagent", "call-1")));
  assert.doesNotThrow(() => guard.before({ tool: "subagent", id: "call-1", sessionID: "ses_parent" }));
  assert.throws(() => guard.before(event("subagent", "call-2")), /GOV_CONCURRENCY_LIMIT/);
});

test("after() releases the call so the next one can start", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "call-1"));
  guard.after(event("subagent", "call-1"));
  assert.doesNotThrow(() => guard.before(event("subagent", "call-2")));
});

test("release(sessionID) clears one session and release() clears all", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "a-1", "ses-a"));
  guard.before(event("subagent", "b-1", "ses-b"));
  guard.release("ses-a");
  assert.doesNotThrow(() => guard.before(event("subagent", "a-2", "ses-a")));
  assert.throws(() => guard.before(event("subagent", "b-2", "ses-b")), /GOV_CONCURRENCY_LIMIT/);
  guard.release();
  assert.doesNotThrow(() => guard.before(event("subagent", "b-3", "ses-b")));
});

test("OPENCODE_MAX_SUBAGENTS overrides the policy limit", () => {
  const original = process.env.OPENCODE_MAX_SUBAGENTS;
  process.env.OPENCODE_MAX_SUBAGENTS = "2";
  try {
    const guard = new ConcurrencyGuard();
    guard.before(event("subagent", "call-1"));
    guard.before(event("subagent", "call-2"));
    assert.throws(
      () => guard.before(event("subagent", "call-3")),
      (error: unknown) => {
        const payload = limitPayload(error);
        assert.equal(payload.limit, 2);
        assert.equal(payload.used, 2);
        assert.match((error as Error).message, /CONCURRENCY_LIMIT \(2\): Maximum of 2 active subagent\(s\)/);
        return true;
      }
    );
  } finally {
    if (original === undefined) delete process.env.OPENCODE_MAX_SUBAGENTS;
    else process.env.OPENCODE_MAX_SUBAGENTS = original;
  }
});

test("non-subagent tools are not counted", () => {
  const guard = new ConcurrencyGuard();
  assert.doesNotThrow(() => guard.before(event("read", "r-1")));
  assert.doesNotThrow(() => guard.before(event("write", "w-1")));
  assert.doesNotThrow(() => guard.before(event("subagent", "call-1")));
});

test("an error during after() clears stale locks for the session", () => {
  const original = process.env.OPENCODE_MAX_SUBAGENTS;
  process.env.OPENCODE_MAX_SUBAGENTS = "2";
  try {
    const guard = new ConcurrencyGuard();
    guard.before(event("subagent", "call-1"));
    guard.before(event("subagent", "call-2"));
    guard.after({ tool: "subagent", callID: "call-1", sessionID: "ses_parent", error: new Error("failed") });
    assert.doesNotThrow(() => guard.before(event("subagent", "call-3")));
    assert.doesNotThrow(() => guard.before(event("subagent", "call-4")));
  } finally {
    if (original === undefined) delete process.env.OPENCODE_MAX_SUBAGENTS;
    else process.env.OPENCODE_MAX_SUBAGENTS = original;
  }
});

test("internal faults fail open", () => {
  const guard = new ConcurrencyGuard();
  const hostile = {
    get tool(): string {
      throw new Error("broken event");
    },
  };
  assert.doesNotThrow(() => guard.before(hostile));
  assert.doesNotThrow(() => guard.after(hostile));
  assert.doesNotThrow(() => guard.release(undefined));
});

test("after() releases by call ID even when sessionID is a child session", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "call-1", "ses_parent"));
  guard.after(event("subagent", "call-1", "ses_child"));
  assert.doesNotThrow(() => guard.before(event("subagent", "call-2", "ses_parent")));
});

test("error path releases by call ID even when sessionID is a child session", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "call-1", "ses_parent"));
  guard.after({ tool: "subagent", callID: "call-1", id: "call-1", sessionID: "ses_child", error: new Error("failed") });
  assert.doesNotThrow(() => guard.before(event("subagent", "call-2", "ses_parent")));
});

test("releaseForChild releases the owning parent and keeps other sessions isolated", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "a-1", "ses-a"));
  guard.before(event("subagent", "b-1", "ses-b"));
  guard.releaseForChild("ses-a-child", "ses-a");
  assert.doesNotThrow(() => guard.before(event("subagent", "a-2", "ses-a")));
  assert.throws(() => guard.before(event("subagent", "b-2", "ses-b")), /GOV_CONCURRENCY_LIMIT/);
  guard.releaseForChild("ses-b-child", "ses-b");
  assert.doesNotThrow(() => guard.before(event("subagent", "b-2", "ses-b")));
});

test("two parent sessions each hold one active subagent across child idle releases", () => {
  const guard = new ConcurrencyGuard();
  guard.before(event("subagent", "a-1", "ses-a"));
  guard.before(event("subagent", "b-1", "ses-b"));
  guard.releaseForChild("ses-a-child", "ses-a");
  assert.doesNotThrow(() => guard.before(event("subagent", "a-2", "ses-a")));
  assert.throws(() => guard.before(event("subagent", "b-2", "ses-b")), /GOV_CONCURRENCY_LIMIT/);
});
