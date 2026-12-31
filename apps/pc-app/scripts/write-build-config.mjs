#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  LOCALE_DEFAULT_SERVERS_ENV_VAR,
  PRIMARY_DEFAULT_SERVER_ORIGIN,
  parseLocaleDefaultServers,
  resolveLocaleDefaultServers,
} from '../../../shared/locale-default-servers.ts';
import { writePcAppSharedApiKeyBindJson } from '../src/shared-api-key-bind.ts';
import { writePcAppSharedUpdaterJson } from '../src/shared-pc-app-updater.ts';
import { writePcAppSharedGlobalVoiceJson } from '../src/shared-pc-voice-global.ts';
import { writePcAppSharedLocalAutomationJson } from '../src/shared-local-automation.ts';
import { writePcAppSharedScreenCaptureJson } from '../src/shared-pc-screen-capture.ts';
import { writePcAppSharedImcodesVersionCjs } from '../src/shared-imcodes-version.ts';
import { writePcAppSharedMacosDaemonLaunchCjs } from '../src/shared-macos-daemon-launch.ts';

const GLOBAL_VOICE_PRELOAD_PLACEHOLDERS = Object.freeze({
  setEnginePreference: '__IMCODES_SHARED_GLOBAL_VOICE_SET_ENGINE_PREFERENCE__',
  globalDictationCommand: '__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_COMMAND__',
  globalDictationEvent: '__IMCODES_SHARED_GLOBAL_VOICE_GLOBAL_DICTATION_EVENT__',
  ackGlobalDictation: '__IMCODES_SHARED_GLOBAL_VOICE_ACK_GLOBAL_DICTATION__',
});

const LOCAL_AUTOMATION_PRELOAD_PLACEHOLDERS = Object.freeze({
  getState: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_STATE__',
  updateConfig: '__IMCODES_SHARED_LOCAL_AUTOMATION_UPDATE_CONFIG__',
  upsertRule: '__IMCODES_SHARED_LOCAL_AUTOMATION_UPSERT_RULE__',
  deleteRule: '__IMCODES_SHARED_LOCAL_AUTOMATION_DELETE_RULE__',
  refreshDevices: '__IMCODES_SHARED_LOCAL_AUTOMATION_REFRESH_DEVICES__',
  setProximityUnlockEnabled: '__IMCODES_SHARED_LOCAL_AUTOMATION_SET_PROXIMITY_UNLOCK_ENABLED__',
  getProximityPairQr: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_PROXIMITY_PAIR_QR__',
  clearProximityPairSecret: '__IMCODES_SHARED_LOCAL_AUTOMATION_CLEAR_PROXIMITY_PAIR_SECRET__',
  openBluetoothSettings: '__IMCODES_SHARED_LOCAL_AUTOMATION_OPEN_BLUETOOTH_SETTINGS__',
  testAction: '__IMCODES_SHARED_LOCAL_AUTOMATION_TEST_ACTION__',
  pairIosWifi: '__IMCODES_SHARED_LOCAL_AUTOMATION_PAIR_IOS_WIFI__',
  getPhoneForegroundApp: '__IMCODES_SHARED_LOCAL_AUTOMATION_GET_PHONE_FOREGROUND_APP__',
  changed: '__IMCODES_SHARED_LOCAL_AUTOMATION_CHANGED__',
  notifySession: '__IMCODES_SHARED_LOCAL_AUTOMATION_NOTIFY_SESSION__',
});

