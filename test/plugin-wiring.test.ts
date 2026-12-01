import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConcurrencyGuard } from "../src/concurrency.ts";
import { parseGovernorError } from "../src/errors.ts";
import { LoopDetector } from "../src/loop.ts";
import { setup } from "../src/plugin.ts";
import { stateKeys, type TaskState } from "../src/state.ts";
import { fakeContext, toolEvent, writePolicy } from "./fake-ctx.ts";

type Harness = Awaited<ReturnType<typeof harness>>;

async function harness(overrides: unknown = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-wiring-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "governor-wiring-cfg-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    ...(overrides as object),
  });
  const previous = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = configHome;
  const restore = (): void => {
    if (previous === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previous;
  };
  try {
    const ctx = await fakeContext({
      directory,
      nodes: [{ sessionID: "ses_root", agent: "build" }],
    });
    const cleanupPlugin = await setup(ctx);
    return {
      ctx,
      directory,
      cleanup: async () => {
        await cleanupPlugin();
        restore();
      },
    };
  } catch (error) {
    restore();
    throw error;
  }
}

function isCode(code: string): (error: unknown) => boolean {
  return (error: unknown) =>
    parseGovernorError((error as Error).message)?.code === code;
}

function afterEvent(
  input: ReturnType<typeof toolEvent>,
  status: "completed" | "error" = "completed",
) {
  return {
    ...input,
    status,
    ...(status === "error"
      ? { error: new Error("tool failed") }
      : { result: { content: "ok", output: {}, metadata: {} } }),
  };
}

test("concurrency limit rejects a second active subagent before tool execution", async () => {
  const h: Harness = await harness({ concurrency: { maxConcurrentSubagents: 1 } });
  try {
    await h.ctx.emitTool(
      "execute.before",
      toolEvent({ tool: "subagent", sessionID: "ses_root", id: "call-1", input: { prompt: "work" } }),
    );
    await assert.rejects(
      h.ctx.emitTool(
        "execute.before",
        toolEvent({ tool: "subagent", sessionID: "ses_root", id: "call-2", input: { prompt: "work" } }),
      ),
      isCode("GOV_CONCURRENCY_LIMIT"),
      "second active subagent must be rejected",
    );
  } finally {
    await h.cleanup();
  }
});

test("execute.after releases the concurrency slot, including on error status", async () => {
  const h: Harness = await harness({ concurrency: { maxConcurrentSubagents: 1 } });
  try {
    const first = toolEvent({ tool: "subagent", sessionID: "ses_root", id: "call-1", input: { prompt: "work" } });
    await h.ctx.emitTool("execute.before", first);
    await assert.rejects(
      h.ctx.emitTool(
        "execute.before",
        toolEvent({ tool: "task", sessionID: "ses_root", id: "call-2", input: { prompt: "work" } }),
      ),
      isCode("GOV_CONCURRENCY_LIMIT"),
    );
    await h.ctx.emitTool("execute.after", afterEvent(first, "error"));
    await h.ctx.emitTool(
      "execute.before",
      toolEvent({ tool: "subagent", sessionID: "ses_root", id: "call-2", input: { prompt: "work" } }),
    );
  } finally {
    await h.cleanup();
  }
});

test("loop stage 1 rejects the repeating call and injects a STOP/objective prompt", async () => {
  const h: Harness = await harness({ loop: { maxIdenticalToolCalls: 2 } });
  try {
    let n = 0;
    const event = () =>
      toolEvent({ tool: "bash", sessionID: "ses_root", id: `b-${++n}`, input: { cmd: "same" } });
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));
    assert.equal(h.ctx.prompts.length, 1, "stage 1 must inject one prompt");
    assert.match(h.ctx.prompts[0]!.text, /STOP/);
    assert.match(h.ctx.prompts[0]!.text, /objective/i);
  } finally {
    await h.cleanup();
  }
});

test("loop stage 2 writes checkpoint/handover with first-write-wins objective and hands back", async () => {
  const h: Harness = await harness({ loop: { maxIdenticalToolCalls: 2 } });
  try {
    const taskKey = stateKeys.task("ses_root");
    // Seed the objective through the plugin's own first-write-wins path.
    await h.ctx.emitTool(
      "execute.before",
      toolEvent({ tool: "read", sessionID: "ses_root", id: "seed-alpha", input: { prompt: "Objective ALPHA" } }),
    );
    let n = 0;
    const event = (input: unknown = { cmd: "same" }) =>
      toolEvent({ tool: "bash", sessionID: "ses_root", id: `s-${++n}`, input });
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));
    h.ctx.prompts.length = 0;
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));

    const handback = h.ctx.prompts.find((p) => /hand back|new session/i.test(p.text));
    assert.ok(handback, "stage 2 must inject a hand-back prompt");
    const handoverPath = path.join(
      h.directory,
      ".opencode",
      "governor",
      "handovers",
      "ses_root.md",
    );
    const handover = await readFile(handoverPath, "utf8");
    assert.match(handover, /Objective ALPHA/);
    assert.doesNotMatch(handover, /Objective BETA/);
    const checkpointFiles = await readdir(
      path.join(h.directory, ".opencode", "governor", "checkpoints"),
    );
    assert.ok(checkpointFiles.some((name) => name.endsWith(".json")), "checkpoint must be persisted");

    await h.ctx.emitTool(
      "execute.before",
      toolEvent({ tool: "read", sessionID: "ses_root", id: "later", input: { prompt: "Objective BETA" } }),
    );
    const task = (await h.ctx.storage.get(taskKey)) as TaskState | undefined;
    assert.equal(task?.objective, "Objective ALPHA", "objective must be first-write-wins");
  } finally {
    await h.cleanup();
  }
});

