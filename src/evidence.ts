import { governorError } from "./errors.ts";
import type { EvidencePolicy } from "./policy.ts";
import type { ToolResultLike } from "./output.ts";
import {
  stateKeys,
  type EvidenceRecord,
  type StateStore,
  type TaskState,
} from "./state.ts";

export interface EvidenceAfterEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly id: string;
  readonly input: unknown;
  readonly status: "completed" | "error";
  readonly result?: ToolResultLike;
  readonly error?: unknown;
}

export interface EvidenceRecorderOptions {
  readonly state: StateStore;
  readonly resolveRoot: (sessionID: string) => Promise<string>;
  readonly now?: () => number;
}

const COMMAND_RULES: ReadonlyArray<readonly [string, RegExp]> = [
  ["build", /\b(gradlew|gradle)\b[^\n]*(assemble|bundle|build)|\bndk-build\b|\bcmake\s+--build\b|\bmake\b|\bmsbuild\b|\bdotnet\s+build\b/i],
  ["test", /\b(gradlew|gradle)\b[^\n]*(test|connectedAndroidTest)|\bpytest\b|\b(npm|pnpm|yarn)\s+test\b|\bcargo\s+test\b|\bgo\s+test\b|\bnode\s+--test\b|\bctest\b/i],
  ["aidl", /\baidl\b/i],
  ["jni", /\bndk-build\b|\bcmake\s+--build\b|\bjni\b/i],
  ["adb", /\badb\b/i],
  ["lifecycle", /\badb\b[^\n]*\b(am|dumpsys)\b|\bdumpsys\s+(activity|process)\b|\blogcat\b/i],
  ["manual-log", /\blogcat\b/i],
  ["graphify", /\bgraphify\b/i],
];

export function classifyCommand(command: string): string[] {
  return COMMAND_RULES.filter(([, pattern]) => pattern.test(command)).map(([kind]) => kind);
}

export function exitCodeOf(result: ToolResultLike | undefined): number | null | undefined {
  if (!result) return undefined;
  const output = result.output;
  if (typeof output === "object" && output !== null) {
    const value = (output as Record<string, unknown>).exitCode;
    if (typeof value === "number") return value;
    if (value === null) return null;
  }
  const metadata = result.metadata;
  if (typeof metadata === "object" && metadata !== null) {
    const value = (metadata as Record<string, unknown>).exitCode;
    if (typeof value === "number") return value;
  }
  return undefined;
}

export function commandOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>).command;
  return typeof value === "string" ? value : undefined;
}

export function changedFilesOf(result: ToolResultLike | undefined): string[] {
  if (!result || typeof result !== "object") return [];
  const metadata = result.metadata;
  const output = result.output;
  const files: string[] = [];
  const collect = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      if (typeof item === "string") files.push(item);
      else if (typeof item === "object" && item !== null) {
        const record = item as Record<string, unknown>;
        for (const key of ["file", "path", "name"]) {
          if (typeof record[key] === "string") {
            files.push(record[key] as string);
            break;
          }
        }
      }
    }
  };
  if (typeof metadata === "object" && metadata !== null) collect((metadata as Record<string, unknown>).files);
  if (typeof output === "object" && output !== null) collect((output as Record<string, unknown>).files);
  return [...new Set(files)];
}

export class EvidenceRecorder {
  private readonly state: StateStore;
  private readonly resolveRoot: (sessionID: string) => Promise<string>;
  private readonly now: () => number;

  constructor(options: EvidenceRecorderOptions) {
    this.state = options.state;
    this.resolveRoot = options.resolveRoot;
    this.now = options.now ?? (() => Date.now());
  }

  async after(event: EvidenceAfterEvent): Promise<EvidenceRecord[]> {
    const rootID = await this.resolveRoot(event.sessionID).catch(() => event.sessionID);
    const now = this.now();
    const records: EvidenceRecord[] = [];
    const command = commandOf(event.input);
    const exitCode = exitCodeOf(event.result);
    if (command) {
      const kinds = classifyCommand(command);
      for (const kind of kinds) {
        records.push({
          id: `${event.id}:${kind}`,
          kind,
          status: exitCode === 0 && event.status === "completed" ? "passed" : "failed",
          command,
          exitCode: exitCode ?? null,
          sessionID: event.sessionID,
          callID: event.id,
          at: now,
        });
      }
      if (kinds.length === 0 && /governor|inspect/i.test(command)) {
        records.push({
          id: `${event.id}:inspection`,
          kind: "inspection",
          status: exitCode === 0 && event.status === "completed" ? "passed" : "failed",
          command,
          exitCode: exitCode ?? null,
          sessionID: event.sessionID,
          callID: event.id,
          at: now,
        });
      }
    }

    const toolKind = toolEvidenceKind(event.tool);
    if (toolKind) {
      records.push({
        id: `${event.id}:${toolKind}`,
        kind: toolKind,
        status: event.status === "completed" ? "present" : "failed",
        sessionID: event.sessionID,
        callID: event.id,
        at: now,
      });
    }

    const files = changedFilesOf(event.result);
    if (records.length === 0 && files.length === 0) return [];

    await this.state.update<TaskState>(stateKeys.task(rootID), (current) => {
      const task = current ?? {
        taskID: rootID,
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
      if (files.length > 0) task.changedFiles = [...new Set([...task.changedFiles, ...files])];
      if (records.length > 0) task.evidence = [...task.evidence, ...records].slice(-200);
      task.updatedAt = now;
      return task;
    });
    return records;
  }
}

function toolEvidenceKind(tool: string): string | undefined {
  const lower = tool.toLowerCase();
  if (lower === "skill" || lower.endsWith(".skill")) return "skill";
  if (lower.includes("graphify")) return "graphify";
  if (lower.includes("context7")) return "context7";
  if (lower === "memory" || lower.endsWith(".memory")) return "memory";
  return undefined;
}

export interface EvidenceGate {
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export interface EvidenceValidatorOptions {
  readonly policy: EvidencePolicy;
  readonly state: StateStore;
}

const NATIVE_FILE = /\.(c|cc|cpp|h|hpp)$/i;
const AIDL_FILE = /\.aidl$/i;
const ANDROID_FILE = /\.(kt|java|xml)$/i;

export class EvidenceValidator {
  private readonly policy: EvidencePolicy;
  private readonly state: StateStore;

