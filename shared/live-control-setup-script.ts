/**
 * Shared cross-platform MiniCPM-o probe, deploy, control, and one-line command
 * generator reused identically by the server setup API and the `imcodes` CLI.
 *
 * Security invariants:
 * - Every interpolated input (installDir, port, mirror, quant, action, os) is
 *   strictly allowlist-validated before emitting any shell or PowerShell code.
 * - Scripts never touch existing manual installations outside `installDir` or
 *   the host's `cc.imcodes.node` / `IM.codes.app` binaries.
 * - Deploy runs detached in the background and reports structured progress via
 *   `<installDir>/setup-state.json` and `<installDir>/setup.log`.
 */
import {
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  validateLiveControlP2pLocalPort,
} from './live-control-p2p.js';

export const LIVE_CONTROL_SETUP_PROBE_MARKER = '__IMCODES_LC_PROBE__' as const;
export const LIVE_CONTROL_SETUP_CONTROL_MARKER = '__IMCODES_LC_CTRL__' as const;
export const LIVE_CONTROL_SETUP_DEPLOY_MARKER = '__IMCODES_LC_DEPLOY__' as const;

export const LIVE_CONTROL_SETUP_PATH = '/api/live-control/setup' as const;
export const LIVE_CONTROL_SETUP_PROBE_PATH = '/api/live-control/setup/probe' as const;
export const LIVE_CONTROL_SETUP_DEPLOY_PATH = '/api/live-control/setup/deploy' as const;
export const LIVE_CONTROL_SETUP_CONTROL_PATH = '/api/live-control/setup/control' as const;

export const LIVE_CONTROL_SETUP_MIRRORS = ['modelscope', 'huggingface'] as const;
export type LiveControlSetupMirror = (typeof LIVE_CONTROL_SETUP_MIRRORS)[number];

export const LIVE_CONTROL_SETUP_QUANTS = ['Q4_K_M', 'Q5_K_M', 'Q8_0'] as const;
export type LiveControlSetupQuant = (typeof LIVE_CONTROL_SETUP_QUANTS)[number];

export const LIVE_CONTROL_SETUP_OS_TYPES = ['darwin', 'linux', 'win32'] as const;
export type LiveControlSetupOs = (typeof LIVE_CONTROL_SETUP_OS_TYPES)[number];

export const LIVE_CONTROL_SETUP_ACTIONS = ['start', 'stop', 'restart', 'status'] as const;
export type LiveControlSetupAction = (typeof LIVE_CONTROL_SETUP_ACTIONS)[number];

export const LIVE_CONTROL_SETUP_DEFAULT_DIR_POSIX = '~/.imcodes/minicpm-o' as const;
export const LIVE_CONTROL_SETUP_DEFAULT_DIR_WIN = '%USERPROFILE%/.imcodes/minicpm-o' as const;
export const LIVE_CONTROL_SETUP_DEFAULT_QUANT: LiveControlSetupQuant = 'Q4_K_M';
export const LIVE_CONTROL_SETUP_DEFAULT_MIRROR: LiveControlSetupMirror = 'modelscope';
export const LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT = 8067;
export const LIVE_CONTROL_SETUP_WORKER_PORT = 22465;
export const LIVE_CONTROL_SETUP_BACKEND_PORT = 19095;

export const LIVE_CONTROL_SETUP_QUANT_INFO: Readonly<Record<LiveControlSetupQuant, { approxGb: number; fileName: string }>> = Object.freeze({
  Q4_K_M: { approxGb: 20, fileName: 'MiniCPM-o-5_5-Q4_K_M.gguf' },
  Q5_K_M: { approxGb: 24, fileName: 'MiniCPM-o-5_5-Q5_K_M.gguf' },
  Q8_0: { approxGb: 34, fileName: 'MiniCPM-o-5_5-Q8_0.gguf' },
});

