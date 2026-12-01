import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AttentionPolicy, CONTEXT_NUDGE_KEY, evaluateNudge } from "./attention.ts";
import { ExecutionGovernor, isToolExempt, type BudgetEvent, type BudgetAfterEvent } from "./budget.ts";
import { DependencyChecker, namesFrom } from "./dependencies.ts";
import { parseGovernorError } from "./errors.ts";
import { assertFileWrite, assertToolInput, checkText } from "./hygiene.ts";
import { CheckpointManager, type Checkpoint, type InstructionSink } from "./checkpoint.ts";
import {
  EvidenceRecorder,
  EvidenceValidator,
} from "./evidence.ts";
import { HandoffGovernor } from "./handoff.ts";
import { InspectionRunner } from "./inspection.ts";
import { ConcurrencyGuard } from "./concurrency.ts";
import { LoopDetector } from "./loop.ts";
import { ToolOutputGovernor, type ToolResultLike } from "./output.ts";
import { loadPolicy, resolvePolicy, type Policy } from "./policy.ts";
import {
  DurableStateStore,
  newTaskState,
  stateKeys,
  type JsonStorage,
  type SessionNode,
  type SessionState,
  type TaskState,
} from "./state.ts";
import { estimateTokenizer } from "./tokens.ts";
import { ArtifactStore, safeArtifactSegment } from "./artifacts.ts";

export interface Registration {
  dispose(): Promise<void> | void;
}

export interface GovernorModelRef {
  readonly providerID: string;
  readonly modelID: string;
}

export interface GovernorSessionInfo {
  readonly id?: string;
  readonly parentID?: string | null;
  readonly agent?: string;
  readonly metadata?: Record<string, unknown>;
  readonly model?: GovernorModelRef;
}

export interface GovernorToolEvent {
  readonly tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly id: string;
  readonly input: unknown;
  readonly codemode?: boolean;
  readonly status?: "completed" | "error";
  readonly result?: ToolResultLike;
  readonly error?: unknown;
}

export interface GovernorSessionContext {
  readonly sessionID: string;
  readonly agent?: string;
  readonly system?: unknown;
  readonly messages?: unknown;
  readonly tools?: unknown;
  result?: { summary?: string; metadata?: Record<string, unknown> };
}

export interface GovernorIdle {
  readonly sessionID: string;
  readonly background: ReadonlyArray<{
    readonly kind: string;
    readonly sessionID?: string;
    readonly childSessionID?: string;
  }>;
}

export interface GovernorContext {
  readonly location?: { readonly directory?: string };
  readonly storage: JsonStorage;
  readonly client?: {
    readonly mcp?: { readonly list?: () => Promise<unknown> };
    readonly session?: {
      readonly get?: (input: { readonly sessionID: string }) => Promise<GovernorSessionInfo>;
      readonly interrupt?: (input: { readonly sessionID: string }) => Promise<unknown>;
    };
    readonly model?: {
      readonly list?: (input?: { readonly location?: { readonly directory: string } }) => Promise<unknown>;
    };
  };
  readonly tool: {
    readonly hook: (
      name: "execute.before" | "execute.after",
      callback: (input: GovernorToolEvent) => Promise<void> | void,
    ) => Promise<Registration>;
  };
  readonly session: {
    readonly get: (input: { readonly sessionID: string }) => Promise<GovernorSessionInfo>;
    readonly hook: (
      name: "context" | "compaction" | "experimental.idle",
      callback: (input: never) => Promise<void> | void,
    ) => Promise<Registration>;
    readonly prompt?: (input: {
      readonly sessionID: string;
      readonly text: string;
      readonly delivery?: string;
    }) => Promise<unknown>;
    readonly compact?: (input: { readonly sessionID: string }) => Promise<unknown>;
    readonly instructions?: {
      readonly entry: {
        readonly put: (input: { sessionID: string; key: string; value: unknown }) => Promise<unknown>;
        readonly list?: (input: { sessionID: string }) => Promise<unknown>;
        readonly remove?: (input: { sessionID: string; key: string }) => Promise<unknown>;
      };
    };
  };
  readonly plugin?: {
    readonly list: () => Promise<unknown>;
  };
}

export interface GovernorRuntime {
  readonly policy: Policy;
  readonly state: DurableStateStore;
  readonly resolveNode: (sessionID: string) => Promise<SessionNode>;
  readonly cleanup: () => Promise<void>;
}

const DELEGATION_HINT = (policy: Policy) => policy.budgets.delegation.tools;

