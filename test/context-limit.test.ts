import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CONTEXT_NUDGE_KEY } from "../src/attention.ts";
import { resolveContextLimit, setup, type GovernorContext } from "../src/plugin.ts";
import { fakeContext, writePolicy } from "./fake-ctx.ts";

interface HarnessOptions {
  readonly sessionModel?: { readonly providerID: string; readonly modelID: string };
  readonly models?: unknown;
  readonly listError?: boolean;
  readonly getError?: boolean;
  readonly noClient?: boolean;
  readonly policyTokens?: number;
  readonly env?: string;
  readonly detected?: number;
}

async function harness(options: HarnessOptions = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-ctxlimit-"));
  await writePolicy(directory, { attention: { activeContextTokens: options.policyTokens ?? 0 } });
  const base = await fakeContext({ directory, nodes: [{ sessionID: "ses_a", agent: "build" }] });
  let listCalls = 0;
  let getCalls = 0;
  const sessionGet = async ({ sessionID }: { sessionID: string }) => {
    getCalls++;
    if (options.getError) throw new Error("client.session.get failed");
    return { id: sessionID, ...(options.sessionModel ? { model: options.sessionModel } : {}) };
  };
  const ctx: GovernorContext = {
    ...base,
    client: options.noClient ? undefined : {
      session: { get: sessionGet },
      model: {
        list: async () => {
          listCalls++;
          if (options.listError) throw new Error("client.model.list failed");
          return options.models ?? [];
        },
      },
    },
  };
  return {
    ctx,
    directory,
    base,
    listCalls: () => listCalls,
    getCalls: () => getCalls,
  };
}

