import { readFile } from "node:fs/promises";
import { PolicyError } from "./errors.ts";

export interface ParentCyclePolicy {
  limit: number;
  resetOnChildReturn: boolean;
  resetOnIdle: boolean;
  countFailures: boolean;
  exemptTools: string[];
}

export interface SubagentPolicy {
  limitPerTask: number;
  countFailures: boolean;
  exemptTools: string[];
}

export interface DependenciesPolicy {
  enabled: boolean;
  requiredPlugins: string[];
  optionalPlugins: string[];
  optionalMcp: string[];
}

export interface TaskTotalPolicy {
  limit: number;
}

export interface DelegationPolicy {
  maxDepth: number;
  maxChildrenPerParent: number;
  tools: string[];
  blockSelfRecursion: boolean;
}

export interface BudgetPolicy {
  parentCycle: ParentCyclePolicy;
  subagent: SubagentPolicy;
  taskTotal: TaskTotalPolicy;
  delegation: DelegationPolicy;
}

export interface HandoffPolicy {
  mode: "off" | "warn" | "enforce";
  maxInputTokens: number;
  maxOutputTokens: number;
  outputMode: "auto" | "governor" | "external";
  requiredFields: string[];
}

export interface ArtifactPruningPolicy {
  enabled: boolean;
  maxAgeDays: number;
  maxFilesPerSession: number;
  maxFilesTotal: number;
  runOnIdle: boolean;
  dryRun: boolean;
}

export interface OutputPolicy {
  maxToolTokens: number;
  preserveFileParts: boolean;
  artifactDir: string;
  artifactPruning: ArtifactPruningPolicy;
}

export interface InspectionPolicy {
  scriptsDir: string;
  tmpDir: string;
  defaultTimeoutMs: number;
  allowDestructive: boolean;
  maxOutputTokens: number;
}

export interface AndroidEvidencePolicy {
  enabled: boolean;
  requireBuild: boolean;
  requireTests: boolean;
  requireAidlOnAidlChange: boolean;
  requireJniOnNativeChange: boolean;
  requireAdb: boolean;
  requireManualLogs: boolean;
}

export interface EvidencePolicy {
  enforce: boolean;
  maxContinuations: number;
  android: AndroidEvidencePolicy;
  requireGraphifyForArchitecture: boolean;
  requireContext7ForLibraryWork: boolean;
  requireMemoryForDebugging: boolean;
}

export interface CheckpointPolicy {
  maxTokens: number;
  instructionKey: string;
  everyToolCalls: number;
}

export interface AttentionPolicy {
  activeContextTokens: number;
  compactMode: "auto" | "external" | "request";
  compactAt: number;
  handoverEnabled: boolean;
  handoverAt: number;
  minCallsBetweenCompactions: number;
  retries: number;
  nudgeAt: number;
  nudgeCooldownCalls: number;
}

export interface ConcurrencyPolicy {
  enabled: boolean;
  maxConcurrentSubagents: number;
  subagentTools: string[];
  releaseOnIdle: boolean;
  releaseOnError: boolean;
}

export interface LoopPolicy {
  enabled: boolean;
  maxIdenticalToolCalls: number;
  maxSimilarTextRepeats: number;
  historyWindow: number;
  minTextChars: number;
  minTextLines: number;
  detectSingleLine: boolean;
  fingerprintChars: number;
  maxChunks: number;
  chatHookEnabled: boolean;
}

