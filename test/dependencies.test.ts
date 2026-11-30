import assert from "node:assert/strict";
import test from "node:test";
import { DependencyChecker } from "../src/dependencies.ts";

test("detects plugin ids and MCP names from OpenCode list shapes", async () => {
  const checker = new DependencyChecker({
    listPlugins: async () => ({ data: [{ id: "opencode-mem@latest" }, { id: "opencode-dcp@latest" }] }),
    listMcpServers: async () => ({ data: [{ name: "graphify" }, { name: "context7" }] }),
    optionalPlugins: ["opencode-mem", "opencode-dcp"],
    optionalMcp: ["graphify"],
  });
  const snapshot = await checker.refresh();
  assert.deepEqual(snapshot.plugins, ["mem", "opencode-dcp"]);
  assert.deepEqual(snapshot.mcpServers, ["graphify", "context7"]);
  assert.equal(checker.isAvailable("opencode-mem@latest"), true);
  assert.equal(checker.isAvailable("graphify"), true);
  assert.equal(snapshot.mode, "full");
});

test("scoped plugin ids with versions normalize to package names", async () => {
  const checker = new DependencyChecker({
    listPlugins: async () => ({
      data: [
        { id: "@tarquinen/opencode-dcp@latest" },
        { id: "superpowers@git+https://github.com/obra/superpowers.git" },
      ],
    }),
    optionalPlugins: ["opencode-dcp", "superpowers"],
  });
  const snapshot = await checker.refresh();
  assert.deepEqual(snapshot.plugins, ["opencode-dcp", "superpowers"]);
  assert.equal(checker.isAvailable("opencode-dcp"), true);
  assert.ok(!snapshot.missing.includes("opencode-dcp"));
});

test("missing list APIs degrade without throwing", async () => {
  const checker = new DependencyChecker({ optionalPlugins: ["opencode-mem"] });
  const snapshot = await checker.refresh();
  assert.equal(snapshot.mode, "degraded");
  assert.ok(snapshot.missing.includes("mem"));
});

test("a missing required plugin switches to observe mode", async () => {
  const checker = new DependencyChecker({
    listPlugins: async () => ["superpowers"],
    requiredPlugins: ["opencode-mem"],
  });
  assert.equal((await checker.refresh()).mode, "observe");
});

test("snapshot stays cached until refresh", async () => {
  let plugins: string[] = ["a"];
  const checker = new DependencyChecker({ listPlugins: async () => plugins });
  await checker.refresh();
  plugins = ["b"];
  assert.deepEqual(checker.snapshot.plugins, ["a"]);
  await checker.refresh();
  assert.deepEqual(checker.snapshot.plugins, ["b"]);
});
