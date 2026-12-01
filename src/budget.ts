import { governorError } from "./errors.ts";
import { isLimitEnabled, resolvePolicy, type Policy } from "./policy.ts";
import {
  newSessionState,
  newTaskState,
  stateKeys,
  type SessionNode,
  type SessionState,
  type StateStore,
  type TaskState,
} from "./state.ts";

export interface BudgetEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly id: string;
  readonly input: unknown;
  readonly codemode?: boolean;
}

export interface BudgetAfterEvent extends BudgetEvent {
  readonly status: "completed" | "error";
  readonly result?: unknown;
  readonly error?: unknown;
}

export type Decision =
  | { readonly action: "allow"; readonly policy: Policy; readonly node: SessionNode }
  | { readonly action: "reject"; readonly error: Error; readonly policy: Policy; readonly node: SessionNode };

export interface ExecutionGovernorOptions {
  readonly policy: Policy;
  readonly state: StateStore;
  readonly resolveSession: (sessionID: string) => Promise<SessionNode>;
  /** Optional task profile key used for policy `tasks` overrides. */
  readonly resolveTask?: (node: SessionNode) => string | undefined;
  readonly now?: () => number;
}

const OBJECTIVE_KEYS = ["prompt", "description", "objective", "task"] as const;

export function objectiveHash(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of OBJECTIVE_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return fnv1a(value.trim());
  }
  return undefined;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** Match an exact tool name or a wildcard such as `mcp__*`. */
export function isToolExempt(tool: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (pattern === tool) return true;
    if (pattern.endsWith("*")) return tool.startsWith(pattern.slice(0, -1));
    if (pattern.startsWith("*")) return tool.endsWith(pattern.slice(1));
    return false;
  });
}

export function childSessionID(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const record = result as Record<string, unknown>;
  const metadata = record.metadata;
  if (typeof metadata === "object" && metadata !== null) {
    const value = (metadata as Record<string, unknown>).sessionID;
    if (typeof value === "string" && value.startsWith("ses")) return value;
  }
  const output = record.output;
  if (typeof output === "object" && output !== null) {
    const value = (output as Record<string, unknown>).sessionID;
    if (typeof value === "string" && value.startsWith("ses")) return value;
  }
  if (typeof output === "string") {
    const match = /ses_[A-Za-z0-9]+/.exec(output);
    if (match) return match[0];
  }
  return undefined;
}

export class ExecutionGovernor {
  private readonly policy: Policy;
  private readonly state: StateStore;
  private readonly resolveSession: (sessionID: string) => Promise<SessionNode>;
  private readonly resolveTask?: (node: SessionNode) => string | undefined;
  private readonly now: () => number;
  private readonly policyCache = new Map<string, Policy>();

  constructor(options: ExecutionGovernorOptions) {
    this.policy = options.policy;
    this.state = options.state;
    this.resolveSession = options.resolveSession;
    this.resolveTask = options.resolveTask;
    this.now = options.now ?? (() => Date.now());
  }

  private policyFor(agent: string, node: SessionNode): Policy {
    const task = this.resolveTask?.(node);
    const key = `${agent}\0${task ?? ""}`;
    const cached = this.policyCache.get(key);
    if (cached) return cached;
    const resolved = resolvePolicy(this.policy, agent, task);
    this.policyCache.set(key, resolved);
    return resolved;
  }

  private async nodeFor(event: BudgetEvent): Promise<SessionNode> {
    try {
      const node = await this.resolveSession(event.sessionID);
      return { ...node, agent: event.agent || node.agent };
    } catch {
      // A transient session lookup failure must not brick every tool. Treat the
      // call as a root session; the task-total budget still applies.
      return {
        sessionID: event.sessionID,
        agent: event.agent || "unknown",
        depth: 0,
        rootID: event.sessionID,
      };
    }
  }