export interface PolicyCore {
  budgets: BudgetPolicy;
  concurrency: ConcurrencyPolicy;
  loop: LoopPolicy;
  dependencies: DependenciesPolicy;
  handoff: HandoffPolicy;
  output: OutputPolicy;
  inspection: InspectionPolicy;
  evidence: EvidencePolicy;
  checkpoints: CheckpointPolicy;
  attention: AttentionPolicy;
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends Array<infer U> ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

export type PolicyOverride = DeepPartial<PolicyCore>;

export interface Policy extends PolicyCore {
  version: 1;
  agents: Record<string, PolicyOverride>;
  tasks: Record<string, PolicyOverride>;
}

export const DEFAULT_POLICY: Policy = {
  version: 1,
  budgets: {
    parentCycle: {
      limit: 30,
      resetOnChildReturn: true,
      countFailures: true,
      resetOnIdle: true,
      exemptTools: ["subagent", "task", "memory", "mcp__*"],
    },
    subagent: {
      limitPerTask: 0,
      countFailures: true,
      exemptTools: ["subagent", "task", "memory", "mcp__*"],
    },
    taskTotal: { limit: 300 },
    delegation: {
      maxDepth: 2,
      maxChildrenPerParent: 0,
      tools: ["subagent", "task"],
      blockSelfRecursion: true,
    },
  },
  concurrency: {
    enabled: true,
    maxConcurrentSubagents: 1,
    subagentTools: ["subagent", "task"],
    releaseOnIdle: true,
    releaseOnError: true,
  },
  loop: {
    enabled: true,
    maxIdenticalToolCalls: 5,
    maxSimilarTextRepeats: 3,
    historyWindow: 10,
    minTextChars: 120,
    minTextLines: 0,
    detectSingleLine: true,
    fingerprintChars: 300,
    maxChunks: 5,
    chatHookEnabled: false,
  },
  dependencies: {
    enabled: true,
    requiredPlugins: [],
    optionalPlugins: ["opencode-dcp", "serial-subagents", "opencode-mem", "superpowers"],
    optionalMcp: ["graphify", "context7", "sequential-thinking"],
  },
  handoff: {
    mode: "warn",
    maxInputTokens: 1200,
    maxOutputTokens: 900,
    outputMode: "auto",
    requiredFields: [
      "objective",
      "workPerformed",
      "filesChanged",
      "findings",
      "evidenceRefs",
      "tests",
      "risks",
      "nextAction",
    ],
  },
  output: {
    maxToolTokens: 20000,
    preserveFileParts: true,
    artifactDir: ".opencode/governor/artifacts",
    artifactPruning: {
      enabled: true,
      maxAgeDays: 7,
      maxFilesPerSession: 50,
      maxFilesTotal: 500,
      runOnIdle: true,
      dryRun: false,
    },
  },
  inspection: {
    scriptsDir: "tools/opencode-governor/scripts",
    tmpDir: ".opencode/governor/tmp",
    defaultTimeoutMs: 60000,
    allowDestructive: false,
    maxOutputTokens: 500,
  },
  evidence: {
    enforce: true,
    maxContinuations: 3,
    android: {
      enabled: true,
      requireBuild: true,
      requireTests: true,
      requireAidlOnAidlChange: true,
      requireJniOnNativeChange: true,
      requireAdb: false,
      requireManualLogs: false,
    },
    requireGraphifyForArchitecture: false,
    requireContext7ForLibraryWork: false,
    requireMemoryForDebugging: false,
  },
  checkpoints: {
    maxTokens: 600,
    instructionKey: "governor.checkpoint",
    everyToolCalls: 10,
  },
  attention: {
    // 0 = auto-detect the model context window from config/env; never guess.
    activeContextTokens: 0,
    compactMode: "auto",
    compactAt: 0.85,
    handoverEnabled: true,
    handoverAt: 0.7,
    minCallsBetweenCompactions: 8,
    retries: 1,
    nudgeAt: 0.6,
    nudgeCooldownCalls: 5,
  },
  agents: {},
  tasks: {},
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Numeric policy limits use 0 or -1 to mean DISABLED (unlimited / feature off).
 * Only finite values greater than 0 are active limits.
 */
export function isLimitEnabled(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined) return structuredClone(base);
  if (Array.isArray(base)) return structuredClone(override) as T;
  if (isPlainObject(base) && isPlainObject(override)) {
    const output: Record<string, unknown> = structuredClone(base);
    for (const [key, value] of Object.entries(override)) {
      if (value === undefined) continue;
      output[key] = key in output ? deepMerge(output[key], value) : structuredClone(value);
    }
    return output as T;
  }
  return structuredClone(override) as T;
}

const CORE_KEYS: ReadonlyArray<keyof PolicyCore> = [
  "budgets",
  "handoff",
  "output",
  "inspection",
  "evidence",
  "checkpoints",
  "attention",
];

export function validatePolicy(policy: unknown): asserts policy is Policy {
  const issues: string[] = [];
  if (!isPlainObject(policy)) throw new PolicyError(["policy must be a JSON object"]);
  if (policy.version !== 1) issues.push(`version must be 1, received ${JSON.stringify(policy.version)}`);
  for (const key of CORE_KEYS) {
    if (!isPlainObject(policy[key])) issues.push(`${key} must be an object`);
  }
  if (!isPlainObject(policy.agents)) issues.push("agents must be an object");
  if (!isPlainObject(policy.tasks)) issues.push("tasks must be an object");
  if (issues.length > 0) throw new PolicyError(issues);

  const merged = deepMerge({ ...DEFAULT_POLICY, agents: {}, tasks: {} }, policy);
  checkShape(DEFAULT_POLICY, merged, "", issues);

  const enums: Array<[unknown, readonly string[], string]> = [
    [merged.handoff.mode, ["off", "warn", "enforce"], "handoff.mode"],
    [merged.handoff.outputMode, ["auto", "governor", "external"], "handoff.outputMode"],
    [merged.attention.compactMode, ["auto", "external", "request"], "attention.compactMode"],
  ];
  for (const [value, allowed, at] of enums) {
    if (!allowed.includes(String(value))) issues.push(`${at} must be one of ${allowed.join(", ")}`);
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(merged.checkpoints.instructionKey)) {
    issues.push("checkpoints.instructionKey must match ^[a-z0-9][a-z0-9._-]*$");
  }
  // 0/-1 are disabled sentinels for every numeric limit/threshold; -1 is the floor.
  // Ratios additionally cap at 1 (100% of the context window).
  const checkLimit = (value: number, label: string): void => {
    if (!Number.isFinite(value) || value < -1) issues.push(`${label} must be >= -1 (0/-1 disables)`);
  };
  const checkRatio = (value: number, label: string): void => {
    if (!Number.isFinite(value) || value < -1 || value > 1) issues.push(`${label} must be <= 1 and >= -1 (0/-1 disables)`);
  };
  checkLimit(merged.budgets.parentCycle.limit, "budgets.parentCycle.limit");
  checkLimit(merged.budgets.subagent.limitPerTask, "budgets.subagent.limitPerTask");
  checkLimit(merged.budgets.taskTotal.limit, "budgets.taskTotal.limit");
  checkLimit(merged.budgets.delegation.maxDepth, "budgets.delegation.maxDepth");
  checkLimit(merged.budgets.delegation.maxChildrenPerParent, "budgets.delegation.maxChildrenPerParent");
  checkLimit(merged.concurrency.maxConcurrentSubagents, "concurrency.maxConcurrentSubagents");
  checkLimit(merged.loop.maxIdenticalToolCalls, "loop.maxIdenticalToolCalls");
  checkLimit(merged.loop.maxSimilarTextRepeats, "loop.maxSimilarTextRepeats");
  checkRatio(merged.attention.compactAt, "attention.compactAt");
  checkRatio(merged.attention.handoverAt, "attention.handoverAt");
  checkRatio(merged.attention.nudgeAt, "attention.nudgeAt");
  if (merged.attention.activeContextTokens < 0) {
    issues.push("attention.activeContextTokens must be >= 0 (0 = auto-detect)");
  }
  const pruning = merged.output.artifactPruning;
  if (typeof pruning.enabled !== "boolean") issues.push("output.artifactPruning.enabled must be a boolean");
  if (typeof pruning.runOnIdle !== "boolean") issues.push("output.artifactPruning.runOnIdle must be a boolean");
  if (typeof pruning.dryRun !== "boolean") issues.push("output.artifactPruning.dryRun must be a boolean");
  if (!Number.isInteger(pruning.maxAgeDays) || pruning.maxAgeDays < 1) {
    issues.push("output.artifactPruning.maxAgeDays must be an integer >= 1");
  }
  if (!Number.isInteger(pruning.maxFilesPerSession) || pruning.maxFilesPerSession < 1) {
    issues.push("output.artifactPruning.maxFilesPerSession must be an integer >= 1");
  }
  if (!Number.isInteger(pruning.maxFilesTotal) || pruning.maxFilesTotal < 1) {
    issues.push("output.artifactPruning.maxFilesTotal must be an integer >= 1");
  }

  for (const [name, override] of Object.entries(merged.agents)) {
    if (!isPlainObject(override)) issues.push(`agents.${name} must be an object`);
  }
  for (const [name, override] of Object.entries(merged.tasks)) {
    if (!isPlainObject(override)) issues.push(`tasks.${name} must be an object`);
  }
  if (issues.length > 0) throw new PolicyError(issues);
}

function checkShape(template: unknown, value: unknown, at: string, issues: string[]): void {
  const label = at || "policy";
  if (Array.isArray(template)) {
    if (!Array.isArray(value)) {
      issues.push(`${label} must be an array`);
      return;
    }
    if (template.every((item) => typeof item === "string")) {
      for (let index = 0; index < value.length; index++) {
        if (typeof value[index] !== "string") issues.push(`${label}[${index}] must be a string`);
      }
    }
    return;
  }
  if (isPlainObject(template)) {
    if (!isPlainObject(value)) {
      issues.push(`${label} must be an object`);
      return;
    }
    for (const [key, child] of Object.entries(template)) {
      checkShape(child, value[key], at ? `${at}.${key}` : key, issues);
    }
    return;
  }
  if (typeof template === "number") {
    if (typeof value !== "number" || !Number.isFinite(value) || value < -1) {
      issues.push(`${label} must be a finite number >= -1 (0/-1 disables)`);
    }
    return;
  }
  if (typeof template === "boolean") {
    if (typeof value !== "boolean") issues.push(`${label} must be a boolean`);
    return;
  }
  if (typeof template === "string") {
    if (typeof value !== "string") issues.push(`${label} must be a string`);
  }
}

export interface LoadPolicyOptions {
  path?: string;
  overrides?: unknown;
}

export async function loadPolicy(options: LoadPolicyOptions = {}): Promise<Policy> {
  let fileValue: unknown;
  if (options.path) {
    try {
      const text = await readFile(options.path, "utf8");
      try {
        fileValue = JSON.parse(text);
      } catch (error) {
        throw new PolicyError([`${options.path} is not valid JSON: ${(error as Error).message}`]);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const merged = deepMerge(DEFAULT_POLICY, fileValue ?? {});
  const withOverrides = deepMerge(merged, options.overrides ?? {});
  validatePolicy(withOverrides);
  return withOverrides;
}

export function resolvePolicy(policy: Policy, agent: string, task?: string): Policy {
  let core: PolicyCore = {
    budgets: policy.budgets,
    concurrency: policy.concurrency,
    loop: policy.loop,
    handoff: policy.handoff,
    output: policy.output,
    inspection: policy.inspection,
    evidence: policy.evidence,
    checkpoints: policy.checkpoints,
    attention: policy.attention,
  };
  if (task && policy.tasks[task]) core = deepMerge(core, policy.tasks[task]);
  if (policy.agents[agent]) core = deepMerge(core, policy.agents[agent]);
  const resolved: Policy = { version: 1, ...core, agents: policy.agents, tasks: policy.tasks };
  validatePolicy(resolved);
  return resolved;
}
