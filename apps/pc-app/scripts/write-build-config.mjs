#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  LOCALE_DEFAULT_SERVERS_ENV_VAR,
  PRIMARY_DEFAULT_SERVER_ORIGIN,
  parseLocaleDefaultServers,
  resolveLocaleDefaultServers,
} from '../../../shared/locale-default-servers.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const PC_APP_DIR = resolve(SCRIPT_DIR, '..');
export const DEFAULT_PC_APP_BUILD_CONFIG_PATH = join(PC_APP_DIR, 'dist', 'build-config.json');
const SAFE_INI_KEY_RE = /^[a-z0-9-]+$/u;
const STANDARD_LOCALE_PROBES = Object.freeze([
  'zh',
  'zh-cn',
  'zh-sg',
  'zh-hans',
  'zh-hans-cn',
  'zh-tw',
  'zh-hk',
  'zh-mo',
  'zh-hant',
  'zh-hant-tw',
  'zh-hant-hk',
]);

export function parseLocaleDefaultServersFromEnv(
  env = process.env,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
) {
  const raw = env[LOCALE_DEFAULT_SERVERS_ENV_VAR] ?? env.VITE_LOCALE_DEFAULT_SERVERS;
  return parseLocaleDefaultServers(raw, { onWarning });
}

export function renderLocaleServersIni(localeDefaultServers) {
  const entries = new Map();
  entries.set('default', PRIMARY_DEFAULT_SERVER_ORIGIN);

  for (const rule of Array.isArray(localeDefaultServers) ? localeDefaultServers : []) {
    if (!rule || typeof rule.url !== 'string' || !Array.isArray(rule.locales)) continue;
    for (const rawLoc of rule.locales) {
      const key = String(rawLoc).trim().toLowerCase().replace(/_/gu, '-');
      if (!SAFE_INI_KEY_RE.test(key) || key === 'default' || entries.has(key)) continue;
      entries.set(key, rule.url);
    }
  }

  for (const probe of STANDARD_LOCALE_PROBES) {
    if (entries.has(probe)) continue;
    const matched = resolveLocaleDefaultServers(localeDefaultServers, probe);
    if (matched.length > 0) {
      entries.set(probe, matched[0].url);
    }
  }

  const lines = ['[servers]'];
  for (const [key, url] of entries) {
    lines.push(`${key}=${url}`);
  }
  return `${lines.join('\n')}\n`;
}

export function writeLocaleServersIni({
  env = process.env,
  localeDefaultServers,
  outFile,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
}) {
  if (!outFile) {
    throw new Error('writeLocaleServersIni requires outFile');
  }
  const rules = Array.isArray(localeDefaultServers)
    ? localeDefaultServers
    : parseLocaleDefaultServersFromEnv(env, onWarning);
  const content = renderLocaleServersIni(rules);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, content, 'utf8');
  return content;
}