test("context re-walk of one id-less historical message does not trip the loop detector", async () => {
  const h: Harness = await harness({ loop: { maxSimilarTextRepeats: 2 } });
  try {
    const contextInput = (text: string) => ({
      sessionID: "ses_root",
      agent: "build",
      messages: [{ role: "assistant", parts: [{ type: "text", text }] }],
    });
    const repeated = "still stuck on the same long line and refusing to move forward with the task";
    await h.ctx.emit("context", contextInput(repeated));
    await h.ctx.emit("context", contextInput(repeated));
    await h.ctx.emit("context", contextInput(repeated));
    assert.equal(
      h.ctx.prompts.length, 0,
      "re-walking one id-less historical message must not trip",
    );
    assert.equal(h.ctx.compacts.length, 0, "loop detection must not trigger compaction");
  } finally {
    await h.cleanup();
  }
});

test("context re-walk of one historical message id does not trip the loop detector", async () => {
  const h: Harness = await harness({ loop: { maxSimilarTextRepeats: 2 } });
  try {
    const text = "still stuck on the same long line and refusing to move forward";
    const message = { id: "msg_stable", role: "assistant", parts: [{ type: "text", text }] };
    const input = () => ({ sessionID: "ses_root", agent: "build", messages: [message] });
    await h.ctx.emit("context", input());
    await h.ctx.emit("context", input());
    await h.ctx.emit("context", input());
    assert.equal(h.ctx.prompts.length, 0, "re-walking one historical message must not trip");
  } finally {
    await h.cleanup();
  }
});

test("context re-walk of one message with nested info.id does not trip the loop detector", async () => {
  const h: Harness = await harness({ loop: { maxSimilarTextRepeats: 2 } });
  try {
    const text = "still stuck on the same long line and refusing to move forward";
    const message = {
      info: { id: "msg_nested" },
      role: "assistant",
      parts: [{ type: "text", text }],
    };
    const input = () => ({ sessionID: "ses_root", agent: "build", messages: [message] });
    await h.ctx.emit("context", input());
    await h.ctx.emit("context", input());
    await h.ctx.emit("context", input());
    assert.equal(h.ctx.prompts.length, 0, "re-walking one nested info.id message must not trip");
  } finally {
    await h.cleanup();
  }
});

test("after stage 1, re-walked old messages do not cause stage 2", async () => {
  const h: Harness = await harness({ loop: { maxSimilarTextRepeats: 2 } });
  try {
    const text = "still stuck on the same long line and refusing to move forward with the work or making any real progress toward the goal today";
    const message = (id: string) => ({ id, role: "assistant", parts: [{ type: "text", text }] });
    const input = (messages: unknown[]) => ({ sessionID: "ses_root", agent: "build", messages });
    await h.ctx.emit("context", input([message("old_1"), message("old_2")]));
    assert.ok(
      h.ctx.prompts.some((p) => /stage 1/.test(p.text)),
      "two distinct new messages with the same text must trip stage 1",
    );
    const before = h.ctx.prompts.length;
    for (let i = 0; i < 3; i += 1) {
      await h.ctx.emit("context", input([message("old_1"), message("old_2")]));
    }
    assert.equal(h.ctx.prompts.length, before, "old messages re-walked must not add stage 2");
    assert.ok(!h.ctx.prompts.some((p) => /stage 2/.test(p.text)));
  } finally {
    await h.cleanup();
  }
});