const SAFE_POSIX_DIR_RE = /^(?:~\/|\/)[A-Za-z0-9._/@+-]+$/;
const SAFE_WIN_DIR_RE = /^(?:%USERPROFILE%[\\/]|[A-Za-z]:[\\/])[A-Za-z0-9._/\\@+\- ]+$/;
// Reject shell metacharacters, quotes, backticks, variables (except leading ~ or %USERPROFILE%), newlines.
const FORBIDDEN_PATH_CHARS_RE = /[`$&;|<>'"\r\n\t*?[\]{}()!]/;

const MODELSCOPE_REPO_ID = 'OpenBMB/MiniCPM-o-5_5-gguf';
const HUGGINGFACE_REPO_ID = 'openbmb/MiniCPM-o-5_5-gguf';
const LLAMA_OMNI_REPO_URL = 'https://github.com/tc-mb/llama.cpp-omni.git';
const MINICPM_DEMO_REPO_URL = 'https://github.com/OpenBMB/MiniCPM-o-Demo.git';

export interface LiveControlSetupState {
  phase: 'idle' | 'preflight' | 'dependencies' | 'clone' | 'build' | 'download' | 'start' | 'verify' | 'ready' | 'failed' | 'stopped';
  percent: number;
  message: string;
  updatedAt: string;
  pid?: number | null;
  error?: string | null;
  port?: number;
  quant?: LiveControlSetupQuant;
  mirror?: LiveControlSetupMirror;
  installDir?: string;
}

export interface LiveControlSetupHardwareInfo {
  os: string;
  arch: string;
  cpu: string | null;
  gpu: string | null;
  memoryBytes: number | null;
  diskFreeBytes: number | null;
  accelerator: 'metal' | 'cuda' | 'cpu' | 'unknown';
}

export interface LiveControlSetupHealthInfo {
  ok: boolean;
  status: string | null;
  workers: number | null;
  availableWorkers: number | null;
  raw?: string | null;
}

export interface LiveControlSetupProbeResult {
  ok: boolean;
  port: number;
  installDir: string;
  hardware: LiveControlSetupHardwareInfo;
  health: LiveControlSetupHealthInfo;
  processes: string[];
  setupState: LiveControlSetupState | null;
  logTail: string[];
}

export function normalizeSetupOs(raw: string | null | undefined): LiveControlSetupOs {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower.startsWith('win')) return 'win32';
  if (lower.startsWith('mac') || lower.includes('darwin')) return 'darwin';
  return 'linux';
}

export function defaultSetupInstallDir(os: LiveControlSetupOs): string {
  return os === 'win32' ? LIVE_CONTROL_SETUP_DEFAULT_DIR_WIN : LIVE_CONTROL_SETUP_DEFAULT_DIR_POSIX;
}

export function validateSetupMirror(
  raw: unknown,
): { ok: true; mirror: LiveControlSetupMirror } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, mirror: LIVE_CONTROL_SETUP_DEFAULT_MIRROR };
  }
  if (typeof raw === 'string' && (LIVE_CONTROL_SETUP_MIRRORS as readonly string[]).includes(raw)) {
    return { ok: true, mirror: raw as LiveControlSetupMirror };
  }
  return { ok: false, error: 'mirror must be modelscope or huggingface' };
}

export function validateSetupQuant(
  raw: unknown,
): { ok: true; quant: LiveControlSetupQuant } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, quant: LIVE_CONTROL_SETUP_DEFAULT_QUANT };
  }
  if (typeof raw === 'string' && (LIVE_CONTROL_SETUP_QUANTS as readonly string[]).includes(raw)) {
    return { ok: true, quant: raw as LiveControlSetupQuant };
  }
  return { ok: false, error: 'quant must be Q4_K_M, Q5_K_M, or Q8_0' };
}

export function validateSetupAction(
  raw: unknown,
): { ok: true; action: LiveControlSetupAction } | { ok: false; error: string } {
  if (typeof raw === 'string' && (LIVE_CONTROL_SETUP_ACTIONS as readonly string[]).includes(raw)) {
    return { ok: true, action: raw as LiveControlSetupAction };
  }
  return { ok: false, error: 'action must be start, stop, restart, or status' };
}

export function validateSetupInstallDir(
  raw: unknown,
  os: LiveControlSetupOs,
): { ok: true; installDir: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, installDir: defaultSetupInstallDir(os) };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'installDir must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240) {
    return { ok: false, error: 'installDir length must be 1..240' };
  }
  if (trimmed.includes('..') || FORBIDDEN_PATH_CHARS_RE.test(trimmed)) {
    return { ok: false, error: 'installDir contains disallowed characters or traversal' };
  }
  if (os === 'win32') {
    if (!SAFE_WIN_DIR_RE.test(trimmed)) {
      return { ok: false, error: 'installDir must be an absolute or %USERPROFILE% Windows path' };
    }
    const stripped = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
    if (/^[A-Za-z]:$/.test(stripped) || stripped.toLowerCase() === '%userprofile%') {
      return { ok: false, error: 'installDir must point to a dedicated subdirectory' };
    }
    return { ok: true, installDir: stripped };
  }
  if (!SAFE_POSIX_DIR_RE.test(trimmed)) {
    return { ok: false, error: 'installDir must be an absolute or ~/ POSIX path' };
  }
  const stripped = trimmed.replace(/\/+$/, '');
  if (!stripped || stripped === '/' || stripped === '~') {
    return { ok: false, error: 'installDir must point to a dedicated subdirectory' };
  }
  return { ok: true, installDir: stripped };
}

export function validateSetupPort(
  raw: unknown,
): { ok: true; port: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, port: LIVE_CONTROL_P2P_DEFAULT_PORT };
  }
  return validateLiveControlP2pLocalPort(raw);
}

function posixExpandDirExpr(installDir: string): string {
  if (installDir.startsWith('~/')) {
    return `"$HOME/${installDir.slice(2)}"`;
  }
  return `'${installDir}'`;
}

function psExpandDirExpr(installDir: string): string {
  if (installDir.startsWith('%USERPROFILE%/')) {
    return `Join-Path $env:USERPROFILE '${installDir.slice('%USERPROFILE%/'.length)}'`;
  }
  return `'${installDir}'`;
}

function normalizeValidatedOptions(opts: {
  os?: string | null;
  port?: number;
  installDir?: string;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
}) {
  const os = normalizeSetupOs(opts.os);
  const portRes = validateSetupPort(opts.port);
  if (!portRes.ok) throw new Error(portRes.error);
  const dirRes = validateSetupInstallDir(opts.installDir, os);
  if (!dirRes.ok) throw new Error(dirRes.error);
  const mirrorRes = validateSetupMirror(opts.mirror);
  if (!mirrorRes.ok) throw new Error(mirrorRes.error);
  const quantRes = validateSetupQuant(opts.quant);
  if (!quantRes.ok) throw new Error(quantRes.error);
  return {
    os,
    port: portRes.port,
    installDir: dirRes.installDir,
    mirror: mirrorRes.mirror,
    quant: quantRes.quant,
  };
}

/**
 * Generates a read-only probe script detecting hardware, `127.0.0.1:<port>/health`,
 * active MiniCPM-o processes, `<installDir>/setup-state.json`, and log tail.
 */
export function buildMiniCpmProbeScript(opts: {
  os?: string | null;
  port?: number;
  installDir?: string;
} = {}): string {
  const cfg = normalizeValidatedOptions(opts);
  if (cfg.os === 'win32') {
    const dirExpr = psExpandDirExpr(cfg.installDir);
    return [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$dir = ${dirExpr}`,
      `$port = ${cfg.port}`,
      `$healthRaw = ''`,
      `try { $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing; $healthRaw = [string]$resp.Content } catch {}`,
      `$cpu = (Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name)`,
      `$mem = (Get-CimInstance Win32_ComputerSystem | Select-Object -First 1 -ExpandProperty TotalPhysicalMemory)`,
      `$drive = (Get-PSDrive -Name C -ErrorAction SilentlyContinue)`,
      `$diskFree = if ($drive) { [int64]$drive.Free } else { $null }`,
      `$gpu = ''`,
      `try { $gpu = (nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>$null | Select-Object -First 1) } catch {}`,
      `$procs = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'llama-omni|gateway\\.py|worker\\.py' } | Select-Object -First 8 | ForEach-Object { [string]$_.Name + ' ' + [string]$_.ProcessId })`,
      `$stateObj = $null`,
      `$statePath = Join-Path $dir 'setup-state.json'`,
      `if (Test-Path $statePath) { try { $stateObj = Get-Content -Raw -Path $statePath | ConvertFrom-Json } catch {} }`,
      `$logTail = @()`,
      `$logPath = Join-Path $dir 'setup.log'`,
      `if (Test-Path $logPath) { $logTail = @(Get-Content -Path $logPath -Tail 30) }`,
      `$payload = [ordered]@{ ok = $true; port = $port; installDir = $dir; os = 'win32'; arch = [string]$env:PROCESSOR_ARCHITECTURE; cpu = $cpu; gpu = $gpu; memoryBytes = $mem; diskFreeBytes = $diskFree; healthRaw = $healthRaw; processes = $procs; setupState = $stateObj; logTail = $logTail }`,
      `Write-Output ('${LIVE_CONTROL_SETUP_PROBE_MARKER}' + ($payload | ConvertTo-Json -Compress -Depth 6))`,
    ].join('; ');
  }

  const dirExpr = posixExpandDirExpr(cfg.installDir);
  return [
    'set +e',
    `LC_DIR=${dirExpr}`,
    `LC_PORT=${cfg.port}`,
    'LC_HEALTH=$(curl -fsS --max-time 3 "http://127.0.0.1:${LC_PORT}/health" 2>/dev/null || true)',
    'LC_OS=$(uname -s 2>/dev/null || echo unknown)',
    'LC_ARCH=$(uname -m 2>/dev/null || echo unknown)',
    'LC_CPU=""',
    'LC_MEM=""',
    'LC_GPU=""',
    'if [ "$LC_OS" = "Darwin" ]; then',
    '  LC_CPU=$(sysctl -n machdep.cpu.brand_string 2>/dev/null || true)',
    '  LC_MEM=$(sysctl -n hw.memsize 2>/dev/null || true)',
    '  if [ "$LC_ARCH" = "arm64" ]; then LC_GPU="${LC_CPU:-Apple Silicon} (Metal)"; fi',
    'else',
    '  LC_CPU=$(awk -F: "/model name/{gsub(/^ +/,\\"\\",\\$2); print \\$2; exit}" /proc/cpuinfo 2>/dev/null || true)',
    '  LC_MEM_KB=$(awk "/MemTotal/{print \\$2; exit}" /proc/meminfo 2>/dev/null || true)',
    '  if [ -n "$LC_MEM_KB" ]; then LC_MEM=$((LC_MEM_KB * 1024)); fi',
    '  if command -v nvidia-smi >/dev/null 2>&1; then LC_GPU=$(nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>/dev/null | head -n 1 || true); fi',
    'fi',
    'LC_DISK_TARGET="$HOME"',
    'if [ -d "$LC_DIR" ]; then LC_DISK_TARGET="$LC_DIR"; fi',
    'LC_DISK_KB=$(df -k "$LC_DISK_TARGET" 2>/dev/null | tail -n 1 | awk "{print \\$4}" || true)',
    'LC_DISK_BYTES=""',
    'if [ -n "$LC_DISK_KB" ] && [ "$LC_DISK_KB" -eq "$LC_DISK_KB" ] 2>/dev/null; then LC_DISK_BYTES=$((LC_DISK_KB * 1024)); fi',
    'LC_PROCS=$(ps aux 2>/dev/null | grep -E "llama-omni|gateway\\.py|worker\\.py" | grep -v grep | head -n 10 || true)',
    'LC_PY=$(command -v python3 || command -v python || true)',
    'if [ -n "$LC_PY" ]; then',
    `  LC_OS="$LC_OS" LC_ARCH="$LC_ARCH" LC_CPU="$LC_CPU" LC_GPU="$LC_GPU" LC_MEM="$LC_MEM" LC_DISK_BYTES="$LC_DISK_BYTES" LC_HEALTH="$LC_HEALTH" LC_PROCS="$LC_PROCS" LC_DIR="$LC_DIR" LC_PORT="$LC_PORT" "$LC_PY" - <<'__IMCODES_PROBE_PY__'`,
    'import json, os',
    'd = os.environ.get("LC_DIR", "")',
    'st = None',
    'try:',
    '    with open(os.path.join(d, "setup-state.json"), "r", encoding="utf-8") as f:',
    '        st = json.load(f)',
    'except Exception:',
    '    pass',
    'tail = []',
    'try:',
    '    with open(os.path.join(d, "setup.log"), "r", encoding="utf-8", errors="replace") as f:',
    '        tail = [line.rstrip("\\n") for line in f.readlines()[-30:]]',
    'except Exception:',
    '    pass',
    'mem = os.environ.get("LC_MEM", "")',
    'disk = os.environ.get("LC_DISK_BYTES", "")',
    'out = {',
    '    "ok": True,',
    '    "port": int(os.environ.get("LC_PORT", "8066")),',
    '    "installDir": d,',
    '    "os": os.environ.get("LC_OS", ""),',
    '    "arch": os.environ.get("LC_ARCH", ""),',
    '    "cpu": os.environ.get("LC_CPU", "") or None,',
    '    "gpu": os.environ.get("LC_GPU", "") or None,',
    '    "memoryBytes": int(mem) if mem.isdigit() else None,',
    '    "diskFreeBytes": int(disk) if disk.isdigit() else None,',
    '    "healthRaw": os.environ.get("LC_HEALTH", ""),',
    '    "processes": [line for line in os.environ.get("LC_PROCS", "").splitlines() if line.strip()],',
    '    "setupState": st,',
    '    "logTail": tail,',
    '}',
    `print("${LIVE_CONTROL_SETUP_PROBE_MARKER}" + json.dumps(out, ensure_ascii=False))`,
    '__IMCODES_PROBE_PY__',
    'else',
    `  printf '%s{"ok":true,"port":%s,"installDir":"%s","os":"%s","arch":"%s","healthRaw":"","processes":[],"setupState":null,"logTail":[]}\\n' '${LIVE_CONTROL_SETUP_PROBE_MARKER}' "$LC_PORT" "$LC_DIR" "$LC_OS" "$LC_ARCH"`,
    'fi',
  ].join('\n');
}

