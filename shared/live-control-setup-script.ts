/**
 * Shared cross-platform MiniCPM-o probe, deploy, control, and one-line command
 * generator reused identically by the server setup API and the `imcodes` CLI.
 *
 * Security & reliability invariants:
 * - Every interpolated input (installDir, port, mirror, quant, action, os) is
 *   strictly allowlist-validated before emitting any shell or PowerShell code.
 * - Scripts refuse to modify non-empty unmanaged directories lacking
 *   `.imcodes-managed.json`, preventing accidental overwrites of manual installs.
 * - Deploy and control serialize via atomic locks (`.lock` / `.deploy.lock`).
 * - PID records store `{ pid, name, command, startTime }`; stop verifies both
 *   command identity and start time so recycled PIDs never kill other processes.
 * - Only verified quants (`Q4_K_M`, `Q8_0`) and the exact required multimodal
 *   asset list are fetched/checked; dependencies install only into `<dir>/.venv`.
 * - Deploy and control report success only after required processes are alive
 *   and `/health` reports healthy with `workers >= 1`.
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

// Only verified quants published in OpenBMB/MiniCPM-o-5_5-gguf.
export const LIVE_CONTROL_SETUP_QUANTS = ['Q4_K_M', 'Q8_0'] as const;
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
export const LIVE_CONTROL_SETUP_MANAGED_BY = 'imcodes-live-control' as const;
export const LIVE_CONTROL_SETUP_MANAGED_MARKER = '.imcodes-managed.json' as const;
export const LIVE_CONTROL_SETUP_CONFIG_FILE = 'managed-config.json' as const;

export const LIVE_CONTROL_SETUP_QUANT_INFO: Readonly<Record<LiveControlSetupQuant, { approxGb: number; fileName: string }>> = Object.freeze({
  Q4_K_M: { approxGb: 20, fileName: 'MiniCPM-o-5_5-Q4_K_M.gguf' },
  Q8_0: { approxGb: 34, fileName: 'MiniCPM-o-5_5-Q8_0.gguf' },
});

// Auxiliary multimodal assets required by llama-omni-server / MiniCPM-o 5.5.
export const LIVE_CONTROL_SETUP_REQUIRED_ASSETS = Object.freeze([
  'audio/MiniCPM-o-5_5-audio-F16.gguf',
  'vision/MiniCPM-o-5_5-vision-F16.gguf',
  'tts/MiniCPM-o-5_5-projector-F16.gguf',
  'tts/MiniCPM-o-5_5-tts-F16.gguf',
  'token2wav-gguf/causal_hift.gguf',
  'token2wav-gguf/encoder.gguf',
  'token2wav-gguf/flow_extra.gguf',
  'token2wav-gguf/flow_matching.gguf',
  'token2wav-gguf/prompt_cache.gguf',
] as const);

export function getMiniCpmRequiredModelFiles(quant: LiveControlSetupQuant): string[] {
  return [LIVE_CONTROL_SETUP_QUANT_INFO[quant].fileName, ...LIVE_CONTROL_SETUP_REQUIRED_ASSETS];
}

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
  return { ok: false, error: 'quant must be Q4_K_M or Q8_0' };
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

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function psExpandDirExpr(installDir: string): string {
  if (installDir.toLowerCase().startsWith('%userprofile%/')) {
    return `[System.IO.Path]::GetFullPath((Join-Path $env:USERPROFILE ${psSingleQuote(installDir.slice('%USERPROFILE%/'.length))}))`;
  }
  return `[System.IO.Path]::GetFullPath(${psSingleQuote(installDir.replace(/\//g, '\\'))})`;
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

// Inline POSIX Python helper embedded safely via heredoc/single-quote strings for
// atomic JSON IO, managed-dir checks, strict health+worker checks, and PID identity.
const POSIX_HELPER_LINES = [
  'lc_check_managed() {',
  '  python3 - "$LC_DIR" <<\'__LC_MANAGED_PY__\'',
  'import json, os, sys',
  'd = sys.argv[1]',
  `marker = os.path.join(d, "${LIVE_CONTROL_SETUP_MANAGED_MARKER}")`,
  'if not os.path.exists(d):',
  '    sys.exit(0)',
  'if not os.path.isdir(d):',
  '    sys.exit(2)',
  'if os.path.isfile(marker):',
  '    try:',
  '        obj = json.load(open(marker, "r", encoding="utf-8"))',
  `        sys.exit(0 if obj.get("managedBy") == "${LIVE_CONTROL_SETUP_MANAGED_BY}" else 2)`,
  '    except Exception:',
  '        sys.exit(2)',
  'entries = os.listdir(d)',
  'sys.exit(2 if entries else 0)',
  '__LC_MANAGED_PY__',
  '}',
  'lc_pid_info() {',
  '  local pid="$1"',
  '  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null || return 1',
  '  LC_ST=$(ps -p "$pid" -o lstart= 2>/dev/null | sed "s/^ *//;s/ *$//" || true)',
  '  LC_CMD=$(ps -p "$pid" -o args= 2>/dev/null | sed "s/^ *//;s/ *$//" || true)',
  '  [ -n "$LC_CMD" ] || return 1',
  '}',
  'lc_record_pid() {',
  '  local name="$1" pid="$2" needle="$3"',
  '  mkdir -p "$LC_DIR/pids"',
  '  lc_pid_info "$pid" || { LC_ST=""; LC_CMD="$needle"; }',
  '  python3 - "$LC_DIR/pids/$name.json" "$name" "$pid" "$LC_ST" "$LC_CMD" <<\'__LC_RPID_PY__\'',
  'import json, os, sys',
  'path, name, pid, st, cmd = sys.argv[1:6]',
  'tmp = path + ".tmp"',
  'with open(tmp, "w", encoding="utf-8") as f:',
  '    json.dump({"pid": int(pid), "name": name, "startTime": st, "command": cmd}, f)',
  'os.replace(tmp, path)',
  '__LC_RPID_PY__',
  '}',
  'lc_verify_pid_file() {',
  '  local pf="$1" needle="$2"',
  '  [ -f "$pf" ] || return 1',
  '  python3 - "$pf" "$needle" <<\'__LC_VPID_PY__\'',
  'import json, os, subprocess, sys',
  'pf, needle = sys.argv[1], sys.argv[2]',
  'try:',
  '    rec = json.load(open(pf, "r", encoding="utf-8"))',
  '    pid = int(rec.get("pid", 0))',
  '    if pid <= 0:',
  '        sys.exit(1)',
  '    os.kill(pid, 0)',
  '    exp_st = (rec.get("startTime") or "").strip()',
  '    act_st = subprocess.check_output(["ps", "-p", str(pid), "-o", "lstart="], text=True, stderr=subprocess.DEVNULL).strip()',
  '    act_cmd = subprocess.check_output(["ps", "-p", str(pid), "-o", "args="], text=True, stderr=subprocess.DEVNULL).strip()',
  '    if exp_st and act_st and act_st != exp_st:',
  '        sys.exit(1)',
  '    if needle not in act_cmd:',
  '        sys.exit(1)',
  '    sys.stdout.write(str(pid))',
  '    sys.exit(0)',
  'except Exception:',
  '    sys.exit(1)',
  '__LC_VPID_PY__',
  '}',
  'lc_stop_pid_file() {',
  '  local pf="$1" needle="$2"',
  '  [ -f "$pf" ] || return 0',
  '  local vpid',
  '  vpid=$(lc_verify_pid_file "$pf" "$needle" 2>/dev/null || true)',
  '  if [ -n "$vpid" ]; then',
  '    kill "$vpid" 2>/dev/null || true',
  '    local i=0',
  '    while [ "$i" -lt 10 ] && kill -0 "$vpid" 2>/dev/null; do sleep 0.2; i=$((i+1)); done',
  '    if kill -0 "$vpid" 2>/dev/null && [ -n "$(lc_verify_pid_file "$pf" "$needle" 2>/dev/null || true)" ]; then',
  '      kill -9 "$vpid" 2>/dev/null || true',
  '    fi',
  '  fi',
  '  rm -f "$pf"',
  '}',
  'lc_health_ready() {',
  '  local port="$1"',
  '  local raw',
  '  raw=$(curl -fsS --max-time 3 "http://127.0.0.1:$port/health" 2>/dev/null || true)',
  '  [ -n "$raw" ] || return 1',
  '  python3 - "$raw" <<\'__LC_HEALTH_PY__\'',
  'import json, sys',
  'try:',
  '    d = json.loads(sys.argv[1])',
  '    st = d.get("status")',
  '    w = d.get("workers")',
  '    ok_status = (st in ("healthy", "ok")) or (d.get("ok") is True)',
  '    ok_workers = isinstance(w, (int, float)) and not isinstance(w, bool) and w >= 1',
  '    sys.exit(0 if (ok_status and ok_workers) else 1)',
  'except Exception:',
  '    sys.exit(1)',
  '__LC_HEALTH_PY__',
  '}',
  'lc_required_files_ok() {',
  '  local model_dir="$1" quant="$2"',
  '  python3 - "$model_dir" "$quant" <<\'__LC_FILES_PY__\'',
  'import json, os, sys',
  'model_dir, quant = sys.argv[1], sys.argv[2]',
  `quant_map = ${JSON.stringify({ Q4_K_M: LIVE_CONTROL_SETUP_QUANT_INFO.Q4_K_M.fileName, Q8_0: LIVE_CONTROL_SETUP_QUANT_INFO.Q8_0.fileName })}`,
  `aux = ${JSON.stringify(LIVE_CONTROL_SETUP_REQUIRED_ASSETS)}`,
  'main_file = quant_map.get(quant)',
  'if not main_file:',
  '    sys.exit(1)',
  'missing = [rel for rel in [main_file, *aux] if not (os.path.isfile(os.path.join(model_dir, rel)) and os.path.getsize(os.path.join(model_dir, rel)) > 0)]',
  'if missing:',
  '    sys.stderr.write("missing model files: " + ", ".join(missing) + "\\n")',
  '    sys.exit(1)',
  'sys.exit(0)',
  '__LC_FILES_PY__',
  '}',
  'lc_all_services_alive() {',
  '  [ -n "$(lc_verify_pid_file "$LC_DIR/pids/llama.json" "llama-omni-server" 2>/dev/null || true)" ] \\',
  '  && [ -n "$(lc_verify_pid_file "$LC_DIR/pids/gateway.json" "gateway.py" 2>/dev/null || true)" ] \\',
  '  && [ -n "$(lc_verify_pid_file "$LC_DIR/pids/worker.json" "worker.py" 2>/dev/null || true)" ]',
  '}',
];

