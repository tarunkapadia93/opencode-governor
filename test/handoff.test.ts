import assert from "node:assert/strict";
import test from "node:test";
import { HandoffGovernor, handoffTemplate, parseHandoff } from "../src/handoff.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";

const fields = DEFAULT_POLICY.handoff.requiredFields;

test("test 7a: an oversized handoff prompt is rejected with a machine-readable code", () => {
  const governor = new HandoffGovernor({
    policy: { ...DEFAULT_POLICY.handoff, maxInputTokens: 100, mode: "warn" },
  });
  const result = governor.before({
    tool: "subagent",
    sessionID: "ses_root",
    agent: "build",
    input: { prompt: "x".repeat(500) },
  });
  assert.equal(result.action, "reject");
  assert.match(result.error!.message, /^GOV_HANDOFF_TOO_LARGE /);
  const payload = JSON.parse(result.error!.message.slice(result.error!.message.indexOf(" ") + 1));
  assert.equal(payload.limit, 100);
  assert.equal(payload.used, 125);
});

test("test 7b: missing fields are warned with the exact template in warn mode", () => {
  const governor = new HandoffGovernor({ policy: { ...DEFAULT_POLICY.handoff, mode: "warn" } });
  const result = governor.before({
    tool: "subagent",
    sessionID: "ses_root",
    agent: "build",
    input: { prompt: "Fix the bug." },
  });
  assert.equal(result.action, "allow");
  assert.match(result.prompt!, /\[governor handoff template\]/);
  assert.match(result.prompt!, /objective/);
  assert.equal(result.parsed.missing.length, 8);
});

test("test 7c: missing fields are rejected in enforce mode", () => {
  const governor = new HandoffGovernor({ policy: { ...DEFAULT_POLICY.handoff, mode: "enforce" } });
  const result = governor.before({
    tool: "subagent",
    sessionID: "ses_root",
    agent: "build",
    input: { prompt: "Fix the bug." },
  });
  assert.equal(result.action, "reject");
  assert.match(result.error!.message, /^GOV_HANDOFF_INVALID /);
  assert.match(result.error!.message, /objective/);
});

test("test 7d: a complete fenced handoff passes without reduction", () => {
  const governor = new HandoffGovernor({ policy: { ...DEFAULT_POLICY.handoff, mode: "enforce" } });
  const prompt = [
    "Do the work.",
    "```handoff",
    JSON.stringify({
      objective: "fix",
      workPerformed: "none yet",
      filesChanged: [],
      findings: [],
      evidenceRefs: ["artifact://a"],
      tests: [],
      risks: [],
      nextAction: "start",
    }),
    "```",
  ].join("\n");
  const result = governor.before({ tool: "subagent", sessionID: "ses_root", agent: "build", input: { prompt } });
  assert.equal(result.action, "allow");
  assert.equal(result.prompt, undefined);
  assert.equal(result.parsed.present, true);
  assert.deepEqual(result.parsed.missing, []);
});

test("headings are accepted as a handoff format", () => {
  const parsed = parseHandoff(
    ["## Objective", "fix it", "", "## Work performed", "read files", "", "## Next action", "test"].join("\n"),
    fields,
  );
  assert.equal(parsed.format, "headings");
  assert.equal(parsed.fields.objective, "fix it");
  assert.ok(parsed.missing.includes("tests"));
  assert.match(handoffTemplate(fields), /evidenceRefs/);
});
