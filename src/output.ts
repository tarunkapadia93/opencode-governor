import { artifactMarker, type ArtifactStore } from "./artifacts.ts";
import { estimateTokenizer, truncateToTokens, type Tokenizer } from "./tokens.ts";

export interface TextCap {
  readonly text: string;
  readonly changed: boolean;
  readonly originalTokens: number;
  readonly tokens: number;
  readonly tokenizer: string;
}

export function capText(text: string, limit: number, tokenizer: Tokenizer = estimateTokenizer): TextCap {
  const result = truncateToTokens(text, limit, tokenizer);
  return {
    text: result.text,
    changed: result.truncated,
    originalTokens: result.originalTokens,
    tokens: result.tokens,
    tokenizer: result.tokenizer,
  };
}

export interface ToolResultLike {
  output?: unknown;
  content?: string | ReadonlyArray<Record<string, unknown>>;
  metadata?: unknown;
}

export function resultText(result: ToolResultLike): string {
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .filter((part) => part && part.type === "text" && typeof part.text === "string")
      .map((part) => part.text as string)
      .join("\n");
  }
  return "";
}

export function replaceResultText(result: ToolResultLike, replacement: string): void {
  if (typeof result.content === "string") {
    result.content = replacement;
    return;
  }
  if (Array.isArray(result.content)) {
    const parts = result.content.filter((part) => part && part.type === "text");
    if (parts.length === 0) {
      result.content = [...result.content, { type: "text", text: replacement }];
      return;
    }
    for (const part of parts) part.text = "";
    parts[parts.length - 1]!.text = replacement;
    return;
  }
  result.content = replacement;
}

export interface SessionScope {
  (sessionID: string): Promise<readonly string[] | undefined> | readonly string[] | undefined;
}

export interface OutputGovernorOptions {
  readonly maxToolTokens: number;
  readonly artifactStore: ArtifactStore;
  readonly preserveFileParts?: boolean;
  readonly tokenizer?: Tokenizer;
  readonly sessionScope?: SessionScope;
}

export class ToolOutputGovernor {
  private readonly options: OutputGovernorOptions;
  private readonly tokenizer: Tokenizer;

  constructor(options: OutputGovernorOptions) {
    this.options = options;
    this.tokenizer = options.tokenizer ?? estimateTokenizer;
  }

  async after(event: {
    readonly tool: string;
    readonly sessionID: string;
    readonly id: string;
    readonly result: ToolResultLike;
  }): Promise<boolean> {
    const limit = this.options.maxToolTokens;
    if (limit <= 0) return false;
    const text = resultText(event.result);
    const tokens = this.tokenizer.count(text);
    if (tokens <= limit) return false;

    const scope = this.options.sessionScope
      ? await Promise.resolve(this.options.sessionScope(event.sessionID)).catch(() => undefined)
      : undefined;
    const ref = await this.options.artifactStore.save("tool", event.id, {
      tool: event.tool,
      sessionID: event.sessionID,
      result: event.result,
      tokenizer: this.tokenizer.id,
    }, scope ?? undefined);

    if (typeof event.result.content === "string") {
      const capped = capText(text, limit, this.tokenizer);
      event.result.content = `${capped.text}\n\n${artifactMarker(ref)}`;
      return true;
    }

    if (Array.isArray(event.result.content)) {
      const textParts = event.result.content.filter(
        (part) => part && part.type === "text" && typeof part.text === "string",
      ) as Array<Record<string, unknown> & { text: string }>;
      if (textParts.length === 0) {
        event.result.content = [
          ...event.result.content,
          { type: "text", text: artifactMarker(ref) },
        ];
        return true;
      }
      const total = textParts.reduce((sum, part) => sum + this.tokenizer.count(part.text), 0);
      let remaining = limit;
      for (let index = 0; index < textParts.length; index++) {
        const part = textParts[index]!;
        const partTokens = this.tokenizer.count(part.text);
        const share =
          index === textParts.length - 1
            ? remaining
            : Math.max(1, Math.floor((limit * partTokens) / Math.max(1, total)));
        const capped = capText(part.text, Math.min(share, remaining), this.tokenizer);
        part.text = capped.text;
        remaining = Math.max(0, remaining - capped.tokens);
        if (remaining === 0) {
          for (let rest = index + 1; rest < textParts.length; rest++) textParts[rest]!.text = "";
          break;
        }
      }
      const last = textParts[textParts.length - 1]!;
      last.text = `${last.text}\n\n${artifactMarker(ref)}`;
      return true;
    }

    if (typeof event.result.output === "string") {
      const capped = capText(event.result.output, limit, this.tokenizer);
      event.result.output = `${capped.text}\n\n${artifactMarker(ref)}`;
      return true;
    }

    return false;
  }
}