/**
 * Generates an idempotent, resumable, background-detached deploy script that
 * tracks progress in `<installDir>/setup-state.json` and `<installDir>/setup.log`.
 */
export function buildMiniCpmDeployScript(opts: {
  os?: string | null;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
  installDir?: string;
  port?: number;
} = {}): string {
  const cfg = normalizeValidatedOptions(opts);
  const quantInfo = LIVE_CONTROL_SETUP_QUANT_INFO[cfg.quant];
  const repoId = cfg.mirror === 'modelscope' ? MODELSCOPE_REPO_ID : HUGGINGFACE_REPO_ID;

  if (cfg.os === 'win32') {
    const dirExpr = psExpandDirExpr(cfg.installDir);
    return [
      `$ErrorActionPreference = 'Stop'`,
      `$dir = ${dirExpr}`,
      `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
      `$logPath = Join-Path $dir 'setup.log'`,
      `$statePath = Join-Path $dir 'setup-state.json'`,
      `$scriptPath = Join-Path $dir 'deploy.ps1'`,
      `$pidPath = Join-Path $dir 'deploy.pid'`,
      `function Write-LcState($phase, $pct, $msg, $err) { $obj = [ordered]@{ phase = $phase; percent = $pct; message = $msg; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); port = ${cfg.port}; quant = '${cfg.quant}'; mirror = '${cfg.mirror}'; installDir = $dir; error = $err }; $obj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -Path $statePath }`,
      `$body = @'\n$ErrorActionPreference = "Stop"\n$dir = "${cfg.installDir.replace(/\//g, '\\')}"\n$log = Join-Path $dir "setup.log"\n$state = Join-Path $dir "setup-state.json"\nfunction Set-State($phase,$pct,$msg,$err=$null){ @{phase=$phase;percent=$pct;message=$msg;updatedAt=(Get-Date).ToUniversalTime().ToString("o");port=${cfg.port};quant="${cfg.quant}";mirror="${cfg.mirror}";installDir=$dir;error=$err} | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -Path $state }\ntry {\n  Set-State "preflight" 5 "Checking prerequisites"\n  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw "git is required" }\n  if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) { throw "cmake is required" }\n  if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw "python is required" }\n  Set-State "clone" 20 "Cloning repositories"\n  if (-not (Test-Path (Join-Path $dir "llama.cpp-omni"))) { git clone --depth 1 "${LLAMA_OMNI_REPO_URL}" (Join-Path $dir "llama.cpp-omni") *>> $log }\n  if (-not (Test-Path (Join-Path $dir "MiniCPM-o-Demo"))) { git clone --depth 1 "${MINICPM_DEMO_REPO_URL}" (Join-Path $dir "MiniCPM-o-Demo") *>> $log }\n  Set-State "build" 40 "Building llama-omni-server (CUDA)"\n  cmake -S (Join-Path $dir "llama.cpp-omni") -B (Join-Path $dir "llama.cpp-omni/build") -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release *>> $log\n  cmake --build (Join-Path $dir "llama.cpp-omni/build") --config Release --target llama-omni-server -j *>> $log\n  Set-State "download" 65 "Downloading ${quantInfo.fileName} (${cfg.mirror})"\n  $modelDir = Join-Path $dir "models/${cfg.quant}"\n  New-Item -ItemType Directory -Force -Path $modelDir | Out-Null\n  python -m pip install -q ${cfg.mirror === 'modelscope' ? 'modelscope' : 'huggingface_hub'} *>> $log\n  ${cfg.mirror === 'modelscope' ? `python -c "from modelscope import snapshot_download; snapshot_download('${repoId}', local_dir=r'$modelDir', allow_patterns=['*${quantInfo.fileName}*','*mmproj*'])" *>> $log` : `python -c "from huggingface_hub import snapshot_download; snapshot_download('${repoId}', local_dir=r'$modelDir', allow_patterns=['*${quantInfo.fileName}*','*mmproj*'])" *>> $log`}\n  Set-State "ready" 100 "Model and runtime ready; run start to launch service"\n} catch {\n  Set-State "failed" 0 "Setup failed" ([string]$_.Exception.Message)\n  exit 1\n}\n'@`,
      `Set-Content -Encoding UTF8 -Path $scriptPath -Value $body`,
      `Write-LcState 'preflight' 2 'Launching detached installer' $null`,
      `$proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$scriptPath) -WindowStyle Hidden -PassThru`,
      `Set-Content -Encoding ASCII -Path $pidPath -Value ([string]$proc.Id)`,
      `Write-Output ('${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' + (@{ ok = $true; started = $true; pid = $proc.Id; installDir = $dir; port = ${cfg.port}; mirror = '${cfg.mirror}'; quant = '${cfg.quant}' } | ConvertTo-Json -Compress))`,
    ].join('; ');
  }

  const dirExpr = posixExpandDirExpr(cfg.installDir);
  const cmakeBackendFlag = cfg.os === 'darwin' ? '-DGGML_METAL=ON' : '-DGGML_CUDA=ON';
  const downloadSnippet = cfg.mirror === 'modelscope'
    ? `python3 -m pip install -q modelscope >>"$LOG" 2>&1 || true\n  "$VENV/bin/pip" install -q modelscope >>"$LOG" 2>&1\n  "$VENV/bin/python" -c "from modelscope import snapshot_download; snapshot_download('${repoId}', local_dir='$MODEL_DIR', allow_patterns=['*${cfg.quant}*','*mmproj*'])" >>"$LOG" 2>&1`
    : `"$VENV/bin/pip" install -q huggingface_hub >>"$LOG" 2>&1\n  "$VENV/bin/python" -c "from huggingface_hub import snapshot_download; snapshot_download('${repoId}', local_dir='$MODEL_DIR', allow_patterns=['*${cfg.quant}*','*mmproj*'])" >>"$LOG" 2>&1`;

  return [
    'set -eu',
    `LC_DIR=${dirExpr}`,
    'mkdir -p "$LC_DIR"',
    'LC_SCRIPT="$LC_DIR/deploy.sh"',
    'LC_LOG="$LC_DIR/setup.log"',
    'LC_STATE="$LC_DIR/setup-state.json"',
    'LC_PID_FILE="$LC_DIR/deploy.pid"',
    'if [ -f "$LC_PID_FILE" ]; then OLD_PID=$(cat "$LC_PID_FILE" 2>/dev/null || true); if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then',
    `  printf '%s{"ok":true,"started":false,"alreadyRunning":true,"pid":%s,"installDir":"%s","port":${cfg.port}}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$OLD_PID" "$LC_DIR"`,
    '  exit 0; fi; fi',
    'cat >"$LC_SCRIPT" <<\'__IMCODES_SETUP_EOF__\'',
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `LC_DIR=${dirExpr}`,
    `LC_PORT=${cfg.port}`,
    `LC_INTERNAL_PORT=${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}`,
    `LC_WORKER_PORT=${LIVE_CONTROL_SETUP_WORKER_PORT}`,
    `LC_BACKEND_PORT=${LIVE_CONTROL_SETUP_BACKEND_PORT}`,
    `LC_QUANT="${cfg.quant}"`,
    `LC_MIRROR="${cfg.mirror}"`,
    `LC_MODEL_FILE="${quantInfo.fileName}"`,
    'LOG="$LC_DIR/setup.log"',
    'STATE="$LC_DIR/setup-state.json"',
    'write_state() {',
    '  local phase="$1" pct="$2" msg="$3" err="${4:-}"',
    '  LC_P="$phase" LC_PCT="$pct" LC_M="$msg" LC_E="$err" LC_DIR="$LC_DIR" LC_PORT="$LC_PORT" LC_QUANT="$LC_QUANT" LC_MIRROR="$LC_MIRROR" python3 -c \'import datetime, json, os; obj={"phase":os.environ["LC_P"],"percent":int(os.environ["LC_PCT"]),"message":os.environ["LC_M"],"updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"pid":os.getpid(),"error":os.environ.get("LC_E") or None,"port":int(os.environ["LC_PORT"]),"quant":os.environ["LC_QUANT"],"mirror":os.environ["LC_MIRROR"],"installDir":os.environ["LC_DIR"]}; tmp=os.path.join(os.environ["LC_DIR"],"setup-state.json.tmp"); open(tmp,"w",encoding="utf-8").write(json.dumps(obj)); os.replace(tmp,os.path.join(os.environ["LC_DIR"],"setup-state.json"))\'',
    '}',
    'trap \'rc=$?; if [ "$rc" -ne 0 ]; then write_state "failed" 0 "Setup failed (exit $rc)" "exit_$rc"; fi\' EXIT',
    'write_state "preflight" 5 "Checking hardware and tools"',
    'command -v git >/dev/null || { echo "git is required" >>"$LOG"; exit 1; }',
    'command -v cmake >/dev/null || { echo "cmake is required" >>"$LOG"; exit 1; }',
    'command -v python3 >/dev/null || { echo "python3 is required" >>"$LOG"; exit 1; }',
    'write_state "dependencies" 15 "Preparing Python virtual environment"',
    'VENV="$LC_DIR/.venv"',
    'if [ ! -x "$VENV/bin/python" ]; then python3 -m venv "$VENV" >>"$LOG" 2>&1; fi',
    'write_state "clone" 25 "Cloning MiniCPM-o repositories"',
    'if [ ! -d "$LC_DIR/llama.cpp-omni/.git" ]; then git clone --depth 1 "' + LLAMA_OMNI_REPO_URL + '" "$LC_DIR/llama.cpp-omni" >>"$LOG" 2>&1; fi',
    'if [ ! -d "$LC_DIR/MiniCPM-o-Demo/.git" ]; then git clone --depth 1 "' + MINICPM_DEMO_REPO_URL + '" "$LC_DIR/MiniCPM-o-Demo" >>"$LOG" 2>&1; fi',
    'write_state "build" 40 "Building llama-omni-server"',
    'OMNI_BIN="$LC_DIR/llama.cpp-omni/build/bin/llama-omni-server"',
    'if [ ! -x "$OMNI_BIN" ]; then',
    `  cmake -S "$LC_DIR/llama.cpp-omni" -B "$LC_DIR/llama.cpp-omni/build" ${cmakeBackendFlag} -DCMAKE_BUILD_TYPE=Release >>"$LOG" 2>&1`,
    '  JOBS=$(command -v nproc >/dev/null && nproc || sysctl -n hw.ncpu 2>/dev/null || echo 4)',
    '  cmake --build "$LC_DIR/llama.cpp-omni/build" --target llama-omni-server -j "$JOBS" >>"$LOG" 2>&1',
    'fi',
    'write_state "download" 60 "Downloading model weights ($LC_MIRROR)"',
    'MODEL_DIR="$LC_DIR/models/MiniCPM-o-5_5-gguf"',
    'mkdir -p "$MODEL_DIR"',
    'if [ ! -f "$MODEL_DIR/$LC_MODEL_FILE" ]; then',
    `  ${downloadSnippet}`,
    'fi',
    'write_state "start" 82 "Starting MiniCPM-o services"',
    'if [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/requirements.txt" ]; then "$VENV/bin/pip" install -q -r "$LC_DIR/MiniCPM-o-Demo/cpp/requirements.txt" >>"$LOG" 2>&1 || true; fi',
    'mkdir -p "$LC_DIR/pids"',
    'export OMNI_HOST=127.0.0.1 LLAMA_MOE_CACHE=1',
    'MODEL_PATH=$(find "$MODEL_DIR" -maxdepth 2 -name "*$LC_QUANT*.gguf" | head -n 1 || true)',
    'if [ -n "$MODEL_PATH" ] && [ -x "$OMNI_BIN" ]; then',
    '  if [ -f "$LC_DIR/pids/llama.pid" ] && kill -0 "$(cat "$LC_DIR/pids/llama.pid")" 2>/dev/null; then true; else',
    '    nohup "$OMNI_BIN" -m "$MODEL_PATH" -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 --host 127.0.0.1 --port "$LC_BACKEND_PORT" >>"$LC_DIR/llama.log" 2>&1 </dev/null &',
    '    echo $! >"$LC_DIR/pids/llama.pid"',
    '  fi',
    'fi',
    'if [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" ]; then',
    '  if [ -f "$LC_DIR/pids/gateway.pid" ] && kill -0 "$(cat "$LC_DIR/pids/gateway.pid")" 2>/dev/null; then true; else',
    '    nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" --host 127.0.0.1 --port "$LC_PORT" --internal-host 127.0.0.1 --internal-port "$LC_INTERNAL_PORT" --http >>"$LC_DIR/gateway.log" 2>&1 </dev/null &',
    '    echo $! >"$LC_DIR/pids/gateway.pid"',
    '  fi',
    'fi',
    'if [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" ]; then',
    '  if [ -f "$LC_DIR/pids/worker.pid" ] && kill -0 "$(cat "$LC_DIR/pids/worker.pid")" 2>/dev/null; then true; else',
    '    nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" --host 127.0.0.1 --port "$LC_WORKER_PORT" --backend-server-url "http://127.0.0.1:$LC_BACKEND_PORT" --gateway-url "http://127.0.0.1:$LC_INTERNAL_PORT" --worker-id local-cpp >>"$LC_DIR/worker.log" 2>&1 </dev/null &',
    '    echo $! >"$LC_DIR/pids/worker.pid"',
    '  fi',
    'fi',
    'write_state "verify" 92 "Waiting for /health"',
    'for i in $(seq 1 60); do',
    '  if curl -fsS --max-time 2 "http://127.0.0.1:$LC_PORT/health" >/dev/null 2>&1; then',
    '    write_state "ready" 100 "MiniCPM-o is healthy and ready"',
    '    trap - EXIT',
    '    exit 0',
    '  fi',
    '  sleep 3',
    'done',
    'write_state "failed" 92 "Health check timed out" "health_timeout"',
    'trap - EXIT',
    'exit 1',
    '__IMCODES_SETUP_EOF__',
    'chmod +x "$LC_SCRIPT"',
    `LC_PORT=${cfg.port} LC_DIR="$LC_DIR" python3 -c 'import datetime,json,os; open(os.path.join(os.environ["LC_DIR"],"setup-state.json"),"w",encoding="utf-8").write(json.dumps({"phase":"preflight","percent":2,"message":"Launching detached installer","updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"port":int(os.environ["LC_PORT"]),"quant":"${cfg.quant}","mirror":"${cfg.mirror}","installDir":os.environ["LC_DIR"]}))' 2>/dev/null || true`,
    'nohup bash "$LC_SCRIPT" >>"$LC_LOG" 2>&1 </dev/null &',
    'LC_NEW_PID=$!',
    'echo "$LC_NEW_PID" >"$LC_PID_FILE"',
    `printf '%s{"ok":true,"started":true,"pid":%s,"installDir":"%s","port":${cfg.port},"mirror":"${cfg.mirror}","quant":"${cfg.quant}"}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$LC_NEW_PID" "$LC_DIR"`,
  ].join('\n');
}