const SCREEN_CAPTURE_PRELOAD_PLACEHOLDERS = Object.freeze({
  getState: '__IMCODES_SHARED_SCREEN_CAPTURE_GET_STATE__',
  updateConfig: '__IMCODES_SHARED_SCREEN_CAPTURE_UPDATE_CONFIG__',
  startScreenshot: '__IMCODES_SHARED_SCREEN_CAPTURE_START_SCREENSHOT__',
  startRecording: '__IMCODES_SHARED_SCREEN_CAPTURE_START_RECORDING__',
  stopRecording: '__IMCODES_SHARED_SCREEN_CAPTURE_STOP_RECORDING__',
  checkPermission: '__IMCODES_SHARED_SCREEN_CAPTURE_CHECK_PERMISSION__',
  openPermissionSettings: '__IMCODES_SHARED_SCREEN_CAPTURE_OPEN_PERMISSION_SETTINGS__',
  syncTargetSessions: '__IMCODES_SHARED_SCREEN_CAPTURE_SYNC_TARGET_SESSIONS__',
  getCapabilities: '__IMCODES_SHARED_SCREEN_CAPTURE_GET_CAPABILITIES__',
  deliverCapture: '__IMCODES_SHARED_SCREEN_CAPTURE_DELIVER_CAPTURE__',
  readDeliveryFile: '__IMCODES_SHARED_SCREEN_CAPTURE_READ_DELIVERY_FILE__',
  deliveryProgress: '__IMCODES_SHARED_SCREEN_CAPTURE_DELIVERY_PROGRESS__',
  ackDelivery: '__IMCODES_SHARED_SCREEN_CAPTURE_ACK_DELIVERY__',
  changed: '__IMCODES_SHARED_SCREEN_CAPTURE_CHANGED__',
});

export function injectPreloadScreenCaptureChannels({
  preloadJsPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'preload.cjs'),
  jsonPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'shared-pc-screen-capture.json'),
} = {}) {
  const payload = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const channels = payload?.PC_APP_SCREEN_CAPTURE_CHANNELS;
  if (!channels || typeof channels !== 'object') {
    throw new Error(`Missing PC_APP_SCREEN_CAPTURE_CHANNELS in ${jsonPath}`);
  }
  let content = readFileSync(preloadJsPath, 'utf8');
  for (const [key, placeholder] of Object.entries(SCREEN_CAPTURE_PRELOAD_PLACEHOLDERS)) {
    const channel = channels[key];
    if (typeof channel !== 'string' || !channel.trim()) {
      throw new Error(`Missing PC_APP_SCREEN_CAPTURE_CHANNELS.${key} in ${jsonPath}`);
    }
    if (!content.includes(placeholder)) {
      throw new Error(`Missing placeholder ${placeholder} in ${preloadJsPath}`);
    }
    content = content.replaceAll(placeholder, channel);
  }
  writeFileSync(preloadJsPath, content, 'utf8');
  return content;
}

export function injectPreloadLocalAutomationChannels({
  preloadJsPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'preload.cjs'),
  jsonPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'shared-local-automation.json'),
} = {}) {
  const payload = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const channels = payload?.PC_APP_LOCAL_AUTOMATION_CHANNELS;
  if (!channels || typeof channels !== 'object') {
    throw new Error(`Missing PC_APP_LOCAL_AUTOMATION_CHANNELS in ${jsonPath}`);
  }
  let content = readFileSync(preloadJsPath, 'utf8');
  for (const [key, placeholder] of Object.entries(LOCAL_AUTOMATION_PRELOAD_PLACEHOLDERS)) {
    const channel = channels[key];
    if (typeof channel !== 'string' || !channel.trim()) {
      throw new Error(`Missing PC_APP_LOCAL_AUTOMATION_CHANNELS.${key} in ${jsonPath}`);
    }
    if (!content.includes(placeholder)) {
      throw new Error(`Missing placeholder ${placeholder} in ${preloadJsPath}`);
    }
    content = content.replaceAll(placeholder, channel);
  }
  writeFileSync(preloadJsPath, content, 'utf8');
  return content;
}

export function injectPreloadGlobalVoiceChannels({
  preloadJsPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'preload.cjs'),
  jsonPath = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'shared-pc-voice-global.json'),
} = {}) {
  const payload = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const channels = payload?.GLOBAL_VOICE_IPC_CHANNELS;
  if (!channels || typeof channels !== 'object') {
    throw new Error(`Missing GLOBAL_VOICE_IPC_CHANNELS in ${jsonPath}`);
  }
  let content = readFileSync(preloadJsPath, 'utf8');
  for (const [key, placeholder] of Object.entries(GLOBAL_VOICE_PRELOAD_PLACEHOLDERS)) {
    const channel = channels[key];
    if (typeof channel !== 'string' || !channel.trim()) {
      throw new Error(`Missing GLOBAL_VOICE_IPC_CHANNELS.${key} in ${jsonPath}`);
    }
    if (!content.includes(placeholder)) {
      throw new Error(`Missing placeholder ${placeholder} in ${preloadJsPath}`);
    }
    content = content.replaceAll(placeholder, channel);
  }
  writeFileSync(preloadJsPath, content, 'utf8');
  return content;
}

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
  [int]$TimeoutMs = 30000,
  [string]$TestStateDir = ''
)

