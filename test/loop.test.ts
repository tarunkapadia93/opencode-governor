import assert from "node:assert/strict";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import { LoopDetector } from "../src/loop.ts";

function expectTrip(error: unknown) {
  const payload = parseGovernorError((error as Error).message);
  assert.ok(payload, "expected a GOV_* payload");
  assert.equal(payload.code, "GOV_LOOP_DETECTED");
  return payload;
}

function expectToolTrip(
  detector: LoopDetector,
  count: number,
  sessionID: string,
  tool = "bash",
  args: unknown = { cmd: "x" }
) {
  assert.throws(
    () => {
      for (let i = 0; i < count; i += 1) detector.observeTool(tool, args, sessionID);
    },
    (error: unknown) => {
      expectTrip(error);
      return true;
    }
  );
}

test("five identical tool signatures trip stage 1 and clear history", () => {
  const detector = new LoopDetector();
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  assert.equal(detector.stage("ses_a"), 0);
  assert.throws(
    () => detector.observeTool("bash", { cmd: "x" }, "ses_a"),
    (error: unknown) => {
      const payload = expectTrip(error);
      assert.equal(payload.sessionID, "ses_a");
      assert.equal(payload.pattern, "identical-tool");
      assert.equal(payload.limit, 5);
      assert.equal(payload.used, 5);
      assert.equal(payload.stage, 1);
      return true;
    }
  );
  assert.equal(detector.stage("ses_a"), 1);
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  detector.observeTool("bash", { cmd: "x" }, "ses_a");
  assert.equal(detector.stage("ses_a"), 1, "history was cleared, so stage must not advance yet");
});

test("different args in the window do not trip", () => {
  const detector = new LoopDetector();
  for (let i = 0; i < 8; i += 1) detector.observeTool("bash", { cmd: `x${i}` }, "ses_b");
  assert.equal(detector.stage("ses_b"), 0);
});

test("history window evicts old signatures", () => {
  const detector = new LoopDetector({ maxIdenticalToolCalls: 3, historyWindow: 3 });
  detector.observeTool("bash", { cmd: "a" }, "ses_c");
  detector.observeTool("bash", { cmd: "a" }, "ses_c");
  detector.observeTool("bash", { cmd: "z" }, "ses_c");
  detector.observeTool("bash", { cmd: "a" }, "ses_c");
  detector.observeTool("bash", { cmd: "a" }, "ses_c");
  assert.equal(detector.stage("ses_c"), 0, "evicted signatures must not accumulate");
  assert.throws(() => detector.observeTool("bash", { cmd: "a" }, "ses_c"), /GOV_LOOP_DETECTED/);
});

test("a single repeated line trips with minTextChars:0 and detectSingleLine:true", () => {
  const detector = new LoopDetector({ minTextChars: 0 });
  detector.observeText("still stuck on the same line", "ses_d");
  detector.observeText("still stuck on the same line", "ses_d");
  assert.throws(
    () => detector.observeText("still stuck on the same line", "ses_d"),
    (error: unknown) => {
      const payload = expectTrip(error);
      assert.equal(payload.pattern, "single-line");
      assert.equal(payload.limit, 3);
      assert.equal(payload.used, 3);
      assert.equal(payload.stage, 1);
      return true;
    }
  );
});

test("long multi-line text trips on a shared fingerprint", () => {
  const detector = new LoopDetector();
  const first = `${"A".repeat(160)}\n${"B".repeat(160)}\nfirst tail`;
  const second = `${"A".repeat(160)}\n${"B".repeat(160)}\nsecond tail`;
  detector.observeText(first, "ses_e");
  detector.observeText(second, "ses_e");
  assert.throws(
    () => detector.observeText(second, "ses_e"),
    (error: unknown) => {
      assert.equal(expectTrip(error).pattern, "similar-text");
      return true;
    }
  );
});

test("format gates suppress short text and disabled single-line detection", () => {
  const gated = new LoopDetector({ minTextChars: 100, minTextLines: 2, detectSingleLine: false });
  gated.observeText("too short", "ses_f");
  gated.observeText("too short", "ses_f");

  const lines = new LoopDetector({ minTextLines: 3 });
  const text = "line one\nline two";
  lines.observeText(text, "ses_g");
  lines.observeText(text, "ses_g");

  const single = new LoopDetector({ detectSingleLine: false });
  single.observeText("one line", "ses_h");
  single.observeText("one line", "ses_h");

  assert.equal(gated.stage("ses_f"), 0);
  assert.equal(lines.stage("ses_g"), 0);
  assert.equal(single.stage("ses_h"), 0);
});

