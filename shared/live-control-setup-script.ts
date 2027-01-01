/**
 * Shared cross-platform MiniCPM-o probe, deploy, control, and one-line command
 * generator reused identically by the server setup API and the `imcodes` CLI.
 */
import {
  LIVE_CONTROL_P2P_DEFAULT_PORT,
  validateLiveControlP2pLocalPort,
} from './live-control-p2p.js';
import {
  buildPosixControlTemplate,
  buildPosixDeployTemplate,
  buildWinControlTemplate,
  buildWinDeployTemplate,
  type SetupTemplateConfig,
} from './live-control-setup-templates.js';

export { LIVE_CONTROL_SETUP_OMNI_INIT_PAYLOAD } from './live-control-setup-templates.js';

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

function validateOptionalSetupPort(
  raw: number | undefined,
  fallback: number,
  label: string,
): number {
  if (raw === undefined) return fallback;
  const res = validateLiveControlP2pLocalPort(raw);
  if (!res.ok) throw new Error(`${label}: ${res.error}`);
  return res.port;
}

function buildTemplateConfig(opts: {
  os?: string | null;
  port?: number;
  internalGatewayPort?: number;
  workerPort?: number;
  backendPort?: number;
  installDir?: string;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
  action?: LiveControlSetupAction;
  detached?: boolean;
  waitSeconds?: number;
}): SetupTemplateConfig {
  const os = normalizeSetupOs(opts.os);
  const portRes = validateSetupPort(opts.port);
  if (!portRes.ok) throw new Error(portRes.error);
  const internalGatewayPort = validateOptionalSetupPort(
    opts.internalGatewayPort,
    LIVE_CONTROL_SETUP_INTERNAL_GATEWAY_PORT,
    'internalGatewayPort',
  );
  const workerPort = validateOptionalSetupPort(
    opts.workerPort,
    LIVE_CONTROL_SETUP_WORKER_PORT,
    'workerPort',
  );
  const backendPort = validateOptionalSetupPort(
    opts.backendPort,
    LIVE_CONTROL_SETUP_BACKEND_PORT,
    'backendPort',
  );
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
    ...(opts.action ? { action: opts.action } : {}),
    ...(opts.detached !== undefined ? { detached: opts.detached } : {}),
    ...(opts.waitSeconds !== undefined ? { waitSeconds: opts.waitSeconds } : {}),
    dirExpr: os === 'win32' ? psExpandDirExpr(dirRes.installDir) : posixExpandDirExpr(dirRes.installDir),
    probeMarker: LIVE_CONTROL_SETUP_PROBE_MARKER,
    deployMarker: LIVE_CONTROL_SETUP_DEPLOY_MARKER,
    controlMarker: LIVE_CONTROL_SETUP_CONTROL_MARKER,
    managedBy: LIVE_CONTROL_SETUP_MANAGED_BY,
    managedMarker: LIVE_CONTROL_SETUP_MANAGED_MARKER,
    configFile: LIVE_CONTROL_SETUP_CONFIG_FILE,
    internalGatewayPort,
    workerPort,
    backendPort,
    quantFiles: {
      Q4_K_M: LIVE_CONTROL_SETUP_QUANT_INFO.Q4_K_M.fileName,
      Q8_0: LIVE_CONTROL_SETUP_QUANT_INFO.Q8_0.fileName,
    },
    requiredAssets: LIVE_CONTROL_SETUP_REQUIRED_ASSETS,
    requiredFiles: getMiniCpmRequiredModelFiles(quantRes.quant),
    repoId: mirrorRes.mirror === 'modelscope' ? MODELSCOPE_REPO_ID : HUGGINGFACE_REPO_ID,
    llamaRepoUrl: LLAMA_OMNI_REPO_URL,
    demoRepoUrl: MINICPM_DEMO_REPO_URL,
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
  const cfg = buildTemplateConfig(opts);
  if (cfg.os === 'win32') {
    return [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `$dir = ${cfg.dirExpr}`,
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
      `if (Test-Path -LiteralPath $statePath) { try { $stateObj = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json } catch {} }`,
      `$logTail = @()`,
      `$logPath = Join-Path $dir 'setup.log'`,
      `if (Test-Path -LiteralPath $logPath) { $logTail = @(Get-Content -LiteralPath $logPath -Tail 30) }`,
      `$payload = [ordered]@{ ok = $true; port = $port; installDir = $dir; os = 'win32'; arch = [string]$env:PROCESSOR_ARCHITECTURE; cpu = $cpu; gpu = $gpu; memoryBytes = $mem; diskFreeBytes = $diskFree; healthRaw = $healthRaw; processes = $procs; setupState = $stateObj; logTail = $logTail }`,
      `Write-Output ('${LIVE_CONTROL_SETUP_PROBE_MARKER}' + ($payload | ConvertTo-Json -Compress -Depth 6))`,
    ].join('; ');
  }

  return [
    'set +e',
    `LC_DIR=${cfg.dirExpr}`,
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

export function buildMiniCpmDeployScript(opts: {
  os?: string | null;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
  installDir?: string;
  port?: number;
  internalGatewayPort?: number;
  workerPort?: number;
  backendPort?: number;
  waitSeconds?: number;
} = {}): string {
  const cfg = buildTemplateConfig(opts);
  return cfg.os === 'win32' ? buildWinDeployTemplate(cfg) : buildPosixDeployTemplate(cfg);
}

export function buildMiniCpmControlScript(opts: {
  os?: string | null;
  action: LiveControlSetupAction;
  installDir?: string;
  port?: number;
  internalGatewayPort?: number;
  workerPort?: number;
  backendPort?: number;
  detached?: boolean;
  waitSeconds?: number;
}): string {
  const actionRes = validateSetupAction(opts.action);
  if (!actionRes.ok) throw new Error(actionRes.error);
  const cfg = buildTemplateConfig({ ...opts, action: actionRes.action });
  return cfg.os === 'win32' ? buildWinControlTemplate(cfg) : buildPosixControlTemplate(cfg);
}

export function buildMiniCpmOneLineCommand(opts: {
  os?: string | null;
  mirror?: LiveControlSetupMirror;
  quant?: LiveControlSetupQuant;
  installDir?: string;
  port?: number;
} = {}): string {
  const cfg = buildTemplateConfig(opts);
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
  pending?: boolean;
  started?: boolean;
  pid?: number | null;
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
    ...(raw.pending === true ? { pending: true } : {}),
    ...(raw.started === true ? { started: true } : {}),
    ...(typeof raw.pid === 'number' && Number.isFinite(raw.pid) ? { pid: raw.pid } : {}),
    ...(typeof raw.error === 'string' && raw.error ? { error: raw.error } : {}),
    health: parseHealthRaw(raw.healthRaw),
  };
}
