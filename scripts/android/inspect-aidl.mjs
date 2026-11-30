import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = process.env.GOVERNOR_ROOT ?? process.cwd();
const skip = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", "out"]);

async function walk(directory, output) {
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
    if (entry.isDirectory()) await walk(full, output);
    else if (entry.isFile() && entry.name.endsWith(".aidl")) output.push(full);
  }
}

const files = [];
await walk(root, files);
const results = [];
for (const file of files.slice(0, 500)) {
  const text = await readFile(file, "utf8").catch(() => "");
  results.push({
    path: path.relative(root, file).replaceAll("\\", "/"),
    interface: /\binterface\s+[A-Za-z_][A-Za-z0-9_]*/.test(text),
    parcelable: /\bparcelable\s+[A-Za-z_][A-Za-z0-9_]*/.test(text),
    oneway: /\boneway\b/.test(text),
    lines: text.split(/\r?\n/).length,
  });
}

console.log(
  JSON.stringify({
    kind: "aidl-inventory",
    count: files.length,
    shown: results.length,
    withInterface: results.filter((item) => item.interface).length,
    withParcelable: results.filter((item) => item.parcelable).length,
    files: results,
    note: "Inventory only. Java/Kotlin parity and lifecycle checks still need a build or test.",
  }),
);
