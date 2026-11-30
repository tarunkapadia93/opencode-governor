export type GovernorCode =
  | "GOV_BUDGET_EXCEEDED"
  | "GOV_DELEGATION_DEPTH"
  | "GOV_DELEGATION_CHILDREN"
  | "GOV_DELEGATION_RECURSION"
  | "GOV_HANDOFF_TOO_LARGE"
  | "GOV_HANDOFF_INVALID"
  | "GOV_OUTPUT_TRUNCATED"
  | "GOV_INSPECTION_DENIED"
  | "GOV_INSPECTION_TIMEOUT"
  | "GOV_INSPECTION_FAILED"
  | "GOV_POLICY_INVALID"
  | "GOV_CONCURRENCY_LIMIT"
  | "GOV_LOOP_DETECTED"
  | "GOV_EVIDENCE_MISSING"
  | "GOV_STATE_INVALID"
  | "GOV_FILE_FORMAT";

export interface GovernorErrorPayload {
  readonly code: GovernorCode;
  readonly [key: string]: unknown;
}

/**
 * Errors cross the OpenCode plugin boundary as a plain Error. The adapter only
 * preserves the message, so the machine-readable payload lives in the message:
 *
 *   GOV_BUDGET_EXCEEDED {"code":"GOV_BUDGET_EXCEEDED","scope":"parent-cycle",...}
 */
export function governorError(code: GovernorCode, payload: Record<string, unknown> = {}): Error {
  const body = { code, ...payload };
  return new Error(`${code} ${JSON.stringify(body)}`);
}

export function parseGovernorError(message: string): GovernorErrorPayload | undefined {
  const match = /^(GOV_[A-Z_]+) (\{.*\})$/s.exec(message);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[2]!) as Record<string, unknown>;
    return { ...parsed, code: match[1] as GovernorCode };
  } catch {
    return undefined;
  }
}

export class PolicyError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`GOV_POLICY_INVALID ${JSON.stringify({ code: "GOV_POLICY_INVALID", issues })}`);
    this.name = "PolicyError";
    this.issues = issues;
  }
}
