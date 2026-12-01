import { governorError } from "./errors.ts";
import { DEFAULT_POLICY } from "./policy.ts";

export interface ConcurrencyEvent {
  readonly tool?: string;
  readonly callID?: string;
  readonly id?: string;
  readonly sessionID?: string;
  readonly error?: unknown;
}

export interface ConcurrencyGuardOptions {
  readonly maxConcurrent?: number;
  readonly subagentTools?: readonly string[];
  readonly releaseOnIdle?: boolean;
  readonly releaseOnError?: boolean;
}

function resolveLimit(explicit?: number): number {
  const envRaw = process.env.OPENCODE_MAX_SUBAGENTS;
  const hasEnv = typeof envRaw === "string" && envRaw.trim().length > 0;
  const raw: number = explicit ?? (hasEnv ? Number.parseInt(envRaw!, 10) : DEFAULT_POLICY.concurrency.maxConcurrentSubagents);
  const limit = Math.floor(Number(raw));
  // 0/-1, or any non-finite value, disables the cap entirely (unlimited).
  if (!Number.isFinite(limit) || limit <= 0) return Number.MAX_SAFE_INTEGER;
  return limit;
}

/**
 * Bounds the number of simultaneously active subagent/task tool calls per
 * session. There is no queue: an over-limit call is rejected immediately with
 * a GOV_CONCURRENCY_LIMIT payload. Internal faults fail open.
 */
export class ConcurrencyGuard {
  private readonly limit: number;
  private readonly subagentTools: ReadonlySet<string>;
  private readonly releaseOnIdle: boolean;
  private readonly releaseOnError: boolean;
  private readonly active = new Map<string, Set<string>>();
  private readonly callOwners = new Map<string, string>();

  constructor(options: ConcurrencyGuardOptions = {}) {
    this.limit = resolveLimit(options.maxConcurrent);
    this.subagentTools = new Set(options.subagentTools ?? DEFAULT_POLICY.concurrency.subagentTools);
    this.releaseOnIdle = options.releaseOnIdle ?? DEFAULT_POLICY.concurrency.releaseOnIdle;
    this.releaseOnError = options.releaseOnError ?? DEFAULT_POLICY.concurrency.releaseOnError;
  }

  before(event: ConcurrencyEvent = {}): void {
    let failure: Error | undefined;
    try {
      failure = this.acquire(event);
    } catch {
      // Fail open on unexpected internal faults.
    }
    if (failure) throw failure;
  }

  after(event: ConcurrencyEvent = {}): void {
    try {
      if (!this.isSubagentEvent(event)) return;
      const call = this.callKey(event);
      const session = this.callOwners.get(call) ?? this.sessionKey(event);
      if (event.error !== undefined && event.error !== null && this.releaseOnError) {
        this.active.delete(session);
        this.callOwners.delete(call);
        return;
      }
      const calls = this.active.get(session);
      if (!calls) return;
      calls.delete(call);
      this.callOwners.delete(call);
      if (this.releaseOnIdle && calls.size === 0) this.active.delete(session);
    } catch {
      // Fail open on unexpected internal faults.
    }
  }

  /**
   * A subagent runs in a child session but its slot is owned by the parent
   * that spawned it. Resolve the owner before clearing so a child idle/error
   * cannot leave the parent permanently blocked.
   */
  releaseForChild(childSessionID?: string, parentSessionID?: string): void {
    try {
      const child =
        childSessionID !== undefined && childSessionID !== null && String(childSessionID).length > 0
          ? String(childSessionID)
          : undefined;
      const owner =
        parentSessionID !== undefined && parentSessionID !== null && String(parentSessionID).length > 0
          ? String(parentSessionID)
          : child;
      if (owner) this.release(owner);
      if (child && child !== owner) this.release(child);
    } catch {
      // Fail open on unexpected internal faults.
    }
  }

  release(sessionID?: string): void {
    try {
      if (sessionID !== undefined && sessionID !== null && String(sessionID).length > 0) {
        const key = String(sessionID);
        this.active.delete(key);
        for (const [call, owner] of this.callOwners) if (owner === key) this.callOwners.delete(call);
        return;
      }
      this.active.clear();
      this.callOwners.clear();
    } catch {
      // Fail open on unexpected internal faults.
    }
  }

  private acquire(event: ConcurrencyEvent): Error | undefined {
    if (!this.isSubagentEvent(event)) return undefined;
    const session = this.sessionKey(event);
    const call = this.callKey(event);
    let calls = this.active.get(session);
    if (!calls) {
      calls = new Set<string>();
      this.active.set(session, calls);
    }
    if (calls.has(call)) return undefined;
    const used = calls.size;
    if (used >= this.limit) {
      const message =
        `CONCURRENCY_LIMIT (${this.limit}): Maximum of ${this.limit} active subagent(s) allowed at once. ` +
        "Wait for an active subagent to finish and return its reply before spawning another.";
      return governorError("GOV_CONCURRENCY_LIMIT", {
        code: "GOV_CONCURRENCY_LIMIT",
        scope: "subagent-concurrency",
        limit: this.limit,
        used,
        message,
      });
    }
    calls.add(call);
    this.callOwners.set(call, session);
    return undefined;
  }

  private isSubagentEvent(event: ConcurrencyEvent): boolean {
    const tool = event?.tool;
    return typeof tool === "string" && this.subagentTools.has(tool);
  }

  private sessionKey(event: ConcurrencyEvent): string {
    return String(event?.sessionID ?? "global");
  }

  private callKey(event: ConcurrencyEvent): string {
    const id = event?.id ?? event?.callID;
    return typeof id === "string" && id.length > 0
      ? id
      : `call-${Date.now()}-${Math.random()}`;
  }
}
