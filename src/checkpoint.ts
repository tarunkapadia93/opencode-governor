import type { CheckpointPolicy } from "./policy.ts";
import {
  stateKeys,
  type SessionState,
  type StateStore,
  type TaskState,
} from "./state.ts";
import { estimateTokenizer, truncateToTokens, type Tokenizer } from "./tokens.ts";

export interface CheckpointEvidence {
  readonly kind: string;
  readonly status: string;
  readonly command?: string;
  readonly artifactPath?: string;
}

export interface CheckpointTest {
  readonly command: string;
  readonly status: string;
}

export interface Checkpoint {
  readonly v: 1;
  readonly taskID: string;
  readonly sessionID: string;
  readonly objective: string;
  readonly acceptanceCriteria: string[];
  readonly cycle: {
    readonly parentUsed?: number;
    readonly subagentUsed?: number;
    readonly totalUsed: number;
    readonly callsSinceCompact?: number;
  };
  readonly files: string[];
  readonly findings: string[];
  readonly evidence: CheckpointEvidence[];
  readonly tests: CheckpointTest[];
  readonly questions: string[];
  readonly remaining: string[];
  readonly nextAction: string;
  readonly updatedAt: number;
}

export interface InstructionSink {
  put(input: { readonly sessionID: string; readonly key: string; readonly value: unknown }): Promise<void>;
  list?(input: { readonly sessionID: string }): Promise<ReadonlyArray<{ readonly key: string; readonly value: unknown }>>;
}

export interface CheckpointInput {
  readonly task: TaskState;
  readonly session?: SessionState;
  readonly objective?: string;
  readonly acceptanceCriteria?: string[];
  readonly findings?: string[];
  readonly questions?: string[];
  readonly remaining?: string[];
  readonly nextAction?: string;
  readonly tests?: CheckpointTest[];
}

export interface CheckpointManagerOptions {
  readonly state: StateStore;
  readonly policy: CheckpointPolicy;
  readonly instructions?: InstructionSink;
  readonly tokenizer?: Tokenizer;
  readonly now?: () => number;
}

export class CheckpointManager {
  private readonly state: StateStore;
  private readonly policy: CheckpointPolicy;
  private readonly instructions?: InstructionSink;
  private readonly tokenizer: Tokenizer;
  private readonly now: () => number;

  constructor(options: CheckpointManagerOptions) {
    this.state = options.state;
    this.policy = options.policy;
    this.instructions = options.instructions;
    this.tokenizer = options.tokenizer ?? estimateTokenizer;
    this.now = options.now ?? (() => Date.now());
  }

  build(input: CheckpointInput): Checkpoint {
    const { task, session } = input;
    const remaining = input.remaining ?? task.remaining;
    const tests =
      input.tests ??
      task.evidence
        .filter((record) => record.kind === "test" || record.kind === "build")
        .map((record) => ({ command: record.command ?? record.kind, status: record.status }));
    return {
      v: 1,
      taskID: task.taskID,
      sessionID: session?.sessionID ?? task.taskID,
      objective: input.objective ?? task.objective ?? "(objective not captured)",
      acceptanceCriteria: input.acceptanceCriteria ?? task.acceptanceCriteria,
      cycle: {
        ...(session === undefined ? {} : { parentUsed: session.cycleUsed, subagentUsed: session.subagentUsed }),
        totalUsed: task.totalUsed,
        ...(session?.callsSinceCompact === undefined
          ? {}
          : { callsSinceCompact: session.callsSinceCompact }),
      },
      files: [...new Set(task.changedFiles)].slice(0, 50),
      findings: (input.findings ?? task.findings).slice(0, 20),
      evidence: task.evidence.slice(-20).map((record) => ({
        kind: record.kind,
        status: record.status,
        ...(record.command === undefined ? {} : { command: record.command }),
        ...(record.artifactPath === undefined ? {} : { artifactPath: record.artifactPath }),
      })),
      tests,
      questions: (input.questions ?? task.questions).slice(0, 20),
      remaining,
      nextAction: input.nextAction ?? task.nextAction ?? remaining[0] ?? "continue with the next unfilled acceptance criterion",
      updatedAt: this.now(),
    };
  }

  render(checkpoint: Checkpoint): string {
    const lines = [
      "# Governor checkpoint",
      `task: ${checkpoint.taskID}`,
      `session: ${checkpoint.sessionID}`,
      `cycle: parent=${checkpoint.cycle.parentUsed ?? "-"} subagent=${checkpoint.cycle.subagentUsed ?? "-"} total=${checkpoint.cycle.totalUsed}`,
      `objective: ${checkpoint.objective}`,
      "acceptance criteria:",
      ...list(checkpoint.acceptanceCriteria),
      "files changed:",
      ...list(checkpoint.files),
      "findings:",
      ...list(checkpoint.findings),
      "evidence:",
      ...list(
        checkpoint.evidence.map(
          (item) =>
            `${item.kind}: ${item.status}${item.command ? ` - ${item.command}` : ""}${item.artifactPath ? ` [${item.artifactPath}]` : ""}`,
        ),
      ),
      "tests:",
      ...list(checkpoint.tests.map((item) => `${item.status}: ${item.command}`)),
      "questions:",
      ...list(checkpoint.questions),
      "remaining work:",
      ...list(checkpoint.remaining),
      `next action: ${checkpoint.nextAction}`,
    ];
    const text = lines.join("\n");
    const capped = truncateToTokens(text, this.policy.maxTokens, this.tokenizer);
    if (!capped.truncated) return text;
    return `${capped.text}\n[checkpoint trimmed to ${this.policy.maxTokens} ${this.tokenizer.id} tokens]`;
  }

  async save(checkpoint: Checkpoint): Promise<{ key: string; instruction: boolean }> {
    const key = stateKeys.checkpoint(checkpoint.taskID);
    await this.state.save(key, checkpoint);
    let instruction = false;
    if (this.instructions) {
      try {
        await this.instructions.put({
          sessionID: checkpoint.sessionID,
          key: this.policy.instructionKey,
          value: this.render(checkpoint),
        });
        instruction = true;
      } catch {
        instruction = false;
      }
    }
    return { key, instruction };
  }

  async load(taskID: string): Promise<Checkpoint | undefined> {
    return this.state.load<Checkpoint>(stateKeys.checkpoint(taskID));
  }

  async resumePrompt(taskID: string): Promise<string | undefined> {
    const checkpoint = await this.load(taskID);
    if (!checkpoint) return undefined;
    return [
      "[governor resume]",
      "Resume from this checkpoint. Do not replay the transcript or re-read files whose conclusions are below.",
      this.render(checkpoint),
      "Start with the next action. If it is blocked, record why in a new checkpoint before delegating.",
    ].join("\n");
  }

  async captureObjective(taskID: string, objective: string): Promise<void> {
    const clean = objective.replace(/\s+/g, " ").trim().slice(0, 800);
    if (!clean) return;
    await this.state.update<TaskState>(stateKeys.task(taskID), (current) => {
      if (!current) return current as unknown as TaskState;
      if (!current.objective) current.objective = clean;
      current.updatedAt = this.now();
      return current;
    });
  }

  async setAcceptance(taskID: string, criteria: readonly string[]): Promise<void> {
    await this.state.update<TaskState>(stateKeys.task(taskID), (current) => {
      if (!current) return current as unknown as TaskState;
      current.acceptanceCriteria = [...criteria];
      current.updatedAt = this.now();
      return current;
    });
  }
}

function list(items: readonly string[]): string[] {
  return items.length === 0 ? ["- (none)"] : items.map((item) => `- ${item}`);
}
