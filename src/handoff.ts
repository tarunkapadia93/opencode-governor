import { artifactMarker, type ArtifactStore } from "./artifacts.ts";
import { capText, replaceResultText, resultText, type ToolResultLike } from "./output.ts";
import type { HandoffPolicy } from "./policy.ts";
import { estimateTokenizer, type Tokenizer } from "./tokens.ts";

export interface HandoffParse {
  readonly present: boolean;
  readonly fields: Record<string, unknown>;
  readonly missing: string[];
  readonly format: "json" | "headings" | "none";
  readonly invalid?: string;
}

const FIELD_ALIASES: Record<string, string> = {
  objective: "objective",
  goal: "objective",
  "work performed": "workPerformed",
  workperformed: "workPerformed",
  "work done": "workPerformed",
  "files changed": "filesChanged",
  fileschanged: "filesChanged",
  files: "filesChanged",
  findings: "findings",
  evidence: "evidenceRefs",
  "evidence refs": "evidenceRefs",
  evidencerefs: "evidenceRefs",
  "artifact refs": "evidenceRefs",
  tests: "tests",
  "tests executed": "tests",
  "test results": "tests",
  risks: "risks",
  "unresolved risks": "risks",
  "next action": "nextAction",
  nextaction: "nextAction",
  "next step": "nextAction",
};

const normalizeKey = (value: string) =>
  value
    .toLowerCase()
    .replace(/[*_`#]/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

export function parseHandoff(prompt: string, requiredFields: readonly string[]): HandoffParse {
  const fields: Record<string, unknown> = {};
  let format: HandoffParse["format"] = "none";
  let invalid: string | undefined;

  const fence = /```(?:handoff|json)\s*\n([\s\S]*?)```/i.exec(prompt);
  if (fence) {
    try {
      const parsed = JSON.parse(fence[1]!);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          const alias = FIELD_ALIASES[normalizeKey(key)];
          if (alias) fields[alias] = value;
        }
        if (Object.keys(fields).length > 0) format = "json";
      }
    } catch (error) {
      invalid = (error as Error).message;
      format = "json";
    }
  }

  if (format !== "json") {
    const lines = prompt.split(/\r?\n/);
    let current: string | undefined;
    for (const line of lines) {
      const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*$/.exec(line);
      const labelled = /^\s{0,3}(?:\*\*)?([A-Za-z][A-Za-z0-9 /_-]{1,40}?)(?:\*\*)?\s*:\s*(.*)$/.exec(line);
      const candidate = labelled?.[1] ?? heading?.[1];
      if (candidate) {
        const alias = FIELD_ALIASES[normalizeKey(candidate)];
        if (alias) {
          current = alias;
          const value = labelled?.[2]?.trim();
          if (value) fields[alias] = value;
          else if (!(alias in fields)) fields[alias] = "";
          continue;
        }
      }
      if (current && line.trim().length > 0) {
        fields[current] = `${String(fields[current] ?? "")}${fields[current] ? "\n" : ""}${line.trim()}`;
      } else if (line.trim().length === 0) {
        current = undefined;
      }
    }
    if (Object.keys(fields).length > 0) format = "headings";
  }

  const missing = requiredFields.filter((field) => !(field in fields));
  return {
    present: format !== "none" && Object.keys(fields).length > 0,
    fields,
    missing,
    format,
    ...(invalid === undefined ? {} : { invalid }),
  };
}

export interface HandoffBeforeEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly input: unknown;
}

export interface HandoffBeforeResult {
  readonly action: "allow" | "reject";
  readonly error?: Error;
  readonly prompt?: string;
  readonly parsed: HandoffParse;
}

export interface HandoffGovernorOptions {
  readonly policy: HandoffPolicy;
  readonly tokenizer?: Tokenizer;
}

export function handoffTemplate(fields: readonly string[]): string {
  return [
    "[governor handoff template]",
    "Include a fenced ```handoff JSON block with these fields:",
    fields.join(", "),
    "Preserve artifact references verbatim. Summarize work; do not paste the full transcript.",
  ].join("\n");
}

