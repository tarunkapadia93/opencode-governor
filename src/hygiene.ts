import { readFile } from "node:fs/promises";
import { governorError, parseGovernorError } from "./errors.ts";

/**
 * Fixed file-format convention (no policy knobs):
 * - every change and tool input: UTF-8-compatible, no BOM, pure ASCII
 * - file writes additionally require LF line endings
 *
 * All structured rejections use GOV_FILE_FORMAT. Any unexpected internal
 * fault is swallowed so hygiene can never block an unrelated tool.
 */
const WRITE_TOOLS = new Set(["write", "edit", "patch"]);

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

/** Validate text. requireLf=true is for file writes only. */
export function checkText(text: unknown, label: string, requireLf = false): void {
  try {
    if (typeof text !== "string") return;
    const bomAt = text.indexOf("\uFEFF");
    if (bomAt >= 0) {
      throw formatIssue(label, lineAt(text, bomAt), "bom", "U+FEFF");
    }
    for (let i = 0; i < text.length; i += 1) {
      const unit = text.charCodeAt(i);
      if (unit > 0x7f) {
        throw formatIssue(label, lineAt(text, i), "non-ascii", `U+${unit.toString(16).toUpperCase()}`);
      }
      if (requireLf && unit === 0x0d) {
        throw formatIssue(label, lineAt(text, i), "cr", "CR found; LF required");
      }
    }
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}

/** Validate an existing file: strict UTF-8 decoding, then checkText rules. */
export async function checkFile(filePath: string, requireLf = false): Promise<void> {
  try {
    const bytes = await readFile(filePath);
    let text: string;
    try {
      // ignoreBOM keeps a leading U+FEFF visible to checkText.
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
): void {
  if (typeof value === "string") {
    checkText(value, label, requireLf);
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
    // Nested Code Mode write event: apply the file-write rule to its payload.
    walk(record.input, `${label}.input`, new WeakSet<object>(), true, false);
  }
  for (const [key, child] of Object.entries(record)) {
    walk(child, `${label}.${key}`, seen, requireLf, detectWrites);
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

/** Every tool input: ASCII/UTF-8/no-BOM, plus LF on nested write events. */
export function assertToolInput(input: unknown): void {
  try {
    walk(input, "toolInput", new WeakSet<object>(), false, true);
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}

/** Write-like tools only: ASCII/no-BOM plus LF line endings. */
export function assertFileWrite(input: unknown): void {
  try {
    checkWritePayload(writePayloadOf(input), "fileWrite");
  } catch (error) {
    if (isFormatError(error)) throw error;
    // Internal faults fail open.
  }
}