  async before(event: BudgetEvent): Promise<Decision> {
    const node = await this.nodeFor(event);
    const policy = this.policyFor(event.agent || node.agent, node);
    const isDelegation = policy.budgets.delegation.tools.includes(event.tool);
    const exempt =
      isToolExempt(event.tool, policy.budgets.parentCycle.exemptTools) ||
      isToolExempt(event.tool, policy.budgets.subagent.exemptTools);
    const counted = !isDelegation && !exempt;
    const delegation = isDelegation;
    const now = this.now();
    const hash = delegation ? objectiveHash(event.input) : undefined;

    const task = await this.state.update<TaskState>(stateKeys.task(node.rootID), (current) => {
      const next = current ?? newTaskState(node.rootID, now);
      next.totalUsed += 1;
      next.updatedAt = now;
      return next;
    });

    const session = await this.state.update<SessionState>(stateKeys.session(node.sessionID), (current) => {
      const next = current ?? newSessionState(node, now);
      next.rootID = node.rootID;
      next.agent = node.agent;
      next.depth = node.depth;
      if (node.parentID === undefined) delete next.parentID;
      else next.parentID = node.parentID;
      next.callsSinceCompact = (next.callsSinceCompact ?? 0) + 1;
      if (counted) {
        if (node.depth > 0) next.subagentUsed += 1;
        else next.cycleUsed += 1;
      }
      next.updatedAt = now;
      return next;
    });

    const reject = (error: Error) => ({ action: "reject" as const, error, policy, node });

    if (isLimitEnabled(policy.budgets.taskTotal.limit) && task.totalUsed > policy.budgets.taskTotal.limit) {
      return reject(
        governorError("GOV_BUDGET_EXCEEDED", {
          scope: "task-total",
          taskID: node.rootID,
          sessionID: event.sessionID,
          limit: policy.budgets.taskTotal.limit,
          used: task.totalUsed,
          tool: event.tool,
          hint: "stop and report the remaining work; the task budget is cumulative across all subagents",
        }),
      );
    }

    if (counted && node.depth > 0 && isLimitEnabled(policy.budgets.subagent.limitPerTask) && session.subagentUsed > policy.budgets.subagent.limitPerTask) {
      return reject(
        governorError("GOV_BUDGET_EXCEEDED", {
          scope: "subagent-task",
          sessionID: event.sessionID,
          agent: event.agent,
          limit: policy.budgets.subagent.limitPerTask,
          used: session.subagentUsed,
          tool: event.tool,
          hint: "return a structured handoff to the parent instead of more tool calls",
        }),
      );
    }

    if (counted && node.depth === 0 && isLimitEnabled(policy.budgets.parentCycle.limit) && session.cycleUsed > policy.budgets.parentCycle.limit) {
      return reject(
        governorError("GOV_BUDGET_EXCEEDED", {
          scope: "parent-cycle",
          sessionID: event.sessionID,
          agent: event.agent,
          limit: policy.budgets.parentCycle.limit,
          used: session.cycleUsed,
          tool: event.tool,
          hint: "delegate the next unit of work or wait for a child to return; delegation is budget-exempt",
        }),
      );
    }

    if (delegation) {
      if (isLimitEnabled(policy.budgets.delegation.maxDepth) && node.depth >= policy.budgets.delegation.maxDepth) {
        return reject(
          governorError("GOV_DELEGATION_DEPTH", {
            scope: "delegation-depth",
            sessionID: event.sessionID,
            depth: node.depth,
            maxDepth: policy.budgets.delegation.maxDepth,
            tool: event.tool,
            hint: "this subagent must finish the work itself; it cannot delegate deeper",
          }),
        );
      }

      const reuse = typeof (event.input as Record<string, unknown> | undefined)?.sessionID === "string" &&
        ((event.input as Record<string, unknown>).sessionID as string).length > 0;
      if (!reuse && isLimitEnabled(policy.budgets.delegation.maxChildrenPerParent) && session.children.length >= policy.budgets.delegation.maxChildrenPerParent) {
        return reject(
          governorError("GOV_DELEGATION_CHILDREN", {
            scope: "delegation-children",
            sessionID: event.sessionID,
            limit: policy.budgets.delegation.maxChildrenPerParent,
            used: session.children.length,
            tool: event.tool,
            hint: "reuse an existing child session or finish the remaining work directly",
          }),
        );
      }

      if (policy.budgets.delegation.blockSelfRecursion && hash) {
        const loop = session.delegationStack.find(
          (frame) => frame.objectiveHash === hash && frame.agent === event.agent,
        );
        if (loop) {
          return reject(
            governorError("GOV_DELEGATION_RECURSION", {
              scope: "delegation-recursion",
              sessionID: event.sessionID,
              agent: event.agent,
              objectiveHash: hash,
              hint: "same agent and objective already appear in this delegation chain; do the work here",
            }),
          );
        }
      }

      await this.state.update<SessionState>(stateKeys.session(node.sessionID), (current) => {
        const next = current ?? session;
        if (!reuse) {
          next.children.push({
            callID: event.id,
            agent: event.agent,
            ...(hash === undefined ? {} : { objectiveHash: hash }),
            startedAt: now,
          });
        }
        next.updatedAt = now;
        return next;
      });
    }

    await this.state.update<SessionState>(stateKeys.session(node.sessionID), (current) => {
      const next = current ?? session;
      next.active[event.id] = {
        id: event.id,
        tool: event.tool,
        delegation,
        ...(hash === undefined ? {} : { objectiveHash: hash }),
        agent: event.agent,
        countedCycle: !delegation && node.depth === 0,
        countedSubagent: !delegation && node.depth > 0,
        at: now,
      };
      next.updatedAt = now;
      return next;
    });

    return { action: "allow", policy, node };
  }