  constructor(options: EvidenceValidatorOptions) {
    this.policy = options.policy;
    this.state = options.state;
  }

  isAndroidTask(task: TaskState): boolean {
    const commands = task.evidence.map((record) => record.command ?? "").join("\n");
    return (
      this.policy.android.enabled &&
      (task.changedFiles.some(
        (file) =>
          ANDROID_FILE.test(file) ||
          AIDL_FILE.test(file) ||
          NATIVE_FILE.test(file) ||
          /(^|\/)(jni|native)\//i.test(file) ||
          /AndroidManifest\.xml$/i.test(file),
      ) ||
        /gradlew|ndk-build|\badb\b|android/i.test(commands))
    );
  }

  requiredGates(task: TaskState): EvidenceGate[] {
    const gates: EvidenceGate[] = [];
    const android = this.isAndroidTask(task);
    if (android) {
      if (this.policy.android.requireBuild) {
        gates.push({ id: "build", label: "Android build", reason: "run a build that exits 0" });
      }
      if (this.policy.android.requireTests) {
        gates.push({ id: "test", label: "Tests", reason: "run unit or connected tests that exit 0" });
      }
      if (this.policy.android.requireAidlOnAidlChange && task.changedFiles.some((file) => AIDL_FILE.test(file))) {
        gates.push({
          id: "aidl",
          label: "AIDL/Java/Kotlin consistency",
          reason: "run an AIDL consistency check after changing an .aidl file",
        });
      }
      if (
        this.policy.android.requireJniOnNativeChange &&
        task.changedFiles.some((file) => NATIVE_FILE.test(file) || /(^|\/)(jni|native)\//i.test(file))
      ) {
        gates.push({
          id: "jni",
          label: "JNI/native consistency",
          reason: "build or test the native layer after changing JNI sources",
        });
      }
      if (this.policy.android.requireAdb) {
        gates.push({ id: "adb", label: "ADB verification", reason: "collect an ADB command result" });
      }
      if (this.policy.android.requireManualLogs) {
        gates.push({ id: "manual-log", label: "Manual logs", reason: "collect logcat evidence for the lifecycle path" });
      }
    }

    const objective = `${task.objective ?? ""} ${task.taskID}`.toLowerCase();
    if (this.policy.requireGraphifyForArchitecture && /architect|call graph|how .* work|impact/.test(objective)) {
      gates.push({ id: "graphify", label: "Graphify analysis", reason: "query the code graph for architecture evidence" });
    }
    if (this.policy.requireContext7ForLibraryWork && /library|sdk|api|android/.test(objective)) {
      gates.push({ id: "context7", label: "Context7 docs", reason: "check current library/API documentation" });
    }
    if (this.policy.requireMemoryForDebugging && /debug|bug|regression|fix/.test(objective)) {
      gates.push({ id: "memory", label: "Memory search", reason: "check project memory before debugging" });
    }
    return gates;
  }

  missing(task: TaskState): EvidenceGate[] {
    const passed = new Set(
      task.evidence
        .filter((record) => record.status === "passed" || record.status === "present")
        .map((record) => record.kind),
    );
    return this.requiredGates(task).filter((gate) => !passed.has(gate.id));
  }

  completionMessage(task: TaskState, missing: readonly EvidenceGate[]): string {
    return [
      "GOV_EVIDENCE_MISSING",
      JSON.stringify({ code: "GOV_EVIDENCE_MISSING", taskID: task.taskID, missing: missing.map((gate) => gate.id) }),
      "The governor will not treat prose as completion evidence. Still missing:",
      ...missing.map((gate) => `- ${gate.id}: ${gate.label} - ${gate.reason}`),
      "Run the missing validation, then record the result. Inspection-only scripts do not satisfy these gates.",
    ].join("\n");
  }

  async assertComplete(taskID: string): Promise<{ task: TaskState | undefined; missing: EvidenceGate[] }> {
    const task = await this.state.load<TaskState>(stateKeys.task(taskID));
    if (!task) return { task: undefined, missing: [] };
    const missing = this.missing(task);
    return { task, missing };
  }

  missingError(task: TaskState, missing: readonly EvidenceGate[]): Error {
    return governorError("GOV_EVIDENCE_MISSING", {
      taskID: task.taskID,
      missing: missing.map((gate) => gate.id),
    });
  }
}
