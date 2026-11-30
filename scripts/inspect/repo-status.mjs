import { execFileSync } from "node:child_process";

const root = process.env.GOVERNOR_ROOT ?? process.cwd();

function git(args) {
  try {
    return execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

const porcelain = git(["status", "--porcelain"]);
const changed = porcelain
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => ({ status: line.slice(0, 2).trim(), path: line.slice(3) }));

console.log(
  JSON.stringify({
    branch: git(["rev-parse", "--abbrev-ref", "HEAD"]) || null,
    head: git(["rev-parse", "--short", "HEAD"]) || null,
    clean: changed.length === 0,
    changedCount: changed.length,
    changed: changed.slice(0, 100),
  }),
);
