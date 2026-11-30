import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { InspectionRunner, type InspectionManifest } from "../src/inspection.ts";
import { DEFAULT_POLICY } from "../src/policy.ts";

async function workspace(scripts: InspectionManifest["scripts"]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "governor-inspect-"));
  const scriptsDir = path.join(root, "scripts");
  const tmpDir = path.join(root, "tmp");
  await mkdir(scriptsDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  await mkdir(path.join(scriptsDir, "inspect"), { recursive: true });
  await writeFile(path.join(scriptsDir, "manifest.json"), JSON.stringify({ version: 1, scripts }, null, 2));
  return { root, scriptsDir, tmpDir };
}

function runner(root: string, scriptsDir: string, tmpDir: string, allowDestructive = false) {
  return new InspectionRunner({
    rootDir: root,
    scriptsDir,
    tmpDir,
    policy: {
      ...DEFAULT_POLICY.inspection,
      scriptsDir,
      tmpDir,
      allowDestructive,
      maxOutputTokens: 100,
      defaultTimeoutMs: 15000,
    },
  });
}

const counterScript = `
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
const root = process.env.GOVERNOR_ROOT;
const file = path.join(root, "count.txt");
let count = 0;
try { count = Number(readFileSync(file, "utf8")); } catch {}
count += 1;
writeFileSync(file, String(count));
console.log(JSON.stringify({ count }));
`;

const failScript = `
process.stderr.write("boom-details");
process.exit(3);
`;

const bigScript = `
console.log("q".repeat(5000));
`;

test("test 9: a manifest script is discovered and reused across runs", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([
    { name: "counter", path: "inspect/counter.mjs", description: "count runs", readOnly: true, timeoutMs: 15000 },
  ]);
  await writeFile(path.join(scriptsDir, "inspect", "counter.mjs"), counterScript);
  const inspection = runner(root, scriptsDir, tmpDir);
  const listed = await inspection.list();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.name, "counter");

  const first = await inspection.run("counter");
  const second = await inspection.run("counter");
  assert.equal((first.json as { count: number }).count, 1);
  assert.equal((second.json as { count: number }).count, 2);
  assert.equal(first.validation, false, "a successful script is not validation evidence");
  assert.equal(second.validation, false);
});

test("test 10: temporary scripts are cleaned up", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([]);
  const inspection = runner(root, scriptsDir, tmpDir);
  const temp = await inspection.writeTemp("scratch", "console.log('temp')");
  assert.equal(existsSync(temp), true);
  const cleaned = await inspection.cleanup();
  assert.ok(cleaned.removed >= 1);
  assert.equal(existsSync(temp), false);
  assert.deepEqual(await readdir(tmpDir), []);
});

test("test 11: script failure reports exit code and stderr without throwing", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([
    { name: "fails", path: "inspect/fails.mjs", description: "fail", readOnly: true, timeoutMs: 15000 },
  ]);
  await writeFile(path.join(scriptsDir, "inspect", "fails.mjs"), failScript);
  const inspection = runner(root, scriptsDir, tmpDir);
  const result = await inspection.run("fails");
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /boom-details/);
  assert.equal(result.validation, false);
  assert.match(await readFile(result.stderrPath, "utf8"), /boom-details/);
});

test("script output is truncated in the result but preserved in the ref", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([
    { name: "big", path: "inspect/big.mjs", description: "big", readOnly: true, timeoutMs: 15000 },
  ]);
  await writeFile(path.join(scriptsDir, "inspect", "big.mjs"), bigScript);
  const inspection = runner(root, scriptsDir, tmpDir);
  const result = await inspection.run("big");
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length <= 400, "returned stdout respects the 100-token cap");
  assert.equal((await readFile(result.stdoutPath, "utf8")).length >= 5000, true);
});

test("test 12: destructive scripts are blocked unless policy and caller allow them", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([
    { name: "danger", path: "inspect/danger.mjs", description: "danger", readOnly: false, timeoutMs: 15000 },
  ]);
  await writeFile(path.join(scriptsDir, "inspect", "danger.mjs"), "console.log('ran')");

  const blocked = runner(root, scriptsDir, tmpDir, false);
  await assert.rejects(() => blocked.run("danger"), /GOV_INSPECTION_DENIED/);

  const allowed = runner(root, scriptsDir, tmpDir, true);
  await assert.rejects(() => allowed.run("danger"), /explicit destructive/);
  const result = await allowed.run("danger", [], { destructive: true });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /ran/);
});

test("test 12b: manifest paths cannot escape the scripts directory", async () => {
  const { root, scriptsDir, tmpDir } = await workspace([
    { name: "evil", path: "../../evil.mjs", description: "escape", readOnly: true },
  ]);
  const inspection = runner(root, scriptsDir, tmpDir);
  await assert.rejects(() => inspection.loadManifest(), /path escapes/);
});
