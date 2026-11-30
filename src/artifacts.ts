import { mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { countTokens } from "./tokens.ts";

export interface ArtifactRef {
  readonly path: string;
  readonly bytes: number;
  readonly tokens: number;
}

export interface ArtifactPruneOptions {
  readonly enabled?: boolean;
  readonly maxAgeDays?: number;
  readonly maxFilesPerSession?: number;
  readonly maxFilesTotal?: number;
  readonly dryRun?: boolean;
  readonly now?: Date | number;
}

export interface ArtifactPruneResult {
  readonly removed: number;
  readonly kept: number;
  readonly dryRun: boolean;
  readonly byFolder: Record<string, { removed: number; kept: number }>;
}

export const safeArtifactSegment = (value: string): string => {
  const cleaned = value
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 120)
    .replace(/^_+|_+$/g, "");
  return !cleaned || cleaned === "." || cleaned.startsWith("..") ? "artifact" : cleaned;
};

const rejectTraversal = (value: string, label: string): void => {
  if (
    value.includes("/") ||
    value.includes("\\") ||
    value === "." ||
    value === ".." ||
    value.startsWith("..")
  ) {
    throw new Error(`artifact path escapes the store: ${label}`);
  }
};

interface WalkEntry {
  readonly file: string;
  readonly folder: string;
  readonly mtime: number;
}

export class ArtifactStore {
  readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveInside(relative: string): string {
    const target = path.resolve(this.rootDir, relative);
    const relativeToRoot = path.relative(this.rootDir, target);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
      throw new Error(`artifact path escapes the store: ${relative}`);
    }
    return target;
  }

  private async assertContained(target: string): Promise<void> {
    const root = await realpath(this.rootDir).catch(() => this.rootDir);
    const parent = await realpath(path.dirname(target)).catch(() => path.dirname(target));
    const relative = path.relative(root, parent);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`refusing to write outside the artifact store: ${target}`);
    }
  }

  async save(
    kind: string,
    id: string,
    value: unknown,
    scope?: readonly string[],
  ): Promise<ArtifactRef> {
    rejectTraversal(kind, "kind");
    rejectTraversal(id, "id");
    const segments = [safeArtifactSegment(kind)];
    if (scope) {
      for (const item of scope) {
        rejectTraversal(item, "scope");
        segments.push(safeArtifactSegment(item));
      }
    }
    const dir = this.resolveInside(path.join(...segments));
    await mkdir(dir, { recursive: true });
    await this.assertContained(path.join(dir, "probe"));
    const isText = typeof value === "string";
    const ext = isText ? "txt" : "json";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = this.resolveInside(path.join(...segments, `${stamp}-${safeArtifactSegment(id)}.${ext}`));
    const text = isText ? value : JSON.stringify(value, null, 2);
    await writeFile(file, text, "utf8");
    return { path: file, bytes: Buffer.byteLength(text, "utf8"), tokens: countTokens(text) };
  }

  async read(file: string): Promise<string> {
    const resolved = path.resolve(file);
    const root = await realpath(this.rootDir).catch(() => this.rootDir);
    const target = await realpath(resolved).catch(() => resolved);
    const relative = path.relative(root, target);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`refusing to read outside the artifact store: ${file}`);
    }
    return readFile(target, "utf8");
  }

  async prune(options: ArtifactPruneOptions = {}): Promise<ArtifactPruneResult> {
    const dryRun = options.dryRun === true;
    const empty: ArtifactPruneResult = { removed: 0, kept: 0, dryRun, byFolder: {} };
    if (options.enabled === false) return empty;
    try {
      const root = await realpath(this.rootDir);
      const entries = await readdir(root, { recursive: true, withFileTypes: true });
      const files: WalkEntry[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const file = path.resolve(root, entry.parentPath ?? entry.path, entry.name);
        const relative = path.relative(root, file);
        if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
        const real = await realpath(file).catch(() => null);
        if (!real || !path.relative(root, real).startsWith("") || path.isAbsolute(path.relative(root, real))) {
          continue;
        }
        if (path.relative(root, real).startsWith("..")) continue;
        const info = await stat(file);
        if (!info.isFile()) continue;
        files.push({
          file,
          folder: path.dirname(relative).split(path.sep).join("/") || ".",
          mtime: info.mtimeMs,
        });
      }

      const maxAgeDays = Number.isFinite(options.maxAgeDays) ? options.maxAgeDays! : 7;
      const maxFilesPerSession = Number.isFinite(options.maxFilesPerSession)
        ? options.maxFilesPerSession!
        : 50;
      const maxFilesTotal = Number.isFinite(options.maxFilesTotal) ? options.maxFilesTotal! : 500;
      const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
      const byNewest = (a: WalkEntry, b: WalkEntry) => b.mtime - a.mtime || b.file.localeCompare(a.file);

      const doomed = new Set<string>();
      for (const entry of files) {
        if (nowMs - entry.mtime > maxAgeDays * 86_400_000) doomed.add(entry.file);
      }
      const survivors = files.filter((entry) => !doomed.has(entry.file));
      const folders = new Map<string, WalkEntry[]>();
      for (const entry of survivors) {
        const list = folders.get(entry.folder) ?? [];
        list.push(entry);
        folders.set(entry.folder, list);
      }
      for (const list of folders.values()) {
        list.sort(byNewest);
        for (const extra of list.slice(Math.max(0, maxFilesPerSession))) doomed.add(extra.file);
      }
      const remaining = survivors
        .filter((entry) => !doomed.has(entry.file))
        .sort(byNewest);
      for (const extra of remaining.slice(Math.max(0, maxFilesTotal))) doomed.add(extra.file);

      if (!dryRun) {
        for (const file of doomed) {
          await rm(file, { force: true }).catch(() => undefined);
        }
      }
      const kept = files.length - doomed.size;
      const byFolder: Record<string, { removed: number; kept: number }> = {};
      const folderNames = new Set([...files.map((entry) => entry.folder)]);
      for (const folder of folderNames) {
        const removed = files.filter((entry) => entry.folder === folder && doomed.has(entry.file)).length;
        byFolder[folder] = { removed, kept: files.filter((entry) => entry.folder === folder).length - removed };
      }
      return { removed: doomed.size, kept, dryRun, byFolder };
    } catch {
      return empty;
    }
  }
}

export function artifactMarker(ref: ArtifactRef): string {
  return `[governor: full output saved to ${ref.path} (${ref.bytes} bytes)]`;
}
