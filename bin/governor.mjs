#!/usr/bin/env node
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ArtifactStore } from "../src/artifacts.ts";
import { CheckpointManager } from "../src/checkpoint.ts";
import { InspectionRunner } from "../src/inspection.ts";
import { loadPolicy } from "../src/policy.ts";
import { MemoryStateStore } from "../src/state.ts";
import { estimateTokenizer } from "../src/tokens.ts";

function detectRoot() {
  if (process.env.GOVERNOR_ROOT) return path.resolve(process.env.GOVERNOR_ROOT);
  const cwd = process.cwd();
  return path.basename(cwd) === "opencode-governor" ? path.resolve(cwd, "..", "..") : path.resolve(cwd);
}

const args = process.argv.slice(2);
const root = detectRoot();
const policyPath = process.env.GOVERNOR_POLICY ?? fileURLToPath(new URL("../governor.policy.json", import.meta.url));

function usage() {
  console.log([
    "governor <command> [options]",
    "",
    "  policy validate [path]              Validate a JSON policy (defaults to governor.policy.json)",
    "  deps                                Show detected plugin/MCP dependencies",
    "  inspect list                        List manifest scripts",
    "  inspect run <name> [args...]        Run a script with compact output",
    "  inspect promote <tmp> <name>        Promote a temp script into the manifest",
    "  inspect cleanup                     Remove temp inspection files",
    "  artifacts prune [--dry-run]         Prune expired or excess artifacts (dry run reports only)",
    "  artifacts stats                     Count artifact files by scoped folder",
    "  checkpoint show <taskID>            Show a checkpoint mirror written by the plugin",
    "  checkpoint resume <taskID>          Print a compact resume prompt",
    "  handover <sessionID>                Print a saved handover for a new session",
    "",
    "Environment: GOVERNOR_ROOT, GOVERNOR_POLICY",
  ].join("\n"));
}

function inspection(policy) {
  return new InspectionRunner({ rootDir: root, policy: policy.inspection });
}

async function checkpoint(taskID, mode) {
  const file = path.join(root, ".opencode", "governor", "checkpoints", `${taskID}.json`);
  const text = await readFile(file, "utf8");
  const checkpointValue = JSON.parse(text);
  const manager = new CheckpointManager({
    state: new MemoryStateStore(),
    policy: (await loadPolicy({ path: policyPath })).checkpoints,
    tokenizer: estimateTokenizer,
  });
  if (mode === "show") {
    console.log(JSON.stringify(checkpointValue, null, 2));
    return;
  }
  console.log(manager.render(checkpointValue));
  console.log("\n[governor resume] Start with the next action; do not replay the transcript.");
}

async function main() {
  const [command, ...rest] = args;
  if (!command || command === "help" || command === "--help") return usage();

  if (command === "policy") {
    if (rest[0] && rest[0] !== "validate") throw new Error(`unknown policy action: ${rest[0]}`);
    const policy = await loadPolicy({ path: rest[1] ?? policyPath });
    console.log(JSON.stringify({ ok: true, version: policy.version, budgets: policy.budgets }, null, 2));
    return;
  }

  if (command === "handover") {
    const [sessionID] = rest;
    if (!sessionID) throw new Error("handover requires a sessionID");
    const file = path.join(root, ".opencode", "governor", "handovers", `${sessionID}.md`);
    console.log(await readFile(file, "utf8"));
    return;
  }

  if (command === "deps") {
    const file = path.join(root, ".opencode", "governor", "dependencies.json");
    const snapshot = JSON.parse(await readFile(file, "utf8"));
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  if (command === "inspect") {
    const policy = await loadPolicy({ path: policyPath });
    const runner = inspection(policy);
    const [action, ...params] = rest;
    if (action === "list") {
      console.log(JSON.stringify(await runner.list(), null, 2));
      return;
    }
    if (action === "run") {
      const [name, ...runArgs] = params;
      if (!name) throw new Error("inspect run requires a script name");
      const destructive = runArgs.includes("--destructive");
      const cleanArgs = runArgs.filter((item) => item !== "--destructive");
      const result = await runner.run(name, cleanArgs, { destructive });
      console.log(JSON.stringify({ ...result, json: undefined }, null, 2));
      if (result.exitCode !== 0) process.exitCode = 1;
      return;
    }
    if (action === "promote") {
      const [tmp, name] = params;
      if (!tmp || !name) throw new Error("inspect promote requires <tmp> <name>");
      console.log(JSON.stringify(await runner.promote(tmp, name), null, 2));
      return;
    }
    if (action === "cleanup") {
      console.log(JSON.stringify(await runner.cleanup()));
      return;
    }
    throw new Error(`unknown inspect action: ${action ?? "(none)"}`);
  }

  if (command === "artifacts") {
    const policy = await loadPolicy({ path: policyPath });
    const store = new ArtifactStore(path.resolve(root, policy.output.artifactDir));
    const [action, ...params] = rest;
    if (action === "prune") {
      const pruning = policy.output.artifactPruning;
      const result = await store.prune({
        enabled: pruning.enabled,
        maxAgeDays: pruning.maxAgeDays,
        maxFilesPerSession: pruning.maxFilesPerSession,
        maxFilesTotal: pruning.maxFilesTotal,
        dryRun: pruning.dryRun || params.includes("--dry-run"),
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (action === "stats") {
      const entries = await readdir(store.rootDir, { recursive: true, withFileTypes: true }).catch(() => []);
      const byFolder = {};
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const parent = entry.parentPath ?? entry.path;
        const folder = path.relative(store.rootDir, parent).split(path.sep).join("/") || ".";
        byFolder[folder] = (byFolder[folder] ?? 0) + 1;
      }
      console.log(JSON.stringify({ root: store.rootDir, total: entries.filter((e) => e.isFile()).length, byFolder }, null, 2));
      return;
    }
    throw new Error(`unknown artifacts action: ${action ?? "(none)"}`);
  }

  if (command === "checkpoint") {
    const [mode, taskID] = rest;
    if (!taskID || !["show", "resume"].includes(mode ?? "")) {
      throw new Error("checkpoint requires show|resume and a taskID");
    }
    await checkpoint(taskID, mode);
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

await main().catch((error) => {
  console.error(`governor: ${(error instanceof Error ? error : new Error(String(error))).message}`);
  process.exitCode = 1;
});
