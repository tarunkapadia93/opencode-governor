import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = process.env.GOVERNOR_ROOT ?? process.cwd();
const skip = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", "out"]);
const nativeExtensions = new Set([".c", ".cc", ".cpp", ".h", ".hpp"]);
const files = [];

async function walk(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;
    if (skip.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(full);
    else if (entry.isFile() && nativeExtensions.has(path.extname(entry.name).toLowerCase())) files.push(full);
  }
}

await walk(root);
const results = [];
for (const file of files.slice(0, 500)) {
  const text = await readFile(file, "utf8").catch(() => "");
  results.push({
    path: path.relative(root, file).replaceAll("\\", "/"),
    jniExport: (text.match(/\bJNIEXPORT\b/g) ?? []).length,
    registerNatives: (text.match(/\bRegisterNatives\b/g) ?? []).length,
    javaCalls: (text.match(/\bJava_[A-Za-z0-9_]+/g) ?? []).length,
    lines: text.split(/\r?\n/).length,
  });
}

console.log(
  JSON.stringify({
    kind: "jni-inventory",
    count: files.length,
    shown: results.length,
    nativeSources: results.filter((item) => item.jniExport > 0 || item.registerNatives > 0).length,
    files: results,
    note: "Inventory only. JNI signature and lifecycle parity still need a build or test.",
  }),
);
