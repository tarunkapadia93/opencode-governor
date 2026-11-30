<#
.SYNOPSIS
Installs the OpenCode governor from this single self-contained folder.

.DESCRIPTION
Populates <ProjectRoot>/.opencode with everything the plugin needs:
  plugins/opencode-governor.ts   re-export of this folder's src/plugin.ts
  governor/governor.policy.json  copy of this folder's policy
  governor/README.md             quick reference for the generated files
  governor/backups/<timestamp>/  backup of zips and legacy plugin sources
  opencode.json(c)               disable entries for retired legacy plugins
  opencode.jsonc                 sample config (only when none exists)
  AGENTS.sample.md               inactive sample agent workflow (project root)

Before changing anything, the installer copies global.opencode.zip,
project.opencode.zip, serial-subagents.ts and loop-breaker.ts into a timestamped
backup set. It retires the two legacy auto-discovered plugins through config
disable entries (local.serial-subagents, local.loop-breaker); it never deletes
their source files. Re-running is idempotent. -Force overwrites an existing
backup set and sample files instead of skipping them.

Nothing is copied out of the bundle: source, docs, samples and tests all live
in this one folder, so maintenance and upgrades happen in a single place.

.EXAMPLE
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ./tools/opencode-governor/install.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ./tools/opencode-governor/install.ps1 -ProjectRoot D:\Code\MyApp -Force
#>
param(
  [string]$ProjectRoot = (Get-Location).Path,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
$Bundle = $PSScriptRoot
$ProjectRoot = [System.IO.Path]::GetFullPath($ProjectRoot)
$DisableIds = @("local.serial-subagents", "local.loop-breaker")

function Get-ImportSpecifier([string]$FromDirectory, [string]$ToPath) {
  $from = [Uri]([System.IO.Path]::GetFullPath($FromDirectory) + [System.IO.Path]::DirectorySeparatorChar)
  $to = [Uri][System.IO.Path]::GetFullPath($ToPath)
  $relative = [Uri]::UnescapeDataString($from.MakeRelativeUri($to).ToString()).Replace('\', '/')
  # Different drives cannot be expressed relatively; use an ESM file URL.
  if ($relative -match '^[A-Za-z]:') { return "file:///" + $relative }
  if (-not $relative.StartsWith(".")) { $relative = "./" + $relative }
  return $relative
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllBytes($Path, $utf8.GetBytes($Text))
}

function Backup-LegacyFiles([string]$Root, [string]$Plugins, [string]$Governor) {
  $stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMddTHHmmssfffZ")
  $dest = Join-Path (Join-Path $Governor "backups") $stamp
  if (-not (Test-Path $dest)) {
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
  }
  $targets = @(
    (Join-Path $Root "global.opencode.zip"),
    (Join-Path $Root "project.opencode.zip"),
    (Join-Path $Plugins "serial-subagents.ts"),
    (Join-Path $Plugins "loop-breaker.ts")
  )
  foreach ($target in $targets) {
    if (-not (Test-Path $target)) {
      Write-Host "Backup skipped (missing): $target"
      continue
    }
    $out = Join-Path $dest ([System.IO.Path]::GetFileName($target))
    if ((Test-Path $out) -and (-not $Force)) {
      Write-Host "Backup kept: $out"
      continue
    }
    Copy-Item -Path $target -Destination $out -Force
    Write-Host "Backed up: $out"
  }
  Write-Host "Backup set: $dest"
}

function Disable-LegacyPlugins([string]$Root) {
  $cfg = Join-Path $Root ".opencode/opencode.json"
  $cfgc = Join-Path $Root ".opencode/opencode.jsonc"
  $path = $null
  if (Test-Path $cfg) { $path = $cfg } elseif (Test-Path $cfgc) { $path = $cfgc }
  if (-not $path) {
    $path = $cfg
    $text = "{" + "`n" + '  "plugins": ["*", "-local.serial-subagents", "-local.loop-breaker"]' + "`n" + "}" + "`n"
    Write-Utf8NoBom $path $text
    Write-Host "Created config with plugin disables: $path"
    return
  }
  $raw = [System.IO.File]::ReadAllText($path)
  $entries = @('"-local.serial-subagents"', '"-local.loop-breaker"')
  if ($raw -match '"plugins"\s*:') {
    $missing = @($entries | Where-Object { $raw -notmatch [regex]::Escape($_) })
    if ($missing.Count -gt 0) {
      $list = ($missing -join ", ")
      $raw = [regex]::Replace($raw, '"plugins"\s*:\s*\[', '"plugins": [' + $list + ', ', 1)
      Write-Utf8NoBom $path $raw
      Write-Host "Added plugin disables to: $path"
    } else {
      Write-Host "Plugin disables already present: $path"
    }
    return
  }
  $insert = '  "plugins": ["*", "-local.serial-subagents", "-local.loop-breaker"],' + "`n"
  $idx = $raw.LastIndexOf("}")
  if ($idx -lt 0) { throw "Cannot locate config closing brace: $path" }
  $raw = $raw.Substring(0, $idx) + $insert + $raw.Substring($idx)
  Write-Utf8NoBom $path $raw
  Write-Host "Disabled legacy plugins in: $path"
}

$nodeVersion = (& node --version 2>$null)
if ($LASTEXITCODE -ne 0) {
  throw "Node.js is required. OpenCode v2 with Node 24+ is recommended."
}

$pluginsDir = Join-Path $ProjectRoot ".opencode/plugins"
$governorDir = Join-Path $ProjectRoot ".opencode/governor"
$pluginFile = Join-Path $pluginsDir "opencode-governor.ts"
$policyFile = Join-Path $governorDir "governor.policy.json"
$configFile = Join-Path $governorDir "opencode.sample.jsonc"
$agentsSampleFile = Join-Path $ProjectRoot "AGENTS.sample.md"

foreach ($dir in @($pluginsDir, $governorDir)) {
  if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
}

Backup-LegacyFiles $ProjectRoot $pluginsDir $governorDir

$relative = Get-ImportSpecifier $pluginsDir (Join-Path $Bundle "src/plugin.ts")
$pluginContent = @(
  "// Generated by opencode-governor/install.ps1. Edit files in the bundle instead."
  "export { default } from `"$relative`";"
) -join "`n"

if (Test-Path $pluginFile) {
  $existing = Get-Content $pluginFile -Raw
  if ($existing -match [regex]::Escape($relative)) {
    Write-Host "Already installed: $pluginFile"
  } elseif (-not $Force) {
    throw "$pluginFile exists and was not generated by this installer. Pass -Force to overwrite."
  }
}
Write-Utf8NoBom $pluginFile $pluginContent
Write-Host "Installed: $pluginFile"

Copy-Item -Path (Join-Path $Bundle "governor.policy.json") -Destination $policyFile -Force
Write-Host "Installed: $policyFile"

$readme = @(
  "# Governor runtime files"
  ""
  "Generated by the single-folder installer. Edit the bundle, not these files."
  ""
  "- ``plugins/opencode-governor.ts`` loads the plugin source from the bundle."
  "- ``governor.policy.json`` is the active policy (also editable at the bundle root)."
  "- ``governor/backups/<timestamp>/`` holds backed-up zips and legacy plugin sources."
  "- Legacy plugins are disabled in ``.opencode/opencode.json``; source files are kept."
  "- ``dependencies.json`` is rewritten at startup with detected plugins/MCP servers."
  "- ``artifacts/`` and ``checkpoints/`` hold truncated tool output and resume points."
  ""
  "Run ``node <bundle>/bin/governor.mjs deps`` to inspect dependencies."
) -join "`n"
Write-Utf8NoBom (Join-Path $governorDir "README.md") $readme

if (-not (Test-Path $configFile)) {
  Copy-Item -Path (Join-Path $Bundle "config/opencode.jsonc") -Destination $configFile
  Write-Host "Installed sample (inactive): $configFile"
} elseif ($Force) {
  Copy-Item -Path (Join-Path $Bundle "config/opencode.jsonc") -Destination $configFile -Force
  Write-Host "Replaced sample (inactive): $configFile"
} else {
  Write-Host "Kept existing config: $configFile"
}

if (-not (Test-Path $agentsSampleFile)) {
  Copy-Item -Path (Join-Path $Bundle "config/AGENTS.sample.md") -Destination $agentsSampleFile
  Write-Host "Installed inactive sample: $agentsSampleFile"
} elseif ($Force) {
  Copy-Item -Path (Join-Path $Bundle "config/AGENTS.sample.md") -Destination $agentsSampleFile -Force
  Write-Host "Replaced inactive sample: $agentsSampleFile"
} else {
  Write-Host "Kept existing sample: $agentsSampleFile"
}
Write-Host "  NOTE: AGENTS.sample.md is INACTIVE; copy or rename it to AGENTS.md to take effect."

Disable-LegacyPlugins $ProjectRoot

Write-Host ""
Write-Host "Detected $nodeVersion"
Write-Host "Install complete. Next steps:"
Write-Host "  1. Restart OpenCode so plugins are reloaded."
Write-Host "  2. Verify: node <bundle>/bin/governor.mjs policy validate"
Write-Host "  3. Verify: node <bundle>/bin/governor.mjs deps"
Write-Host "  4. Verify: node <bundle>/bin/governor.mjs inspect list"
Write-Host "  5. Keep DCP, opencode-mem and superpowers enabled in .opencode/opencode.jsonc."
Write-Host "  6. AGENTS.sample.md is inactive; copy/rename to AGENTS.md to take effect."