  async after(event: BudgetAfterEvent): Promise<void> {
    const node = await this.nodeFor(event);
    const policy = this.policyFor(event.agent || node.agent, node);
    const now = this.now();

    const session = await this.state.load<SessionState>(stateKeys.session(event.sessionID));
    const active = session?.active[event.id];
    if (!session || !active) return;

    await this.state.update<SessionState>(stateKeys.session(event.sessionID), (current) => {
      const next = current ?? session;
      const call = next.active[event.id];
      delete next.active[event.id];
      if (call && event.status === "error") {
        if (call.countedCycle && !policy.budgets.parentCycle.countFailures && next.cycleUsed > 0) next.cycleUsed -= 1;
        if (call.countedSubagent && !policy.budgets.subagent.countFailures && next.subagentUsed > 0) {
          next.subagentUsed -= 1;
        }
      }
      next.updatedAt = now;
      return next;
    });

    if (!active.delegation) return;

    const childID = childSessionID(event.result);
    if (!childID) return;

    const child = await this.resolveSession(childID).catch(() => undefined);
    const frame = {
      agent: active.agent,
      objectiveHash: active.objectiveHash ?? "",
    };
    await this.state.update<SessionState>(stateKeys.session(childID), (current) => {
      const next =
        current ??
        (child
          ? newSessionState(child, now)
          : {
              sessionID: childID,
              rootID: node.rootID,
              parentID: event.sessionID,
              agent: active.agent,
              depth: node.depth + 1,
              cycleUsed: 0,
              subagentUsed: 0,
              children: [],
              active: {},
              delegationStack: [],
              continuations: 0,
              updatedAt: now,
            });
      next.parentID = event.sessionID;
      next.rootID = node.rootID;
      next.depth = node.depth + 1;
      if (!next.delegationStack.some((item) => item.objectiveHash === frame.objectiveHash && item.agent === frame.agent)) {
        next.delegationStack.push(frame);
      }
      next.updatedAt = now;
      return next;
    });

    await this.state.update<SessionState>(stateKeys.session(node.sessionID), (current) => {
      const next = current ?? session;
      const record = next.children.find((childRecord) => childRecord.callID === event.id);
      if (record) record.sessionID = childID;
      next.updatedAt = now;
      return next;
    });
  }

  /**
   * A root session going idle ends the current cycle. Reset its counter so a
   * small model never gets permanently locked out after N tool calls.
   */
  async onRootIdle(sessionID: string): Promise<void> {
    const node = await this.resolveSession(sessionID).catch(() => undefined);
    if (!node || node.parentID) return;
    const policy = this.policyFor(node.agent, node);
    if (!policy.budgets.parentCycle.resetOnIdle) return;
    const session = await this.state.load<SessionState>(stateKeys.session(sessionID));
    if (!session || session.cycleUsed === 0) return;
    session.cycleUsed = 0;
    session.updatedAt = this.now();
    await this.state.save(stateKeys.session(sessionID), session);
  }

  /**
   * A child session going idle is the return boundary. Reset the parent cycle
   * once per child; a duplicate idle event must not wipe later parent work.
   */
  async onChildIdle(sessionID: string): Promise<void> {
    const node = await this.resolveSession(sessionID).catch(() => undefined);
    if (!node?.parentID) return;
    const policy = this.policyFor(node.agent, node);
    const now = this.now();

    const child = await this.state.load<SessionState>(stateKeys.session(sessionID));
    if (child?.active && Object.keys(child.active).length > 0) return;
    if (child?.returnedAt) return;

    const parent = await this.state.load<SessionState>(stateKeys.session(node.parentID));
    if (!parent) return;
    const returnedChildren = parent.returnedChildren ?? (parent.returnedChildren = []);
    if (returnedChildren.includes(sessionID)) return;

    if (policy.budgets.parentCycle.resetOnChildReturn) parent.cycleUsed = 0;
    returnedChildren.push(sessionID);
    const record = parent.children.find((item) => item.sessionID === sessionID);
    if (record) record.returnedAt = now;
    parent.updatedAt = now;
    await this.state.save(stateKeys.session(node.parentID), parent);

    if (child) {
      child.returnedAt = now;
      child.updatedAt = now;
      await this.state.save(stateKeys.session(sessionID), child);
    }
  }
}
