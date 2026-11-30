import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as artifacts from "../src/artifacts.ts";

interface PruneOptions {
  readonly enabled?: boolean;
  readonly maxAgeDays?: number;
  readonly maxFilesPerSession?: number;
  readonly maxFilesTotal?: number;
  readonly dryRun?: boolean;
  readonly now?: Date | number;
}

interface PruneResult {
  readonly removed: number;
  readonly kept: number;
  readonly dryRun: boolean;
  readonly byFolder: Record<string, { removed: number; kept: number }>;
}

type StoreWithPrune = artifacts.ArtifactStore & {
  prune(options?: PruneOptions): Promise<PruneResult>;
};

const safe = (value: string): string =>
  (artifacts as unknown as { safeArtifactSegment(value: string): string }).safeArtifactSegment(value);

const withStore = async (
  run: (store: StoreWithPrune, root: string) => Promise<void>,
): Promise<void> => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gov-artifacts-"));
  try {
    await run(new artifacts.ArtifactStore(root) as StoreWithPrune, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const touch = async (file: string, time: Date): Promise<void> => {
  await utimes(file, time, time);
};

const NOW = new Date("2026-01-10T00:00:00.000Z");
const ago = (days: number): Date => new Date(NOW.getTime() - days * 86_400_000);

test("scoped save writes under kind/sessionID/title", async () => {
  await withStore(async (store, root) => {
    const ref = await store.save("tool", "call-1", { ok: true }, ["ses_1", "My Task"]);
    const relative = path.relative(root, ref.path).split(path.sep);
    assert.equal(relative.length, 4);
    assert.equal(relative[0], "tool");
    assert.equal(relative[1], "ses_1");
    assert.equal(relative[2], "My_Task");
    assert.match(relative[3]!, /^.+-call-1\.json$/);
  });
});

test("unscoped save keeps the legacy path", async () => {
  await withStore(async (store, root) => {
    const ref = await store.save("tool", "call-2", "text");
    const relative = path.relative(root, ref.path).split(path.sep);
    assert.equal(relative.length, 2);
    assert.equal(relative[0], "tool");
    assert.match(relative[1]!, /^.+-call-2\.txt$/);
  });
});

test("safeArtifactSegment sanitizes and bounds segments", async () => {
  assert.equal(safe("  __hello world__!!  "), "hello_world");
  assert.equal(safe("$$$"), "artifact");
  assert.equal(safe(".."), "artifact");
  assert.equal(safe("a/b\\c"), "a_b_c");
  assert.equal(safe("a".repeat(200)).length, 120);
});

test("scope traversal attempts are rejected", async () => {
  await withStore(async (store) => {
    await assert.rejects(store.save("tool", "x", "v", ["../..", "title"]), /escapes|outside/);
    await assert.rejects(store.save("tool", "../../x", "v"), /escapes|outside/);
  });
});

test("age pruning removes only files older than maxAgeDays", async () => {
  await withStore(async (store, root) => {
    const old = await store.save("tool", "old", "v", ["ses_1", "t"]);
    const fresh = await store.save("tool", "fresh", "v", ["ses_1", "t"]);
    await touch(old.path, ago(10));
    await touch(fresh.path, ago(1));
    const result = await store.prune({ now: NOW, maxAgeDays: 7, maxFilesPerSession: 50, maxFilesTotal: 500 });
    assert.equal(result.removed, 1);
    assert.equal(result.kept, 1);
    assert.equal((await stat(old.path).catch(() => null)), null);
    assert.ok(await stat(fresh.path));
    assert.equal(path.basename(path.dirname(fresh.path)), "t");
    assert.ok((await readdir(path.join(root, "tool", "ses_1", "t"))).length === 1);
  });
});

test("per-session folder cap keeps newest files", async () => {
  await withStore(async (store) => {
    const first = await store.save("tool", "a", "v", ["ses_1", "t"]);
    const second = await store.save("tool", "b", "v", ["ses_1", "t"]);
    const third = await store.save("tool", "c", "v", ["ses_1", "t"]);
    const other = await store.save("tool", "d", "v", ["ses_2", "t"]);
    await touch(first.path, ago(3));
    await touch(second.path, ago(2));
    await touch(third.path, ago(1));
    await touch(other.path, ago(1));
    const result = await store.prune({ now: NOW, maxAgeDays: 30, maxFilesPerSession: 2, maxFilesTotal: 500 });
    assert.equal(result.removed, 1);
    assert.equal(result.kept, 3);
    assert.equal(await stat(first.path).catch(() => null), null);
    assert.ok(await stat(second.path));
    assert.ok(await stat(third.path));
    assert.ok(await stat(other.path));
  });
});

test("total cap keeps newest files across folders", async () => {
  await withStore(async (store) => {
    const a = await store.save("tool", "a", "v", ["ses_1", "t"]);
    const b = await store.save("tool", "b", "v", ["ses_1", "t"]);
    const c = await store.save("tool", "c", "v", ["ses_2", "t"]);
    await touch(a.path, ago(3));
    await touch(b.path, ago(2));
    await touch(c.path, ago(1));
    const result = await store.prune({ now: NOW, maxAgeDays: 30, maxFilesPerSession: 50, maxFilesTotal: 2 });
    assert.equal(result.removed, 1);
    assert.equal(result.kept, 2);
    assert.equal(await stat(a.path).catch(() => null), null);
    assert.ok(await stat(b.path));
    assert.ok(await stat(c.path));
  });
});

test("dryRun reports without deleting", async () => {
  await withStore(async (store) => {
    const ref = await store.save("tool", "old", "v", ["ses_1", "t"]);
    await touch(ref.path, ago(10));
    const result = await store.prune({ now: NOW, maxAgeDays: 7, dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.removed, 1);
    assert.ok(await stat(ref.path));
  });
});

test("disabled pruning is a no-op", async () => {
  await withStore(async (store) => {
    const ref = await store.save("tool", "old", "v", ["ses_1", "t"]);
    await touch(ref.path, ago(100));
    const result = await store.prune({ enabled: false, now: NOW });
    assert.equal(result.removed, 0);
    assert.ok(await stat(ref.path));
  });
});

test("internal faults fail open", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "gov-artifacts-"));
  try {
    await writeFile(path.join(root, "blocker"), "not a directory", "utf8");
    const store = new artifacts.ArtifactStore(path.join(root, "blocker", "child")) as StoreWithPrune;
    const result = await store.prune({ now: NOW });
    assert.equal(result.removed, 0);
    assert.equal(result.kept, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