/**
 * Generates a start/stop/restart/status script scoped strictly to `<installDir>/pids`.
 */
export function buildMiniCpmControlScript(opts: {
  os?: string | null;
  action: LiveControlSetupAction;
  installDir?: string;
  port?: number;
}): string {
  const actionRes = validateSetupAction(opts.action);
  if (!actionRes.ok) throw new Error(actionRes.error);
  const cfg = normalizeValidatedOptions(opts);
  const action = actionRes.action;

  if (cfg.os === 'win32') {
    const dirExpr = psExpandDirExpr(cfg.installDir);
    return [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$dir = ${dirExpr}`,
      `$pidsDir = Join-Path $dir 'pids'`,
      `$port = ${cfg.port}`,
      `$action = '${action}'`,
      `if ($action -eq 'stop' -or $action -eq 'restart') { Get-ChildItem -Path $pidsDir -Filter '*.pid' | ForEach-Object { $p = [int](Get-Content $_.FullName); if ($p -gt 0) { Stop-Process -Id $p -Force }; Remove-Item $_.FullName -Force } }`,
      `$healthRaw = ''`,
      `try { $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing; $healthRaw = [string]$resp.Content } catch {}`,
      `Write-Output ('${LIVE_CONTROL_SETUP_CONTROL_MARKER}' + (@{ ok = $true; action = $action; port = $port; installDir = $dir; healthRaw = $healthRaw } | ConvertTo-Json -Compress))`,
    ].join('; ');
  }

  const dirExpr = posixExpandDirExpr(cfg.installDir);
  return [
    'set +e',
    `LC_DIR=${dirExpr}`,
    `LC_PORT=${cfg.port}`,
    `LC_ACTION=${action}`,
    'LC_PIDS="$LC_DIR/pids"',
    'stop_managed() {',
    '  for name in worker gateway llama; do',
    '    pf="$LC_PIDS/$name.pid"',
    '    if [ -f "$pf" ]; then',
    '      p=$(cat "$pf" 2>/dev/null || true)',
    '      if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then kill "$p" 2>/dev/null || true; sleep 0.5; kill -9 "$p" 2>/dev/null || true; fi',
    '      rm -f "$pf"',
    '    fi',
    '  done',
    '}',
    'start_managed() {',
    '  mkdir -p "$LC_PIDS"',
    '  VENV="$LC_DIR/.venv"',
    '  OMNI_BIN="$LC_DIR/llama.cpp-omni/build/bin/llama-omni-server"',
    `  MODEL_PATH=$(find "$LC_DIR/models" -maxdepth 3 -name "*${cfg.quant}*.gguf" 2>/dev/null | head -n 1 || true)`,
    '  if [ -n "$MODEL_PATH" ] && [ -x "$OMNI_BIN" ]; then',
    `    nohup "$OMNI_BIN" -m "$MODEL_PATH" -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 --host 127.0.0.1 --port ${LIVE_CONTROL_SETUP_BACKEND_PORT} >>"$LC_DIR/llama.log" 2>&1 </dev/null &`,
    '    echo $! >"$LC_PIDS/llama.pid"',
    '  fi',
    '  if [ -x "$VENV/bin/python" ] && [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" ]; then',
    `    nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" --host 127.0.0.1 --port "$LC_PORT" --internal-host 127.0.0.1 --internal-port ${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT} --http >>"$LC_DIR/gateway.log" 2>&1 </dev/null &`,
    '    echo $! >"$LC_PIDS/gateway.pid"',
    '  fi',
    '  if [ -x "$VENV/bin/python" ] && [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" ]; then',
    `    nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" --host 127.0.0.1 --port ${LIVE_CONTROL_SETUP_WORKER_PORT} --backend-server-url "http://127.0.0.1:${LIVE_CONTROL_SETUP_BACKEND_PORT}" --gateway-url "http://127.0.0.1:${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}" --worker-id local-cpp >>"$LC_DIR/worker.log" 2>&1 </dev/null &`,
    '    echo $! >"$LC_PIDS/worker.pid"',
    '  fi',
    '}',
    'if [ "$LC_ACTION" = "stop" ]; then stop_managed; fi',
    'if [ "$LC_ACTION" = "restart" ]; then stop_managed; sleep 1; start_managed; fi',
    'if [ "$LC_ACTION" = "start" ]; then start_managed; fi',
    'LC_HEALTH=$(curl -fsS --max-time 3 "http://127.0.0.1:$LC_PORT/health" 2>/dev/null || true)',
    'LC_PY=$(command -v python3 || command -v python || true)',
    'if [ -n "$LC_PY" ]; then',
    `  LC_ACTION="$LC_ACTION" LC_PORT="$LC_PORT" LC_DIR="$LC_DIR" LC_HEALTH="$LC_HEALTH" "$LC_PY" -c 'import json,os; print("${LIVE_CONTROL_SETUP_CONTROL_MARKER}"+json.dumps({"ok":True,"action":os.environ["LC_ACTION"],"port":int(os.environ["LC_PORT"]),"installDir":os.environ["LC_DIR"],"healthRaw":os.environ.get("LC_HEALTH","")}))'`,
    'else',
    `  printf '%s{"ok":true,"action":"%s","port":%s,"installDir":"%s","healthRaw":""}\\n' '${LIVE_CONTROL_SETUP_CONTROL_MARKER}' "$LC_ACTION" "$LC_PORT" "$LC_DIR"`,
    'fi',
  ].join('\n');
}

/**
 * Generates a single-line copyable CLI command for manual or non-exec machines.
 */
export function buildMiniCpmOneLineCommand(opts: {
  os?: string | null;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
  installDir?: string;
  port?: number;
} = {}): string {
  const cfg = normalizeValidatedOptions(opts);
  const quote = (val: string) => (cfg.os === 'win32' ? `"${val}"` : `'${val}'`);
  return [
    'imcodes live-control setup-minicpm',
    `--mirror ${cfg.mirror}`,
    `--quant ${cfg.quant}`,
    `--port ${cfg.port}`,
    `--dir ${quote(cfg.installDir)}`,
  ].join(' ');
}

function parseHealthRaw(raw: unknown): LiveControlSetupHealthInfo {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) {
    return { ok: false, status: null, workers: null, availableWorkers: null, raw: null };
  }
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const status = typeof parsed.status === 'string' ? parsed.status : null;
    const workers = typeof parsed.workers === 'number' && Number.isFinite(parsed.workers) ? parsed.workers : null;
    const availableWorkers = typeof parsed.available_workers === 'number' && Number.isFinite(parsed.available_workers)
      ? parsed.available_workers
      : null;
    const ok = status === 'healthy' || status === 'ok' || parsed.ok === true;
    return { ok, status, workers, availableWorkers, raw: text };
  } catch {
    return { ok: false, status: null, workers: null, availableWorkers: null, raw: text.slice(0, 200) };
  }
}

