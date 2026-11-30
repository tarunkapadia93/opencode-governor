import { readFile } from "node:fs/promises";
import { governorError, parseGovernorError } from "./errors.ts";

/**
 * Fixed file-format convention (no policy knobs):
 * - every change and tool input is normalized to pure ASCII in place
 * - file writes additionally get LF line endings
 *
 * A structured GOV_FILE_FORMAT rejection is reserved for invalid UTF-8 only.
 * Any unexpected internal fault is swallowed so hygiene can never block an
 * unrelated tool.
 */
const WRITE_TOOLS = new Set(["write", "edit", "patch"]);

const REPLACEMENTS: Record<string, string> = {
  "\u2014": "-", // em dash
  "\u2013": "-", // en dash
  "\u2192": "->", // rightwards arrow
  "\u2190": "<-", // leftwards arrow
  "\u2713": "[OK]", // check mark
  "\u2714": "[OK]", // heavy check mark
  "\u2705": "[OK]", // white heavy check mark
  "\u2026": "...", // ellipsis
  "\u2022": "-", // bullet
  "\u2018": "'", // left single quote
  "\u2019": "'", // right single quote
  "\u201C": '"', // left double quote
  "\u201D": '"', // right double quote
  "\u00A0": " ", // non-breaking space
  "\uFE0F": "", // emoji variation selector
};

function isFormatError(error: unknown): boolean {
  return (
    parseGovernorError((error as Error | undefined)?.message ?? "")?.code ===
    "GOV_FILE_FORMAT"
  );
}

function lineAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 0x0a) line += 1;
  }
  return line;
}

function formatIssue(label: string, line: number, reason: string, detail: string): Error {
  return governorError("GOV_FILE_FORMAT", { label, line, reason, detail });
}

/**
 * Deterministically convert text to pure ASCII. A BOM is dropped, known
 * punctuation maps to the requested ASCII form, every other non-ASCII code
 * point becomes "???", and CR/CRLF become one LF only when requireLf is true.
 */
export function normalizeText(text: string, requireLf = false): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    const ch = text[i];

    if (unit === 0xfeff) continue; // BOM removed wherever it appears

    if (requireLf && unit === 0x0d) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) i += 1;
      out += "\n";
      continue;
    }

    if (unit <= 0x7f) {
      out += ch;
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(REPLACEMENTS, ch)) {
      out += REPLACEMENTS[ch];
      continue;
    }

    // Treat a surrogate pair as one unknown code point (e.g. an emoji).
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    out += "???";
  }
  return out;
}

/**
 * Kept for API compatibility. All text is normalizable, so a string is always
 * accepted; normalization itself is applied by walk() on the live container.
 */
export function checkText(text: unknown, label: string, requireLf = false): void {
  try {
    void label;
    if (typeof text !== "string") return;
    void normalizeText(text, requireLf);
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}

/** Validate a file's bytes; only invalid UTF-8 is a real format error. */
export async function checkFile(filePath: string, requireLf = false): Promise<void> {
  try {
    const bytes = await readFile(filePath);
    let text: string;
    try {
      // ignoreBOM keeps a leading U+FEFF visible to normalization.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      const loose = new TextDecoder("utf-8").decode(bytes);
      const at = loose.indexOf("\uFFFD");
      throw formatIssue(filePath, at >= 0 ? lineAt(loose, at) : 1, "invalid-utf8", "invalid UTF-8 bytes");
    }
    checkText(text, filePath, requireLf);
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Unreadable file or other internal fault: fail open.
  }
}

function walk(
  value: unknown,
  label: string,
  seen: WeakSet<object>,
  requireLf: boolean,
  detectWrites: boolean,
  parent?: Record<string, unknown> | unknown[],
  key?: string | number,
): void {
  if (typeof value === "string") {
    if (parent !== undefined && key !== undefined) {
      // Mutate the live container so the caller sees normalized text.
      (parent as Record<string | number, unknown>)[key] = normalizeText(value, requireLf);
    }
    return;
  }
  if (value === null || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  const record = value as Record<string, unknown>;
  if (
    detectWrites &&
    typeof record.tool === "string" &&
    WRITE_TOOLS.has(record.tool) &&
    "input" in record
  ) {
    // Nested Code Mode write event: file-write rules (LF) on its payload.
    walk(record.input, `${label}.input`, new WeakSet<object>(), true, false);
  }
  for (const [childKey, child] of Object.entries(record)) {
    walk(child, `${label}.${childKey}`, seen, requireLf, detectWrites, record, childKey);
  }
}

function writePayloadOf(input: unknown): unknown {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    if (typeof record.tool === "string" && "input" in record) return record.input;
  }
  return input;
}

function checkWritePayload(input: unknown, label: string): void {
  walk(input, label, new WeakSet<object>(), true, false);
}

/** Every tool input: normalize to ASCII, plus LF on nested write events. */
export function assertToolInput(input: unknown): void {
  try {
    walk(input, "toolInput", new WeakSet<object>(), false, true);
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}

/** Write-like tools only: normalize to ASCII with LF line endings. */
export function assertFileWrite(input: unknown): void {
  try {
    checkWritePayload(writePayloadOf(input), "fileWrite");
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}
