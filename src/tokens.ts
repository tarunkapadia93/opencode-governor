export interface Tokenizer {
  /** Stable label shown in evidence and errors. Use `estimate:*` when not exact. */
  readonly id: string;
  count(text: string): number;
  /** Returns a prefix whose count is <= limit. Never appends a marker. */
  truncate(text: string, limit: number): string;
}

export const estimateTokenizer: Tokenizer = {
  id: "estimate:chars4",
  count: (text) => (text.length === 0 ? 0 : Math.ceil(text.length / 4)),
  truncate: (text, limit) => {
    if (limit <= 0) return "";
    const maxChars = limit * 4;
    return text.length <= maxChars ? text : text.slice(0, maxChars);
  },
};

export function countTokens(text: string, tokenizer: Tokenizer = estimateTokenizer): number {
  return tokenizer.count(text);
}

export interface Truncation {
  readonly text: string;
  readonly tokens: number;
  readonly originalTokens: number;
  readonly truncated: boolean;
  readonly tokenizer: string;
}

export function truncateToTokens(
  text: string,
  limit: number,
  tokenizer: Tokenizer = estimateTokenizer,
): Truncation {
  const originalTokens = tokenizer.count(text);
  if (limit < 0) throw new Error("token limit must be >= 0");
  if (originalTokens <= limit) {
    return { text, tokens: originalTokens, originalTokens, truncated: false, tokenizer: tokenizer.id };
  }
  if (limit === 0) {
    return { text: "", tokens: 0, originalTokens, truncated: true, tokenizer: tokenizer.id };
  }
  let candidate = tokenizer.truncate(text, limit);
  // A third-party tokenizer may not be monotonic at the boundary. Shrink until
  // the reported count fits rather than claiming a budget we did not meet.
  let guard = 0;
  while (candidate.length > 0 && tokenizer.count(candidate) > limit && guard < 64) {
    candidate = candidate.slice(0, Math.max(0, candidate.length - Math.max(1, Math.ceil(candidate.length / 10))));
    guard++;
  }
  return {
    text: candidate,
    tokens: tokenizer.count(candidate),
    originalTokens,
    truncated: true,
    tokenizer: tokenizer.id,
  };
}

export function formatTokenLabel(tokens: number, tokenizer: Tokenizer = estimateTokenizer): string {
  return `${tokens} tokens (${tokenizer.id})`;
}
