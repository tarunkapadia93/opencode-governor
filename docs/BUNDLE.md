# Single-folder bundle

This directory is the **only** place you need to maintain. It is self-contained:
source, policy, sample config, docs, tests and the installer all live here.
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1` generates the gitignored `.opencode/` tree in the target
project; it never copies source out of this folder.

## Layout

```text
opencode-governor/
+-- install.ps1                 one-command installer (PowerShell 7)
+-- governor.policy.json        the single canonical policy; stays in the bundle
+-- config/opencode.jsonc       sample config: plugins + MCP servers
+-- config/AGENTS.sample.md     inactive agent workflow sample; copy to AGENTS.md

+-- src/                        plugin source (TS, Node type-stripping)
+-- bin/governor.mjs            CLI: policy, deps, inspect, checkpoint
+-- bench/                      benchmarks
+-- scripts/                    manifest inspection scripts
+-- test/                       red-green test suite
+-- docs/                       README, BUNDLE, INSTALL, POLICY, ANDROID, LIMITATIONS, DESIGN
```

## Install into a new OpenCode project

```powershell
# Copy this whole folder into the new project (any location), then:
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ./opencode-governor/install.ps1 -ProjectRoot D:\Code\MyApp
```

For the folder to be usable from a different project root, pass `-ProjectRoot`.
The generated `.opencode/plugins/opencode-governor.ts` uses a relative import,
so moving the project together with the bundle keeps it working. Use `-Force`
only when you intentionally want to overwrite generated or sample files.

Resulting `.opencode/` tree:

```text
.opencode/
+-- plugins/opencode-governor.ts   re-export of this bundle's src/plugin.ts
+-- governor/
    +-- opencode.sample.jsonc      sample plugins/MCP config (inactive)
    +-- (policy stays in the bundle; no runtime copy)
    +-- dependencies.json          detected plugins/MCP, mode, missing list
    +-- README.md                  runtime-file reference
    +-- artifacts/                 truncated tool output
    |   +-- checkpoints/           resume checkpoints
    |   +-- backups/<timestamp>/    zips + legacy plugin sources
    +--- backups/<timestamp>/       zips + legacy plugin sources
```

## Verify

```powershell
node ./opencode-governor/bin/governor.mjs policy validate
node ./opencode-governor/bin/governor.mjs deps
node ./opencode-governor/bin/governor.mjs inspect list
cd ./opencode-governor; node --test test/*.test.ts
```

Restart OpenCode after installing. Config and plugin files are reloaded on
save, but the policy snapshot is read at plugin setup, so restart after a policy
change.

## What the installer does not do

- It adds disable entries `-local.serial-subagents` and `-local.loop-breaker` to `.opencode/opencode.json(c)`; no other config is changed.
- It backs up `global.opencode.zip`, `project.opencode.zip` and the two legacy plugins to `governor/backups/<timestamp>/` (idempotent; `-Force` overwrites the backup set) and never deletes the originals.
- It does not install or remove other plugins/MCP servers; it only samples them.
- It does not delete runtime artifacts. Use `governor inspect cleanup` for temp
  scripts.
