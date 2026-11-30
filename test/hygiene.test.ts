import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseGovernorError } from "../src/errors.ts";
import {
  assertFileWrite,
  assertToolInput,
  checkFile,
  checkText,
} from "../src/hygiene.ts";

const BOM = "\uFEFF";
const NON_ASCII = String.fromCharCode(0xe9);

function formatCode(error: unknown): string | undefined {
  return parseGovernorError((error as Error)?.message ?? "")?.code;
}

function formatPayload(error: unknown): Record<string, unknown> {
  const payload = parseGovernorError((error as Error)?.message ?? "");
  assert.ok(payload, "expected a structured GOV_FILE_FORMAT payload");
  return payload;
}

test("checkText rejects a BOM with a line number and GOV_FILE_FORMAT", () => {
  assert.throws(
    () => checkText(`first\n${BOM}second`, "prompt"),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.code, "GOV_FILE_FORMAT");
      assert.equal(payload.label, "prompt");
      assert.equal(payload.line, 2);
      assert.equal(payload.reason, "bom");
      return true;
    },
  );
});

test("checkText rejects non-ASCII code points with a line number", () => {
  assert.throws(
    () => checkText(`ok\nvalue ${NON_ASCII}`, "command"),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.code, "GOV_FILE_FORMAT");
      assert.equal(payload.line, 2);
      assert.equal(payload.reason, "non-ascii");
      return true;
    },
  );
});

test("checkText ignores CR for tool input but rejects it for file writes", () => {
  assert.doesNotThrow(() => checkText("a\r\nb", "command"));
  assert.doesNotThrow(() => checkText("a\r\nb", "command", false));
  assert.throws(
    () => checkText("a\r\nb", "file.ts", true),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.line, 1);
      assert.equal(payload.reason, "cr");
      return true;
    },
  );
});

test("checkText accepts clean ASCII with LF for file writes", () => {
  assert.doesNotThrow(() => checkText("a\nb\n", "file.ts", true));
  assert.doesNotThrow(() => checkText("", "file.ts", true));
});

test("checkFile validates UTF-8 bytes and reports the bad line", async () => {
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

test("checkFile rejects BOM, non-ASCII and CR when LF is required", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-hygiene-"));
  const cases: Array<[string, Buffer, string]> = [
    ["bom.txt", Buffer.from([0xef, 0xbb, 0xbf, 0x61]), "bom"],
    ["ascii.txt", Buffer.from([0x61, 0x0a, 0xc3, 0xa9]), "non-ascii"],
    ["crlf.txt", Buffer.from([0x61, 0x0d, 0x0a]), "cr"],
  ];
  for (const [name, bytes, reason] of cases) {
    const file = path.join(root, name);
    await writeFile(file, bytes);
    await assert.rejects(
      checkFile(file, true),
      (error: unknown) => {
        const payload = formatPayload(error);
        assert.equal(payload.code, "GOV_FILE_FORMAT");
        assert.equal(payload.reason, reason);
        return true;
      },
      name,
    );
  }
  const clean = path.join(root, "clean.txt");
  await writeFile(clean, Buffer.from([0x61, 0x0a, 0x62, 0x0a]));
  await checkFile(clean, true);
});

test("assertToolInput rejects BOM and non-ASCII in prompts and commands", () => {
  for (const toolInput of [
    { tool: "bash", input: { command: `echo ${BOM}hi` } },
    { tool: "task", input: { prompt: `do ${NON_ASCII}` } },
  ]) {
    assert.equal(formatCode(toolInput), undefined);
    assert.throws(
      () => assertToolInput(toolInput),
      (error: unknown) => {
        const payload = formatPayload(error);
        assert.equal(payload.code, "GOV_FILE_FORMAT");
        assert.ok(Number(payload.line) >= 1);
        return true;
      },
    );
  }
});

test("assertToolInput allows CR in general tool input", () => {
  assert.doesNotThrow(() =>
    assertToolInput({ tool: "bash", input: { command: "printf a\r\nb" } }),
  );
});

test("assertToolInput validates nested Code Mode write events with LF", () => {
  const event = {
    tool: "execute",
    input: {
      code: "await tools.write({path:'x', content:'a\\nb'})",
      events: [
        {
          tool: "write",
          input: { path: "x.ts", content: "a\r\nb" },
        },
      ],
    },
  };
  assert.throws(
    () => assertToolInput(event),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.code, "GOV_FILE_FORMAT");
      assert.equal(payload.reason, "cr");
      return true;
    },
  );
});

test("assertFileWrite rejects CR and accepts clean ASCII with LF", () => {
  assert.throws(
    () => assertFileWrite({ tool: "write", input: { content: "a\r\nb" } }),
    (error: unknown) => {
      const payload = formatPayload(error);
      assert.equal(payload.code, "GOV_FILE_FORMAT");
      assert.equal(payload.reason, "cr");
      return true;
    },
  );
  assert.doesNotThrow(() =>
    assertFileWrite({ tool: "edit", input: { content: "a\nb\n" } }),
  );
  assert.doesNotThrow(() => assertFileWrite("plain\ntext"));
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
