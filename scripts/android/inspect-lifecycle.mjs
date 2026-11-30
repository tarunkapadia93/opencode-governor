import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = process.env.GOVERNOR_ROOT ?? process.cwd();
const skip = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", "out"]);
const manifests = [];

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
    else if (entry.isFile() && entry.name === "AndroidManifest.xml") manifests.push(full);
  }
}

await walk(root);
const components = [];
for (const manifest of manifests.slice(0, 100)) {
  const text = await readFile(manifest, "utf8").catch(() => "");
  const relative = path.relative(root, manifest).replaceAll("\\", "/");
  for (const match of text.matchAll(/<(activity|service|receiver|provider)\b([^>]*)>/g)) {
    const name = /android:name\s*=\s*"([^"]+)"/.exec(match[2] ?? "")?.[1];
    components.push({ manifest: relative, type: match[1], name: name ?? null });
  }
}

console.log(
  JSON.stringify({
    kind: "android-lifecycle-inventory",
    manifests: manifests.length,
    components,
    note: "Manifest inventory only. onCreate/onDestroy, process death, and recovery need a build, test, or manual log evidence.",
  }),
);