test("normal tools and non-repeating text are unaffected", async () => {
  const h: Harness = await harness();
  try {
    for (const id of ["r1", "r2", "r3"]) {
      await h.ctx.emitTool(
        "execute.before",
        toolEvent({ tool: "read", sessionID: "ses_root", id, input: { path: `/tmp/${id}` } }),
      );
      await h.ctx.emitTool("execute.after", afterEvent(
        toolEvent({ tool: "read", sessionID: "ses_root", id, input: { path: `/tmp/${id}` } }),
      ));
    }
    assert.equal(h.ctx.prompts.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("internal faults in the new guards fail open", async () => {
  const originalConcurrency = ConcurrencyGuard.prototype.before;
  const originalLoop = LoopDetector.prototype.observeTool;
  ConcurrencyGuard.prototype.before = () => { throw new Error("internal fault"); };
  LoopDetector.prototype.observeTool = () => { throw new Error("internal fault"); };
  try {
    const h: Harness = await harness();
    try {
      await h.ctx.emitTool(
        "execute.before",
        toolEvent({ tool: "subagent", sessionID: "ses_root", id: "fault-1", input: { prompt: "work" } }),
      );
      assert.equal(h.ctx.prompts.length, 0);
    } finally {
      await h.cleanup();
    }
  } finally {
    ConcurrencyGuard.prototype.before = originalConcurrency;
    LoopDetector.prototype.observeTool = originalLoop;
  }
});

test("loop stage 1 interrupts before delivering a steer STOP prompt", async () => {
  const h: Harness = await harness({ loop: { maxIdenticalToolCalls: 2 } });
  try {
    const calls: string[] = [];
    const originalInterrupt = h.ctx.client?.session?.interrupt;
    const originalPrompt = h.ctx.session.prompt;
    assert.ok(originalInterrupt, "fake client must expose session.interrupt");
    (h.ctx.client as any).session.interrupt = async (input: any) => {
      calls.push("interrupt");
      return originalInterrupt!(input);
    };
    (h.ctx.session as any).prompt = async (input: any) => {
      calls.push("prompt:" + input.delivery);
      return originalPrompt!(input);
    };
    const event = () => toolEvent({ tool: "read", sessionID: "ses_root", id: "loop-steer", input: { path: "same" } });
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));
    assert.deepEqual(calls.slice(0, 2), ["interrupt", "prompt:steer"]);
  } finally { await h.cleanup(); }
});

test("loop STOP prompt falls back to queue when steer is rejected", async () => {
  const h: Harness = await harness({ loop: { maxIdenticalToolCalls: 2 } });
  try {
    const deliveries: string[] = [];
    const originalPrompt = h.ctx.session.prompt;
    (h.ctx.session as any).prompt = async (input: any) => {
      deliveries.push(input.delivery);
      if (input.delivery === "steer") throw new Error("steer rejected");
      return originalPrompt!(input);
    };
    const event = () => toolEvent({ tool: "read", sessionID: "ses_root", id: "loop-queue", input: { path: "same" } });
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));
    assert.deepEqual(deliveries, ["steer", "queue"]);
  } finally { await h.cleanup(); }
});

test("interrupt API fault does not block the STOP prompt", async () => {
  const h: Harness = await harness({ loop: { maxIdenticalToolCalls: 2 } });
  try {
    (h.ctx.client as any).session.interrupt = async () => { throw new Error("interrupt fault"); };
    const event = () => toolEvent({ tool: "read", sessionID: "ses_root", id: "loop-fault", input: { path: "same" } });
    await h.ctx.emitTool("execute.before", event());
    await assert.rejects(h.ctx.emitTool("execute.before", event()), isCode("GOV_LOOP_DETECTED"));
    assert.ok(h.ctx.prompts.some((x) => x.delivery === "steer"), "steer prompt must still be delivered");
  } finally { await h.cleanup(); }
});

test("idle of a child subagent releases the parent session concurrency slot", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-idle-"));
  const configHome = await mkdtemp(path.join(os.tmpdir(), "governor-idle-cfg-"));
  await writePolicy(directory, {
    handoff: { mode: "off" },
    evidence: { enforce: false },
    attention: { compactMode: "external" },
    checkpoints: { everyToolCalls: 0 },
    concurrency: { maxConcurrentSubagents: 1 },
  });
  const previous = process.env.GOVERNOR_CONFIG_HOME;
  process.env.GOVERNOR_CONFIG_HOME = configHome;
  try {
    const ctx = await fakeContext({
      directory,
      nodes: [
        { sessionID: "ses_parent", agent: "build" },
        { sessionID: "ses_child", parentID: "ses_parent", agent: "general" },
      ],
    });
    const cleanupPlugin = await setup(ctx);
    try {
      await ctx.emitTool("execute.before", toolEvent({ tool: "subagent", sessionID: "ses_parent", id: "call-1", input: { prompt: "work" } }));
      await assert.rejects(
        ctx.emitTool("execute.before", toolEvent({ tool: "subagent", sessionID: "ses_parent", id: "call-2", input: {} })),
        isCode("GOV_CONCURRENCY_LIMIT"),
      );
      await ctx.emit("experimental.idle", { sessionID: "ses_child", background: [{ id: "bg" }] });
      await ctx.emitTool("execute.before", toolEvent({ tool: "subagent", sessionID: "ses_parent", id: "call-3", input: { prompt: "work" } }));
    } finally {
      await cleanupPlugin();
    }
  } finally {
    if (previous === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previous;
  }
});