// Shared Windows PowerShell helper functions embedded into deploy & control scripts.
const WIN_HELPER_LINES = [
  `function Test-LcManagedDir([string]$d) {`,
  `  if (-not (Test-Path -LiteralPath $d)) { return $true }`,
  `  if (-not (Test-Path -LiteralPath $d -PathType Container)) { return $false }`,
  `  $marker = Join-Path $d '${LIVE_CONTROL_SETUP_MANAGED_MARKER}'`,
  `  if (Test-Path -LiteralPath $marker) {`,
  `    try { $obj = Get-Content -Raw -LiteralPath $marker | ConvertFrom-Json; return ($obj.managedBy -eq '${LIVE_CONTROL_SETUP_MANAGED_BY}') } catch { return $false }`,
  `  }`,
  `  return (@(Get-ChildItem -LiteralPath $d -Force).Count -eq 0)`,
  `}`,
  `function Enter-LcLock([string]$lockPath) {`,
  `  try { return [System.IO.File]::Open($lockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None) } catch { return $null }`,
  `}`,
  `function Exit-LcLock($stream, [string]$lockPath) {`,
  `  if ($stream) { try { $stream.Dispose() } catch {} }`,
  `  if ($lockPath -and (Test-Path -LiteralPath $lockPath)) { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }`,
  `}`,
  `function Get-LcProcessInfo([int]$procId) {`,
  `  if ($procId -le 0) { return $null }`,
  `  try {`,
  `    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction Stop`,
  `    if (-not $p) { return $null }`,
  `    $st = if ($p.CreationDate) { ([datetime]$p.CreationDate).ToUniversalTime().ToString('o') } else { '' }`,
  `    return [ordered]@{ pid = [int]$procId; startTime = $st; command = [string]$p.CommandLine }`,
  `  } catch { return $null }`,
  `}`,
  `function Save-LcPidRecord([string]$pidsDir, [string]$name, [int]$procId, [string]$needle) {`,
  `  New-Item -ItemType Directory -Force -Path $pidsDir | Out-Null`,
  `  $info = Get-LcProcessInfo $procId`,
  `  $rec = [ordered]@{ pid = [int]$procId; name = $name; startTime = if ($info) { $info.startTime } else { '' }; command = if ($info -and $info.command) { $info.command } else { $needle } }`,
  `  $target = Join-Path $pidsDir ($name + '.json')`,
  `  $tmp = $target + '.tmp'`,
  `  $rec | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath $tmp`,
  `  Move-Item -Force -LiteralPath $tmp -Destination $target`,
  `}`,
  `function Resolve-LcVerifiedPid([string]$pidFile, [string]$needle) {`,
  `  if (-not (Test-Path -LiteralPath $pidFile)) { return 0 }`,
  `  try {`,
  `    $rec = Get-Content -Raw -LiteralPath $pidFile | ConvertFrom-Json`,
  `    $pidVal = [int]$rec.pid`,
  `    if ($pidVal -le 0) { return 0 }`,
  `    $info = Get-LcProcessInfo $pidVal`,
  `    if (-not $info) { return 0 }`,
  `    if ($rec.startTime -and $info.startTime -and ($info.startTime -ne $rec.startTime)) { return 0 }`,
  `    if (-not ($info.command -and $info.command.Contains($needle))) { return 0 }`,
  `    return $pidVal`,
  `  } catch { return 0 }`,
  `}`,
  `function Stop-LcPidFile([string]$pidFile, [string]$needle) {`,
  `  if (-not (Test-Path -LiteralPath $pidFile)) { return }`,
  `  $vpid = Resolve-LcVerifiedPid $pidFile $needle`,
  `  if ($vpid -gt 0) { Stop-Process -Id $vpid -Force -ErrorAction SilentlyContinue }`,
  `  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue`,
  `}`,
  `function Get-LcHealthRaw([int]$port) {`,
  `  try { $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/health" -TimeoutSec 3 -UseBasicParsing; return [string]$resp.Content } catch { return '' }`,
  `}`,
  `function Test-LcHealthReady([string]$raw) {`,
  `  if (-not $raw) { return $false }`,
  `  try {`,
  `    $d = $raw | ConvertFrom-Json`,
  `    $okSt = ($d.status -eq 'healthy' -or $d.status -eq 'ok' -or $d.ok -eq $true)`,
  `    $w = $d.workers`,
  `    $okW = ($null -ne $w) -and ([double]$w -ge 1)`,
  `    return ($okSt -and $okW)`,
  `  } catch { return $false }`,
  `}`,
  `function Get-LcRequiredFiles([string]$quant) {`,
  `  $main = if ($quant -eq 'Q8_0') { '${LIVE_CONTROL_SETUP_QUANT_INFO.Q8_0.fileName}' } else { '${LIVE_CONTROL_SETUP_QUANT_INFO.Q4_K_M.fileName}' }`,
  `  return @($main, ${LIVE_CONTROL_SETUP_REQUIRED_ASSETS.map((f) => `'${f}'`).join(', ')})`,
  `}`,
  `function Test-LcRequiredFiles([string]$modelDir, [string]$quant) {`,
  `  foreach ($rel in (Get-LcRequiredFiles $quant)) {`,
  `    $p = Join-Path $modelDir ($rel -replace '/', '\\')`,
  `    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return $false }`,
  `    if ((Get-Item -LiteralPath $p).Length -le 0) { return $false }`,
  `  }`,
  `  return $true`,
  `}`,
  `function Find-LcOmniBinary([string]$d) {`,
  `  foreach ($rel in @('llama.cpp-omni\\build\\bin\\Release\\llama-omni-server.exe', 'llama.cpp-omni\\build\\bin\\llama-omni-server.exe', 'llama.cpp-omni\\build\\bin\\llama-omni-server')) {`,
  `    $p = Join-Path $d $rel`,
  `    if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }`,
  `  }`,
  `  return ''`,
  `}`,
  `function Test-LcAllServicesAlive([string]$pidsDir) {`,
  `  return ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'llama.json') 'llama-omni-server') -gt 0) -and ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'gateway.json') 'gateway.py') -gt 0) -and ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'worker.json') 'worker.py') -gt 0)`,
  `}`,
];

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