function detectAccelerator(os: string, arch: string, gpu: string | null): 'metal' | 'cuda' | 'cpu' | 'unknown' {
  const osLower = os.toLowerCase();
  const archLower = arch.toLowerCase();
  const gpuLower = (gpu ?? '').toLowerCase();
  if (gpuLower.includes('nvidia') || gpuLower.includes('cuda') || gpuLower.includes('geforce') || gpuLower.includes('rtx')) {
    return 'cuda';
  }
  if ((osLower.includes('darwin') || osLower.includes('mac')) && (archLower.includes('arm64') || gpuLower.includes('metal'))) {
    return 'metal';
  }
  return osLower ? 'cpu' : 'unknown';
}

function extractMarkerJson(stdout: string, marker: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const idx = lines[i]!.indexOf(marker);
    if (idx < 0) continue;
    const jsonPart = lines[i]!.slice(idx + marker.length).trim();
    try {
      const parsed = JSON.parse(jsonPart);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  return null;
}

export function parseMiniCpmProbeOutput(stdout: string, fallbackPort = LIVE_CONTROL_P2P_DEFAULT_PORT): LiveControlSetupProbeResult | null {
  const raw = extractMarkerJson(stdout, LIVE_CONTROL_SETUP_PROBE_MARKER);
  if (!raw) return null;
  const osStr = typeof raw.os === 'string' ? raw.os : 'unknown';
  const archStr = typeof raw.arch === 'string' ? raw.arch : 'unknown';
  const gpuStr = typeof raw.gpu === 'string' && raw.gpu.trim() ? raw.gpu.trim() : null;
  const rawState = raw.setupState && typeof raw.setupState === 'object' && !Array.isArray(raw.setupState)
    ? (raw.setupState as LiveControlSetupState)
    : null;
  return {
    ok: raw.ok !== false,
    port: typeof raw.port === 'number' && Number.isFinite(raw.port) ? raw.port : fallbackPort,
    installDir: typeof raw.installDir === 'string' ? raw.installDir : defaultSetupInstallDir(normalizeSetupOs(osStr)),
    hardware: {
      os: osStr,
      arch: archStr,
      cpu: typeof raw.cpu === 'string' && raw.cpu.trim() ? raw.cpu.trim() : null,
      gpu: gpuStr,
      memoryBytes: typeof raw.memoryBytes === 'number' && Number.isFinite(raw.memoryBytes) ? raw.memoryBytes : null,
      diskFreeBytes: typeof raw.diskFreeBytes === 'number' && Number.isFinite(raw.diskFreeBytes) ? raw.diskFreeBytes : null,
      accelerator: detectAccelerator(osStr, archStr, gpuStr),
    },
    health: parseHealthRaw(raw.healthRaw),
    processes: Array.isArray(raw.processes)
      ? raw.processes.filter((p): p is string => typeof p === 'string').slice(0, 12)
      : [],
    setupState: rawState,
    logTail: Array.isArray(raw.logTail)
      ? raw.logTail.filter((l): l is string => typeof l === 'string').slice(-30)
      : [],
  };
}

export function parseMiniCpmDeployOutput(stdout: string): {
  ok: boolean;
  started: boolean;
  alreadyRunning?: boolean;
  pid?: number | null;
  installDir?: string;
  port?: number;
} | null {
  const raw = extractMarkerJson(stdout, LIVE_CONTROL_SETUP_DEPLOY_MARKER);
  if (!raw) return null;
  return {
    ok: raw.ok !== false,
    started: raw.started === true,
    ...(raw.alreadyRunning === true ? { alreadyRunning: true } : {}),
    pid: typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : null,
    ...(typeof raw.installDir === 'string' ? { installDir: raw.installDir } : {}),
    ...(typeof raw.port === 'number' && Number.isFinite(raw.port) ? { port: raw.port } : {}),
  };
}

export function parseMiniCpmControlOutput(stdout: string): {
  ok: boolean;
  action: string;
  port: number;
  installDir: string;
  health: LiveControlSetupHealthInfo;
} | null {
  const raw = extractMarkerJson(stdout, LIVE_CONTROL_SETUP_CONTROL_MARKER);
  if (!raw) return null;
  return {
    ok: raw.ok !== false,
    action: typeof raw.action === 'string' ? raw.action : 'status',
    port: typeof raw.port === 'number' && Number.isFinite(raw.port) ? raw.port : LIVE_CONTROL_P2P_DEFAULT_PORT,
    installDir: typeof raw.installDir === 'string' ? raw.installDir : LIVE_CONTROL_SETUP_DEFAULT_DIR_POSIX,
    health: parseHealthRaw(raw.healthRaw),
  };
}