$ErrorActionPreference = 'Stop'
if ($TimeoutMs -le 0) { $TimeoutMs = 30000 }

$onWindows = ($env:OS -eq 'Windows_NT') -or ($IsWindows -eq $true)
$isIsolatedTest = -not [string]::IsNullOrWhiteSpace($TestStateDir)

$programDataDir = if ($isIsolatedTest) {
  Join-Path $TestStateDir 'ProgramData'
} elseif (-not [string]::IsNullOrWhiteSpace($env:ProgramData)) {
  $env:ProgramData
} else {
  'C:\\ProgramData'
}

$credPaths = @(
  (Join-Path (Join-Path (Join-Path $programDataDir 'IM.codes') 'node') 'credential.json'),
  (Join-Path (Join-Path $programDataDir 'imcodes-node') 'credential.json')
)

$hasCred = $false
foreach ($cp in $credPaths) {
  if (Test-Path -LiteralPath $cp) {
    $hasCred = $true
    break
  }
}

function Get-ControlledNodeRegView {
  if ([Environment]::Is64BitOperatingSystem) {
    return [Microsoft.Win32.RegistryView]::Registry64
  }
  return [Microsoft.Win32.RegistryView]::Registry32
}
$regSubKey = 'Software\\IM.codes\\ControlledNode'
$regValueName = 'EdgeInstallPending'

$testProtectedDir = if ($isIsolatedTest) { Join-Path $TestStateDir 'protected-hklm' } else { '' }
$testPendingFile = if ($isIsolatedTest) { Join-Path $testProtectedDir 'edge-install.pending' } else { '' }

function Test-NoReparsePoint([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return $true }
  $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop
  return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)
}

function Read-PendingMarker {
  if ($isIsolatedTest) {
    if (-not (Test-NoReparsePoint $testProtectedDir) -or -not (Test-NoReparsePoint $testPendingFile)) {
      return $false
    }
    return (Test-Path -LiteralPath $testPendingFile -PathType Leaf)
  }
  $hklm = $null
  $sub = $null
  try {
    $regView = Get-ControlledNodeRegView
    $hklm = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $regView)
    $sub = $hklm.OpenSubKey($regSubKey, $false)
    if ($null -eq $sub) { return $false }
    $val = $sub.GetValue($regValueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    return ($val -eq '1')
  } catch {
    return $false
  } finally {
    if ($null -ne $sub) { $sub.Dispose() }
    if ($null -ne $hklm) { $hklm.Dispose() }
  }
}

function Write-PendingMarker {
  if ($isIsolatedTest) {
    if (-not (Test-NoReparsePoint $testProtectedDir)) {
      throw "Refusing reparse point at $testProtectedDir"
    }
    if (-not (Test-Path -LiteralPath $testProtectedDir)) {
      New-Item -ItemType Directory -Path $testProtectedDir -Force | Out-Null
    }
    if (-not (Test-NoReparsePoint $testProtectedDir) -or -not (Test-NoReparsePoint $testPendingFile)) {
      throw "Refusing reparse point at $testPendingFile"
    }
    [System.IO.File]::WriteAllText($testPendingFile, "1\`n", [System.Text.UTF8Encoding]::new($false))
    if (-not (Read-PendingMarker)) {
      throw 'Failed to verify isolated pending marker'
    }
    return
  }
  $hklm = $null
  $sub = $null
  try {
    $regView = Get-ControlledNodeRegView
    $hklm = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $regView)
    $sub = $hklm.CreateSubKey($regSubKey, $true)
    if ($null -eq $sub) { throw "Failed to open HKLM\\\\$regSubKey" }
    $sub.SetValue($regValueName, '1', [Microsoft.Win32.RegistryValueKind]::String)
    $sub.Flush()
    $confirmed = $sub.GetValue($regValueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ($confirmed -ne '1') {
      throw "Failed to verify HKLM\\\\$regSubKey\\\\$regValueName"
    }
  } finally {
    if ($null -ne $sub) { $sub.Dispose() }
    if ($null -ne $hklm) { $hklm.Dispose() }
  }
}

