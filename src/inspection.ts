import { spawn as nodeSpawn } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { governorError } from "./errors.ts";
import type { InspectionPolicy } from "./policy.ts";

export interface ScriptEntry {
  readonly name: string;
  readonly path: string;
  readonly description: string;
  readonly readOnly: boolean;
  readonly timeoutMs?: number;
}

export interface InspectionManifest {
  readonly version: 1;
  readonly scripts: ScriptEntry[];
}

export interface InspectionResult {
  readonly name: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly json?: unknown;
  readonly stdoutPath: string;
  readonly stderrPath: string;
  readonly truncated: boolean;
  readonly validation: boolean;
  readonly durationMs: number;
}

export interface InspectionRunnerOptions {
  readonly rootDir: string;
  readonly scriptsDir?: string;
  readonly tmpDir?: string;
  readonly policy: InspectionPolicy;
  readonly now?: () => number;
}

const safeName = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

function resolveInside(base: string, relative: string): string {
  const target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw governorError("GOV_INSPECTION_DENIED", {
      reason: "path escapes the approved inspection directory",
      path: relative,
    });
  }
  return target;
}

export class InspectionRunner {
  readonly rootDir: string;
  readonly scriptsDir: string;
  readonly tmpDir: string;
  private readonly policy: InspectionPolicy;
  private readonly now: () => number;

  constructor(options: InspectionRunnerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.scriptsDir = path.resolve(this.rootDir, options.scriptsDir ?? options.policy.scriptsDir);
    this.tmpDir = path.resolve(this.rootDir, options.tmpDir ?? options.policy.tmpDir);
    this.policy = options.policy;
    this.now = options.now ?? (() => Date.now());
  }

  manifestPath(): string {
    return path.join(this.scriptsDir, "manifest.json");
  }

  async loadManifest(): Promise<InspectionManifest> {
    const text = await readFile(this.manifestPath(), "utf8");
    const parsed = JSON.parse(text) as InspectionManifest;
    const issues: string[] = [];
    if (parsed.version !== 1) issues.push("manifest version must be 1");
    if (!Array.isArray(parsed.scripts)) issues.push("manifest scripts must be an array");
    const names = new Set<string>();
    for (const [index, entry] of (parsed.scripts ?? []).entries()) {
      if (!entry || typeof entry !== "object") {
        issues.push(`scripts[${index}] must be an object`);
        continue;
      }
      if (typeof entry.name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(entry.name)) {
        issues.push(`scripts[${index}].name is invalid`);
      } else if (names.has(entry.name)) {
        issues.push(`duplicate script name: ${entry.name}`);
      } else {
        names.add(entry.name);
      }
      if (typeof entry.path !== "string") issues.push(`scripts[${index}].path must be a string`);
      if (typeof entry.description !== "string") issues.push(`scripts[${index}].description must be a string`);
      if (typeof entry.readOnly !== "boolean") issues.push(`scripts[${index}].readOnly must be a boolean`);
      if (entry.timeoutMs !== undefined && (typeof entry.timeoutMs !== "number" || entry.timeoutMs <= 0)) {
        issues.push(`scripts[${index}].timeoutMs must be a positive number`);
      }
      if (typeof entry.path === "string") {
        try {
          resolveInside(this.scriptsDir, entry.path);
        } catch {
          issues.push(`scripts[${index}].path escapes the scripts directory`);
        }
      }
    }
    if (issues.length > 0) throw governorError("GOV_INSPECTION_DENIED", { reason: "invalid manifest", issues });
    return parsed;
  }

  async list(): Promise<ReadonlyArray<ScriptEntry>> {
    const manifest = await this.loadManifest();
    return manifest.scripts.toSorted((a, b) => a.name.localeCompare(b.name));
  }

  async writeTemp(name: string, content: string): Promise<string> {
    await mkdir(this.tmpDir, { recursive: true });
    const file = resolveInside(this.tmpDir, `${safeName(name) || "temp"}-${this.now()}.mjs`);
    await writeFile(file, content, "utf8");
    return file;
  }

