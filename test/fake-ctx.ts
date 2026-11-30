import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { deepMerge, DEFAULT_POLICY, type Policy } from "../src/policy.ts";
import type { GovernorContext, GovernorToolEvent } from "../src/plugin.ts";

export interface FakeNode {
  readonly sessionID: string;
  readonly parentID?: string;
  readonly agent: string;
  readonly metadata?: Record<string, unknown>;
}

export class FakeStorage {
  readonly values = new Map<string, unknown>();
  async get(key: string): Promise<unknown> {
    return this.values.get(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }
  async remove(key: string): Promise<void> {
    this.values.delete(key);
  }
}

export interface FakeContext extends GovernorContext {
  readonly storage: FakeStorage;
  readonly hooks: Map<string, Array<(input: never) => Promise<void> | void>>;
  readonly instructions: Array<{ sessionID: string; key: string; value: unknown }>;
  readonly prompts: Array<{ sessionID: string; text: string; delivery?: string }>;
  readonly compacts: string[];
  readonly disposals: string[];
  emit(name: string, input: unknown): Promise<void>;
  emitTool(name: "execute.before" | "execute.after", input: GovernorToolEvent): Promise<void>;
}

export async function writePolicy(directory: string, overrides: unknown): Promise<void> {
  const dir = path.join(directory, "tools", "opencode-governor");
  await mkdir(dir, { recursive: true });
  const value: Policy = deepMerge(DEFAULT_POLICY, overrides ?? {});
  await writeFile(path.join(dir, "governor.policy.json"), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function fakeContext(options: {
  readonly directory: string;
  readonly nodes?: readonly FakeNode[];
  readonly plugins?: readonly string[];
}): Promise<FakeContext> {
  const storage = new FakeStorage();
  const hooks = new Map<string, Array<(input: never) => Promise<void> | void>>();
  const instructions: Array<{ sessionID: string; key: string; value: unknown }> = [];
  const prompts: Array<{ sessionID: string; text: string; delivery?: string }> = [];
  const compacts: string[] = [];
  const disposals: string[] = [];
  const nodeMap = new Map(options.nodes?.map((node) => [node.sessionID, node]));

  const context: FakeContext = {
    location: { directory: options.directory },
    storage,
    hooks,
    instructions,
    prompts,
    compacts,
    disposals,
    client: {
      session: {
        interrupt: async () => undefined,
      },
    },
    tool: {
      hook: async (name, callback) => {
        const list = hooks.get(name) ?? [];
        list.push(callback as (input: never) => Promise<void> | void);
        hooks.set(name, list);
        return { dispose: async () => { disposals.push(name); } };
      },
    },
    session: {
      get: async ({ sessionID }) => {
        const node = nodeMap.get(sessionID);
        if (!node) throw new Error(`unknown session ${sessionID}`);
        return {
          id: node.sessionID,
          ...(node.parentID ? { parentID: node.parentID } : {}),
          agent: node.agent,
          ...(node.metadata ? { metadata: node.metadata } : {}),
        };
      },
      hook: async (name, callback) => {
        const list = hooks.get(name) ?? [];
        list.push(callback);
        hooks.set(name, list);
        return { dispose: async () => { disposals.push(name); } };
      },
      prompt: async (input) => { prompts.push(input); return undefined; },
      compact: async (input) => { compacts.push(input.sessionID); return undefined; },
      instructions: {
        entry: {
          put: async (input) => {
            const existing = instructions.findIndex(
              (entry) => entry.sessionID === input.sessionID && entry.key === input.key,
            );
            if (existing >= 0) instructions.splice(existing, 1);
            instructions.push({ sessionID: input.sessionID, key: input.key, value: input.value });
            return undefined;
          },
          remove: async (input) => {
            const existing = instructions.findIndex(
              (entry) => entry.sessionID === input.sessionID && entry.key === input.key,
            );
            if (existing >= 0) instructions.splice(existing, 1);
            return undefined;
          },
        },
      },
    },
    plugin: {
      list: async () => ({ data: (options.plugins ?? []).map((id) => ({ id })) }),
    },
    async emit(name, input) {
      for (const callback of hooks.get(name) ?? []) await callback(input as never);
    },
    async emitTool(name, input) {
      for (const callback of hooks.get(name) ?? []) await callback(input as never);
    },
  };
  return context;
}

export function toolEvent(
  overrides: Partial<GovernorToolEvent> & Pick<GovernorToolEvent, "tool" | "sessionID" | "id">,
): GovernorToolEvent {
  return {
    agent: "build",
    input: {},
    ...overrides,
  };
}