function Clear-PendingMarker {
  if ($isIsolatedTest) {
    Remove-Item -LiteralPath $testPendingFile -Force -ErrorAction SilentlyContinue
    try {
      if ((Test-Path -LiteralPath $testProtectedDir) -and ((Get-ChildItem -LiteralPath $testProtectedDir -Force | Measure-Object).Count -eq 0)) {
        Remove-Item -LiteralPath $testProtectedDir -Force -ErrorAction SilentlyContinue
      }
    } catch {
    }
    return
  }
  $hklm = $null
  $sub = $null
  try {
    $regView = Get-ControlledNodeRegView
    $hklm = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $regView)
    $sub = $hklm.OpenSubKey($regSubKey, $true)
    if ($null -ne $sub) {
      $sub.DeleteValue($regValueName, $false)
      $isEmpty = ($sub.ValueCount -eq 0 -and $sub.SubKeyCount -eq 0)
      $sub.Dispose()
      $sub = $null
      if ($isEmpty) {
        $hklm.DeleteSubKey($regSubKey, $false)
      }
    }
  } catch {
  } finally {
    if ($null -ne $sub) { $sub.Dispose() }
    if ($null -ne $hklm) { $hklm.Dispose() }
  }
}

$hasPending = Read-PendingMarker
if ($hasCred -and -not $hasPending) {
  Write-Output 'Existing controlled-node credential detected; skipping controlled-node installation.'
  exit 0
}

try {
  Write-PendingMarker
} catch {
  Write-Output ("Failed to persist controlled-node pending marker; skipping controlled-node installation: " + $_.Exception.Message)
  exit 1
}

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
    Clear-PendingMarker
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
  writePcAppSharedApiKeyBindJson({
    outFile: join(dirname(outFile), 'src', 'shared-api-key-bind.json'),
    cjsOutFile: join(dirname(outFile), 'src', 'shared-api-key-bind.cjs'),
  });
  writePcAppSharedUpdaterJson({
    outFile: join(dirname(outFile), 'src', 'shared-pc-app-updater.json'),
    cjsOutFile: join(dirname(outFile), 'src', 'shared-pc-app-updater.cjs'),
  });
  writePcAppSharedGlobalVoiceJson({
    outFile: join(dirname(outFile), 'src', 'shared-pc-voice-global.json'),
    cjsOutFile: join(dirname(outFile), 'src', 'shared-pc-voice-global.cjs'),
  });
  writePcAppSharedLocalAutomationJson({
    outFile: join(dirname(outFile), 'src', 'shared-local-automation.json'),
    cjsOutFile: join(dirname(outFile), 'src', 'shared-local-automation.cjs'),
  });
  writePcAppSharedScreenCaptureJson({
    outFile: join(dirname(outFile), 'src', 'shared-pc-screen-capture.json'),
    cjsOutFile: join(dirname(outFile), 'src', 'shared-pc-screen-capture.cjs'),
  });
  writePcAppSharedImcodesVersionCjs({
    outFile: join(dirname(outFile), 'src', 'shared-imcodes-version.cjs'),
  });
  writePcAppSharedMacosDaemonLaunchCjs({
    outFile: join(dirname(outFile), 'src', 'shared-macos-daemon-launch.cjs'),
  });
  return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--inject-preload')) {
    injectPreloadGlobalVoiceChannels();
    injectPreloadLocalAutomationChannels();
    injectPreloadScreenCaptureChannels();
    const rendererSrc = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), '..', 'src', 'capture-overlay-renderer.js');
    const rendererDest = join(dirname(DEFAULT_PC_APP_BUILD_CONFIG_PATH), 'src', 'capture-overlay-renderer.js');
    mkdirSync(dirname(rendererDest), { recursive: true });
    writeFileSync(rendererDest, readFileSync(rendererSrc, 'utf8'), 'utf8');
  } else {
    writePcAppBuildConfig();
  }
}
