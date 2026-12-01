import type { AttentionPolicy as AttentionConfig } from "./policy.ts";
import type { SessionState } from "./state.ts";
import { estimateTokenizer, type Tokenizer } from "./tokens.ts";

export interface AttentionContext {
  readonly system?: unknown;
  readonly messages?: unknown;
  readonly tools?: unknown;
}

export interface AttentionDecision {
  readonly compact: boolean;
  readonly tokens: number;
  readonly limit: number;
  readonly threshold: number;
  readonly handoverThreshold: number;
  readonly handover: boolean;
  readonly reason: "external" | "dcp" | "below-threshold" | "frequency" | "budget" | "handover" | "no-limit";
  readonly tokenizer: string;
}

export const CONTEXT_NUDGE_KEY = "governor.context-nudge";

export interface NudgeDecision {
  readonly used: number;
  readonly max: number;
  readonly remaining: number;
  readonly text: string;
}

export interface NudgeCallState {
  readonly calls: number;
  readonly lastNudgeCalls?: number;
}

export interface NudgeOptions {
  readonly policy: AttentionConfig;
  readonly decision: AttentionDecision;
  readonly dcpActive?: boolean;
  readonly calls?: NudgeCallState;
}

// Informational only: pure, side-effect free, and safe to call from a hook.
export function evaluateNudge(options: NudgeOptions): NudgeDecision | undefined {
  try {
    const { policy, decision } = options;
    const max = decision.limit;
    const ratio = policy.nudgeAt;
    const cooldown = policy.nudgeCooldownCalls;
    if (!Number.isFinite(max) || max <= 0) return undefined;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) return undefined;
    if (!Number.isFinite(cooldown) || cooldown < 0) return undefined;
    // DCP owns compaction/handover, not informational instruction entries:
    // a nudge is still emitted in DCP/external mode.
    if (decision.handover || decision.compact) return undefined;
    const used = decision.tokens;
    const threshold = Math.max(1, Math.floor(max * ratio));
    if (!Number.isFinite(used) || used < threshold) return undefined;
    const calls = options.calls;
    if (calls && calls.lastNudgeCalls !== undefined && Number.isFinite(calls.calls) &&
        Number.isFinite(calls.lastNudgeCalls) && calls.calls - calls.lastNudgeCalls < cooldown) {
      return undefined;
    }
    const remaining = Math.max(0, max - used);
    const text = `GOV_CONTEXT_NUDGE: context is at ~${used}/${max} tokens; ~${remaining} remain. Stay on the objective: checkpoint progress before drift, delegate instead of looping, and be concise.`;
    return { used, max, remaining, text };
  } catch {
    return undefined;
  }
}

export interface AttentionPolicyOptions {
  readonly policy: AttentionConfig;
  readonly tokenizer?: Tokenizer;
  readonly dcpActive?: boolean;
}

export class AttentionPolicy {
  private readonly policy: AttentionConfig;
  private readonly tokenizer: Tokenizer;
  private readonly dcpActive: boolean;

  constructor(options: AttentionPolicyOptions) {
    this.policy = options.policy;
    this.tokenizer = options.tokenizer ?? estimateTokenizer;
    this.dcpActive = options.dcpActive === true;
  }

  evaluate(context: AttentionContext, session?: Pick<SessionState, "callsSinceCompact">): AttentionDecision {
    const tokens = this.tokenizer.count(safeStringify(context));
    const limit = this.policy.activeContextTokens;
    // compactAt/handoverAt <= 0 disables that action: an unreachable
    // threshold keeps the comparison false instead of firing at 1 token.
    const threshold = this.policy.compactAt > 0
      ? Math.max(1, Math.floor(limit * this.policy.compactAt))
      : Number.MAX_SAFE_INTEGER;
    const handoverThreshold = this.policy.handoverAt > 0
      ? Math.max(1, Math.floor(limit * this.policy.handoverAt))
      : Number.MAX_SAFE_INTEGER;
    const base = {
      tokens,
      limit,
      threshold,
      handoverThreshold,
      handover: false,
      tokenizer: this.tokenizer.id,
    };

    // 0 means "auto": no context window is known, so never force a handover or
    // compaction on a guessed limit. DCP owns context in that case.
    if (limit <= 0) return { ...base, compact: false, handover: false, reason: "no-limit" };

    // An external context manager (DCP, or an explicitly external compaction
    // mode) owns the handover decision too. OpenCode's native compaction reports
    // a stale token estimate after DCP has compacted, so deferring entirely here
    // prevents a latched handover from firing against that stale estimate.
    if (this.policy.compactMode === "external" || (this.policy.compactMode === "auto" && this.dcpActive)) {
      const reason = this.policy.compactMode === "external" ? "external" : "dcp";
      return { ...base, compact: false, handover: false, reason };
    }

    // A handover is emitted before OpenCode's built-in compaction threshold so
    // the orchestrator can resume in a fresh session instead of losing context.
    if (this.policy.handoverEnabled && tokens >= handoverThreshold) {
      return { ...base, compact: false, handover: true, reason: "handover" };
    }
    if (limit <= 0 || tokens < threshold) return { ...base, compact: false, reason: "below-threshold" };
    if (session && (session.callsSinceCompact ?? 0) < this.policy.minCallsBetweenCompactions) {
      return { ...base, compact: false, reason: "frequency" };
    }
    return { ...base, compact: true, reason: "budget" };
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}