function objectiveOf(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of ["prompt", "description", "objective", "task"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

/**
 * Collects assistant text/thinking from the messages supplied to the existing
 * `context` hook. The shape varies by message kind, so walk the value rather
 * than assuming a fixed schema. A malformed/cyclic value is ignored by the
 * caller's fail-open guard.
 */
interface TextObservation {
  readonly text: string;
  readonly id?: string;
}

function messageTexts(value: unknown): TextObservation[] {
  const collected: TextObservation[] = [];
  const idOf = (candidate: unknown): string | undefined =>
    typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
  const visit = (node: unknown, depth: number, role?: string, id?: string): void => {
    if (depth > 12 || collected.length >= 64) return;
    if (typeof node === "string") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1, role, id);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const info = record.info as Record<string, unknown> | undefined;
    const message = record.message as Record<string, unknown> | undefined;
    const nextRole =
      typeof record.role === "string"
        ? record.role
        : typeof info?.role === "string"
          ? info.role
          : role;
    // Real context payloads often nest the id under info/message and may omit
    // it entirely. Derive a stable id for every collected text so LoopDetector
    // can dedupe the same historical message across repeated context re-walks.
    const nextId = idOf(record.id) ?? idOf(info?.id) ?? idOf(message?.id) ?? id;
    if (nextRole === "assistant" && typeof record.text === "string" && record.text.trim().length > 0) {
      const text = record.text;
      // Governor-owned text is injected by this plugin, not produced by the
      // agent; never let it feed loop detection (defensive, alongside dedupe).
      const governorOwned =
        text.includes("<context key=") ||
        text.includes("# Governor checkpoint") ||
        text.trimStart().startsWith("GOV_");
      if (!governorOwned) {
        collected.push({ text, id: nextId ?? `fp:${text.slice(0, 300)}` });
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (key === "text" || key === "role") continue;
      visit(child, depth + 1, nextRole, nextId);
    }
  };
  visit(value, 0);
  return collected;
}

function pluginNames(value: unknown): string[] {
  const rows = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && Array.isArray((value as { data?: unknown }).data)
      ? ((value as { data: unknown[] }).data)
      : [];
  return rows
    .map((row) => {
      if (typeof row === "string") return row;
      if (typeof row !== "object" || row === null) return "";
      const record = row as Record<string, unknown>;
      return String(record.id ?? record.name ?? "");
    })
    .filter(Boolean);
}

export function resolvePolicyPath(ctx: GovernorContext): string {
  // The single shipped policy lives at the bundle root. GOVERNOR_POLICY is an
  // optional explicit override; runtime copies are never authoritative.
  if (process.env.GOVERNOR_POLICY) return process.env.GOVERNOR_POLICY;
  const canonical = ctx.location?.directory
    ? path.join(ctx.location.directory, "tools", "opencode-governor", "governor.policy.json")
    : "";
  if (canonical && existsSync(canonical)) return canonical;
  return fileURLToPath(new URL("../governor.policy.json", import.meta.url));
}

function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let index = 0; index < text.length; index++) {
    const ch = text[index]!;
    const next = text[index + 1];
    if (inLine) {
      if (ch === "\n") { inLine = false; out += ch; }
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") { inBlock = false; index++; }
      continue;
    }
    if (inString) {
      out += ch;
      if (ch === "\\" && next !== undefined) { out += next; index++; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "/" && next === "/") { inLine = true; index++; continue; }
    if (ch === "/" && next === "*") { inBlock = true; index++; continue; }
    out += ch;
  }
  return out;
}

function configHome(): string {
  return process.env.GOVERNOR_CONFIG_HOME ?? process.env.USERPROFILE ?? process.env.HOME ?? "";
}

async function detectContextLimit(rootDir: string): Promise<number> {
  const env = Number(process.env.GOVERNOR_CONTEXT_TOKENS ?? "");
  if (Number.isFinite(env) && env > 0) return env;
  const home = configHome();
  const files = [
    path.join(home, ".config", "opencode", "opencode.jsonc"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(rootDir, "opencode.jsonc"),
    path.join(rootDir, "opencode.json"),
    path.join(rootDir, ".opencode", "opencode.jsonc"),
    path.join(rootDir, ".opencode", "opencode.json"),
  ];
  const keys = new Set(["context", "contextlimit", "contexttokens", "activecontexttokens"]);
  let found = 0;
  const walk = (value: unknown): void => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (keys.has(key.toLowerCase()) && typeof child === "number" && Number.isFinite(child) && child > 0) {
        found = Math.max(found, child);
      }
      walk(child);
    }
  };
  for (const file of files) {
    try {
      walk(JSON.parse(stripJsonComments(await readFile(file, "utf8"))));
    } catch {
      // Missing or malformed config is not fatal.
    }
  }
  return found;
}

export interface ContextLimitResolution {
  readonly ctx: GovernorContext;
  readonly sessionID: string;
  readonly policyTokens: number;
  readonly detected: number;
}

const contextLimitCache = new Map<string, number>();

function positiveLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function modelRefOf(session: GovernorSessionInfo | undefined): GovernorModelRef | undefined {
  const model = session?.model;
  if (!model || typeof model !== "object") return undefined;
  if (typeof model.providerID !== "string" || typeof model.modelID !== "string") return undefined;
  return { providerID: model.providerID, modelID: model.modelID };
}

function listedModels(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const data = (value as Record<string, unknown>).data;
    if (Array.isArray(data)) return data;
  }
  return [];
}

async function resolveModelContext(ctx: GovernorContext, ref: GovernorModelRef): Promise<number> {
  const key = JSON.stringify([ref.providerID, ref.modelID]);
  const cached = contextLimitCache.get(key);
  if (cached !== undefined) return cached;
  if (!ctx.client?.model?.list) return 0;
  const directory = path.resolve(ctx.location?.directory ?? process.cwd());
  const listed = await ctx.client.model.list({ location: { directory } });
  let found = 0;
  for (const entry of listedModels(listed)) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.providerID !== ref.providerID || record.modelID !== ref.modelID) continue;
    const limit = record.limit;
    if (limit && typeof limit === "object") {
      found = positiveLimit((limit as Record<string, unknown>).context);
      if (found > 0) break;
    }
  }
  if (found > 0) contextLimitCache.set(key, found);
  return found;
}

