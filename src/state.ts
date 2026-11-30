export interface SessionNode {
  readonly sessionID: string;
  readonly parentID?: string;
  readonly agent: string;
  readonly depth: number;
  readonly rootID: string;
}

export interface EvidenceRecord {
  readonly id: string;
  readonly kind: string;
  readonly status: "passed" | "failed" | "inspection" | "present";
  readonly command?: string;
  readonly exitCode?: number | null;
  readonly sessionID: string;
  readonly callID: string;
  readonly artifactPath?: string;
  readonly note?: string;
  readonly at: number;
}

export interface DelegationFrame {
  readonly agent: string;
  readonly objectiveHash: string;
}

export interface ActiveCall {
  readonly id: string;
  readonly tool: string;
  readonly delegation: boolean;
  readonly objectiveHash?: string;
  readonly agent: string;
  readonly countedCycle: boolean;
  readonly countedSubagent: boolean;
  readonly at: number;
}

export interface ChildRecord {
  readonly callID: string;
  sessionID?: string;
  readonly agent: string;
  readonly objectiveHash?: string;
  readonly startedAt: number;
  returnedAt?: number;
}

export interface SessionState {
  sessionID: string;
  rootID: string;
  parentID?: string;
  agent: string;
  depth: number;
  cycleUsed: number;
  subagentUsed: number;
  children: ChildRecord[];
  active: Record<string, ActiveCall>;
  delegationStack: DelegationFrame[];
  compactRetries?: number;
  continuations: number;
  callsSinceCompact?: number;
  lastCompactAt?: number;
  returnedAt?: number;
  returnedChildren?: string[];
  updatedAt: number;
}

export interface TaskState {
  taskID: string;
  totalUsed: number;
  changedFiles: string[];
  objective?: string;
  acceptanceCriteria: string[];
  findings: string[];
  questions: string[];
  remaining: string[];
  nextAction?: string;
  evidence: EvidenceRecord[];
  continuations: number;
  completionBlocked?: boolean;
  updatedAt: number;
}

export function newSessionState(node: SessionNode, now: number): SessionState {
  return {
    sessionID: node.sessionID,
    rootID: node.rootID,
    ...(node.parentID === undefined ? {} : { parentID: node.parentID }),
    agent: node.agent,
    depth: node.depth,
    cycleUsed: 0,
    subagentUsed: 0,
    children: [],
    active: {},
    delegationStack: [],
    continuations: 0,
    updatedAt: now,
  };
}

export function newTaskState(taskID: string, now: number): TaskState {
  return {
    taskID,
    totalUsed: 0,
    changedFiles: [],
    acceptanceCriteria: [],
    findings: [],
    questions: [],
    remaining: [],
    evidence: [],
    continuations: 0,
    updatedAt: now,
  };
}

export interface StateStore {
  load<T>(key: string): Promise<T | undefined>;
  save<T>(key: string, value: T): Promise<void>;
  update<T>(key: string, mutate: (current: T | undefined) => T | Promise<T>): Promise<T>;
  remove(key: string): Promise<void>;
}

export interface JsonStorage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove(key: string): Promise<void>;
}

export const stateKeys = {
  session: (sessionID: string) => `governor:v1:session:${sessionID}`,
  task: (taskID: string) => `governor:v1:task:${taskID}`,
  checkpoint: (taskID: string) => `governor:v1:checkpoint:${taskID}`,
  policy: () => "governor:v1:policy",
};

export class MemoryStateStore implements StateStore {
  protected readonly values = new Map<string, unknown>();
  private readonly tails = new Map<string, Promise<void>>();

  async load<T>(key: string): Promise<T | undefined> {
    return this.values.get(key) as T | undefined;
  }

  async save<T>(key: string, value: T): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }

  async update<T>(key: string, mutate: (current: T | undefined) => T | Promise<T>): Promise<T> {
    return this.withLock(key, async () => {
      const current = this.values.get(key) as T | undefined;
      const next = await mutate(current);
      await this.save(key, next);
      return next;
    });
  }

  protected async withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => gate);
    this.tails.set(key, tail);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export class DurableStateStore extends MemoryStateStore {
  private readonly storage: JsonStorage;

  constructor(storage: JsonStorage) {
    super();
    this.storage = storage;
  }

  override async load<T>(key: string): Promise<T | undefined> {
    const cached = this.values.get(key);
    if (cached !== undefined) return cached as T;
    const stored = await this.storage.get(key);
    if (stored === undefined) return undefined;
    this.values.set(key, stored);
    return stored as T;
  }

  override async save<T>(key: string, value: T): Promise<void> {
    await super.save(key, value);
    await this.storage.set(key, value as unknown);
  }

  override async remove(key: string): Promise<void> {
    await super.remove(key);
    await this.storage.remove(key);
  }
}