async function resolve(options: HarnessOptions) {
  const h = await harness(options);
  const previous = process.env.GOVERNOR_CONTEXT_TOKENS;
  if (options.env === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
  else process.env.GOVERNOR_CONTEXT_TOKENS = options.env;
  try {
    const value = await resolveContextLimit({
      ctx: h.ctx,
      sessionID: "ses_a",
      policyTokens: options.policyTokens ?? 0,
      detected: options.detected ?? 0,
    });
    return { ...h, value };
  } finally {
    if (previous === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previous;
  }
}

test("resolver: active session model limit.context wins and is cached per model ref", async () => {
  const models = [
    { providerID: "p1", modelID: "small", limit: { context: 131072 } },
    { providerID: "p2", modelID: "big-1m", limit: { context: 1000000 } },
  ];
  const options: HarnessOptions = {
    sessionModel: { providerID: "p2", modelID: "big-1m" },
    models,
    policyTokens: 88,
    detected: 99,
  };
  const h = await resolve(options);
  assert.equal(h.value, 1000000);
  assert.equal(h.listCalls(), 1);
  const again = await resolveContextLimit({
    ctx: h.ctx,
    sessionID: "ses_a",
    policyTokens: 0,
    detected: 0,
  });
  assert.equal(again, 1000000);
  assert.equal(h.listCalls(), 1);
});

test("resolver: list failure falls back env, policy, config, none; faults fail open", async () => {
  assert.equal((await resolve({ listError: true, env: "200000", policyTokens: 300000, detected: 131072 })).value, 200000);
  assert.equal((await resolve({ listError: true, policyTokens: 300000, detected: 131072 })).value, 300000);
  assert.equal((await resolve({ listError: true, detected: 131072 })).value, 0, "config detection must never drive attention");
  assert.equal((await resolve({ listError: true })).value, 0);
  assert.equal((await resolve({ sessionModel: { providerID: "p", modelID: "absent" }, models: [], env: "40" })).value, 40);
  assert.equal((await resolve({ getError: true, env: "41" })).value, 41);
  assert.equal((await resolve({ noClient: true, env: "42" })).value, 42);
  assert.equal((await resolve({ models: { unexpected: true }, env: "43" })).value, 43);
});

test("context hook: no nudge at 15% of a dynamic 1M limit with nudgeAt 0.6", async () => {
  const previousHome = process.env.GOVERNOR_CONFIG_HOME;
  const previousTokens = process.env.GOVERNOR_CONTEXT_TOKENS;
  const h = await harness({
    sessionModel: { providerID: "hookp", modelID: "hook-1m" },
    models: [{ providerID: "hookp", modelID: "hook-1m", limit: { context: 1000000 } }],
    policyTokens: 0,
  });
  process.env.GOVERNOR_CONFIG_HOME = h.directory;
  delete process.env.GOVERNOR_CONTEXT_TOKENS;
  try {
    const cleanup = await setup(h.ctx);
    const nudge = () => h.base.instructions.find((entry) => entry.key === CONTEXT_NUDGE_KEY);
    await h.ctx.session.hook; // keep type checker honest about optional members
    await (h.ctx as GovernorContext & {
      emit(name: string, input: unknown): Promise<void>;
    }).emit("context", { sessionID: "ses_a", messages: "x".repeat(600000) });
    assert.equal(nudge(), undefined, "15% of 1M must not nudge when nudgeAt is 0.6");
    await (h.ctx as GovernorContext & {
      emit(name: string, input: unknown): Promise<void>;
    }).emit("context", { sessionID: "ses_a", messages: "x".repeat(2400000) });
    assert.equal(nudge()?.value.max, 1000000, "dynamic 1M limit must drive the nudge");
    await cleanup();
  } finally {
    if (previousHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousHome;
    if (previousTokens === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previousTokens;
  }
});

test("context hook: model switched mid-session retargets nudge and resets its latch", async () => {
  const previousHome = process.env.GOVERNOR_CONFIG_HOME;
  const previousTokens = process.env.GOVERNOR_CONTEXT_TOKENS;
  const h = await harness({ policyTokens: 0 });
  process.env.GOVERNOR_CONFIG_HOME = h.directory;
  delete process.env.GOVERNOR_CONTEXT_TOKENS;
  const models = [
    { providerID: "swp", modelID: "big", limit: { context: 1000000 } },
    { providerID: "swp", modelID: "small", limit: { context: 100000 } },
  ];
  const big = { providerID: "swp", modelID: "big" };
  const small = { providerID: "swp", modelID: "small" };
  let current: { providerID: string; modelID: string } = big;
  const dynamicCtx: GovernorContext = {
    ...h.ctx,
    client: {
      session: { get: async ({ sessionID }) => ({ id: sessionID, model: current }) },
      model: { list: async () => models },
    },
  };
  // 65k tokens: 6.5% of 1M (no nudge), 65% of 100k (above nudgeAt 0.6 but
  // below handoverAt 0.7 and compactAt 0.85, so existing suppression is intact).
  const emit = (ctx: GovernorContext) => (ctx as GovernorContext & {
    emit(name: string, input: unknown): Promise<void>;
  }).emit("context", { sessionID: "ses_a", messages: "x".repeat(260000) });
  const nudgeMax = () => (h.base.instructions.find((entry) => entry.key === CONTEXT_NUDGE_KEY)?.value as { max?: number } | undefined)?.max;
  try {
    const cleanup = await setup(dynamicCtx);
    await emit(dynamicCtx);
    assert.equal(nudgeMax(), undefined, "15% of 1M must not nudge");
    h.base.instructions.length = 0;
    current = small;
    await emit(dynamicCtx);
    assert.equal(nudgeMax(), 100000, "same tokens must nudge after switching to 100k");
    h.base.instructions.length = 0;
    current = big;
    await emit(dynamicCtx);
    assert.equal(nudgeMax(), undefined, "switching back must recalculate against 1M");
    current = small;
    await emit(dynamicCtx);
    assert.equal(nudgeMax(), 100000, "latch/cooldown must reset when model ref changes");
    await cleanup();
  } finally {
    if (previousHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousHome;
    if (previousTokens === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previousTokens;
  }
});

test("resolver: model.list is location-aware; location-only limit resolves and mid-session switch updates", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "governor-ctx-loc-"));
  const base = await fakeContext({ directory, nodes: [{ sessionID: "ses_a", agent: "build" }] });
  const args: unknown[] = [];
  let current = { providerID: "locswitch", modelID: "wide" };
  const models = [
    { providerID: "locswitch", modelID: "wide", limit: { context: 1000000 } },
    { providerID: "locswitch", modelID: "narrow", limit: { context: 100000 } },
  ];
  const ctx: GovernorContext = {
    ...base,
    client: {
      session: { get: async ({ sessionID }) => ({ id: sessionID, model: current }) },
      model: {
        list: async (arg: unknown) => {
          args.push(arg);
          const loc = (arg as { location?: { directory?: string } } | undefined)?.location?.directory;
          return loc === path.resolve(directory) ? models : [];
        },
      },
    },
  };
  const previous = process.env.GOVERNOR_CONTEXT_TOKENS;
  delete process.env.GOVERNOR_CONTEXT_TOKENS;
  try {
    const resolved = await resolveContextLimit({
      ctx,
      sessionID: "ses_a",
      policyTokens: 0,
      detected: 131072,
    });
    assert.equal(resolved, 1000000, "location-only model limit must win over config detection");
    assert.deepEqual(args[0], { location: { directory: path.resolve(directory) } });
    current = { providerID: "locswitch", modelID: "narrow" };
    const switched = await resolveContextLimit({
      ctx,
      sessionID: "ses_a",
      policyTokens: 0,
      detected: 131072,
    });
    assert.equal(switched, 100000, "mid-session switch to a smaller window must update the limit");
  } finally {
    if (previous === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previous;
  }
});

test("resolver: UNKNOWN is 0 without overrides; session metadata override wins", async () => {
  const previous = process.env.GOVERNOR_CONTEXT_TOKENS;
  delete process.env.GOVERNOR_CONTEXT_TOKENS;
  try {
    const h = await resolve({ models: [], detected: 131072, policyTokens: 0 });
    assert.equal(h.value, 0, "config file detection is not authoritative");
    const meta = await harness();
    const ctx: GovernorContext = {
      ...meta.ctx,
      client: {
        session: {
          get: async ({ sessionID }) => ({
            id: sessionID,
            metadata: { governorContextTokens: 65536 },
            model: { providerID: "meta", modelID: "model" },
          }),
        },
        model: {
          list: async () => [{ providerID: "meta", modelID: "model", limit: { context: 1000000 } }],
        },
      },
    };
    assert.equal(
      await resolveContextLimit({ ctx, sessionID: "ses_a", policyTokens: 999, detected: 131072 }),
      65536,
      "session metadata override must win over model, policy and env",
    );
  } finally {
    if (previous === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previous;
  }
});

test("context hook: UNKNOWN limit emits no nudge and clears a stale nudge entry", async () => {
  const previousHome = process.env.GOVERNOR_CONFIG_HOME;
  const previousTokens = process.env.GOVERNOR_CONTEXT_TOKENS;
  const h = await harness({ policyTokens: 0, detected: 131072 });
  process.env.GOVERNOR_CONFIG_HOME = h.directory;
  delete process.env.GOVERNOR_CONTEXT_TOKENS;
  let current: { providerID: string; modelID: string } | undefined = { providerID: "unk", modelID: "small" };
  const models = [{ providerID: "unk", modelID: "small", limit: { context: 100000 } }];
  const ctx: GovernorContext = {
    ...h.ctx,
    client: {
      session: { get: async ({ sessionID }) => ({ id: sessionID, ...(current ? { model: current } : {}) }) },
      model: { list: async () => models },
    },
  };
  const emit = () => (ctx as GovernorContext & { emit(name: string, input: unknown): Promise<void> })
    .emit("context", { sessionID: "ses_a", messages: "x".repeat(260000) });
  const nudge = () => h.base.instructions.find((entry) => entry.key === CONTEXT_NUDGE_KEY);
  try {
    const cleanup = await setup(ctx);
    await emit();
    assert.equal((nudge()?.value as { max?: number } | undefined)?.max, 100000, "known window nudges at 65%");
    current = undefined;
    await emit();
    assert.equal(nudge(), undefined, "UNKNOWN window must not nudge and must clear stale text");
    await cleanup();
  } finally {
    if (previousHome === undefined) delete process.env.GOVERNOR_CONFIG_HOME;
    else process.env.GOVERNOR_CONFIG_HOME = previousHome;
    if (previousTokens === undefined) delete process.env.GOVERNOR_CONTEXT_TOKENS;
    else process.env.GOVERNOR_CONTEXT_TOKENS = previousTokens;
  }
});
