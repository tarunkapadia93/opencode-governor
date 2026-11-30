import { performance } from "node:perf_hooks";
import { ExecutionGovernor } from "../src/budget.ts";
import { loadPolicy } from "../src/policy.ts";
import { MemoryStateStore, type SessionNode } from "../src/state.ts";
import { truncateToTokens } from "../src/tokens.ts";

function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
  return sorted[index] ?? 0;
}

function report(label: string, samples: readonly number[], operations: number): void {
  const total = samples.reduce((sum, value) => sum + value, 0);
  console.log(
    `${label}: ops=${operations} total=${total.toFixed(1)}ms p50=${percentile(samples, 0.5).toFixed(3)}ms ` +
      `p95=${percentile(samples, 0.95).toFixed(3)}ms throughput=${(operations / (total / 1000)).toFixed(0)}/s`,
  );
}

const policy = await loadPolicy();
const state = new MemoryStateStore();
const governor = new ExecutionGovernor({
  policy,
  state,
  resolveSession: async (sessionID): Promise<SessionNode> => ({
    sessionID,
    agent: "build",
    depth: 0,
    rootID: sessionID,
  }),
  now: () => Date.now(),
});

const beforeSamples: number[] = [];
const beforeOps = 10_000;
for (let index = 0; index < beforeOps; index++) {
  const started = performance.now();
  await governor.before({
    tool: "read",
    sessionID: `ses_bench_${index}`,
    agent: "build",
    id: `call_${index}`,
    input: { path: "README.md" },
  });
  beforeSamples.push(performance.now() - started);
}
report("execute.before decision", beforeSamples, beforeOps);

const truncateSamples: number[] = [];
const text = "x".repeat(40_000);
const truncateOps = 1_000;
for (let index = 0; index < truncateOps; index++) {
  const started = performance.now();
  truncateToTokens(text, 800);
  truncateSamples.push(performance.now() - started);
}
report("tool output truncation", truncateSamples, truncateOps);