  async run(
    name: string,
    args: readonly string[] = [],
    options: { readonly destructive?: boolean } = {},
  ): Promise<InspectionResult> {
    const manifest = await this.loadManifest();
    const entry = manifest.scripts.find((script) => script.name === name);
    if (!entry) {
      throw governorError("GOV_INSPECTION_DENIED", {
        reason: "unknown script",
        name,
        available: manifest.scripts.map((script) => script.name),
      });
    }
    if (!entry.readOnly) {
      if (!this.policy.allowDestructive) {
        throw governorError("GOV_INSPECTION_DENIED", {
          reason: "destructive scripts are disabled by policy",
          name,
          policy: "inspection.allowDestructive=false",
        });
      }
      if (options.destructive !== true) {
        throw governorError("GOV_INSPECTION_DENIED", {
          reason: "destructive script requires an explicit destructive run",
          name,
        });
      }
    }

    const script = resolveInside(this.scriptsDir, entry.path);
    await mkdir(this.tmpDir, { recursive: true });
    const stamp = `${this.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const stdoutPath = path.join(this.tmpDir, `${safeName(name)}-${stamp}.stdout.txt`);
    const stderrPath = path.join(this.tmpDir, `${safeName(name)}-${stamp}.stderr.txt`);
    const outputLimit = this.policy.maxOutputTokens;
    const limitChars = outputLimit > 0 ? Math.max(1, outputLimit) * 4 : Number.MAX_SAFE_INTEGER;
    const started = this.now();

    const outcome = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      fullStdout: string;
      fullStderr: string;
      timedOut: boolean;
    }>((resolve, reject) => {
      const child = nodeSpawn(process.execPath, [script, ...args], {
        cwd: this.rootDir,
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          GOVERNOR_ROOT: this.rootDir,
          GOVERNOR_SCRIPTS_DIR: this.scriptsDir,
        },
      });
      let stdout = "";
      let stderr = "";
      let fullStdout = "";
      let fullStderr = "";
      let timedOut = false;
      const maxFullChars = 10 * 1024 * 1024;
      const timeoutMs = entry.timeoutMs ?? this.policy.defaultTimeoutMs;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (fullStdout.length < maxFullChars) fullStdout += text;
        if (stdout.length < limitChars) stdout += text.slice(0, limitChars - stdout.length);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        if (fullStderr.length < maxFullChars) fullStderr += text;
        if (stderr.length < limitChars) stderr += text.slice(0, limitChars - stderr.length);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stdout, stderr, fullStdout, fullStderr, timedOut });
      });
    }).catch((error) => {
      throw governorError("GOV_INSPECTION_FAILED", { name, reason: (error as Error).message });
    });

    await writeFile(stdoutPath, outcome.fullStdout, "utf8");
    await writeFile(stderrPath, outcome.fullStderr, "utf8");
    let json: unknown;
    try {
      json = JSON.parse(outcome.fullStdout.trim());
    } catch {
      json = undefined;
    }
    const evidence = (json as { governorEvidence?: { kind?: string } } | undefined)?.governorEvidence;
    const validation = outcome.code === 0 && evidence?.kind === "validation";

    return {
      name,
      exitCode: outcome.code,
      signal: outcome.signal,
      timedOut: outcome.timedOut,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...(json === undefined ? {} : { json }),
      stdoutPath,
      stderrPath,
      truncated: outcome.fullStdout.length > limitChars,
      validation,
      durationMs: this.now() - started,
    };
  }

  async promote(tmpPath: string, name: string): Promise<ScriptEntry> {
    const source = resolveInside(this.tmpDir, path.relative(this.tmpDir, path.resolve(tmpPath)));
    const clean = safeName(name);
    if (!clean) throw governorError("GOV_INSPECTION_DENIED", { reason: "promotion name is empty" });
    const targetRelative = path.join("promoted", `${clean}.mjs`);
    const target = resolveInside(this.scriptsDir, targetRelative);
    await mkdir(path.dirname(target), { recursive: true });
    await rename(source, target);

    const manifest = await this.loadManifest();
    if (manifest.scripts.some((script) => script.name === clean)) {
      throw governorError("GOV_INSPECTION_DENIED", { reason: "script name already exists", name: clean });
    }
    const entry: ScriptEntry = {
      name: clean,
      path: targetRelative.replaceAll("\\", "/"),
      description: "Promoted from a temporary inspection script",
      readOnly: true,
      timeoutMs: this.policy.defaultTimeoutMs,
    };
    const updated: InspectionManifest = { version: 1, scripts: [...manifest.scripts, entry] };
    await writeFile(this.manifestPath(), `${JSON.stringify(updated, null, 2)}\n`, "utf8");
    return entry;
  }

  async cleanup(): Promise<{ removed: number }> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.tmpDir);
    } catch {
      return { removed: 0 };
    }
    for (const entry of entries) await rm(path.join(this.tmpDir, entry), { recursive: true, force: true });
    return { removed: entries.length };
  }
}
