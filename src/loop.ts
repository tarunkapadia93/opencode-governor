import { governorError } from "./errors.ts";
import { DEFAULT_POLICY } from "./policy.ts";

export type LoopPattern = "identical-tool" | "similar-text" | "single-line";

export interface LoopObservation {
  readonly tripped: boolean;
  readonly stage: number;
  readonly pattern?: LoopPattern;
  readonly limit?: number;
  readonly used?: number;
}

export interface LoopToolEvent {
  readonly tool?: string;
  readonly args?: unknown;
  readonly sessionID?: string;
  readonly id?: string;
}

export interface LoopDetectorOptions {
  readonly enabled?: boolean;
  readonly maxIdenticalToolCalls?: number;
  readonly maxSimilarTextRepeats?: number;
  readonly historyWindow?: number;
  readonly minTextChars?: number;
  readonly minTextLines?: number;
  readonly detectSingleLine?: boolean;
  readonly fingerprintChars?: number;
  readonly maxChunks?: number;
}

interface SessionHistory {
  tools: string[];
  texts: string[];
}

function numberOr(raw: number | undefined, fallback: number, min: number): number {
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value >= min ? value : fallback;
}

// A per-call/text threshold of 0 or -1 is DISABLED: keep 0 rather than
// silently restoring the default so callers can early-return.
function threshold(raw: number | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const value = Math.floor(Number(raw));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function trailingCount(history: readonly string[]): number {
  if (history.length === 0) return 0;
  const last = history[history.length - 1]!;
  let count = 0;
  for (let i = history.length - 1; i >= 0 && history[i] === last; i -= 1) count += 1;
  return count;
}

/**
 * Detects repeated tool calls and repeated text within a bounded per-session
 * history. A trip clears that session's history, advances its escalation stage
 * (1 = STOP nudge, 2 = hand back), and throws a structured GOV_LOOP_DETECTED
 * error. Internal faults fail open.
 */
export class LoopDetector {
  private readonly enabled: boolean;
  private readonly maxIdenticalToolCalls: number;
  private readonly maxSimilarTextRepeats: number;
  private readonly historyWindow: number;
  private readonly minTextChars: number;
  private readonly minTextLines: number;
  private readonly detectSingleLine: boolean;
  private readonly fingerprintChars: number;
  private readonly maxChunks: number;
  private readonly histories = new Map<string, SessionHistory>();
  private readonly stages = new Map<string, number>();
  // Persists across trips: a trip clears the rolling history but the same
  // message must never be counted again on a later context evaluation.
  private readonly seenTextIds = new Map<string, Set<string>>();

  constructor(options: LoopDetectorOptions = {}) {
    const defaults = DEFAULT_POLICY.loop;
    this.enabled = options.enabled ?? defaults.enabled;
    this.maxIdenticalToolCalls = threshold(options.maxIdenticalToolCalls, defaults.maxIdenticalToolCalls);
    this.maxSimilarTextRepeats = threshold(options.maxSimilarTextRepeats, defaults.maxSimilarTextRepeats);
    this.historyWindow = numberOr(options.historyWindow, defaults.historyWindow, 1);
    this.minTextChars = numberOr(options.minTextChars, defaults.minTextChars, 0);
    this.minTextLines = numberOr(options.minTextLines, defaults.minTextLines, 0);
    this.detectSingleLine = options.detectSingleLine ?? defaults.detectSingleLine;
    this.fingerprintChars = numberOr(options.fingerprintChars, defaults.fingerprintChars, 1);
    this.maxChunks = numberOr(options.maxChunks, defaults.maxChunks, 1);
  }

  observeTool(
    toolOrEvent?: string | LoopToolEvent,
    args?: unknown,
    sessionID?: string,
    id?: string
  ): LoopObservation {
    let tool: string | undefined;
    let actualArgs: unknown = args;
    let session = sessionID;
    // `id` is accepted for API compatibility but deliberately excluded from
    // the repeat signature: per-call IDs are unique by definition and would
    // otherwise make identical tool calls look different.
    if (toolOrEvent && typeof toolOrEvent === "object") {
      tool = toolOrEvent.tool;
      actualArgs = toolOrEvent.args;
      session = sessionID ?? toolOrEvent.sessionID;
    } else {
      tool = toolOrEvent;
    }
    const key = this.sessionKey(session);
    let failure: Error | undefined;
    let result: LoopObservation = { tripped: false, stage: this.stageOf(key) };
    try {
      if (!this.enabled || typeof tool !== "string" || tool.length === 0) return result;
      if (this.maxIdenticalToolCalls <= 0) return result;
      const serialized = JSON.stringify(actualArgs ?? {});
      const hasArgs =
        actualArgs !== undefined &&
        actualArgs !== null &&
        serialized !== "{}" &&
        serialized !== "[]" &&
        !(typeof actualArgs === "string" && actualArgs.length === 0);
      if (!hasArgs) return result;
      // Tool name plus raw argument content only. Distinct line/range args
      // stay distinct (benign ranged reads), while identical args repeat.
      const signature = `${tool}::${serialized}`;
      const history = this.history(key);
      history.tools.push(signature);
      if (history.tools.length > this.historyWindow) {
        history.tools.splice(0, history.tools.length - this.historyWindow);
      }
      const used = trailingCount(history.tools);
      if (used >= this.maxIdenticalToolCalls) {
        failure = this.trip(key, "identical-tool", this.maxIdenticalToolCalls, used);
        result = {
          tripped: true,
          stage: this.stageOf(key),
          pattern: "identical-tool",
          limit: this.maxIdenticalToolCalls,
          used,
        };
      }
    } catch {
      // Fail open on unexpected internal faults.
    }
    if (failure) throw failure;
    return result;
  }

  observeText(text: string, sessionID?: string, role?: string, messageId?: string): LoopObservation {
    const key = this.sessionKey(sessionID);
    let failure: Error | undefined;
    let result: LoopObservation = { tripped: false, stage: this.stageOf(key) };
    try {
      if (!this.enabled || typeof text !== "string" || text.length === 0) return result;
      if (this.maxSimilarTextRepeats <= 0) return result;
      // Only assistant-authored text is loop evidence. Injected system,
      // developer, user and governor-owned blocks repeat verbatim by design.
      if (typeof role === "string" && role.toLowerCase() !== "assistant") return result;
      if (/GOV_[A-Z_]+|\[governor[ -]/i.test(text)) return result;
      const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const singleLine = lines.length <= 1;
      if (singleLine && !this.detectSingleLine) return result;
      const minLines = this.minTextLines > 0 ? this.minTextLines : 30;
      if (text.length < this.minTextChars && (singleLine || lines.length < minLines)) return result;
      const fingerprint = text.slice(0, this.fingerprintChars);
      if (fingerprint.length === 0) return result;
      // The context hook re-walks the whole accumulated history on every
      // evaluation. Count each message id once per session so re-observing
      // an old message cannot manufacture a new similarity trip.
      if (typeof messageId === "string" && messageId.length > 0) {
        let seen = this.seenTextIds.get(key);
        if (!seen) {
          seen = new Set<string>();
          this.seenTextIds.set(key, seen);
        }
        if (seen.has(messageId)) return result;
        seen.add(messageId);
      }
      const history = this.history(key);
      history.texts.push(fingerprint);
      const cap = Math.min(this.historyWindow, this.maxChunks);
      if (history.texts.length > cap) history.texts.splice(0, history.texts.length - cap);
      const used = trailingCount(history.texts);
      if (used >= this.maxSimilarTextRepeats) {
        const pattern: LoopPattern = singleLine ? "single-line" : "similar-text";
        failure = this.trip(key, pattern, this.maxSimilarTextRepeats, used);
        result = {
          tripped: true,
          stage: this.stageOf(key),
          pattern,
          limit: this.maxSimilarTextRepeats,
          used,
        };
      }
    } catch {
      // Fail open on unexpected internal faults.
    }
    if (failure) throw failure;
    return result;
  }

  reset(sessionID?: string): void {
    try {
      if (typeof sessionID === "string" && sessionID.length > 0) {
        const key = this.sessionKey(sessionID);
        this.histories.delete(key);
        this.stages.delete(key);
        this.seenTextIds.delete(key);
        return;
      }
      this.histories.clear();
      this.stages.clear();
      this.seenTextIds.clear();
    } catch {
      // Fail open on unexpected internal faults.
    }
  }

  stage(sessionID?: string): number {
    try {
      return this.stageOf(this.sessionKey(sessionID));
    } catch {
      return 0;
    }
  }

  private sessionKey(sessionID?: string): string {
    return String(sessionID ?? "global");
  }

  private stageOf(key: string): number {
    return this.stages.get(key) ?? 0;
  }

  private history(key: string): SessionHistory {
    let history = this.histories.get(key);
    if (!history) {
      history = { tools: [], texts: [] };
      this.histories.set(key, history);
    }
    return history;
  }

  private trip(key: string, pattern: LoopPattern, limit: number, used: number): Error {
    const nextStage = Math.min(2, this.stageOf(key) + 1);
    this.stages.set(key, nextStage);
    this.histories.delete(key);
    const guidance =
      nextStage >= 2
        ? "Stop and hand back to the user, preserving the objective in a checkpoint."
        : "STOP looping, restate the objective, and take a different action.";
    const message =
      `LOOP_DETECTED (stage ${nextStage}): ${pattern} repeated ${used} time(s) ` +
      `(limit ${limit}). ${guidance}`;
    return governorError("GOV_LOOP_DETECTED", {
      code: "GOV_LOOP_DETECTED",
      sessionID: key,
      stage: nextStage,
      pattern,
      limit,
      used,
      message,
    });
  }
}