/**
 * Resolves the active context window for a session. Precedence: session
 * metadata `governorContextTokens`, GOVERNOR_CONTEXT_TOKENS, the active model's
 * `limit.context` (cached per model ref), an explicit policy value, then
 * UNKNOWN (0). Config-file detection is debug-only and never used here: a
 * local provider value is not the active session model's window. Every client
 * fault fails open to the next source; this function never throws.
 */
export async function resolveContextLimit(input: ContextLimitResolution): Promise<number> {
  let session: GovernorSessionInfo | undefined;
  try {
    const get = input.ctx.client?.session?.get;
    if (get) session = await get({ sessionID: input.sessionID });
  } catch {
    // Fail open: skip session-derived sources.
  }
  const override = positiveLimit(session?.metadata?.governorContextTokens);
  if (override > 0) return override;
  const env = positiveLimit(Number(process.env.GOVERNOR_CONTEXT_TOKENS ?? ""));
  if (env > 0) return env;
  try {
    const ref = modelRefOf(session);
    if (ref) {
      const dynamic = await resolveModelContext(input.ctx, ref);
      if (dynamic > 0) return dynamic;
    }
  } catch {
    // Fail open: fall through to the explicit policy value.
  }
  return positiveLimit(input.policyTokens);
}

async function listMcpServersFromConfig(rootDir: string): Promise<string[]> {
  const home = configHome();
  const files = [
    path.join(home, ".config", "opencode", "opencode.jsonc"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(rootDir, "opencode.jsonc"),
    path.join(rootDir, "opencode.json"),
    path.join(rootDir, ".opencode", "opencode.jsonc"),
    path.join(rootDir, ".opencode", "opencode.json"),
  ];
  const servers = new Set<string>();
  for (const file of files) {
    try {
      const text = await readFile(file, "utf8");
      const json = JSON.parse(stripJsonComments(text));
      const value = json?.mcp?.servers ?? json?.mcp;
      if (value && typeof value === "object") {
        for (const name of Object.keys(value)) servers.add(name);
      }
    } catch {
      // A missing or malformed config is not fatal to dependency detection.
    }
  }
  return [...servers];
}

async function listPluginsFromConfig(rootDir: string): Promise<string[]> {
  const home = configHome();
  const files = [
    path.join(home, ".config", "opencode", "opencode.jsonc"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(rootDir, "opencode.jsonc"),
    path.join(rootDir, "opencode.json"),
    path.join(rootDir, ".opencode", "opencode.jsonc"),
    path.join(rootDir, ".opencode", "opencode.json"),
  ];
  const plugins = new Set<string>();
  for (const file of files) {
    try {
      const json = JSON.parse(stripJsonComments(await readFile(file, "utf8")));
      for (const name of namesFrom(json?.plugins ?? json?.plugin)) plugins.add(name);
    } catch {
      // A missing or malformed config is not fatal to dependency detection.
    }
  }
  return [...plugins];
}

export async function setup(ctx: GovernorContext): Promise<() => Promise<void>> {
  const rootDir = path.resolve(ctx.location?.directory ?? process.cwd());
  const policy = await loadPolicy({ path: await resolvePolicyPath(ctx) });
  const detectedContextLimit = await detectContextLimit(rootDir);
  const state = new DurableStateStore(ctx.storage);
  const now = () => Date.now();

  const dependencies = new DependencyChecker({
    listPlugins: async () => {
      const fromConfig = await listPluginsFromConfig(rootDir);
      if (!ctx.plugin?.list) return fromConfig;
      try {
        const listed = await ctx.plugin.list();
        return [...fromConfig, ...(Array.isArray(listed) ? listed : [listed])];
      } catch {
        return fromConfig;
      }
    },
    listMcpServers: async () => {
      const fromConfig = await listMcpServersFromConfig(rootDir);
      if (!ctx.client?.mcp?.list) return fromConfig;
      try {
        const listed = await ctx.client.mcp.list();
        return [...fromConfig, ...(Array.isArray(listed) ? listed : [])];
      } catch {
        return fromConfig;
      }
    },
    requiredPlugins: policy.dependencies.requiredPlugins,
    optionalPlugins: policy.dependencies.optionalPlugins,
    optionalMcp: policy.dependencies.optionalMcp,
  });
  const dependencySnapshot = policy.dependencies.enabled
    ? await dependencies.refresh()
    : dependencies.snapshot;
  const dcpActive = dependencySnapshot.plugins.some((name) => /dcp/i.test(name));
  const dependencyFile = path.join(rootDir, ".opencode", "governor", "dependencies.json");
  try {
    await mkdir(path.dirname(dependencyFile), { recursive: true });
    await writeFile(dependencyFile, `${JSON.stringify(dependencySnapshot, null, 2)}\n`, "utf8");
  } catch {
    // Diagnostics are best-effort and must never block startup.
  }

  const nodeCache = new Map<string, SessionNode>();
  const profileCache = new Map<string, string | undefined>();
  const policyCache = new Map<string, Policy>();
  const taskProfileOf = (node: SessionNode): string | undefined => {
    const key = `${node.sessionID}\0${node.rootID}`;
    if (!profileCache.has(key)) {
      const env = process.env.GOVERNOR_TASK;
      const metadata = (node as SessionNode & { metadata?: Record<string, unknown> }).metadata;
      const fromMeta = metadata?.governorTask;
      profileCache.set(key, typeof fromMeta === "string" && fromMeta ? fromMeta : env || undefined);
    }
    return profileCache.get(key);
  };
  const policyFor = (node: SessionNode): Policy => {
    const task = taskProfileOf(node);
    const key = `${node.agent}\0${task ?? ""}`;
    let resolved = policyCache.get(key);
    if (!resolved) {
      resolved = resolvePolicy(policy, node.agent, task);
      policyCache.set(key, resolved);
    }
    return resolved;
  };

  const resolveNode = async (sessionID: string): Promise<SessionNode> => {
    const cached = nodeCache.get(sessionID);
    if (cached) return cached;
    const chain: Array<{ id: string; parentID?: string; agent: string; metadata?: Record<string, unknown> }> = [];
    const visited = new Set<string>();
    let current = sessionID;
    while (!visited.has(current)) {
      visited.add(current);
      let info: GovernorSessionInfo | undefined;
      try {
        info = await ctx.session.get({ sessionID: current });
      } catch {
        info = undefined;
      }
      if (!info) break;
      const id = info.id ?? current;
      const parentID = info.parentID ?? undefined;
      chain.push({ id, ...(parentID ? { parentID } : {}), agent: info.agent ?? "unknown", metadata: info.metadata });
      if (!parentID || visited.has(parentID)) break;
      current = parentID;
    }
    const rootID = chain.at(-1)?.id ?? sessionID;
    const totalDepth = Math.max(0, chain.length - 1);
    for (const [index, entry] of chain.entries()) {
      nodeCache.set(entry.id, {
        sessionID: entry.id,
        ...(entry.parentID ? { parentID: entry.parentID } : {}),
        agent: entry.agent,
        depth: totalDepth - index,
        rootID,
        ...(entry.metadata ? { metadata: entry.metadata } : {}),
      } as SessionNode);
    }
    return (
      nodeCache.get(sessionID) ?? {
        sessionID,
        agent: "unknown",
        depth: 0,
        rootID: sessionID,
      }
    );
  };

  const artifactStore = new ArtifactStore(path.resolve(rootDir, policy.output.artifactDir));
  const titleFrom = (objective: string | undefined): string => {
    if (typeof objective !== "string" || objective.trim() === "") return "untitled";
    return (
      safeArtifactSegment(objective.trim().split(/\s+/).slice(0, 6).join("-")).slice(0, 60) || "untitled"
    );
  };
  const sessionScope = async (sessionID: string): Promise<readonly string[]> => {
    try {
      const node = await resolveNode(sessionID);
      const task = await state.load<TaskState>(stateKeys.task(node.rootID));
      return [safeArtifactSegment(sessionID), titleFrom(task?.objective)];
    } catch {
      return [safeArtifactSegment(sessionID), "untitled"];
    }
  };
  const checkpointDir = path.join(rootDir, ".opencode", "governor", "checkpoints");
  const instructions: InstructionSink | undefined = ctx.session.instructions
    ? { put: async (input) => { await ctx.session.instructions!.entry.put(input); } }
    : undefined;
  const tokenizer = estimateTokenizer;
  const checkpointManager = new CheckpointManager({
    state,
    policy: policy.checkpoints,
    instructions,
    tokenizer,
    now,
  });

  const handoffs = new Map<Policy, HandoffGovernor>();
  const handoffFor = (resolved: Policy): HandoffGovernor => {
    let governor = handoffs.get(resolved);
    if (!governor) {
      governor = new HandoffGovernor({ policy: resolved.handoff, tokenizer });
      handoffs.set(resolved, governor);
    }
    return governor;
  };
  const outputs = new Map<Policy, ToolOutputGovernor>();
  const outputFor = (resolved: Policy): ToolOutputGovernor => {
    let governor = outputs.get(resolved);
    if (!governor) {
      governor = new ToolOutputGovernor({
        maxToolTokens: resolved.output.maxToolTokens,
        artifactStore,
        preserveFileParts: resolved.output.preserveFileParts,
        tokenizer,
        sessionScope,
      });
      outputs.set(resolved, governor);
    }
    return governor;
  };
  const attentions = new Map<Policy, AttentionPolicy>();
  const attentionFor = (resolved: Policy): AttentionPolicy => {
    let governor = attentions.get(resolved);
    if (!governor) {
      governor = new AttentionPolicy({ policy: resolved.attention, tokenizer, dcpActive });
      attentions.set(resolved, governor);
    }
    return governor;
  };

  const execution = new ExecutionGovernor({
    policy,
    state,
    resolveSession: resolveNode,
    resolveTask: taskProfileOf,
    now,
  });
  const evidenceRecorder = new EvidenceRecorder({ state, resolveRoot: async (sessionID) => (await resolveNode(sessionID)).rootID, now });
  const evidenceValidator = new EvidenceValidator({ policy: policy.evidence, state });
  const inspection = new InspectionRunner({ rootDir, policy: policy.inspection });

  // Task 4 wiring: both guards are configured from the resolved base policy and
  // keep their own per-session state, so a single instance per plugin is enough.
  const concurrencyGuard = new ConcurrencyGuard({
    maxConcurrent: policy.concurrency.maxConcurrentSubagents,
    subagentTools: policy.concurrency.subagentTools,
    releaseOnIdle: policy.concurrency.releaseOnIdle,
    releaseOnError: policy.concurrency.releaseOnError,
  });
  const loopDetector = new LoopDetector({
    enabled: policy.loop.enabled,
    maxIdenticalToolCalls: policy.loop.maxIdenticalToolCalls,
    maxSimilarTextRepeats: policy.loop.maxSimilarTextRepeats,
    historyWindow: policy.loop.historyWindow,
    minTextChars: policy.loop.minTextChars,
    minTextLines: policy.loop.minTextLines,
    detectSingleLine: policy.loop.detectSingleLine,
    fingerprintChars: policy.loop.fingerprintChars,
    maxChunks: policy.loop.maxChunks,
  });

  const writeMirror = async (checkpoint: Checkpoint): Promise<void> => {
    try {
      await mkdir(checkpointDir, { recursive: true });
      const mirrorText = `${JSON.stringify(checkpoint, null, 2)}\n`;
      checkText(mirrorText, `checkpoint mirror ${checkpoint.taskID}`, true);
      await writeFile(path.join(checkpointDir, `${checkpoint.taskID}.json`), mirrorText, "utf8");
    } catch {
      // The durable copy lives in ctx.storage; a mirror failure is non-fatal.
    }
  };
  const saveCheckpoint = async (checkpoint: Checkpoint): Promise<void> => {
    await checkpointManager.save(checkpoint);
    await writeMirror(checkpoint);
  };
  const buildCheckpoint = async (rootID: string, sessionID?: string): Promise<Checkpoint | undefined> => {
    const task = await state.load<TaskState>(stateKeys.task(rootID));
    if (!task) return undefined;
    const session = sessionID ? await state.load<SessionState>(stateKeys.session(sessionID)) : undefined;
    return checkpointManager.build({ task, ...(session ? { session } : {}) });
  };

  const loopHandoverEmitted = new Set<string>();
  const safeLoopPrompt = async (sessionID: string, text: string): Promise<void> => {
    try {
      await ctx.client?.session?.interrupt?.({ sessionID });
    } catch {
      // Interrupt is best effort; the structured error still rejects the call.
    }
    try {
      await ctx.session.prompt?.({ sessionID, text, delivery: "steer" });
    } catch {
      try {
        await ctx.session.prompt?.({ sessionID, text, delivery: "queue" });
      } catch {
        // Prompt delivery is best effort; the structured error still rejects the call.
      }
    }
  };
  const loopHandover = async (rootID: string, sessionID: string): Promise<string> => {
    const handoverDir = path.join(rootDir, ".opencode", "governor", "handovers");
    const handoverPath = path.join(handoverDir, `${sessionID}.md`);
    try {
      const checkpoint = await buildCheckpoint(rootID, sessionID);
      if (checkpoint) await saveCheckpoint(checkpoint);
      await mkdir(handoverDir, { recursive: true });
      // checkpointManager.render uses the task's first-written objective, so a
      // later prompt cannot overwrite it during the handover.
      const summary = checkpoint
        ? checkpointManager.render(checkpoint)
        : `# Governor handover for ${rootID}`;
      const handoverText = `${summary}\n\n[governor handover] Loop escalation: continue in a NEW session from the objective above. Do not replay the transcript.\n`;
      checkText(handoverText, `loop handover ${sessionID}`, true);
      await writeFile(handoverPath, handoverText, "utf8");
    } catch {
      // The injected prompt still names the handover path if mirroring fails.
    }
    return handoverPath;
  };
  const escalateLoop = async (
    sessionID: string,
    stage: number,
    rootID?: string,
  ): Promise<void> => {
    if (stage >= 2) {
      const latch = `${sessionID}\0loop`;
      if (loopHandoverEmitted.has(latch)) return;
      loopHandoverEmitted.add(latch);
      const root = rootID ?? (await resolveNode(sessionID)).rootID;
      const handoverPath = await loopHandover(root, sessionID);
      // OpenCode v2 exposes no hook that literally ends a session, so "hand
      // back to the user" is best-effort prompt injection plus the handover
      // file; this is deliberately documented instead of claimed as a guarantee.
      await safeLoopPrompt(
        sessionID,
        `GOV_LOOP_DETECTED (stage 2): STOP. Hand back to the user now. ` +
          `A checkpoint and handover preserving the original objective were saved at ${handoverPath}. ` +
          `Open a NEW session and continue from that objective. Do not rely on built-in compaction.`,
      );
      return;
    }
    await safeLoopPrompt(
      sessionID,
      "GOV_LOOP_DETECTED (stage 1): STOP looping. Restate the original objective and take a different action. " +
        "If you cannot make progress, ask the user for guidance.",
    );
  };
  const loopStageOf = (error: unknown): number => {
    const payload = parseGovernorError((error as Error)?.message ?? "");
    const stage = Number(payload?.stage);
    return Number.isFinite(stage) && stage >= 1 ? stage : 1;
  };

  const registrations: Registration[] = [];
  const pendingCompaction = new Set<string>();
  const handoverEmitted = new Set<string>();
  const toolCallCounts = new Map<string, number>();
  const lastNudgeCalls = new Map<string, number>();
      const nudgeModelRefs = new Map<string, string>();

  registrations.push(
    await ctx.tool.hook("execute.before", async (input: GovernorToolEvent) => {
      // Task 7: fixed file-format hygiene runs before counters. Helpers fail
      // open on internal faults; only GOV_FILE_FORMAT rejections propagate.
      assertToolInput(input);
      if (input.tool === "write" || input.tool === "edit" || input.tool === "patch") {
        assertFileWrite(input.input);
      }
      // New guards run before budget logic. Only structured policy rejections
      // propagate; any other fault fails open so unrelated tools keep running.
      // Observe mode (missing dependency) keeps the whole governor fail-open.
      try {
        if (dependencySnapshot.mode !== "observe") {
          if (policy.concurrency.enabled && policy.concurrency.subagentTools.includes(input.tool)) {
            concurrencyGuard.before({
              tool: input.tool,
              id: String(input.id),
              callID: String(input.id),
              sessionID: input.sessionID,
            });
          }
          if (policy.loop.enabled) {
            loopDetector.observeTool(input.tool, input.input, input.sessionID);
          }
        }
      } catch (error) {
        const code = parseGovernorError((error as Error)?.message ?? "")?.code;
        if (code === "GOV_CONCURRENCY_LIMIT") throw error;
        if (code === "GOV_LOOP_DETECTED") {
          await escalateLoop(input.sessionID, loopStageOf(error));
          throw error;
        }
      }
      const event: BudgetEvent = {
        tool: input.tool,
        sessionID: input.sessionID,
        agent: input.agent ?? "unknown",
        id: String(input.id),
        input: input.input,
        ...(input.codemode === undefined ? {} : { codemode: input.codemode }),
      };
      let decision;
      try {
        decision = await execution.before(event);
      } catch {
        // Fail open: an internal governor fault must never abort another
        // plugin's tool (for example open-mem's memory call).
        return;
      }
      const resolved = decision.policy;
      if (decision.action === "reject") {
        if (dependencySnapshot.mode === "observe") return;
        const exempt = isToolExempt(event.tool, [
          ...resolved.budgets.parentCycle.exemptTools,
          ...resolved.budgets.subagent.exemptTools,
        ]);
        const budgetRejection = parseGovernorError(decision.error.message)?.code === "GOV_BUDGET_EXCEEDED";
        if (exempt && budgetRejection) return;
        throw decision.error;
      }
      const objective = objectiveOf(input.input);
      if (objective) await checkpointManager.captureObjective(decision.node.rootID, objective);

      if (DELEGATION_HINT(resolved).includes(input.tool)) {
        const handoff = handoffFor(resolved).before({
          tool: input.tool,
          sessionID: input.sessionID,
          agent: input.agent ?? "unknown",
          input: input.input,
        });
        if (handoff.action === "reject" && handoff.error) throw handoff.error;
        if (handoff.prompt && typeof input.input === "object" && input.input !== null) {
          (input.input as Record<string, unknown>).prompt = handoff.prompt;
        }
      }

      const cadence = resolved.checkpoints.everyToolCalls;
      if (cadence > 0) {
        const session = await state.load<SessionState>(stateKeys.session(input.sessionID));
        if (session && (session.callsSinceCompact ?? 0) >= cadence) {
          const checkpoint = await buildCheckpoint(decision.node.rootID, input.sessionID);
          if (checkpoint) await saveCheckpoint(checkpoint);
          await state.update<SessionState>(stateKeys.session(input.sessionID), (current) => {
            if (!current) return current as SessionState;
            current.callsSinceCompact = 0;
            current.updatedAt = now();
            return current;
          });
        }
      }
    }),
  );

  registrations.push(
    await ctx.tool.hook("execute.after", async (input: GovernorToolEvent) => {
    toolCallCounts.set(input.sessionID, (toolCallCounts.get(input.sessionID) ?? 0) + 1);
      try {
        concurrencyGuard.after({
          tool: input.tool,
          id: String(input.id),
          callID: String(input.id),
          sessionID: input.sessionID,
          ...(input.status === "error" ? { error: input.error } : {}),
        });
        // There is no separate v2 "error" session hook; the failed tool's
        // execute.after is the error path for releasing stale state.
        if (input.status === "error") {
          if (policy.concurrency.releaseOnError) concurrencyGuard.release(input.sessionID);
          if (policy.loop.enabled) loopDetector.reset(input.sessionID);
        }
      } catch {
        // Fail open: cleanup faults must not block the tool result.
      }
      const event: BudgetAfterEvent = {
        tool: input.tool,
        sessionID: input.sessionID,
        agent: input.agent ?? "unknown",
        id: String(input.id),
        input: input.input,
        status: input.status === "error" ? "error" : "completed",
        ...(input.status === "error" ? { error: input.error } : { result: input.result as ToolResultLike }),
        ...(input.codemode === undefined ? {} : { codemode: input.codemode }),
      };
      await execution.after(event);
      await evidenceRecorder.after({
        tool: input.tool,
        sessionID: input.sessionID,
        id: String(input.id),
        input: input.input,
        status: input.status === "error" ? "error" : "completed",
        ...(input.status === "error" ? { error: input.error } : { result: input.result as ToolResultLike }),
      });
      if (input.status !== "completed" || !input.result) return;

      const node = await resolveNode(input.sessionID);
      const resolved = policyFor(node);
      const result = input.result as ToolResultLike;
      await outputFor(resolved).after({ tool: input.tool, sessionID: input.sessionID, id: String(input.id), result });
      if (DELEGATION_HINT(resolved).includes(input.tool)) {
        await handoffFor(resolved).afterSubagent({
          event: { tool: input.tool, sessionID: input.sessionID, id: String(input.id), result },
          artifactStore,
          dcpActive,
          tokenizer,
          sessionScope,
        });
      }
    }),
  );

  registrations.push(
    await ctx.session.hook("context", async (raw) => {
      const input = raw as GovernorSessionContext;
      const node = await resolveNode(input.sessionID);
      if (policy.loop.enabled && dependencySnapshot.mode !== "observe") {
        try {
          for (const observed of messageTexts(input.messages)) {
            try {
              loopDetector.observeText(observed.text, input.sessionID, undefined, observed.id);
            } catch (error) {
              const code = parseGovernorError((error as Error)?.message ?? "")?.code;
              if (code === "GOV_LOOP_DETECTED") {
                // The context hook must not throw: the checkpoint/attention
                // decisions below still need to run on this turn.
                await escalateLoop(input.sessionID, loopStageOf(error), node.rootID);
              }
            }
          }
        } catch {
          // Fail open on malformed/cyclic message payloads.
        }
      }
      const resolved = policyFor(node);
      const session = await state.load<SessionState>(stateKeys.session(input.sessionID));
      const contextLimit = await resolveContextLimit({
        ctx,
        sessionID: input.sessionID,
        policyTokens: resolved.attention.activeContextTokens,
        detected: detectedContextLimit,
      });
      let refKey = "";
      try {
        const info = await ctx.client?.session?.get?.({ sessionID: input.sessionID });
        const ref = modelRefOf(info);
        if (ref) refKey = JSON.stringify([ref.providerID, ref.modelID]);
      } catch {
        // Fail open: keep the previously resolved limit if the client faults.
      }
      if (refKey !== nudgeModelRefs.get(input.sessionID)) {
        nudgeModelRefs.set(input.sessionID, refKey);
        lastNudgeCalls.delete(input.sessionID);
      }
      const decision = new AttentionPolicy({
        policy: { ...resolved.attention, activeContextTokens: contextLimit },
        tokenizer,
        dcpActive,
      }).evaluate(
        { system: input.system, messages: input.messages, tools: input.tools },
        session,
      );
      try {
        const calls = toolCallCounts.get(input.sessionID) ?? 0;
        const nudge = evaluateNudge({
          policy: resolved.attention,
          decision,
          dcpActive,
          calls: { calls, lastNudgeCalls: lastNudgeCalls.get(input.sessionID) },
        });
        if (nudge) {
          lastNudgeCalls.set(input.sessionID, calls);
          await ctx.session.instructions?.entry.put({
            sessionID: input.sessionID,
            key: CONTEXT_NUDGE_KEY,
            value: { used: nudge.used, max: nudge.max, remaining: nudge.remaining, text: nudge.text },
          });
        } else {
          // UNKNOWN limit, model switch or reload: never leave stale nudge text behind.
          const entry = ctx.session.instructions?.entry;
          if (entry?.remove) {
            await entry.remove({ sessionID: input.sessionID, key: CONTEXT_NUDGE_KEY });
          } else if (entry?.put) {
            await entry.put({
              sessionID: input.sessionID,
              key: CONTEXT_NUDGE_KEY,
              value: { used: 0, max: 0, remaining: 0, text: "" },
            });
          }
        }
      } catch {
        // Informational only: never throw or change tool execution.
      }
      if (decision.handover && !handoverEmitted.has(input.sessionID)) {
        handoverEmitted.add(input.sessionID);
        const checkpoint = await buildCheckpoint(node.rootID, input.sessionID);
        const handoverDir = path.join(rootDir, ".opencode", "governor", "handovers");
        const handoverPath = path.join(handoverDir, `${input.sessionID}.md`);
        try {
          await mkdir(handoverDir, { recursive: true });
          const summary = checkpoint
            ? checkpointManager.render(checkpoint)
            : `# Governor handover for ${node.rootID}`;
          const handoverText = `${summary}\n\n[governor handover] Continue in a NEW session from the next action above. Do not replay the transcript.\n`;
          checkText(handoverText, `resume handover ${input.sessionID}`, true);
          await writeFile(handoverPath, handoverText, "utf8");
        } catch {
          // The injected prompt still carries the handover if the mirror fails.
        }
        await ctx.session.prompt?.({
          sessionID: input.sessionID,
          text: `GOV_HANDOVER_REQUIRED: context is at ~${decision.tokens}/${decision.limit} tokens. Stop this session now. A resume handover was saved at ${handoverPath}. Open a NEW session and continue from its objective, acceptance criteria and next action. Do not rely on OpenCode built-in compaction.`,
          delivery: "queue",
        });
        return;
      }
      if (!decision.compact || !ctx.session.compact) return;
      if ((session?.compactRetries ?? 0) >= resolved.attention.retries) return;
      pendingCompaction.add(input.sessionID);
      await state.update<SessionState>(stateKeys.session(input.sessionID), (current) => {
        const next =
          current ??
          ({
            sessionID: input.sessionID,
            rootID: node.rootID,
            parentID: node.parentID,
            agent: node.agent,
            depth: node.depth,
            cycleUsed: 0,
            subagentUsed: 0,
            children: [],
            active: {},
            delegationStack: [],
            continuations: 0,
            updatedAt: now(),
          } as SessionState);
        next.compactRetries = (next.compactRetries ?? 0) + 1;
        next.lastCompactAt = now();
        next.callsSinceCompact = 0;
        next.updatedAt = now();
        return next;
      });
      try {
        await ctx.session.compact({ sessionID: input.sessionID });
      } catch {
        pendingCompaction.delete(input.sessionID);
      }
    }),
  );

  registrations.push(
    await ctx.session.hook("compaction", async (raw) => {
      const input = raw as GovernorSessionContext;
      // A native/DCP compaction invalidates any pending handover latch: the
      // pre-compaction token estimate is stale, so allow a genuine post-
      // compaction handover to be emitted later (e.g. in request mode).
      handoverEmitted.delete(input.sessionID);
      lastNudgeCalls.delete(input.sessionID);
      lastNudgeCalls.delete(input.sessionID);
      if (!pendingCompaction.delete(input.sessionID)) return;
      const node = await resolveNode(input.sessionID);
      const resolved = policyFor(node);
      if (resolved.attention.compactMode === "external" || (resolved.attention.compactMode === "auto" && dcpActive)) return;
      const checkpoint = await buildCheckpoint(node.rootID, input.sessionID);
      if (!checkpoint) return;
      input.result = {
        summary: checkpointManager.render(checkpoint),
        metadata: { governor: true, tokenizer: tokenizer.id, reason: "governor-checkpoint" },
      };
    }),
  );

  registrations.push(
    await ctx.session.hook("experimental.idle", async (raw) => {
      const input = raw as GovernorIdle;
      const idleNode = await resolveNode(input.sessionID);
      try {
        if (policy.concurrency.enabled && policy.concurrency.releaseOnIdle) {
          concurrencyGuard.releaseForChild(input.sessionID, idleNode.parentID);
        }
        if (policy.loop.enabled) loopDetector.reset(input.sessionID);
        loopHandoverEmitted.delete(`${input.sessionID}\0loop`);
      } catch {
        // Fail open: stale-slot cleanup is best effort.
      }
      const node = idleNode;
      if (node.parentID) {
        // A child with any outstanding work has not returned to its parent yet.
        if (input.background.length > 0) return;
        await execution.onChildIdle(input.sessionID);
        return;
      }
      if (input.background.length > 0) return;
      await execution.onRootIdle(input.sessionID);
      try {
        const pruning = policyFor(node).output.artifactPruning;
        if (pruning.enabled && pruning.runOnIdle) {
          await artifactStore.prune({
            enabled: true,
            maxAgeDays: pruning.maxAgeDays,
            maxFilesPerSession: pruning.maxFilesPerSession,
            maxFilesTotal: pruning.maxFilesTotal,
            dryRun: pruning.dryRun,
          });
        }
      } catch {
        // Fail open: retention pruning must never block an idle hook.
      }

      const resolved = policyFor(node);
      if (!resolved.evidence.enforce) return;
      const { task, missing } = await evidenceValidator.assertComplete(node.rootID);
      if (!task || missing.length === 0) return;
      if (task.continuations >= resolved.evidence.maxContinuations) return;

      await state.update<TaskState>(stateKeys.task(node.rootID), (current) => {
        const next = current ?? newTaskState(node.rootID, now());
        next.continuations += 1;
        next.completionBlocked = true;
        next.updatedAt = now();
        return next;
      });
      const checkpoint = await buildCheckpoint(node.rootID, input.sessionID);
      if (checkpoint) await saveCheckpoint(checkpoint);
      const message = evidenceValidator.completionMessage(task, missing);
      try {
        await ctx.session.prompt?.({ sessionID: input.sessionID, text: message, delivery: "queue" });
      } catch {
        // The instruction/checkpoint mirror still records the missing gates.
      }
    }),
  );

  return async () => {
    pendingCompaction.clear();
    handoverEmitted.clear();
    toolCallCounts.clear();
    lastNudgeCalls.clear();
    for (const registration of registrations.reverse()) {
      try {
        await registration.dispose();
      } catch {
        // Cleanup is best-effort; a failed dispose must not block shutdown.
      }
    }
  };
}

export interface GovernorPlugin {
  readonly id: "opencode-governor";
  readonly setup: (ctx: GovernorContext) => Promise<() => Promise<void>>;
  /** Exposed for tests and the CLI; not registered as a tool. */
  readonly inspection: typeof InspectionRunner;
}

const plugin: GovernorPlugin = { id: "opencode-governor", setup, inspection: InspectionRunner };

export default plugin;