export function renderWindowsEdgeInstallPs1() {
  return `param(
  [Parameter(Mandatory = $true)][string]$EdgeExe,
  [Parameter(Mandatory = $true)][string]$ServerUrl,
  [int]$TimeoutMs = 30000
)

$ErrorActionPreference = 'Stop'
if ($TimeoutMs -le 0) { $TimeoutMs = 30000 }

$onWindows = ($env:OS -eq 'Windows_NT') -or ($IsWindows -eq $true)
$rootPrefix = $env:IMCODES_ISOLATED_ROOT
$programDataDir = if (-not [string]::IsNullOrWhiteSpace($rootPrefix)) {
  Join-Path $rootPrefix 'ProgramData'
} elseif (-not [string]::IsNullOrWhiteSpace($env:ProgramData)) {
  $env:ProgramData
} else {
  'C:\\ProgramData'
}

$credPaths = @(
  (Join-Path (Join-Path (Join-Path $programDataDir 'IM.codes') 'node') 'credential.json'),
  (Join-Path (Join-Path $programDataDir 'imcodes-node') 'credential.json')
)
$pendingDir = Join-Path $programDataDir 'imcodes-pc-app'
$pendingFile = Join-Path $pendingDir 'edge-install.pending'

function Test-NoReparsePoint([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $true }
  $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
  return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)
}

$hasCred = $false
foreach ($cp in $credPaths) {
  if (Test-Path -LiteralPath $cp) {
    $hasCred = $true
    break
  }
}

$hasPending = Test-Path -LiteralPath $pendingFile
if (-not $hasPending -and $onWindows -and [string]::IsNullOrWhiteSpace($rootPrefix)) {
  foreach ($regPath in @(
    'HKLM:\\Software\\IM.codes\\ControlledNode',
    'HKLM:\\Software\\WOW6432Node\\IM.codes\\ControlledNode'
  )) {
    try {
      $regVal = (Get-ItemProperty -LiteralPath $regPath -Name 'EdgeInstallPending' -ErrorAction SilentlyContinue).EdgeInstallPending
      if ($regVal -eq '1') {
        $hasPending = $true
        break
      }
    } catch {
    }
  }
}

if ($hasCred -and -not $hasPending) {
  Write-Output 'Existing controlled-node credential detected; skipping controlled-node installation.'
  exit 0
}

if (-not (Test-NoReparsePoint $pendingDir)) {
  throw "Refusing reparse point at $pendingDir"
}
if (-not (Test-Path -LiteralPath $pendingDir)) {
  New-Item -ItemType Directory -Path $pendingDir -Force | Out-Null
  if ($onWindows -and [string]::IsNullOrWhiteSpace($rootPrefix)) {
    & icacls $pendingDir /inheritance:r /grant '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' 2>$null | Out-Null
  }
}
if (-not (Test-NoReparsePoint $pendingDir) -or -not (Test-NoReparsePoint $pendingFile)) {
  throw "Refusing reparse point at $pendingFile"
}
[System.IO.File]::WriteAllText($pendingFile, "pending\`n", [System.Text.UTF8Encoding]::new($false))

$outFile = [System.IO.Path]::GetTempFileName()
$errFile = [System.IO.Path]::GetTempFileName()
$hasPrevOnboarding = Test-Path Env:IMCODES_SKIP_POST_INSTALL_ONBOARDING
$prevOnboarding = if ($hasPrevOnboarding) { $env:IMCODES_SKIP_POST_INSTALL_ONBOARDING } else { $null }
$proc = $null

function Write-BoundedLog($label, $path) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  $lines = Get-Content -LiteralPath $path -TotalCount 20 -ErrorAction SilentlyContinue
  if ($lines) {
    Write-Output "[imcodes-edge $label]"
    foreach ($line in $lines) {
      if ($null -ne $line -and $line.Length -gt 512) {
        Write-Output ($line.Substring(0, 512) + '...')
      } else {
        Write-Output $line
      }
    }
  }
}

try {
  $env:IMCODES_SKIP_POST_INSTALL_ONBOARDING = '1'
  $argList = @('install', '--anonymous', '--server-url', $ServerUrl, '--with-remote-desktop', '--json')
  $startParams = @{
    FilePath = $EdgeExe
    ArgumentList = $argList
    RedirectStandardOutput = $outFile
    RedirectStandardError = $errFile
    PassThru = $true
  }
  if ($onWindows) {
    $startParams['WindowStyle'] = 'Hidden'
  }
  $proc = Start-Process @startParams
  $null = $proc.Handle

  $finished = $proc.WaitForExit($TimeoutMs)
  if (-not $finished) {
    if ($onWindows) {
      & taskkill /PID $proc.Id /T /F 2>$null | Out-Null
    }
    try {
      if (-not $proc.HasExited) {
        if ($PSVersionTable.PSVersion.Major -ge 7) {
          $proc.Kill($true)
        } else {
          $proc.Kill()
        }
      }
    } catch {
    }
    try { [void]$proc.WaitForExit(2000) } catch {}
    Write-BoundedLog 'stdout' $outFile
    Write-BoundedLog 'stderr' $errFile
    Write-Output "Controlled-node setup timed out after \${TimeoutMs}ms."
    exit 124
  }

  $proc.WaitForExit()
  $code = $proc.ExitCode
  Write-BoundedLog 'stdout' $outFile
  Write-BoundedLog 'stderr' $errFile
  $exitInt = if ($null -eq $code) { 0 } else { [int]$code }
  if ($exitInt -eq 0) {
    Remove-Item -LiteralPath $pendingFile -Force -ErrorAction SilentlyContinue
    try {
      if ((Test-Path -LiteralPath $pendingDir) -and ((Get-ChildItem -LiteralPath $pendingDir -Force | Measure-Object).Count -eq 0)) {
        Remove-Item -LiteralPath $pendingDir -Force -ErrorAction SilentlyContinue
      }
    } catch {
    }
  }
  exit $exitInt
} finally {
  if ($hasPrevOnboarding) {
    $env:IMCODES_SKIP_POST_INSTALL_ONBOARDING = $prevOnboarding
  } else {
    Remove-Item Env:IMCODES_SKIP_POST_INSTALL_ONBOARDING -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
}
`;
}

export function writeWindowsEdgeInstallPs1({ outFile }) {
  if (!outFile) {
    throw new Error('writeWindowsEdgeInstallPs1 requires outFile');
  }
  const content = renderWindowsEdgeInstallPs1();
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, content, 'utf8');
  return content;
}

export function writePcAppBuildConfig({
  env = process.env,
  outFile = DEFAULT_PC_APP_BUILD_CONFIG_PATH,
  onWarning = (msg) => console.warn(`[pc-app build] ${msg}`),
} = {}) {
  const localeDefaultServers = parseLocaleDefaultServersFromEnv(env, onWarning);
  const payload = { localeDefaultServers };
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writePcAppBuildConfig();
}