test("stage advances from 1 to 2 on a later loop", () => {
  const detector = new LoopDetector();
  expectToolTrip(detector, 5, "ses_i");
  assert.equal(detector.stage("ses_i"), 1);
  expectToolTrip(detector, 5, "ses_i");
  assert.equal(detector.stage("ses_i"), 2);
});

test("reset clears one session's history and stage", () => {
  const detector = new LoopDetector();
  expectToolTrip(detector, 5, "ses_j");
  detector.observeTool("bash", { cmd: "y" }, "ses_k");
  detector.reset("ses_j");
  assert.equal(detector.stage("ses_j"), 0);
  assert.equal(detector.stage("ses_k"), 0);
  expectToolTrip(detector, 5, "ses_j");
  assert.equal(detector.stage("ses_j"), 1);
});

test("enabled:false never trips", () => {
  const detector = new LoopDetector({ enabled: false });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 10; i += 1) detector.observeTool("bash", { cmd: "x" }, "ses_l");
  });
  assert.equal(detector.stage("ses_l"), 0);
});

test("dedupe: re-observing the same message id never counts as a new repeat", () => {
  const detector = new LoopDetector({ maxSimilarTextRepeats: 2 });
  const text = "stuck on the same long assistant line again and again without progress and no forward movement toward the stated goal at all";
  assert.equal(detector.observeText(text, "ses_dedupe", "assistant", "msg_1").tripped, false);
  assert.equal(detector.observeText(text, "ses_dedupe", "assistant", "msg_1").tripped, false);
  assert.equal(detector.observeText(text, "ses_dedupe", "assistant", "msg_1").tripped, false);
  assert.equal(detector.stage("ses_dedupe"), 0);
});

test("after stage 1, re-observing old message ids must not cause stage 2", () => {
  const detector = new LoopDetector({ maxSimilarTextRepeats: 2 });
  const text = "stuck on the same long assistant line again and again without progress and no forward movement toward the stated goal at all";
  detector.observeText(text, "ses_stage", "assistant", "msg_1");
  assert.throws(
    () => detector.observeText(text, "ses_stage", "assistant", "msg_2"),
    (error: unknown) => {
      assert.equal(expectTrip(error).stage, 1);
      return true;
    },
  );
  assert.equal(detector.stage("ses_stage"), 1);
  for (let i = 0; i < 5; i += 1) {
    detector.observeText(text, "ses_stage", "assistant", "msg_1");
    detector.observeText(text, "ses_stage", "assistant", "msg_2");
  }
  assert.equal(detector.stage("ses_stage"), 1, "re-walked old messages must not escalate");
});

test("genuine repeated text in separate NEW messages still escalates stage 1 then stage 2", () => {
  const detector = new LoopDetector({ maxSimilarTextRepeats: 2 });
  const text = "genuinely repeated assistant text across distinct new messages here without any progress being made at all in this session";
  detector.observeText(text, "ses_genuine", "assistant", "new_1");
  assert.throws(
    () => detector.observeText(text, "ses_genuine", "assistant", "new_2"),
    (error: unknown) => {
      assert.equal(expectTrip(error).stage, 1);
      return true;
    },
  );
  detector.observeText(text, "ses_genuine", "assistant", "new_3");
  assert.throws(
    () => detector.observeText(text, "ses_genuine", "assistant", "new_4"),
    (error: unknown) => {
      assert.equal(expectTrip(error).stage, 2);
      return true;
    },
  );
});

test("different tool args (file ranges) are not identical-tool evidence", () => {
  const detector = new LoopDetector({ maxIdenticalToolCalls: 3 });
  for (const range of ["1-10", "11-20", "21-30", "31-40"]) {
    detector.observeTool("read", { file: "BRIEF.md", range }, "ses_args");
  }
  assert.equal(detector.stage("ses_args"), 0);
});

test("internal faults fail open", () => {
  const detector = new LoopDetector();
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  assert.doesNotThrow(() => {
    for (let i = 0; i < 5; i += 1) detector.observeTool("bash", circular, "ses_m");
  });
  assert.doesNotThrow(() => {
    for (let i = 0; i < 5; i += 1) detector.observeText(null as unknown as string, "ses_m");
  });
  assert.equal(detector.stage("ses_m"), 0);
});

test("observeTool also accepts an event object", () => {
  const detector = new LoopDetector();
  const event = { tool: "bash", args: { cmd: "x" }, sessionID: "ses_n" };
  detector.observeTool(event);
  detector.observeTool(event);
  detector.observeTool(event);
  detector.observeTool(event);
  assert.throws(() => detector.observeTool(event), /GOV_LOOP_DETECTED/);
});