function buildWinDeployScript(cfg: ReturnType<typeof normalizeValidatedOptions>): string {
  const dirExpr = psExpandDirExpr(cfg.installDir);
  const repoId = cfg.mirror === 'modelscope' ? MODELSCOPE_REPO_ID : HUGGINGFACE_REPO_ID;
  const requiredFiles = getMiniCpmRequiredModelFiles(cfg.quant);
  const pyPkg = cfg.mirror === 'modelscope' ? 'modelscope' : 'huggingface_hub';
  const pyDownload = cfg.mirror === 'modelscope'
    ? `import sys\nfrom modelscope import snapshot_download\nsnapshot_download(${JSON.stringify(repoId)}, local_dir=sys.argv[1], allow_patterns=${JSON.stringify(requiredFiles)})\n`
    : `import sys\nfrom huggingface_hub import snapshot_download\nsnapshot_download(${JSON.stringify(repoId)}, local_dir=sys.argv[1], allow_patterns=${JSON.stringify(requiredFiles)})\n`;
  const dlScriptB64 = Buffer.from(pyDownload, 'utf8').toString('base64');

  const innerBody = [
    `param([Parameter(Mandatory=$true)][string]$InstallDir)`,
    `$ErrorActionPreference = 'Stop'`,
    `$dir = [System.IO.Path]::GetFullPath($InstallDir)`,
    `$port = ${cfg.port}`,
    `$quant = '${cfg.quant}'`,
    `$mirror = '${cfg.mirror}'`,
    `$log = Join-Path $dir 'setup.log'`,
    `$state = Join-Path $dir 'setup-state.json'`,
    `$pidsDir = Join-Path $dir 'pids'`,
    ...WIN_HELPER_LINES,
    `function Set-State($phase,$pct,$msg,$err=$null){`,
    `  $obj = [ordered]@{ phase=$phase; percent=$pct; message=$msg; updatedAt=(Get-Date).ToUniversalTime().ToString('o'); pid=$PID; port=$port; quant=$quant; mirror=$mirror; installDir=$dir; error=$err }`,
    `  $tmp = $state + '.tmp'`,
    `  $obj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath $tmp`,
    `  Move-Item -Force -LiteralPath $tmp -Destination $state`,
    `}`,
    `function Invoke-Checked([string]$label, [scriptblock]$block) {`,
    `  $global:LASTEXITCODE = 0`,
    `  & $block *>> $log`,
    `  if ($LASTEXITCODE -ne 0) { throw "$label failed (exit $LASTEXITCODE)" }`,
    `}`,
    `$lockPath = Join-Path $dir '.deploy.lock'`,
    `$lockStream = Enter-LcLock $lockPath`,
    `if (-not $lockStream) { exit 0 }`,
    `try {`,
    `  if (-not (Test-LcManagedDir $dir)) { Set-State 'failed' 0 'Directory is not managed by IM.codes' 'directory_not_managed'; exit 1 }`,
    `  Set-State 'preflight' 5 'Checking prerequisites'`,
    `  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'git is required' }`,
    `  if (-not (Get-Command cmake -ErrorAction SilentlyContinue)) { throw 'cmake is required' }`,
    `  if (-not (Get-Command python -ErrorAction SilentlyContinue)) { throw 'python is required' }`,
    `  Set-State 'dependencies' 15 'Preparing isolated Python venv'`,
    `  $venvDir = Join-Path $dir '.venv'`,
    `  $venvPy = Join-Path $venvDir 'Scripts\\python.exe'`,
    `  if (-not (Test-Path -LiteralPath $venvPy)) { Invoke-Checked 'python venv' { python -m venv $venvDir } }`,
    `  Set-State 'clone' 25 'Cloning MiniCPM-o repositories'`,
    `  $omniDir = Join-Path $dir 'llama.cpp-omni'`,
    `  $demoDir = Join-Path $dir 'MiniCPM-o-Demo'`,
    `  if (-not (Test-Path -LiteralPath (Join-Path $omniDir '.git'))) { Invoke-Checked 'git clone llama.cpp-omni' { git clone --depth 1 '${LLAMA_OMNI_REPO_URL}' $omniDir } }`,
    `  if (-not (Test-Path -LiteralPath (Join-Path $demoDir '.git'))) { Invoke-Checked 'git clone MiniCPM-o-Demo' { git clone --depth 1 '${MINICPM_DEMO_REPO_URL}' $demoDir } }`,
    `  Set-State 'build' 40 'Building llama-omni-server (CUDA)'`,
    `  $omniBin = Find-LcOmniBinary $dir`,
    `  if (-not $omniBin) {`,
    `    $buildDir = Join-Path $omniDir 'build'`,
    `    Invoke-Checked 'cmake configure' { cmake -S $omniDir -B $buildDir -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release }`,
    `    Invoke-Checked 'cmake build' { cmake --build $buildDir --config Release --target llama-omni-server -j }`,
    `    $omniBin = Find-LcOmniBinary $dir`,
    `  }`,
    `  if (-not $omniBin) { throw 'llama-omni-server binary missing after build' }`,
    `  Set-State 'download' 60 'Downloading required model assets ($mirror)'`,
    `  $modelDir = Join-Path $dir 'models\\MiniCPM-o-5_5-gguf'`,
    `  New-Item -ItemType Directory -Force -Path $modelDir | Out-Null`,
    `  if (-not (Test-LcRequiredFiles $modelDir $quant)) {`,
    `    Invoke-Checked 'pip install ${pyPkg}' { & $venvPy -m pip install -q ${pyPkg} }`,
    `    $dlScript = Join-Path $dir 'download.py'`,
    `    [System.IO.File]::WriteAllText($dlScript, [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${dlScriptB64}')), [System.Text.UTF8Encoding]::new($false))`,
    `    Invoke-Checked 'snapshot_download' { & $venvPy $dlScript $modelDir }`,
    `    if (-not (Test-LcRequiredFiles $modelDir $quant)) { throw 'Required model assets incomplete after download' }`,
    `  }`,
    `  $reqPath = Join-Path $demoDir 'cpp\\requirements.txt'`,
    `  if (Test-Path -LiteralPath $reqPath) { Invoke-Checked 'pip install requirements' { & $venvPy -m pip install -q -r $reqPath } }`,
    `  Set-State 'start' 82 'Starting MiniCPM-o services'`,
    `  if ((Test-LcAllServicesAlive $pidsDir) -and (Test-LcHealthReady (Get-LcHealthRaw $port))) { Set-State 'ready' 100 'MiniCPM-o is already healthy and ready'; exit 0 }`,
    `  $gwScript = Join-Path $demoDir 'cpp\\gateway.py'`,
    `  $wkScript = Join-Path $demoDir 'cpp\\worker.py'`,
    `  if (-not (Test-Path -LiteralPath $gwScript)) { throw 'gateway.py missing' }`,
    `  if (-not (Test-Path -LiteralPath $wkScript)) { throw 'worker.py missing' }`,
    `  $mainModel = Join-Path $modelDir ((Get-LcRequiredFiles $quant)[0])`,
    `  New-Item -ItemType Directory -Force -Path $pidsDir | Out-Null`,
    `  if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'llama.json') 'llama-omni-server') -le 0) {`,
    `    $p = Start-Process -FilePath $omniBin -ArgumentList @('-m',$mainModel,'-ngl','99','-c','16384','-b','2048','-ub','512','-t','4','--host','127.0.0.1','--port','${LIVE_CONTROL_SETUP_BACKEND_PORT}') -RedirectStandardOutput (Join-Path $dir 'llama.log') -RedirectStandardError (Join-Path $dir 'llama.err.log') -WindowStyle Hidden -PassThru`,
    `    Save-LcPidRecord $pidsDir 'llama' $p.Id 'llama-omni-server'`,
    `  }`,
    `  if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'gateway.json') 'gateway.py') -le 0) {`,
    `    $p = Start-Process -FilePath $venvPy -ArgumentList @($gwScript,'--host','127.0.0.1','--port',"$port",'--internal-host','127.0.0.1','--internal-port','${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}','--http') -RedirectStandardOutput (Join-Path $dir 'gateway.log') -RedirectStandardError (Join-Path $dir 'gateway.err.log') -WindowStyle Hidden -PassThru`,
    `    Save-LcPidRecord $pidsDir 'gateway' $p.Id 'gateway.py'`,
    `  }`,
    `  if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'worker.json') 'worker.py') -le 0) {`,
    `    $p = Start-Process -FilePath $venvPy -ArgumentList @($wkScript,'--host','127.0.0.1','--port','${LIVE_CONTROL_SETUP_WORKER_PORT}','--backend-server-url','http://127.0.0.1:${LIVE_CONTROL_SETUP_BACKEND_PORT}','--gateway-url','http://127.0.0.1:${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}','--worker-id','local-cpp') -RedirectStandardOutput (Join-Path $dir 'worker.log') -RedirectStandardError (Join-Path $dir 'worker.err.log') -WindowStyle Hidden -PassThru`,
    `    Save-LcPidRecord $pidsDir 'worker' $p.Id 'worker.py'`,
    `  }`,
    `  Set-State 'verify' 92 'Waiting for /health and registered worker'`,
    `  $ready = $false`,
    `  for ($i = 0; $i -lt 60; $i++) {`,
    `    if (-not (Test-LcAllServicesAlive $pidsDir)) { throw 'One or more managed processes exited during startup' }`,
    `    if (Test-LcHealthReady (Get-LcHealthRaw $port)) { $ready = $true; break }`,
    `    Start-Sleep -Seconds 3`,
    `  }`,
    `  if (-not $ready) { throw 'Health check timed out or worker unavailable' }`,
    `  Set-State 'ready' 100 'MiniCPM-o is healthy and ready'`,
    `} catch {`,
    `  $msg = [string]$_.Exception.Message`,
    `  Add-Content -LiteralPath $log -Value $msg -ErrorAction SilentlyContinue`,
    `  Set-State 'failed' 0 'Setup failed' $msg`,
    `  exit 1`,
    `} finally { Exit-LcLock $lockStream $lockPath }`,
  ].join('\n');

  const bodyB64 = Buffer.from(innerBody, 'utf8').toString('base64');

  return [
    `$ErrorActionPreference = 'Stop'`,
    `$dir = ${dirExpr}`,
    ...WIN_HELPER_LINES,
    `if (-not (Test-LcManagedDir $dir)) { Write-Output ('${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' + (@{ ok = $false; started = $false; error = 'directory_not_managed'; installDir = $dir; port = ${cfg.port} } | ConvertTo-Json -Compress)); exit 1 }`,
    `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
    `$lockPath = Join-Path $dir '.lock'`,
    `$lockStream = Enter-LcLock $lockPath`,
    `if (-not $lockStream) { Write-Output ('${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' + (@{ ok = $true; started = $false; alreadyRunning = $true; lockBusy = $true; installDir = $dir; port = ${cfg.port} } | ConvertTo-Json -Compress)); exit 0 }`,
    `try {`,
    `  $pidsDir = Join-Path $dir 'pids'`,
    `  $deployPidFile = Join-Path $pidsDir 'deploy.json'`,
    `  $existingPid = Resolve-LcVerifiedPid $deployPidFile 'deploy.ps1'`,
    `  if ($existingPid -gt 0) { Write-Output ('${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' + (@{ ok = $true; started = $false; alreadyRunning = $true; pid = $existingPid; installDir = $dir; port = ${cfg.port} } | ConvertTo-Json -Compress)); exit 0 }`,
    `  $markerObj = [ordered]@{ managedBy = '${LIVE_CONTROL_SETUP_MANAGED_BY}'; installDir = $dir; createdAt = (Get-Date).ToUniversalTime().ToString('o') }`,
    `  $markerObj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $dir '${LIVE_CONTROL_SETUP_MANAGED_MARKER}')`,
    `  $cfgObj = [ordered]@{ managedBy = '${LIVE_CONTROL_SETUP_MANAGED_BY}'; installDir = $dir; port = ${cfg.port}; quant = '${cfg.quant}'; mirror = '${cfg.mirror}'; updatedAt = (Get-Date).ToUniversalTime().ToString('o') }`,
    `  $cfgObj | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $dir '${LIVE_CONTROL_SETUP_CONFIG_FILE}')`,
    `  $scriptPath = Join-Path $dir 'deploy.ps1'`,
    `  [System.IO.File]::WriteAllText($scriptPath, [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${bodyB64}')), [System.Text.UTF8Encoding]::new($false))`,
    `  $statePath = Join-Path $dir 'setup-state.json'`,
    `  ([ordered]@{ phase = 'preflight'; percent = 2; message = 'Launching detached installer'; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); port = ${cfg.port}; quant = '${cfg.quant}'; mirror = '${cfg.mirror}'; installDir = $dir; error = $null } | ConvertTo-Json -Compress) | Set-Content -Encoding UTF8 -LiteralPath $statePath`,
    `  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$scriptPath,'-InstallDir',$dir) -WindowStyle Hidden -PassThru`,
    `  Save-LcPidRecord $pidsDir 'deploy' $proc.Id 'deploy.ps1'`,
    `  Write-Output ('${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' + (@{ ok = $true; started = $true; pid = $proc.Id; installDir = $dir; port = ${cfg.port}; mirror = '${cfg.mirror}'; quant = '${cfg.quant}' } | ConvertTo-Json -Compress))`,
    `} finally { Exit-LcLock $lockStream $lockPath }`,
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
  if (cfg.os === 'win32') {
    return buildWinDeployScript(cfg);
  }

  const repoId = cfg.mirror === 'modelscope' ? MODELSCOPE_REPO_ID : HUGGINGFACE_REPO_ID;
  const dirExpr = posixExpandDirExpr(cfg.installDir);
  const cmakeBackendFlag = cfg.os === 'darwin' ? '-DGGML_METAL=ON' : '-DGGML_CUDA=ON';
  const requiredFilesJson = JSON.stringify(getMiniCpmRequiredModelFiles(cfg.quant));
  const downloadPkg = cfg.mirror === 'modelscope' ? 'modelscope' : 'huggingface_hub';
  const downloadSnippet = cfg.mirror === 'modelscope'
    ? `"$VENV/bin/pip" install -q modelscope >>"$LOG" 2>&1\n  "$VENV/bin/python" - "$MODEL_DIR" <<'__LC_DL_PY__'\nimport json, sys\nfrom modelscope import snapshot_download\nsnapshot_download("${repoId}", local_dir=sys.argv[1], allow_patterns=json.loads('${requiredFilesJson}'))\n__LC_DL_PY__`
    : `"$VENV/bin/pip" install -q huggingface_hub >>"$LOG" 2>&1\n  "$VENV/bin/python" - "$MODEL_DIR" <<'__LC_DL_PY__'\nimport json, sys\nfrom huggingface_hub import snapshot_download\nsnapshot_download("${repoId}", local_dir=sys.argv[1], allow_patterns=json.loads('${requiredFilesJson}'))\n__LC_DL_PY__`;

  return [
    'set -eu',
    `LC_DIR=${dirExpr}`,
    `LC_PORT=${cfg.port}`,
    `LC_QUANT="${cfg.quant}"`,
    `LC_MIRROR="${cfg.mirror}"`,
    ...POSIX_HELPER_LINES,
    'if ! lc_check_managed; then',
    `  printf '%s{"ok":false,"started":false,"error":"directory_not_managed","installDir":"%s","port":%s}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$LC_DIR" "$LC_PORT"`,
    '  exit 1',
    'fi',
    'mkdir -p "$LC_DIR"',
    'LC_LOCK="$LC_DIR/.lock"',
    'if ! mkdir "$LC_LOCK" 2>/dev/null; then',
    `  printf '%s{"ok":true,"started":false,"alreadyRunning":true,"lockBusy":true,"installDir":"%s","port":%s}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$LC_DIR" "$LC_PORT"`,
    '  exit 0',
    'fi',
    'trap \'rm -rf "$LC_LOCK"\' EXIT',
    'EXISTING_PID=$(lc_verify_pid_file "$LC_DIR/pids/deploy.json" "deploy.sh" 2>/dev/null || true)',
    'if [ -n "$EXISTING_PID" ]; then',
    `  printf '%s{"ok":true,"started":false,"alreadyRunning":true,"pid":%s,"installDir":"%s","port":%s}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$EXISTING_PID" "$LC_DIR" "$LC_PORT"`,
    '  exit 0',
    'fi',
    `python3 - "$LC_DIR" "$LC_PORT" "$LC_QUANT" "$LC_MIRROR" <<'__LC_META_PY__'`,
    'import datetime, json, os, sys',
    'd, port, quant, mirror = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]',
    'now = datetime.datetime.now(datetime.timezone.utc).isoformat()',
    'for fn, obj in [',
    `    ("${LIVE_CONTROL_SETUP_MANAGED_MARKER}", {"managedBy": "${LIVE_CONTROL_SETUP_MANAGED_BY}", "installDir": d, "createdAt": now}),`,
    `    ("${LIVE_CONTROL_SETUP_CONFIG_FILE}", {"managedBy": "${LIVE_CONTROL_SETUP_MANAGED_BY}", "installDir": d, "port": port, "quant": quant, "mirror": mirror, "updatedAt": now}),`,
    ']:',
    '    p = os.path.join(d, fn)',
    '    t = p + ".tmp"',
    '    open(t, "w", encoding="utf-8").write(json.dumps(obj))',
    '    os.replace(t, p)',
    '__LC_META_PY__',
    'LC_SCRIPT="$LC_DIR/deploy.sh"',
    'LC_LOG="$LC_DIR/setup.log"',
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
    `LC_MODEL_FILE="${LIVE_CONTROL_SETUP_QUANT_INFO[cfg.quant].fileName}"`,
    'LOG="$LC_DIR/setup.log"',
    ...POSIX_HELPER_LINES,
    'LC_DEPLOY_LOCK="$LC_DIR/.deploy.lock"',
    'if ! mkdir "$LC_DEPLOY_LOCK" 2>/dev/null; then exit 0; fi',
    'write_state() {',
    '  local phase="$1" pct="$2" msg="$3" err="${4:-}"',
    '  LC_P="$phase" LC_PCT="$pct" LC_M="$msg" LC_E="$err" LC_DIR="$LC_DIR" LC_PORT="$LC_PORT" LC_QUANT="$LC_QUANT" LC_MIRROR="$LC_MIRROR" python3 -c \'import datetime, json, os; obj={"phase":os.environ["LC_P"],"percent":int(os.environ["LC_PCT"]),"message":os.environ["LC_M"],"updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"pid":os.getpid(),"error":os.environ.get("LC_E") or None,"port":int(os.environ["LC_PORT"]),"quant":os.environ["LC_QUANT"],"mirror":os.environ["LC_MIRROR"],"installDir":os.environ["LC_DIR"]}; tmp=os.path.join(os.environ["LC_DIR"],"setup-state.json.tmp"); open(tmp,"w",encoding="utf-8").write(json.dumps(obj)); os.replace(tmp,os.path.join(os.environ["LC_DIR"],"setup-state.json"))\'',
    '}',
    'cleanup() {',
    '  local rc=$?',
    '  rm -rf "$LC_DEPLOY_LOCK"',
    '  if [ "$rc" -ne 0 ]; then write_state "failed" 0 "Setup failed (exit $rc)" "exit_$rc"; fi',
    '}',
    'trap cleanup EXIT',
    'if ! lc_check_managed; then echo "directory_not_managed" >>"$LOG"; exit 1; fi',
    'write_state "preflight" 5 "Checking hardware and tools"',
    'command -v git >/dev/null || { echo "git is required" >>"$LOG"; exit 1; }',
    'command -v cmake >/dev/null || { echo "cmake is required" >>"$LOG"; exit 1; }',
    'command -v python3 >/dev/null || { echo "python3 is required" >>"$LOG"; exit 1; }',
    'command -v curl >/dev/null || { echo "curl is required" >>"$LOG"; exit 1; }',
    'write_state "dependencies" 15 "Preparing isolated Python virtual environment"',
    'VENV="$LC_DIR/.venv"',
    'if [ ! -x "$VENV/bin/python" ]; then python3 -m venv "$VENV" >>"$LOG" 2>&1; fi',
    'write_state "clone" 25 "Cloning MiniCPM-o repositories"',
    `if [ ! -d "$LC_DIR/llama.cpp-omni/.git" ]; then git clone --depth 1 "${LLAMA_OMNI_REPO_URL}" "$LC_DIR/llama.cpp-omni" >>"$LOG" 2>&1; fi`,
    `if [ ! -d "$LC_DIR/MiniCPM-o-Demo/.git" ]; then git clone --depth 1 "${MINICPM_DEMO_REPO_URL}" "$LC_DIR/MiniCPM-o-Demo" >>"$LOG" 2>&1; fi`,
    'write_state "build" 40 "Building llama-omni-server"',
    'OMNI_BIN="$LC_DIR/llama.cpp-omni/build/bin/llama-omni-server"',
    'if [ ! -x "$OMNI_BIN" ]; then',
    `  cmake -S "$LC_DIR/llama.cpp-omni" -B "$LC_DIR/llama.cpp-omni/build" ${cmakeBackendFlag} -DCMAKE_BUILD_TYPE=Release >>"$LOG" 2>&1`,
    '  JOBS=$(command -v nproc >/dev/null && nproc || sysctl -n hw.ncpu 2>/dev/null || echo 4)',
    '  cmake --build "$LC_DIR/llama.cpp-omni/build" --target llama-omni-server -j "$JOBS" >>"$LOG" 2>&1',
    'fi',
    '[ -x "$OMNI_BIN" ] || { echo "llama-omni-server binary missing" >>"$LOG"; exit 1; }',
    `write_state "download" 60 "Downloading model weights ($LC_MIRROR / ${downloadPkg})"`,
    'MODEL_DIR="$LC_DIR/models/MiniCPM-o-5_5-gguf"',
    'mkdir -p "$MODEL_DIR"',
    'if ! lc_required_files_ok "$MODEL_DIR" "$LC_QUANT" 2>/dev/null; then',
    `  ${downloadSnippet}`,
    '  lc_required_files_ok "$MODEL_DIR" "$LC_QUANT" >>"$LOG" 2>&1',
    'fi',
    'if [ -f "$LC_DIR/MiniCPM-o-Demo/cpp/requirements.txt" ]; then "$VENV/bin/pip" install -q -r "$LC_DIR/MiniCPM-o-Demo/cpp/requirements.txt" >>"$LOG" 2>&1; fi',
    'write_state "start" 82 "Starting MiniCPM-o services"',
    'if lc_all_services_alive && lc_health_ready "$LC_PORT"; then',
    '  write_state "ready" 100 "MiniCPM-o is already healthy and ready"',
    '  trap \'rm -rf "$LC_DEPLOY_LOCK"\' EXIT',
    '  exit 0',
    'fi',
    'mkdir -p "$LC_DIR/pids"',
    'export OMNI_HOST=127.0.0.1 LLAMA_MOE_CACHE=1',
    'MODEL_PATH="$MODEL_DIR/$LC_MODEL_FILE"',
    '[ -f "$MODEL_PATH" ] || { echo "main model missing: $MODEL_PATH" >>"$LOG"; exit 1; }',
    '[ -f "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" ] || { echo "gateway.py missing" >>"$LOG"; exit 1; }',
    '[ -f "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" ] || { echo "worker.py missing" >>"$LOG"; exit 1; }',
    'if [ -z "$(lc_verify_pid_file "$LC_DIR/pids/llama.json" "llama-omni-server" 2>/dev/null || true)" ]; then',
    '  nohup "$OMNI_BIN" -m "$MODEL_PATH" -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 --host 127.0.0.1 --port "$LC_BACKEND_PORT" >>"$LC_DIR/llama.log" 2>&1 </dev/null &',
    '  lc_record_pid llama $! "llama-omni-server"',
    'fi',
    'if [ -z "$(lc_verify_pid_file "$LC_DIR/pids/gateway.json" "gateway.py" 2>/dev/null || true)" ]; then',
    '  nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py" --host 127.0.0.1 --port "$LC_PORT" --internal-host 127.0.0.1 --internal-port "$LC_INTERNAL_PORT" --http >>"$LC_DIR/gateway.log" 2>&1 </dev/null &',
    '  lc_record_pid gateway $! "gateway.py"',
    'fi',
    'if [ -z "$(lc_verify_pid_file "$LC_DIR/pids/worker.json" "worker.py" 2>/dev/null || true)" ]; then',
    '  nohup "$VENV/bin/python" "$LC_DIR/MiniCPM-o-Demo/cpp/worker.py" --host 127.0.0.1 --port "$LC_WORKER_PORT" --backend-server-url "http://127.0.0.1:$LC_BACKEND_PORT" --gateway-url "http://127.0.0.1:$LC_INTERNAL_PORT" --worker-id local-cpp >>"$LC_DIR/worker.log" 2>&1 </dev/null &',
    '  lc_record_pid worker $! "worker.py"',
    'fi',
    'write_state "verify" 92 "Waiting for /health and registered worker"',
    'for i in $(seq 1 60); do',
    '  if ! lc_all_services_alive; then',
    '    write_state "failed" 92 "Managed service exited during startup" "process_exited"',
    '    trap \'rm -rf "$LC_DEPLOY_LOCK"\' EXIT',
    '    exit 1',
    '  fi',
    '  if lc_health_ready "$LC_PORT"; then',
    '    write_state "ready" 100 "MiniCPM-o is healthy and ready"',
    '    trap \'rm -rf "$LC_DEPLOY_LOCK"\' EXIT',
    '    exit 0',
    '  fi',
    '  sleep 3',
    'done',
    'write_state "failed" 92 "Health check timed out or worker unavailable" "health_timeout"',
    'trap \'rm -rf "$LC_DEPLOY_LOCK"\' EXIT',
    'exit 1',
    '__IMCODES_SETUP_EOF__',
    'chmod +x "$LC_SCRIPT"',
    `LC_PORT=${cfg.port} LC_DIR="$LC_DIR" python3 -c 'import datetime,json,os; open(os.path.join(os.environ["LC_DIR"],"setup-state.json"),"w",encoding="utf-8").write(json.dumps({"phase":"preflight","percent":2,"message":"Launching detached installer","updatedAt":datetime.datetime.now(datetime.timezone.utc).isoformat(),"port":int(os.environ["LC_PORT"]),"quant":"${cfg.quant}","mirror":"${cfg.mirror}","installDir":os.environ["LC_DIR"]}))'`,
    'nohup bash "$LC_SCRIPT" >>"$LC_LOG" 2>&1 </dev/null &',
    'LC_NEW_PID=$!',
    'lc_record_pid deploy "$LC_NEW_PID" "deploy.sh"',
    `printf '%s{"ok":true,"started":true,"pid":%s,"installDir":"%s","port":%s,"mirror":"${cfg.mirror}","quant":"${cfg.quant}"}\\n' '${LIVE_CONTROL_SETUP_DEPLOY_MARKER}' "$LC_NEW_PID" "$LC_DIR" "$LC_PORT"`,
  ].join('\n');
}

function buildWinControlScript(cfg: ReturnType<typeof normalizeValidatedOptions>, action: LiveControlSetupAction): string {
  const dirExpr = psExpandDirExpr(cfg.installDir);
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$dir = ${dirExpr}`,
    `$pidsDir = Join-Path $dir 'pids'`,
    `$port = ${cfg.port}`,
    `$action = '${action}'`,
    `$quant = '${cfg.quant}'`,
    ...WIN_HELPER_LINES,
    `$cfgPath = Join-Path $dir '${LIVE_CONTROL_SETUP_CONFIG_FILE}'`,
    `if (Test-Path -LiteralPath $cfgPath) { try { $c = Get-Content -Raw -LiteralPath $cfgPath | ConvertFrom-Json; if ($c.quant -eq 'Q4_K_M' -or $c.quant -eq 'Q8_0') { $quant = [string]$c.quant } } catch {} }`,
    `if ($action -eq 'status') {`,
    `  $h = Get-LcHealthRaw $port`,
    `  Write-Output ('${LIVE_CONTROL_SETUP_CONTROL_MARKER}' + (@{ ok = $true; action = $action; port = $port; installDir = $dir; quant = $quant; healthRaw = $h } | ConvertTo-Json -Compress))`,
    `  exit 0`,
    `}`,
    `if (-not (Test-LcManagedDir $dir)) { Write-Output ('${LIVE_CONTROL_SETUP_CONTROL_MARKER}' + (@{ ok = $false; action = $action; port = $port; installDir = $dir; error = 'directory_not_managed'; healthRaw = '' } | ConvertTo-Json -Compress)); exit 1 }`,
    `New-Item -ItemType Directory -Force -Path $dir | Out-Null`,
    `$lockPath = Join-Path $dir '.lock'`,
    `$lockStream = Enter-LcLock $lockPath`,
    `if (-not $lockStream) { Write-Output ('${LIVE_CONTROL_SETUP_CONTROL_MARKER}' + (@{ ok = $false; action = $action; port = $port; installDir = $dir; error = 'lock_busy'; healthRaw = '' } | ConvertTo-Json -Compress)); exit 1 }`,
    `$errMsg = $null`,
    `try {`,
    `  if ($action -eq 'stop' -or $action -eq 'restart') {`,
    `    Stop-LcPidFile (Join-Path $pidsDir 'worker.json') 'worker.py'`,
    `    Stop-LcPidFile (Join-Path $pidsDir 'gateway.json') 'gateway.py'`,
    `    Stop-LcPidFile (Join-Path $pidsDir 'llama.json') 'llama-omni-server'`,
    `  }`,
    `  if ($action -eq 'restart') { Start-Sleep -Seconds 1 }`,
    `  if ($action -eq 'start' -or $action -eq 'restart') {`,
    `    if ((Test-LcAllServicesAlive $pidsDir) -and (Test-LcHealthReady (Get-LcHealthRaw $port))) {`,
    `    } else {`,
    `      $omniBin = Find-LcOmniBinary $dir`,
    `      $venvPy = Join-Path $dir '.venv\\Scripts\\python.exe'`,
    `      $gwScript = Join-Path $dir 'MiniCPM-o-Demo\\cpp\\gateway.py'`,
    `      $wkScript = Join-Path $dir 'MiniCPM-o-Demo\\cpp\\worker.py'`,
    `      $modelDir = Join-Path $dir 'models\\MiniCPM-o-5_5-gguf'`,
    `      if (-not $omniBin -or -not (Test-Path -LiteralPath $venvPy) -or -not (Test-Path -LiteralPath $gwScript) -or -not (Test-Path -LiteralPath $wkScript)) { throw 'missing_binaries' }`,
    `      if (-not (Test-LcRequiredFiles $modelDir $quant)) { throw 'missing_model_assets' }`,
    `      $mainModel = Join-Path $modelDir ((Get-LcRequiredFiles $quant)[0])`,
    `      New-Item -ItemType Directory -Force -Path $pidsDir | Out-Null`,
    `      if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'llama.json') 'llama-omni-server') -le 0) {`,
    `        $p = Start-Process -FilePath $omniBin -ArgumentList @('-m',$mainModel,'-ngl','99','-c','16384','-b','2048','-ub','512','-t','4','--host','127.0.0.1','--port','${LIVE_CONTROL_SETUP_BACKEND_PORT}') -RedirectStandardOutput (Join-Path $dir 'llama.log') -RedirectStandardError (Join-Path $dir 'llama.err.log') -WindowStyle Hidden -PassThru`,
    `        Save-LcPidRecord $pidsDir 'llama' $p.Id 'llama-omni-server'`,
    `      }`,
    `      if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'gateway.json') 'gateway.py') -le 0) {`,
    `        $p = Start-Process -FilePath $venvPy -ArgumentList @($gwScript,'--host','127.0.0.1','--port',"$port",'--internal-host','127.0.0.1','--internal-port','${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}','--http') -RedirectStandardOutput (Join-Path $dir 'gateway.log') -RedirectStandardError (Join-Path $dir 'gateway.err.log') -WindowStyle Hidden -PassThru`,
    `        Save-LcPidRecord $pidsDir 'gateway' $p.Id 'gateway.py'`,
    `      }`,
    `      if ((Resolve-LcVerifiedPid (Join-Path $pidsDir 'worker.json') 'worker.py') -le 0) {`,
    `        $p = Start-Process -FilePath $venvPy -ArgumentList @($wkScript,'--host','127.0.0.1','--port','${LIVE_CONTROL_SETUP_WORKER_PORT}','--backend-server-url','http://127.0.0.1:${LIVE_CONTROL_SETUP_BACKEND_PORT}','--gateway-url','http://127.0.0.1:${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}','--worker-id','local-cpp') -RedirectStandardOutput (Join-Path $dir 'worker.log') -RedirectStandardError (Join-Path $dir 'worker.err.log') -WindowStyle Hidden -PassThru`,
    `        Save-LcPidRecord $pidsDir 'worker' $p.Id 'worker.py'`,
    `      }`,
    `      $ready = $false`,
    `      for ($i = 0; $i -lt 30; $i++) {`,
    `        if (-not (Test-LcAllServicesAlive $pidsDir)) { throw 'process_exited' }`,
    `        if (Test-LcHealthReady (Get-LcHealthRaw $port)) { $ready = $true; break }`,
    `        Start-Sleep -Seconds 1`,
    `      }`,
    `      if (-not $ready) { throw 'health_failed' }`,
    `    }`,
    `  }`,
    `} catch { $errMsg = [string]$_.Exception.Message } finally { Exit-LcLock $lockStream $lockPath }`,
    `$healthRaw = Get-LcHealthRaw $port`,
    `$isOk = ($null -eq $errMsg)`,
    `Write-Output ('${LIVE_CONTROL_SETUP_CONTROL_MARKER}' + (@{ ok = $isOk; action = $action; port = $port; installDir = $dir; quant = $quant; error = $errMsg; healthRaw = $healthRaw } | ConvertTo-Json -Compress))`,
    `if (-not $isOk) { exit 1 }`,
  ].join('\n');
}

/**
 * Generates a start/stop/restart/status script scoped strictly to a managed `<installDir>`.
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
    return buildWinControlScript(cfg, action);
  }

  const dirExpr = posixExpandDirExpr(cfg.installDir);
  return [
    'set +e',
    `LC_DIR=${dirExpr}`,
    `LC_PORT=${cfg.port}`,
    `LC_ACTION=${action}`,
    `LC_QUANT="${cfg.quant}"`,
    'LC_PIDS="$LC_DIR/pids"',
    ...POSIX_HELPER_LINES,
    'emit_ctrl() {',
    '  local ok_flag="$1" err_msg="${2:-}"',
    '  local hraw',
    '  hraw=$(curl -fsS --max-time 3 "http://127.0.0.1:$LC_PORT/health" 2>/dev/null || true)',
    `  LC_OK="$ok_flag" LC_ERR="$err_msg" LC_ACTION="$LC_ACTION" LC_PORT="$LC_PORT" LC_DIR="$LC_DIR" LC_QUANT="$LC_QUANT" LC_HEALTH="$hraw" python3 - <<'__LC_CTRL_PY__'`,
    'import json, os',
    'out = {',
    '    "ok": os.environ["LC_OK"] == "1",',
    '    "action": os.environ["LC_ACTION"],',
    '    "port": int(os.environ["LC_PORT"]),',
    '    "installDir": os.environ["LC_DIR"],',
    '    "quant": os.environ["LC_QUANT"],',
    '    "healthRaw": os.environ.get("LC_HEALTH", ""),',
    '}',
    'if os.environ.get("LC_ERR"):',
    '    out["error"] = os.environ["LC_ERR"]',
    `print("${LIVE_CONTROL_SETUP_CONTROL_MARKER}" + json.dumps(out))`,
    '__LC_CTRL_PY__',
    '}',
    `if [ -f "$LC_DIR/${LIVE_CONTROL_SETUP_CONFIG_FILE}" ]; then`,
    `  LC_CFG_QUANT=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1],"r",encoding="utf-8")); q=d.get("quant",""); print(q if q in ("Q4_K_M","Q8_0") else "")' "$LC_DIR/${LIVE_CONTROL_SETUP_CONFIG_FILE}" 2>/dev/null || true)`,
    '  if [ -n "$LC_CFG_QUANT" ]; then LC_QUANT="$LC_CFG_QUANT"; fi',
    'fi',
    'if [ "$LC_ACTION" = "status" ]; then emit_ctrl 1 ""; exit 0; fi',
    'if ! lc_check_managed; then emit_ctrl 0 "directory_not_managed"; exit 1; fi',
    'mkdir -p "$LC_DIR"',
    'LC_LOCK="$LC_DIR/.lock"',
    'if ! mkdir "$LC_LOCK" 2>/dev/null; then emit_ctrl 0 "lock_busy"; exit 1; fi',
    'trap \'rm -rf "$LC_LOCK"\' EXIT',
    'stop_managed() {',
    '  lc_stop_pid_file "$LC_PIDS/worker.json" "worker.py"',
    '  lc_stop_pid_file "$LC_PIDS/gateway.json" "gateway.py"',
    '  lc_stop_pid_file "$LC_PIDS/llama.json" "llama-omni-server"',
    '}',
    'start_managed() {',
    '  if lc_all_services_alive && lc_health_ready "$LC_PORT"; then return 0; fi',
    '  VENV="$LC_DIR/.venv"',
    '  OMNI_BIN="$LC_DIR/llama.cpp-omni/build/bin/llama-omni-server"',
    '  GW_SCRIPT="$LC_DIR/MiniCPM-o-Demo/cpp/gateway.py"',
    '  WK_SCRIPT="$LC_DIR/MiniCPM-o-Demo/cpp/worker.py"',
    '  MODEL_DIR="$LC_DIR/models/MiniCPM-o-5_5-gguf"',
    '  if [ ! -x "$OMNI_BIN" ] || [ ! -x "$VENV/bin/python" ] || [ ! -f "$GW_SCRIPT" ] || [ ! -f "$WK_SCRIPT" ]; then',
    '    echo "missing_binaries"; return 1',
    '  fi',
    '  if ! lc_required_files_ok "$MODEL_DIR" "$LC_QUANT" 2>/dev/null; then',
    '    echo "missing_model_assets"; return 1',
    '  fi',
    `  if [ "$LC_QUANT" = "Q8_0" ]; then MODEL_FILE="${LIVE_CONTROL_SETUP_QUANT_INFO.Q8_0.fileName}"; else MODEL_FILE="${LIVE_CONTROL_SETUP_QUANT_INFO.Q4_K_M.fileName}"; fi`,
    '  MODEL_PATH="$MODEL_DIR/$MODEL_FILE"',
    '  mkdir -p "$LC_PIDS"',
    '  if [ -z "$(lc_verify_pid_file "$LC_PIDS/llama.json" "llama-omni-server" 2>/dev/null || true)" ]; then',
    `    nohup "$OMNI_BIN" -m "$MODEL_PATH" -ngl 99 -c 16384 -b 2048 -ub 512 -t 4 --host 127.0.0.1 --port ${LIVE_CONTROL_SETUP_BACKEND_PORT} >>"$LC_DIR/llama.log" 2>&1 </dev/null &`,
    '    lc_record_pid llama $! "llama-omni-server"',
    '  fi',
    '  if [ -z "$(lc_verify_pid_file "$LC_PIDS/gateway.json" "gateway.py" 2>/dev/null || true)" ]; then',
    `    nohup "$VENV/bin/python" "$GW_SCRIPT" --host 127.0.0.1 --port "$LC_PORT" --internal-host 127.0.0.1 --internal-port ${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT} --http >>"$LC_DIR/gateway.log" 2>&1 </dev/null &`,
    '    lc_record_pid gateway $! "gateway.py"',
    '  fi',
    '  if [ -z "$(lc_verify_pid_file "$LC_PIDS/worker.json" "worker.py" 2>/dev/null || true)" ]; then',
    `    nohup "$VENV/bin/python" "$WK_SCRIPT" --host 127.0.0.1 --port ${LIVE_CONTROL_SETUP_WORKER_PORT} --backend-server-url "http://127.0.0.1:${LIVE_CONTROL_SETUP_BACKEND_PORT}" --gateway-url "http://127.0.0.1:${LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT}" --worker-id local-cpp >>"$LC_DIR/worker.log" 2>&1 </dev/null &`,
    '    lc_record_pid worker $! "worker.py"',
    '  fi',
    '  for i in $(seq 1 30); do',
    '    if ! lc_all_services_alive; then echo "process_exited"; return 1; fi',
    '    if lc_health_ready "$LC_PORT"; then return 0; fi',
    '    sleep 1',
    '  done',
    '  echo "health_failed"; return 1',
    '}',
    'if [ "$LC_ACTION" = "stop" ]; then stop_managed; emit_ctrl 1 ""; exit 0; fi',
    'if [ "$LC_ACTION" = "restart" ]; then stop_managed; sleep 1; fi',
    'LC_START_ERR=$(start_managed)',
    'if [ $? -ne 0 ]; then emit_ctrl 0 "${LC_START_ERR:-start_failed}"; exit 1; fi',
    'emit_ctrl 1 ""',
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
    const ok = (status === 'healthy' || status === 'ok' || parsed.ok === true)
      && (workers === null || workers >= 1);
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
  lockBusy?: boolean;
  pid?: number | null;
  installDir?: string;
  port?: number;
  error?: string;
} | null {
  const raw = extractMarkerJson(stdout, LIVE_CONTROL_SETUP_DEPLOY_MARKER);
  if (!raw) return null;
  return {
    ok: raw.ok !== false,
    started: raw.started === true,
    ...(raw.alreadyRunning === true ? { alreadyRunning: true } : {}),
    ...(raw.lockBusy === true ? { lockBusy: true } : {}),
    pid: typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? raw.pid : null,
    ...(typeof raw.installDir === 'string' ? { installDir: raw.installDir } : {}),
    ...(typeof raw.port === 'number' && Number.isFinite(raw.port) ? { port: raw.port } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
  };
}

export function parseMiniCpmControlOutput(stdout: string): {
  ok: boolean;
  action: string;
  port: number;
  installDir: string;
  quant?: string;
  error?: string;
  health: LiveControlSetupHealthInfo;
} | null {
  const raw = extractMarkerJson(stdout, LIVE_CONTROL_SETUP_CONTROL_MARKER);
  if (!raw) return null;
  return {
    ok: raw.ok !== false,
    action: typeof raw.action === 'string' ? raw.action : 'status',
    port: typeof raw.port === 'number' && Number.isFinite(raw.port) ? raw.port : LIVE_CONTROL_P2P_DEFAULT_PORT,
    installDir: typeof raw.installDir === 'string' ? raw.installDir : LIVE_CONTROL_SETUP_DEFAULT_DIR_POSIX,
    ...(typeof raw.quant === 'string' ? { quant: raw.quant } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    health: parseHealthRaw(raw.healthRaw),
  };
}
