import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ArtifactStore } from "../src/artifacts.ts";
import { HandoffGovernor } from "../src/handoff.ts";
import { ToolOutputGovernor } from "../src/output.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";

test("test 8a: large tool output is truncated with a readable artifact ref", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-output-"));
  const store = new ArtifactStore(root);
  const governor = new ToolOutputGovernor({ maxToolTokens: 100, artifactStore: store });
  const original = "y".repeat(4000);
  const result: { content: string } = { content: original };
  const changed = await governor.after({ tool: "read", sessionID: "ses_root", id: "call_1", result });
  assert.equal(changed, true);
  assert.match(result.content, /full output saved to/);
  assert.ok(result.content.length < original.length);
  const text = await store.read(/full output saved to (.*?) \(/.exec(result.content)![1]!);
  assert.match(text, new RegExp(`y{100}`));
});

test("test 8b: truncation preserves file parts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-output-"));
  const store = new ArtifactStore(root);
  const governor = new ToolOutputGovernor({ maxToolTokens: 50, artifactStore: store });
  const result = {
    content: [
      { type: "text", text: "z".repeat(2000) },
      { type: "file", uri: "file:///tmp/screenshot.png", mime: "image/png", name: "screenshot" },
    ],
  };
  await governor.after({ tool: "read", sessionID: "ses_root", id: "call_2", result });
  assert.ok(Array.isArray(result.content));
  assert.equal(result.content[1]!.type, "file");
  assert.equal(result.content[1]!.uri, "file:///tmp/screenshot.png");
});

test("test 8c: subagent handoff output is capped by the governor when DCP is absent", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-output-"));
  const store = new ArtifactStore(root);
  const governor = new HandoffGovernor({
    policy: { ...DEFAULT_POLICY.handoff, outputMode: "governor", maxOutputTokens: 100 },
  });
  const result: { content: string } = { content: "a".repeat(4000) };
  const changed = await governor.afterSubagent({
    event: { tool: "subagent", sessionID: "ses_root", id: "call_3", result },
    artifactStore: store,
  });
  assert.equal(changed, true);
  assert.match(result.content, /full output saved to/);
  assert.ok(result.content.length < 4000);
});

test("external output mode leaves DCP in control", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-output-"));
  const store = new ArtifactStore(root);
  const governor = new HandoffGovernor({
    policy: { ...DEFAULT_POLICY.handoff, outputMode: "external" },
  });
  const result: { content: string } = { content: "a".repeat(4000) };
  const changed = await governor.afterSubagent({
    event: { tool: "subagent", sessionID: "ses_root", id: "call_4", result },
    artifactStore: store,
    dcpActive: true,
  });
  assert.equal(changed, false);
  assert.equal(result.content.length, 4000);
});

test("test 8d: default limit admits normal source files but still caps huge output", async () => {
  assert.equal(DEFAULT_POLICY.output.maxToolTokens, 20000);
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-output-"));
  const store = new ArtifactStore(root);
  const tokenizer = { id: "chars", count: (text: string) => text.length, truncate: (text: string, max: number) => text.slice(0, max) };
  const governor = new ToolOutputGovernor({
    maxToolTokens: DEFAULT_POLICY.output.maxToolTokens,
    artifactStore: store,
    tokenizer,
  });
  const normal = "x".repeat(2000);
  const normalResult: { content: string } = { content: normal };
  const normalChanged = await governor.after({
    tool: "read", sessionID: "ses_root", id: "call_5", result: normalResult,
  });
  assert.equal(normalChanged, false);
  assert.equal(normalResult.content, normal);
  assert.doesNotMatch(normalResult.content, /full output saved to/);

  const hugeResult: { content: string } = { content: "y".repeat(40000) };
  const hugeChanged = await governor.after({
    tool: "read", sessionID: "ses_root", id: "call_6", result: hugeResult,
  });
  assert.equal(hugeChanged, true);
  assert.match(hugeResult.content, /full output saved to/);
  const ref = /full output saved to (.*?) \(/.exec(hugeResult.content)![1]!;
  assert.ok((await store.read(ref)).length > 0);
});
