import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import * as hygiene from "../src/hygiene.ts";

const {
  assertFileWrite,
  assertToolInput,
  checkFile,
  checkText,
  normalizeText,
} = hygiene;

const BOM = "\uFEFF";

function formatPayload(error: unknown): Record<string, unknown> {
  const payload = parseGovernorError((error as Error)?.message ?? "");
  assert.ok(payload, "expected a structured GOV_FILE_FORMAT payload");
  return payload;
}

test("normalizeText maps common punctuation to deterministic ASCII", () => {
  assert.equal(normalizeText("a\u2014b\u2013c"), "a-b-c");
  assert.equal(normalizeText("\u2192 \u2190"), "-> <-");
  assert.equal(normalizeText("\u2713 \u2714 \u2705"), "[OK] [OK] [OK]");
  assert.equal(normalizeText("\u2026 \u2022"), "... -");
  assert.equal(normalizeText("\u2018x\u2019 \u201Cy\u201D"), "'x' \"y\"");
  assert.equal(normalizeText("a\u00A0b"), "a b");
});

test("normalizeText strips BOM, maps unknown non-ASCII to ???, keeps clean ASCII", () => {
  assert.equal(normalizeText(`${BOM}ok`), "ok");
  assert.equal(normalizeText("x\u00E9y"), "x???y");
  assert.equal(normalizeText("plain ASCII\ntext"), "plain ASCII\ntext");
  assert.equal(normalizeText(""), "");
});

test("normalizeText normalizes CR/CRLF to LF only when requireLf", () => {
  assert.equal(normalizeText("a\r\nb\rc", true), "a\nb\nc");
  assert.equal(normalizeText("a\r\nb", false), "a\r\nb");
});

test("assertToolInput mutates nested prompt/command strings in place without throwing", () => {
  const toolInput = {
    tool: "task",
    input: {
      prompt: `do ${BOM}\u2014thing \u2713`,
      nested: { command: `echo \u00E9 \u2192` },
      list: ["a\u2022b", "c\u201Cd\u201D"],
    },
  };
  assert.doesNotThrow(() => assertToolInput(toolInput));
  assert.equal(toolInput.input.prompt, "do -thing [OK]");
  assert.equal(toolInput.input.nested.command, "echo ??? ->");
  assert.deepEqual(toolInput.input.list, ["a-b", 'c"d"']);
});

test("assertToolInput normalizes nested Code Mode write payloads to LF via mutation", () => {
  const event = {
    tool: "execute",
    input: {
      code: "x",
      events: [
        { tool: "write", input: { path: "x.ts", content: "a\r\nb\u2014c" } },
      ],
    },
  };
  assert.doesNotThrow(() => assertToolInput(event));
  assert.equal(event.input.events[0].input.content, "a\nb-c");
});

test("assertFileWrite mutates file content to ASCII with LF", () => {
  const input = {
    tool: "write",
    input: { path: "x.ts", content: "a\r\nb\u2014c \u2713" },
  };
  assert.doesNotThrow(() => assertFileWrite(input));
  assert.equal(input.input.content, "a\nb-c [OK]");
  assert.doesNotThrow(() =>
    assertFileWrite({ tool: "edit", input: { content: "a\nb\n" } }),
  );
  assert.doesNotThrow(() => assertFileWrite("plain\ntext"));
});

test("checkText accepts any string; normalization replaces rejection", () => {
  assert.doesNotThrow(() => checkText(`first\n${BOM}second`, "prompt"));
  assert.doesNotThrow(() => checkText("ok\nvalue \u00E9", "command"));
  assert.doesNotThrow(() => checkText("a\r\nb", "file.ts", true));
  assert.doesNotThrow(() => checkText("a\nb\n", "file.ts", true));
  assert.doesNotThrow(() => checkText(undefined, "missing"));
});

test("checkFile still rejects invalid UTF-8 with GOV_FILE_FORMAT", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-hygiene-"));
  const bad = path.join(root, "bad.txt");
  await writeFile(bad, Buffer.from([0x61, 0x0a, 0xff, 0x62]));
  await assert.rejects(
    checkFile(bad),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.code, "GOV_FILE_FORMAT");
      assert.equal(payload.reason, "invalid-utf8");
      assert.equal(payload.line, 2);
      return true;
    },
  );
});

test("checkFile accepts valid UTF-8 with BOM, non-ASCII and CR", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-hygiene-"));
  const file = path.join(root, "ok.txt");
  await writeFile(
    file,
    Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0xc3, 0xa9]),
  );
  await assert.doesNotReject(checkFile(file, true));
  const clean = path.join(root, "clean.txt");
  await writeFile(clean, Buffer.from([0x61, 0x0a, 0x62, 0x0a]));
  await checkFile(clean, true);
});

test("hygiene helpers fail open on unexpected internal faults", () => {
  const hostile: Record<string, unknown> = {};
  Object.defineProperty(hostile, "boom", {
    enumerable: true,
    get(): never {
      throw new Error("internal fault");
    },
  });
  assert.doesNotThrow(() => assertToolInput(hostile));
  assert.doesNotThrow(() => assertFileWrite(hostile));
  assert.doesNotThrow(() => checkText(undefined, "missing"));
});