export class HandoffGovernor {
  private readonly policy: HandoffPolicy;
  private readonly tokenizer: Tokenizer;

  constructor(options: HandoffGovernorOptions) {
    this.policy = options.policy;
    this.tokenizer = options.tokenizer ?? estimateTokenizer;
  }

  before(event: HandoffBeforeEvent): HandoffBeforeResult {
    const prompt = promptOf(event.input);
    if (prompt === undefined) {
      return { action: "allow", parsed: { present: false, fields: {}, missing: [], format: "none" } };
    }

    const tokens = this.tokenizer.count(prompt);
    if (this.policy.maxInputTokens > 0 && tokens > this.policy.maxInputTokens) {
      return {
        action: "reject",
        parsed: { present: false, fields: {}, missing: [], format: "none" },
        error: new Error(
          `GOV_HANDOFF_TOO_LARGE ${JSON.stringify({
            code: "GOV_HANDOFF_TOO_LARGE",
            tool: event.tool,
            sessionID: event.sessionID,
            limit: this.policy.maxInputTokens,
            used: tokens,
            tokenizer: this.tokenizer.id,
            hint: "summarize the handoff, keep artifact refs, and move detail into a checkpoint file",
          })}`,
        ),
      };
    }

    const parsed = parseHandoff(prompt, this.policy.requiredFields);
    if (this.policy.mode === "off") return { action: "allow", parsed };
    if (parsed.invalid && this.policy.mode === "enforce") {
      return {
        action: "reject",
        parsed,
        error: new Error(
          `GOV_HANDOFF_INVALID ${JSON.stringify({
            code: "GOV_HANDOFF_INVALID",
            reason: "handoff JSON is not valid JSON",
            error: parsed.invalid,
            tool: event.tool,
          })}`,
        ),
      };
    }
    if (parsed.missing.length > 0) {
      if (this.policy.mode === "enforce") {
        return {
          action: "reject",
          parsed,
          error: new Error(
            `GOV_HANDOFF_INVALID ${JSON.stringify({
              code: "GOV_HANDOFF_INVALID",
              reason: "missing handoff fields",
              missing: parsed.missing,
              tool: event.tool,
              hint: "use the handoff template printed by the governor",
            })}`,
          ),
        };
      }
      return {
        action: "allow",
        parsed,
        prompt: `${prompt}\n\n${handoffTemplate(this.policy.requiredFields)}`,
      };
    }
    return { action: "allow", parsed };
  }

  async afterSubagent(options: {
    readonly event: { readonly tool: string; readonly sessionID: string; readonly id: string; readonly result: ToolResultLike };
    readonly artifactStore: ArtifactStore;
    readonly dcpActive?: boolean;
    readonly tokenizer?: Tokenizer;
    readonly sessionScope?: (
      sessionID: string,
    ) => Promise<readonly string[] | undefined> | readonly string[] | undefined;
  }): Promise<boolean> {
    if (this.policy.outputMode === "external") return false;
    if (this.policy.outputMode === "auto" && options.dcpActive) return false;

    const tokenizer = options.tokenizer ?? this.tokenizer;
    const text = resultText(options.event.result);
    const limit = this.policy.maxOutputTokens;
    if (limit <= 0 || tokenizer.count(text) <= limit) return false;

    const scope = options.sessionScope
      ? await Promise.resolve(options.sessionScope(options.event.sessionID)).catch(() => undefined)
      : undefined;
    const ref = await options.artifactStore.save("handoff", options.event.id, {
      tool: options.event.tool,
      sessionID: options.event.sessionID,
      result: options.event.result,
      tokenizer: tokenizer.id,
    }, scope ?? undefined);
    const capped = capText(text, limit, tokenizer);
    replaceResultText(options.event.result, `${capped.text}\n\n${artifactMarker(ref)}`);
    return true;
  }
}

function promptOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["prompt", "description", "objective", "task", "message"]) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}