test("default policy ignores short repeated text under 120 chars", () => {
  const detector = new LoopDetector();
  for (let i = 0; i < 4; i += 1) detector.observeText("stuck again", "ses_short_default");
  assert.equal(detector.stage("ses_short_default"), 0);
});

test("system-role and governor-owned injected text never trip", () => {
  const detector = new LoopDetector();
  const checkpoint = "[governor checkpoint] ".repeat(6);
  for (let i = 0; i < 4; i += 1) detector.observeText(checkpoint, "ses_injected", "system");
  const nudge = `GOV_CONTEXT_NUDGE: ${checkpoint}`;
  for (let i = 0; i < 4; i += 1) detector.observeText(nudge, "ses_injected", "assistant");
  assert.equal(detector.stage("ses_injected"), 0);
});

test("unrelated no-arg tool calls with distinct call IDs do not trip", () => {
  const detector = new LoopDetector();
  for (const id of ["b1", "b2", "b3"]) detector.observeTool("bash", undefined, "ses_noarg", id);
  for (const id of ["r1", "r2", "r3"]) detector.observeTool("read", undefined, "ses_noarg", id);
  assert.equal(detector.stage("ses_noarg"), 0);
});

test("genuine repeated long assistant text still trips", () => {
  const detector = new LoopDetector();
  const text = "I keep repeating the same long reasoning without making progress. ".repeat(8);
  detector.observeText(text, "ses_long", "assistant");
  detector.observeText(text, "ses_long", "assistant");
  assert.throws(
    () => detector.observeText(`${text} tail`, "ses_long", "assistant"),
    /GOV_LOOP_DETECTED/,
  );
  assert.equal(detector.stage("ses_long"), 1);
});

test("genuine identical tool calls with the same non-empty args still trip", () => {
  const detector = new LoopDetector();
  expectToolTrip(detector, 5, "ses_same_args", "bash", { cmd: "x" });
});

test("distinct reads with empty args do not trip the identical-tool detector", () => {
  const detector = new LoopDetector();
  for (let i = 0; i < 8; i += 1) detector.observeTool("read", {}, "ses_empty");
  detector.observeTool("read", undefined, "ses_empty");
  detector.observeTool("read", null, "ses_empty");
  assert.equal(detector.stage("ses_empty"), 0);
});

test("identical non-empty args still trip after an empty-arg event", () => {
  const detector = new LoopDetector();
  detector.observeTool("read", {}, "ses_mix");
  expectToolTrip(detector, 5, "ses_mix", "read", { path: "same" });
});

test("five identical tool calls with distinct call IDs trip stage 1", () => {
  const detector = new LoopDetector();
  const args = { file: "BRIEF.md", range: "1-10" };
  detector.observeTool("read", { ...args }, "ses_call_ids", "call_1");
  detector.observeTool("read", { ...args }, "ses_call_ids", "call_2");
  detector.observeTool("read", { ...args }, "ses_call_ids", "call_3");
  detector.observeTool("read", { ...args }, "ses_call_ids", "call_4");
  assert.equal(detector.stage("ses_call_ids"), 0);
  assert.throws(
    () => detector.observeTool("read", { ...args }, "ses_call_ids", "call_5"),
    (error: unknown) => {
      const payload = expectTrip(error);
      assert.equal(payload.sessionID, "ses_call_ids");
      assert.equal(payload.pattern, "identical-tool");
      assert.equal(payload.limit, 5);
      assert.equal(payload.used, 5);
      assert.equal(payload.stage, 1);
      return true;
    },
  );
});

test("three calls to one file with different ranges stay allowed despite distinct call IDs", () => {
  const detector = new LoopDetector();
  ["1-10", "11-20", "21-30", "31-40"].forEach((range, i) => {
    detector.observeTool("read", { file: "BRIEF.md", range }, "ses_ranged", `r${i}`);
  });
  assert.equal(detector.stage("ses_ranged"), 0);
});

test("genuine text repeats with distinct message ids still trip", () => {
  const detector = new LoopDetector({ maxSimilarTextRepeats: 2 });
  const text = "repeated assistant reasoning across genuinely distinct new messages here with no progress and no forward movement in this long session";
  detector.observeText(text, "ses_text_ids", "assistant", "m1");
  assert.throws(
    () => detector.observeText(text, "ses_text_ids", "assistant", "m2"),
    (error: unknown) => {
      assert.equal(expectTrip(error).pattern, "single-line");
      assert.equal(expectTrip(error).stage, 1);
      return true;
    },
  );
});
