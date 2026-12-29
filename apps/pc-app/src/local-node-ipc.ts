import { execFile, spawn } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants, existsSync, lstatSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { COOKIE_CSRF, COOKIE_SESSION, HEADER_CSRF } from './bind.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_LOCAL_NODE_CHANNELS = Object.freeze({
  getStatus: 'imcodes:pc-local-node:get-status',
  installThisComputer: 'imcodes:pc-local-node:install-this-computer',
  changed: 'imcodes:pc-local-node:changed',
} as const);

const CONTROLLED_NODE_ID_RE = /^[1-9][0-9]{9}$/;
const INSTALL_CODE_RE = /^[0-9A-HJKMNPQRSTVWXYZ]{12}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const EXPECTED_USER_ID_HEADER = 'X-IMCodes-Expected-User-Id';
/** Matches shared/controlled-node-abi.ts CONTROLLED_NODE_ABI_EDGE without breaking pc-app's rootDir. */
const CONTROLLED_NODE_ABI_EDGE = 'edge';
/** Matches MACOS_PERMISSION_ONBOARDING_PENDING_FILE in src/node/macos-privacy-settings.ts without breaking pc-app's rootDir. */
const MACOS_PERMISSION_ONBOARDING_PENDING_FILE = 'macos-permission-onboarding.pending';
/** Matches CONTROLLED_NODE_SKIP_POST_INSTALL_ONBOARDING_ENV in shared/controlled-node-install.ts without breaking pc-app's rootDir. */
const IMCODES_SKIP_POST_INSTALL_ONBOARDING_ENV = 'IMCODES_SKIP_POST_INSTALL_ONBOARDING';
const MACOS_AIDESK_APP_CANDIDATES = [
  '/Library/Application Support/aidesk/aiDesk.to by IM.codes.app',
  '/Applications/aiDesk.to by IM.codes.app',
] as const;
const PUBLIC_IDENTITY_FILE = 'public-identity.json';
const DEFAULT_LOCAL_PANEL_BASE_URL = 'http://127.0.0.1:43751';
const LOCAL_PANEL_COOKIE_NAME = 'aidesk-local-session';
const LOCAL_PANEL_CSRF_HEADER = 'x-aidesk-csrf';
const QR_AUTH_ROUTE_PATH = '/qr-auth';
const MAX_PUBLIC_IDENTITY_BYTES = 4096;
const MAX_SCRIPT_BYTES = 256 * 1024;
const LOCAL_PANEL_TIMEOUT_MS = 5_000;
const HTTP_TIMEOUT_MS = 15_000;
const DEFAULT_AUTO_CLAIM_COOLDOWN_MS = 60_000;
const DEFAULT_CLAIM_POLL_ATTEMPTS = 6;
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const SUDO_PROBE_TIMEOUT_MS = 15_000;
const SUDO = '/usr/bin/sudo';
const OSASCRIPT = '/usr/bin/osascript';
const PKEXEC = '/usr/bin/pkexec';

export type PcAppLocalNodeInstallErrorCode =
  | 'untrusted_origin'
  | 'not_authenticated'
  | 'unsupported_platform'
  | 'mint_failed'
  | 'download_failed'
  | 'admin_required'
  | 'elevation_declined'
  | 'install_failed'
  | 'in_flight';

export interface PcAppLocalNodeStatus {
  currentOrigin: string | null;
  nodeId: string | null;
  identityServerOrigin: string | null;
  boundToDifferentServer: boolean;
  localBoundServerId: string | null;
  canInstallThisComputer: boolean;
  installing: boolean;
  changeReason?: 'bind';
}

export type PcAppLocalNodeInstallResult =
  | { ok: true; nodeId: string | null; localBoundServerId: string | null }
  | { ok: false; errorCode: PcAppLocalNodeInstallErrorCode };

export type PcAppLocalNodeAutoClaimOutcome =
  | 'claimed'
  | 'already_claimed'
  | 'not_applicable'
  | 'not_authenticated'
  | 'untrusted_origin'
  | 'in_flight'
  | 'cooldown'
  | 'blocked_during_remote_session'
  | 'rate_limited'
  | 'local_panel_unreachable'
  | 'failed';

export interface PcAppLocalNodeAutoClaimResult {
  outcome: PcAppLocalNodeAutoClaimOutcome;
  nodeId: string | null;
}

export interface LocalNodePublicIdentity {
  version: 1;
  nodeId: string;
  serverUrl: string;
}

export interface PcAppLocalNodeArtifactTarget {
  os: 'mac' | 'win' | 'linux';
  arch: 'universal' | 'x64' | 'arm64';
}

export type PcAppLocalNodeCommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
  extraEnv?: Record<string, string>,
) => Promise<void>;

export interface PcAppLocalNodeControllerDeps {
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  getCurrentTrustedOrigin: () => string | null;
  getLocalBoundServerId: (origin: string | null) => string | null;
  getSessionCookies: (origin: string) => Promise<{ sessionValue: string | null; csrfValue: string | null }>;
  sendToRenderer?: (channel: string, payload: unknown) => void;
  onStatusChanged?: (status: PcAppLocalNodeStatus) => void;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  tempRoot?: string;
  identityPaths?: readonly string[];
  fetchImpl?: typeof fetch;
  runCommand?: PcAppLocalNodeCommandRunner;
  isRoot?: () => boolean;
  pollAttempts?: number;
  pollIntervalMs?: number;
  localPanelBaseUrl?: string;
  autoClaimCooldownMs?: number;
  claimPollAttempts?: number;
  now?: () => number;
  openMacosPermissionOnboarding?: () => Promise<void> | void;
}

export interface PcAppLocalNodeController {
  getStatus: () => PcAppLocalNodeStatus;
  tryAutoClaimLocalNode: () => Promise<PcAppLocalNodeAutoClaimResult>;
  resetAutoClaimCooldown: (origin?: string | null) => void;
  notifyAuthSessionEnded: (origin?: string | null) => void;
  notifyAuthSessionCookieUpdated: (origin?: string | null, sessionValue?: string | null) => void;
  installThisComputer: () => Promise<PcAppLocalNodeInstallResult>;
  invalidateOriginContext: () => void;
  notifyChanged: (options?: { changeReason?: 'bind' }) => void;
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
}

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.origin || url.origin === 'null') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function isAllowedTransportUrl(url: URL): boolean {
  return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname));
}

function extractSetCookieValue(headers: Headers, cookieName: string): string | null {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  const rawList = typeof withGetSetCookie.getSetCookie === 'function'
    ? withGetSetCookie.getSetCookie()
    : (() => {
        const single = headers.get('set-cookie');
        return single ? [single] : [];
      })();
  for (const headerLine of rawList) {
    const parts = headerLine.split(',');
    for (const part of parts) {
      const firstSegment = part.split(';', 1)[0]?.trim() ?? '';
      const eqIdx = firstSegment.indexOf('=');
      if (eqIdx <= 0) continue;
      const name = firstSegment.slice(0, eqIdx).trim();
      const val = firstSegment.slice(eqIdx + 1).trim();
      if (name === cookieName && val) return val;
    }
  }
  return null;
}

function extractLocalPanelCsrf(html: string): string | null {
  const match = /"csrf"\s*:\s*"((?:\\.|[^"\\])+)"/.exec(html);
  if (!match?.[1]) return null;
  try {
    const decoded = JSON.parse(`"${match[1]}"`) as unknown;
    return typeof decoded === 'string' && decoded.trim() ? decoded.trim() : null;
  } catch {
    return null;
  }
}

function parseSameOriginClaimQrUrl(
  rawQrUrl: unknown,
  expectedOrigin: string,
): { sessionId: string; qrSecret: string } | null {
  if (typeof rawQrUrl !== 'string' || !rawQrUrl.trim()) return null;
  try {
    const parsed = new URL(rawQrUrl.trim());
    if (!isAllowedTransportUrl(parsed)) return null;
    if (parsed.origin !== expectedOrigin) return null;
    if (parsed.pathname !== QR_AUTH_ROUTE_PATH) return null;
    const sessionId = parsed.searchParams.get('s')?.trim() ?? '';
    const qrSecret = parsed.searchParams.get('t')?.trim() ?? '';
    if (sessionId.length < 16 || sessionId.length > 64 || /\s/.test(sessionId)) return null;
    if (qrSecret.length < 24 || qrSecret.length > 128 || /\s/.test(qrSecret)) return null;
    return { sessionId, qrSecret };
  } catch {
    return null;
  }
}

export function resolvePcAppLocalNodeArtifactTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PcAppLocalNodeArtifactTarget | null {
  if (platform === 'darwin' && (arch === 'arm64' || arch === 'x64')) {
    return { os: 'mac', arch: 'universal' };
  }
  if (platform === 'win32' && arch === 'x64') {
    return { os: 'win', arch: 'x64' };
  }
  if (platform === 'linux' && arch === 'x64') {
    return { os: 'linux', arch: 'x64' };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return { os: 'linux', arch: 'arm64' };
  }
  return null;
}

export function defaultPublicIdentityCandidatePaths(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === 'darwin') {
    return [
      `/etc/imcodes/node/${PUBLIC_IDENTITY_FILE}`,
      `/Library/Application Support/imcodes/${PUBLIC_IDENTITY_FILE}`,
      `/Library/Application Support/imcodes-node/${PUBLIC_IDENTITY_FILE}`,
    ];
  }
  if (platform === 'win32') {
    const programData = env.ProgramData && env.ProgramData.trim() ? env.ProgramData.trim() : 'C:\\ProgramData';
    return [
      `${programData}\\IM.codes\\node\\${PUBLIC_IDENTITY_FILE}`,
      `${programData}\\imcodes\\${PUBLIC_IDENTITY_FILE}`,
      `${programData}\\imcodes-node\\${PUBLIC_IDENTITY_FILE}`,
    ];
  }
  return [
    `/etc/imcodes/node/${PUBLIC_IDENTITY_FILE}`,
    `/var/lib/imcodes-node/${PUBLIC_IDENTITY_FILE}`,
  ];
}

export function readLocalNodePublicIdentity(candidatePaths: readonly string[]): LocalNodePublicIdentity | null {
  for (const filePath of candidatePaths) {
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_PUBLIC_IDENTITY_BYTES) {
        continue;
      }
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      if (rec.version !== 1) continue;
      const nodeId = typeof rec.nodeId === 'string' ? rec.nodeId.trim() : '';
      if (!CONTROLLED_NODE_ID_RE.test(nodeId)) continue;
      const serverOrigin = normalizeHttpOrigin(typeof rec.serverUrl === 'string' ? rec.serverUrl : null);
      if (!serverOrigin) continue;
      return {
        version: 1,
        nodeId,
        serverUrl: serverOrigin,
      };
    } catch {
      continue;
    }
  }
  return null;
}

const defaultRunCommand: PcAppLocalNodeCommandRunner = (file, args, timeoutMs, extraEnv) => new Promise(
  (resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
        ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
      },
      (error, _stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr ?? '') }));
        else resolve();
      },
    );
  },
);

function windowsPowerShellExe(env: NodeJS.ProcessEnv = process.env): string {
  const sysRoot = env.SystemRoot && env.SystemRoot.trim() ? env.SystemRoot.trim() : 'C:\\Windows';
  return path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function runElevatedInstallScript(
  platform: NodeJS.Platform,
  scriptPath: string,
  run: PcAppLocalNodeCommandRunner,
  isRoot: boolean,
  env: NodeJS.ProcessEnv,
  canProceed: () => boolean,
): Promise<'ok' | 'admin_required' | 'declined' | 'failed' | 'untrusted_origin'> {
  if (!canProceed()) {
    return 'untrusted_origin';
  }
  if (platform === 'win32') {
    if (scriptPath.includes('"') || scriptPath.includes('\r') || scriptPath.includes('\n')) {
      return 'failed';
    }
    const psExe = windowsPowerShellExe(env);
    const launcherScript = [
      '$ErrorActionPreference = "Stop"',
      '$ps = $env:IMCODES_POWERSHELL_EXE',
      '$script = $env:IMCODES_NODE_INSTALL_SCRIPT',
      'if ([string]::IsNullOrWhiteSpace($ps) -or [string]::IsNullOrWhiteSpace($script)) { exit 2 }',
      'if (-not (Test-Path -LiteralPath $script)) { exit 2 }',
      '$id = [Security.Principal.WindowsIdentity]::GetCurrent()',
      '$pr = New-Object Security.Principal.WindowsPrincipal($id)',
      'if ($pr.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { & $ps -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File $script -ImcodesNonInteractive; exit $LASTEXITCODE }',
      '$argLine = \'-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "\' + $script + \'" -ImcodesNonInteractive\'',
      '$p = Start-Process -FilePath $ps -ArgumentList $argLine -Verb RunAs -WindowStyle Hidden -PassThru -Wait',
      'if (-not $p) { exit 1 }',
      'exit $p.ExitCode',
    ].join('; ');
    const encoded = Buffer.from(launcherScript, 'utf16le').toString('base64');
    try {
      await run(psExe, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], INSTALL_TIMEOUT_MS, {
        IMCODES_POWERSHELL_EXE: psExe,
        IMCODES_NODE_INSTALL_SCRIPT: scriptPath,
      });
      return 'ok';
    } catch (error) {
      const msg = `${(error as { message?: string; stderr?: string })?.message ?? ''} ${(error as { stderr?: string })?.stderr ?? ''}`;
      if (/1223|canceled by the user|cancelled by the user/i.test(msg)) {
        return 'declined';
      }
      return 'failed';
    }
  }

  if (isRoot) {
    if (!canProceed()) return 'untrusted_origin';
    const rootExtraEnv = platform === 'darwin'
      ? {
        [IMCODES_SKIP_POST_INSTALL_ONBOARDING_ENV]: '1',
        ...(env.IMCODES_HOME?.trim() ? { IMCODES_HOME: env.IMCODES_HOME.trim() } : {}),
      }
      : undefined;
    return run('/bin/sh', [scriptPath], INSTALL_TIMEOUT_MS, rootExtraEnv).then(() => 'ok' as const, () => 'failed' as const);
  }
  const passwordless = await run(SUDO, ['-n', 'true'], SUDO_PROBE_TIMEOUT_MS).then(() => true, () => false);
  if (!canProceed()) {
    return 'untrusted_origin';
  }
  if (passwordless) {
    const sudoArgs = platform === 'darwin'
      ? ['-n', '/bin/sh', '-c', `${IMCODES_SKIP_POST_INSTALL_ONBOARDING_ENV}=1 exec /bin/sh "$1"`, '_', scriptPath]
      : ['-n', '/bin/sh', scriptPath];
    return run(SUDO, sudoArgs, INSTALL_TIMEOUT_MS).then(() => 'ok' as const, () => 'failed' as const);
  }
  if (platform === 'darwin') {
    if (!canProceed()) return 'untrusted_origin';
    return run(OSASCRIPT, [
      '-e', 'on run argv',
      '-e', `do shell script "${IMCODES_SKIP_POST_INSTALL_ONBOARDING_ENV}=1 /bin/sh " & quoted form of (item 1 of argv) with administrator privileges`,
      '-e', 'end run',
      scriptPath,
    ], INSTALL_TIMEOUT_MS).then(
      () => 'ok' as const,
      (error: { stderr?: string; message?: string }) => (
        /\(-128\)|User canceled/i.test(`${error?.stderr ?? ''} ${error?.message ?? ''}`)
          ? 'declined' as const
          : 'failed' as const
      ),
    );
  }
  if (platform === 'linux') {
    if (!canProceed()) return 'untrusted_origin';
    try {
      await run(PKEXEC, ['/bin/sh', scriptPath], INSTALL_TIMEOUT_MS);
      return 'ok';
    } catch (error) {
      const err = error as NodeJS.ErrnoException & { status?: number; code?: unknown; stderr?: string };
      if (err.code === 'ENOENT') return 'admin_required';
      if (err.status === 126 || err.status === 127 || /dismissed|canceled|cancelled/i.test(String(err.stderr ?? err.message ?? ''))) {
        return 'declined';
      }
      return 'failed';
    }
  }
  return 'admin_required';
}

export function createPcAppLocalNodeController(
  deps: PcAppLocalNodeControllerDeps,
): PcAppLocalNodeController {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchImpl ?? fetch;
  const runCmd = deps.runCommand ?? defaultRunCommand;
  const checkIsRoot = deps.isRoot ?? (() => typeof process.getuid === 'function' && process.getuid() === 0);
  const pollAttempts = deps.pollAttempts ?? 25;
  const pollIntervalMs = deps.pollIntervalMs ?? 300;
  const autoClaimCooldownMs = deps.autoClaimCooldownMs ?? DEFAULT_AUTO_CLAIM_COOLDOWN_MS;
  const claimPollAttempts = Math.max(1, deps.claimPollAttempts ?? Math.min(pollAttempts, DEFAULT_CLAIM_POLL_ATTEMPTS));
  const nowFn = deps.now ?? (() => Date.now());
  const localPanelOrigin = (() => {
    const normalized = normalizeHttpOrigin(deps.localPanelBaseUrl ?? DEFAULT_LOCAL_PANEL_BASE_URL);
    if (!normalized) return null;
    try {
      return isLoopbackHost(new URL(normalized).hostname) ? normalized : null;
    } catch {
      return null;
    }
  })();
  let installing = false;
  let originEpoch = 0;
  let registeredIpc: PcAppIpcMainLike | null = null;
  let activeAutoClaim: Promise<PcAppLocalNodeAutoClaimResult & { authChanged?: boolean }> | null = null;
  let activeClaimOrigin: string | null = null;
  let activeClaimSessionHash: string | null = null;
  let pendingAutoClaimTarget: { origin: string; epoch: number } | null = null;
  const autoClaimStates = new Map<
    string,
    { outcome: PcAppLocalNodeAutoClaimOutcome; at: number; sessionHash: string }
  >();

  const getCandidatePaths = () => deps.identityPaths ?? defaultPublicIdentityCandidatePaths(platform, env);

  const hashSessionCookie = (sessionValue: string): string => (
    createHash('sha256').update(sessionValue).digest('hex').slice(0, 16)
  );

  const fetchStrict = async (
    url: string,
    expectedOrigin: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        ...init,
        redirect: 'error',
        signal: ctrl.signal,
      });
      if (res.redirected) {
        throw new Error('unexpected_redirect');
      }
      const responseOrigin = normalizeHttpOrigin(res.url || url);
      if (!responseOrigin || responseOrigin !== expectedOrigin) {
        throw new Error('origin_mismatch');
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  const resetAutoClaimCooldown = (origin?: string | null): void => {
    const normalized = origin ? normalizeHttpOrigin(origin) : null;
    for (const [key, entry] of autoClaimStates.entries()) {
      if (entry.outcome === 'claimed' || entry.outcome === 'already_claimed') continue;
      if (!normalized || key.startsWith(`${normalized}\n`)) {
        autoClaimStates.delete(key);
      }
    }
  };

  const notifyAuthSessionEnded = (origin?: string | null): void => {
    const normalized = origin ? normalizeHttpOrigin(origin) : null;
    const currentOrigin = normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    if (!normalized || normalized === currentOrigin) {
      originEpoch += 1;
      if (pendingAutoClaimTarget && (!normalized || pendingAutoClaimTarget.origin === normalized)) {
        pendingAutoClaimTarget = null;
      }
    }
    resetAutoClaimCooldown(normalized);
  };

  const notifyAuthSessionCookieUpdated = (origin?: string | null, sessionValue?: string | null): void => {
    const normalized = origin ? normalizeHttpOrigin(origin) : null;
    const currentOrigin = normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    if (normalized && currentOrigin && normalized !== currentOrigin) return;
    const nextHash = typeof sessionValue === 'string' && sessionValue.trim()
      ? hashSessionCookie(sessionValue.trim())
      : null;
    if (
      (activeAutoClaim !== null || installing)
      && activeClaimOrigin === (normalized ?? currentOrigin)
      && nextHash !== null
      && activeClaimSessionHash !== null
      && nextHash !== activeClaimSessionHash
    ) {
      // Same-origin account switch while an older claim probe is still in flight:
      // invalidate the stale in-flight context and clear non-claimed cooldowns.
      originEpoch += 1;
      resetAutoClaimCooldown(normalized ?? currentOrigin);
    }
  };

  const getStatusForOrigin = (originOverride?: string | null): PcAppLocalNodeStatus => {
    const currentOrigin = originOverride !== undefined
      ? normalizeHttpOrigin(originOverride)
      : normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    const identity = readLocalNodePublicIdentity(getCandidatePaths());
    const identityServerOrigin = identity?.serverUrl ?? null;
    const sameServer = Boolean(currentOrigin && identityServerOrigin && identityServerOrigin === currentOrigin);
    const boundToDifferentServer = Boolean(currentOrigin && identityServerOrigin && identityServerOrigin !== currentOrigin);
    const nodeId = sameServer && identity ? identity.nodeId : null;
    const rawLocalBoundServerId = currentOrigin ? deps.getLocalBoundServerId(currentOrigin) : null;
    const localBoundServerId = typeof rawLocalBoundServerId === 'string' && rawLocalBoundServerId.trim()
      ? rawLocalBoundServerId.trim()
      : null;
    const canInstallThisComputer = Boolean(currentOrigin && resolvePcAppLocalNodeArtifactTarget(platform, arch));
    return {
      currentOrigin,
      nodeId,
      identityServerOrigin,
      boundToDifferentServer,
      localBoundServerId,
      canInstallThisComputer,
      installing,
    };
  };

  const getStatus = (): PcAppLocalNodeStatus => getStatusForOrigin();

  const notifyChanged = (options?: { changeReason?: 'bind' }): void => {
    try {
      const baseStatus = getStatus();
      const status: PcAppLocalNodeStatus = options?.changeReason === 'bind'
        ? { ...baseStatus, changeReason: 'bind' }
        : baseStatus;
      deps.onStatusChanged?.(status);
      if (status.currentOrigin) {
        deps.sendToRenderer?.(PC_APP_LOCAL_NODE_CHANNELS.changed, status);
      }
    } catch {
      // Best-effort UI notification.
    }
  };

  const invalidateOriginContext = (): void => {
    originEpoch += 1;
    if (pendingAutoClaimTarget && pendingAutoClaimTarget.epoch < originEpoch) {
      pendingAutoClaimTarget = null;
    }
    notifyChanged();
  };

  const drainPendingAutoClaim = (
    finishedOrigin: string,
    finishedEpoch: number,
    outcome?: PcAppLocalNodeAutoClaimOutcome,
    abortedForAuthChange = false,
  ): void => {
    if (!pendingAutoClaimTarget || installing || activeAutoClaim) return;
    const pending = pendingAutoClaimTarget;
    pendingAutoClaimTarget = null;
    const currentOrigin = normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    if (currentOrigin !== pending.origin || originEpoch !== pending.epoch) return;
    const switchedContext = pending.origin !== finishedOrigin || pending.epoch !== finishedEpoch;
    if (switchedContext || abortedForAuthChange || outcome === 'not_authenticated') {
      void tryAutoClaimLocalNode();
    }
  };

  const triggerMacosOnboarding = async (): Promise<void> => {
    if (platform !== 'darwin' || env.IMCODES_HOME?.trim()) return;
    try {
      if (deps.openMacosPermissionOnboarding) {
        await deps.openMacosPermissionOnboarding();
        return;
      }
      if (deps.runCommand || process.platform !== 'darwin') return;
      const stateDir = path.join(env.HOME?.trim() || os.homedir(), '.imcodes');
      const pendingMarker = path.join(stateDir, MACOS_PERMISSION_ONBOARDING_PENDING_FILE);
      const appPath = MACOS_AIDESK_APP_CANDIDATES.find((candidate) => existsSync(candidate));
      if (appPath) {
        await rm(pendingMarker, { force: true }).catch(() => {});
        const child = spawn('/usr/bin/open', ['-a', appPath], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        return;
      }
      await mkdir(stateDir, { recursive: true });
      await writeFile(pendingMarker, `${Date.now()}\n`, { mode: 0o600 });
    } catch {
      // Best-effort post-install permission onboarding; never fail install or claim.
    }
  };

  const executeZeroElevationClaim = async (
    initiatedOrigin: string,
    initiatedEpoch: number,
    identity: LocalNodePublicIdentity,
    auth: { sessionValue: string; csrfValue: string },
    source: 'auto' | 'manual',
  ): Promise<PcAppLocalNodeAutoClaimResult & { authChanged?: boolean }> => {
    const isSameTrustedContext = () => (
      originEpoch === initiatedEpoch
      && normalizeHttpOrigin(deps.getCurrentTrustedOrigin()) === initiatedOrigin
    );
    const stateKey = `${initiatedOrigin}\n${identity.nodeId}`;
    const sessionHash = hashSessionCookie(auth.sessionValue);
    const recordAutoState = (outcome: PcAppLocalNodeAutoClaimOutcome) => {
      if (outcome === 'untrusted_origin' || outcome === 'not_authenticated' || outcome === 'in_flight' || outcome === 'cooldown') {
        return;
      }
      autoClaimStates.set(stateKey, { outcome, at: nowFn(), sessionHash });
    };

    if (source === 'auto') {
      const prior = autoClaimStates.get(stateKey);
      if (prior) {
        if (prior.outcome === 'claimed' || prior.outcome === 'already_claimed') {
          return { outcome: 'already_claimed', nodeId: identity.nodeId };
        }
        if (prior.sessionHash === sessionHash && (nowFn() - prior.at) < autoClaimCooldownMs) {
          return { outcome: 'cooldown', nodeId: identity.nodeId };
        }
      }
    }

    if (!localPanelOrigin) {
      return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
    }
    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Step 1: Bootstrap local panel session cookie & CSRF token (strictly isolated from server cookies).
    let localCookie = '';
    let localCsrf = '';
    try {
      const rootRes = await fetchStrict(
        `${localPanelOrigin}/`,
        localPanelOrigin,
        { method: 'GET' },
        LOCAL_PANEL_TIMEOUT_MS,
      );
      if (!rootRes.ok) {
        recordAutoState('local_panel_unreachable');
        return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
      }
      const cookieVal = extractSetCookieValue(rootRes.headers, LOCAL_PANEL_COOKIE_NAME);
      const html = await rootRes.text();
      const csrfVal = extractLocalPanelCsrf(html);
      if (!cookieVal || !csrfVal) {
        recordAutoState('local_panel_unreachable');
        return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
      }
      localCookie = cookieVal;
      localCsrf = csrfVal;
    } catch {
      recordAutoState('local_panel_unreachable');
      return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
    }
    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Step 2: Inspect local panel /api/state to verify matching publicNodeId & claimState === 'unclaimed'.
    const localHeaders = {
      cookie: `${LOCAL_PANEL_COOKIE_NAME}=${localCookie}`,
    };
    try {
      const stateRes = await fetchStrict(
        `${localPanelOrigin}/api/state`,
        localPanelOrigin,
        { method: 'GET', headers: localHeaders },
        LOCAL_PANEL_TIMEOUT_MS,
      );
      if (!stateRes.ok) {
        recordAutoState('local_panel_unreachable');
        return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
      }
      const panelState = await stateRes.json().catch(() => null) as {
        publicNodeId?: unknown;
        claimState?: unknown;
      } | null;
      if (!panelState || panelState.publicNodeId !== identity.nodeId) {
        return { outcome: 'not_applicable', nodeId: identity.nodeId };
      }
      if (panelState.claimState === 'claimed') {
        recordAutoState('already_claimed');
        return { outcome: 'already_claimed', nodeId: identity.nodeId };
      }
      if (panelState.claimState !== 'unclaimed') {
        return { outcome: 'not_applicable', nodeId: identity.nodeId };
      }
    } catch {
      recordAutoState('local_panel_unreachable');
      return { outcome: 'local_panel_unreachable', nodeId: identity.nodeId };
    }
    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Step 3: Trigger local panel qr_claim_start to obtain an authenticated claim_only QR URL.
    let claimPayload: { sessionId: string; qrSecret: string } | null = null;
    try {
      const actionRes = await fetchStrict(
        `${localPanelOrigin}/api/action`,
        localPanelOrigin,
        {
          method: 'POST',
          headers: {
            ...localHeaders,
            origin: localPanelOrigin,
            [LOCAL_PANEL_CSRF_HEADER]: localCsrf,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ action: 'qr_claim_start' }),
        },
        LOCAL_PANEL_TIMEOUT_MS,
      );
      const actionJson = await actionRes.json().catch(() => null) as {
        ok?: unknown;
        error?: unknown;
        qrClaim?: { qrUrl?: unknown } | null;
      } | null;
      const errStr = typeof actionJson?.error === 'string' ? actionJson.error : '';
      if (actionRes.status === 409) {
        if (errStr === 'already_claimed') {
          recordAutoState('already_claimed');
          return { outcome: 'already_claimed', nodeId: identity.nodeId };
        }
        if (errStr === 'qr_claim_blocked_during_remote_session') {
          recordAutoState('blocked_during_remote_session');
          return { outcome: 'blocked_during_remote_session', nodeId: identity.nodeId };
        }
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
      if (actionRes.status === 429 || errStr === 'qr_rate_limited') {
        recordAutoState('rate_limited');
        return { outcome: 'rate_limited', nodeId: identity.nodeId };
      }
      if (!actionRes.ok || actionJson?.ok !== true) {
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
      claimPayload = parseSameOriginClaimQrUrl(actionJson.qrClaim?.qrUrl, initiatedOrigin);
      if (!claimPayload) {
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
    } catch {
      recordAutoState('failed');
      return { outcome: 'failed', nodeId: identity.nodeId };
    }
    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Step 4: Re-verify live auth cookies right before confirming so mid-flight logout
    // or same-origin account switch can never confirm with a stale session.
    try {
      const liveCookies = await deps.getSessionCookies(initiatedOrigin);
      if (!isSameTrustedContext()) {
        return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
      }
      const liveSession = liveCookies.sessionValue?.trim() ?? '';
      const liveCsrf = liveCookies.csrfValue?.trim() ?? '';
      if (!liveSession || !liveCsrf) {
        return { outcome: 'untrusted_origin', nodeId: identity.nodeId, authChanged: true };
      }
      if (liveSession !== auth.sessionValue || liveCsrf !== auth.csrfValue) {
        return { outcome: 'untrusted_origin', nodeId: identity.nodeId, authChanged: true };
      }
    } catch {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Confirm the claim against initiatedOrigin using the verified current session cookies.
    try {
      const confirmRes = await fetchStrict(
        `${initiatedOrigin}/api/qr-auth/confirm`,
        initiatedOrigin,
        {
          method: 'POST',
          headers: {
            origin: initiatedOrigin,
            cookie: `${COOKIE_SESSION}=${auth.sessionValue}; ${COOKIE_CSRF}=${auth.csrfValue}`,
            [HEADER_CSRF]: auth.csrfValue,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId: claimPayload.sessionId,
            qrSecret: claimPayload.qrSecret,
          }),
        },
        HTTP_TIMEOUT_MS,
      );
      if (confirmRes.status === 401 || confirmRes.status === 403) {
        return { outcome: 'not_authenticated', nodeId: identity.nodeId };
      }
      if (confirmRes.status === 409) {
        const errBody = await confirmRes.json().catch(() => null) as { error?: unknown } | null;
        if (errBody?.error === 'device_already_claimed' || errBody?.error === 'already_claimed') {
          recordAutoState('already_claimed');
          return { outcome: 'already_claimed', nodeId: identity.nodeId };
        }
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
      if (confirmRes.status === 429) {
        recordAutoState('rate_limited');
        return { outcome: 'rate_limited', nodeId: identity.nodeId };
      }
      if (!confirmRes.ok) {
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
      const confirmJson = await confirmRes.json().catch(() => null) as { ok?: unknown } | null;
      if (confirmJson && confirmJson.ok === false) {
        recordAutoState('failed');
        return { outcome: 'failed', nodeId: identity.nodeId };
      }
    } catch {
      recordAutoState('failed');
      return { outcome: 'failed', nodeId: identity.nodeId };
    }

    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }

    // Step 5: Best-effort brief poll on local panel /api/state so daemon_claim_updated settles before UI refresh.
    for (let i = 0; i < claimPollAttempts; i += 1) {
      if (!isSameTrustedContext()) {
        return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
      }
      try {
        const pollRes = await fetchStrict(
          `${localPanelOrigin}/api/state`,
          localPanelOrigin,
          { method: 'GET', headers: localHeaders },
          LOCAL_PANEL_TIMEOUT_MS,
        );
        if (pollRes.ok) {
          const polled = await pollRes.json().catch(() => null) as { claimState?: unknown } | null;
          if (polled && polled.claimState !== 'unclaimed') {
            break;
          }
        }
      } catch {
        // Server confirm succeeded; local state update arrives asynchronously over WebSocket.
        break;
      }
      if (i + 1 < claimPollAttempts && pollIntervalMs > 0) {
        await new Promise((r) => setTimeout(r, pollIntervalMs));
      }
    }

    if (!isSameTrustedContext()) {
      return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
    }
    recordAutoState('claimed');
    notifyChanged();
    await triggerMacosOnboarding();
    return { outcome: 'claimed', nodeId: identity.nodeId };
  };

  const tryAutoClaimLocalNode = async (): Promise<PcAppLocalNodeAutoClaimResult> => {
    const initiatedOrigin = normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    const initiatedEpoch = originEpoch;
    if (!initiatedOrigin) return { outcome: 'untrusted_origin', nodeId: null };
    const identity = readLocalNodePublicIdentity(getCandidatePaths());
    if (!identity || identity.serverUrl !== initiatedOrigin) {
      return { outcome: 'not_applicable', nodeId: null };
    }
    if (installing) {
      pendingAutoClaimTarget = { origin: initiatedOrigin, epoch: initiatedEpoch };
      return { outcome: 'in_flight', nodeId: identity.nodeId };
    }
    if (activeAutoClaim) {
      // Preserve the latest trusted context (same-origin cookie arrival, account switch,
      // or server switch) so releasing the single-flight lock replays it once cleanly.
      pendingAutoClaimTarget = { origin: initiatedOrigin, epoch: initiatedEpoch };
      return { outcome: 'in_flight', nodeId: identity.nodeId };
    }

    activeClaimOrigin = initiatedOrigin;
    activeClaimSessionHash = null;
    const promise = (async (): Promise<PcAppLocalNodeAutoClaimResult & { authChanged?: boolean }> => {
      const cookies = await deps.getSessionCookies(initiatedOrigin);
      if (originEpoch !== initiatedEpoch || normalizeHttpOrigin(deps.getCurrentTrustedOrigin()) !== initiatedOrigin) {
        return { outcome: 'untrusted_origin', nodeId: identity.nodeId };
      }
      const sessionValue = cookies.sessionValue?.trim() ?? '';
      const csrfValue = cookies.csrfValue?.trim() ?? '';
      if (!sessionValue || !csrfValue) {
        return { outcome: 'not_authenticated', nodeId: identity.nodeId };
      }
      activeClaimSessionHash = hashSessionCookie(sessionValue);
      return executeZeroElevationClaim(
        initiatedOrigin,
        initiatedEpoch,
        identity,
        { sessionValue, csrfValue },
        'auto',
      );
    })();

    activeAutoClaim = promise;
    let finalResult: (PcAppLocalNodeAutoClaimResult & { authChanged?: boolean }) | null = null;
    try {
      finalResult = await promise;
      return { outcome: finalResult.outcome, nodeId: finalResult.nodeId };
    } finally {
      if (activeAutoClaim === promise) {
        activeAutoClaim = null;
        if (!installing) {
          activeClaimOrigin = null;
          activeClaimSessionHash = null;
        }
      }
      drainPendingAutoClaim(
        initiatedOrigin,
        initiatedEpoch,
        finalResult?.outcome,
        Boolean(finalResult?.authChanged),
      );
    }
  };

  const installThisComputer = async (): Promise<PcAppLocalNodeInstallResult> => {
    if (installing) return { ok: false, errorCode: 'in_flight' };
    const initiatedOrigin = normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    const initiatedEpoch = originEpoch;
    if (!initiatedOrigin) return { ok: false, errorCode: 'untrusted_origin' };
    const target = resolvePcAppLocalNodeArtifactTarget(platform, arch);
    if (!target) return { ok: false, errorCode: 'unsupported_platform' };

    const isSameTrustedContext = () => (
      originEpoch === initiatedEpoch
      && normalizeHttpOrigin(deps.getCurrentTrustedOrigin()) === initiatedOrigin
    );

    const hasAnyCandidateIdentityFile = (): boolean =>
      getCandidatePaths().some((candidatePath) => {
        try {
          return existsSync(candidatePath);
        } catch {
          return false;
        }
      });
    const wasCrossServerRebind = getStatusForOrigin(initiatedOrigin).boundToDifferentServer;
    const hadIdentityFileBeforeInstall = hasAnyCandidateIdentityFile();

    installing = true;
    notifyChanged();
    let manualOutcome: PcAppLocalNodeAutoClaimOutcome | undefined;
    let manualAuthChanged = false;
    try {
      if (activeAutoClaim) {
        const bgResult = await activeAutoClaim.catch(() => ({ outcome: 'failed' as const, nodeId: null, authChanged: false }));
        if (bgResult.authChanged) manualAuthChanged = true;
        if (!isSameTrustedContext()) {
          manualOutcome = 'untrusted_origin';
          return { ok: false, errorCode: 'untrusted_origin' };
        }
        if (bgResult.outcome === 'claimed') {
          manualOutcome = 'claimed';
          return {
            ok: true,
            nodeId: bgResult.nodeId,
            localBoundServerId: deps.getLocalBoundServerId(initiatedOrigin),
          };
        }
      }

      activeClaimOrigin = initiatedOrigin;
      activeClaimSessionHash = null;
      const cookies = await deps.getSessionCookies(initiatedOrigin);
      if (!isSameTrustedContext()) {
        manualOutcome = 'untrusted_origin';
        return { ok: false, errorCode: 'untrusted_origin' };
      }
      const sessionValue = cookies.sessionValue?.trim() ?? '';
      const csrfValue = cookies.csrfValue?.trim() ?? '';
      if (!sessionValue || !csrfValue) {
        manualOutcome = 'not_authenticated';
        return { ok: false, errorCode: 'not_authenticated' };
      }
      activeClaimSessionHash = hashSessionCookie(sessionValue);

      // Fast path: if a same-origin unclaimed pre-deployed node is running locally, claim it with zero elevation.
      const localIdentity = readLocalNodePublicIdentity(getCandidatePaths());
      if (localIdentity && localIdentity.serverUrl === initiatedOrigin) {
        const claimResult = await executeZeroElevationClaim(
          initiatedOrigin,
          initiatedEpoch,
          localIdentity,
          { sessionValue, csrfValue },
          'manual',
        );
        manualOutcome = claimResult.outcome;
        if (claimResult.authChanged) manualAuthChanged = true;
        if (claimResult.outcome === 'untrusted_origin') {
          return { ok: false, errorCode: 'untrusted_origin' };
        }
        if (claimResult.outcome === 'not_authenticated') {
          return { ok: false, errorCode: 'not_authenticated' };
        }
        if (claimResult.outcome === 'claimed') {
          return {
            ok: true,
            nodeId: claimResult.nodeId,
            localBoundServerId: deps.getLocalBoundServerId(initiatedOrigin),
          };
        }
      }

      const authHeaders: Record<string, string> = {
        origin: initiatedOrigin,
        cookie: `${COOKIE_SESSION}=${sessionValue}; ${COOKIE_CSRF}=${csrfValue}`,
        [HEADER_CSRF]: csrfValue,
      };

      // Resolve expectedUserId for /api/enroll/v2/ticket expectation header.
      let expectedUserId = '';
      try {
        const meCtrl = new AbortController();
        const meTimer = setTimeout(() => meCtrl.abort(), HTTP_TIMEOUT_MS);
        try {
          const meRes = await fetchFn(`${initiatedOrigin}/api/auth/user/me`, {
            method: 'GET',
            headers: authHeaders,
            redirect: 'error',
            signal: meCtrl.signal,
          });
          if (meRes.status === 401 || meRes.status === 403) {
            return { ok: false, errorCode: 'not_authenticated' };
          }
          if (!meRes.ok) return { ok: false, errorCode: 'mint_failed' };
          const meJson = await meRes.json() as { id?: unknown };
          expectedUserId = typeof meJson?.id === 'string' ? meJson.id.trim() : '';
        } finally {
          clearTimeout(meTimer);
        }
      } catch {
        return { ok: false, errorCode: 'mint_failed' };
      }
      if (!isSameTrustedContext()) return { ok: false, errorCode: 'untrusted_origin' };
      if (!expectedUserId) return { ok: false, errorCode: 'not_authenticated' };

      const hostServerId = deps.getLocalBoundServerId(initiatedOrigin);
      let installCode = '';
      let expectedScriptSha256 = '';
      try {
        const mintCtrl = new AbortController();
        const mintTimer = setTimeout(() => mintCtrl.abort(), HTTP_TIMEOUT_MS);
        try {
          const mintRes = await fetchFn(`${initiatedOrigin}/api/enroll/v2/ticket`, {
            method: 'POST',
            headers: {
              ...authHeaders,
              'content-type': 'application/json',
              [EXPECTED_USER_ID_HEADER]: expectedUserId,
            },
            body: JSON.stringify({
              version: 2,
              os: target.os,
              arch: target.arch,
              abiProfile: CONTROLLED_NODE_ABI_EDGE,
              delivery: 'install_command',
              ...(hostServerId ? { hostServerId } : {}),
            }),
            redirect: 'error',
            signal: mintCtrl.signal,
          });
          if (mintRes.status === 401 || mintRes.status === 403) {
            return { ok: false, errorCode: 'not_authenticated' };
          }
          if (!mintRes.ok) return { ok: false, errorCode: 'mint_failed' };
          const minted = await mintRes.json() as { installCode?: unknown; installScriptSha256?: unknown };
          installCode = typeof minted?.installCode === 'string' ? minted.installCode.trim() : '';
          expectedScriptSha256 = typeof minted?.installScriptSha256 === 'string'
            ? minted.installScriptSha256.trim().toLowerCase()
            : '';
        } finally {
          clearTimeout(mintTimer);
        }
      } catch {
        return { ok: false, errorCode: 'mint_failed' };
      }
      if (!isSameTrustedContext()) return { ok: false, errorCode: 'untrusted_origin' };
      if (!INSTALL_CODE_RE.test(installCode) || !SHA256_HEX_RE.test(expectedScriptSha256)) {
        return { ok: false, errorCode: 'mint_failed' };
      }

      let scriptBytes: Buffer;
      try {
        const scriptUrl = new URL(`/i/${installCode}`, initiatedOrigin);
        if (scriptUrl.protocol !== 'https:' && !(scriptUrl.protocol === 'http:' && isLoopbackHost(scriptUrl.hostname))) {
          return { ok: false, errorCode: 'download_failed' };
        }
        const dlCtrl = new AbortController();
        const dlTimer = setTimeout(() => dlCtrl.abort(), HTTP_TIMEOUT_MS);
        try {
          const dlRes = await fetchFn(scriptUrl.toString(), {
            method: 'GET',
            redirect: 'error',
            signal: dlCtrl.signal,
          });
          if (dlRes.redirected) return { ok: false, errorCode: 'download_failed' };
          const respOrigin = normalizeHttpOrigin(dlRes.url || scriptUrl.toString());
          if (!respOrigin || respOrigin !== initiatedOrigin || !dlRes.ok) {
            return { ok: false, errorCode: 'download_failed' };
          }
          const rawBuf = Buffer.from(await dlRes.arrayBuffer());
          if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_SCRIPT_BYTES) {
            return { ok: false, errorCode: 'download_failed' };
          }
          scriptBytes = rawBuf;
        } finally {
          clearTimeout(dlTimer);
        }
      } catch {
        return { ok: false, errorCode: 'download_failed' };
      }

      const actualDigest = createHash('sha256').update(scriptBytes).digest();
      const expectedDigest = Buffer.from(expectedScriptSha256, 'hex');
      if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
        return { ok: false, errorCode: 'download_failed' };
      }
      const scriptText = scriptBytes.toString('utf8');
      const validScript = target.os === 'win'
        ? scriptText.includes('Invoke-ImcodesInstall')
        : scriptText.startsWith('#!/bin/sh');
      if (!validScript) {
        return { ok: false, errorCode: 'download_failed' };
      }
      if (!isSameTrustedContext()) {
        return { ok: false, errorCode: 'untrusted_origin' };
      }

      const tempBase = deps.tempRoot ?? os.tmpdir();
      let privateDir: string;
      let scriptPath: string;
      try {
        privateDir = await mkdtemp(path.join(tempBase, 'imcodes-pc-node-'));
        if (platform !== 'win32') await chmod(privateDir, 0o700);
        const ext = target.os === 'win' ? 'ps1' : 'sh';
        scriptPath = path.join(privateDir, `install.${ext}`);
        const handle = await open(
          scriptPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
          0o700,
        );
        try {
          await handle.writeFile(scriptBytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } catch {
        return { ok: false, errorCode: 'install_failed' };
      }
      try {
        if (!isSameTrustedContext()) {
          return { ok: false, errorCode: 'untrusted_origin' };
        }
        const outcome = await runElevatedInstallScript(
          platform,
          scriptPath,
          runCmd,
          checkIsRoot(),
          env,
          isSameTrustedContext,
        );
        if (outcome === 'untrusted_origin') return { ok: false, errorCode: 'untrusted_origin' };
        if (outcome === 'admin_required') return { ok: false, errorCode: 'admin_required' };
        if (outcome === 'declined') return { ok: false, errorCode: 'elevation_declined' };
        if (outcome !== 'ok') return { ok: false, errorCode: 'install_failed' };
      } finally {
        await rm(privateDir, { recursive: true, force: true }).catch(() => {});
      }

      if (!isSameTrustedContext()) {
        return { ok: false, errorCode: 'untrusted_origin' };
      }

      for (let i = 0; i < pollAttempts; i += 1) {
        if (!isSameTrustedContext()) {
          return { ok: false, errorCode: 'untrusted_origin' };
        }
        const current = getStatusForOrigin(initiatedOrigin);
        if (current.nodeId && current.identityServerOrigin === initiatedOrigin) {
          await triggerMacosOnboarding();
          return { ok: true, nodeId: current.nodeId, localBoundServerId: current.localBoundServerId };
        }
        if (i + 1 < pollAttempts && pollIntervalMs > 0) {
          await new Promise((r) => setTimeout(r, pollIntervalMs));
        }
      }
      if (!isSameTrustedContext()) {
        return { ok: false, errorCode: 'untrusted_origin' };
      }
      const finalStatus = getStatusForOrigin(initiatedOrigin);
      const hasValidTargetIdentity = Boolean(
        finalStatus.nodeId && finalStatus.identityServerOrigin === initiatedOrigin,
      );
      if (!hasValidTargetIdentity) {
        if (
          wasCrossServerRebind
          || hadIdentityFileBeforeInstall
          || finalStatus.boundToDifferentServer
          || (finalStatus.identityServerOrigin && finalStatus.identityServerOrigin !== initiatedOrigin)
          || hasAnyCandidateIdentityFile()
        ) {
          return { ok: false, errorCode: 'install_failed' };
        }
      }
      await triggerMacosOnboarding();
      return { ok: true, nodeId: finalStatus.nodeId, localBoundServerId: finalStatus.localBoundServerId };
    } finally {
      installing = false;
      if (!activeAutoClaim) {
        activeClaimOrigin = null;
        activeClaimSessionHash = null;
      }
      notifyChanged();
      drainPendingAutoClaim(initiatedOrigin, initiatedEpoch, manualOutcome, manualAuthChanged);
    }
  };

  const handleGetStatus = async (event: PcAppIpcInvokeEventLike): Promise<PcAppLocalNodeStatus> => {
    if (!deps.isTrustedSender(event)) {
      throw new Error('untrusted_local_node_ipc_sender');
    }
    return getStatus();
  };

  const handleInstallThisComputer = async (event: PcAppIpcInvokeEventLike): Promise<PcAppLocalNodeInstallResult> => {
    if (!deps.isTrustedSender(event)) {
      throw new Error('untrusted_local_node_ipc_sender');
    }
    return installThisComputer();
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_LOCAL_NODE_CHANNELS.getStatus);
    ipcMain.removeHandler?.(PC_APP_LOCAL_NODE_CHANNELS.installThisComputer);
    if (registeredIpc === ipcMain) registeredIpc = null;
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    if (registeredIpc && registeredIpc !== ipcMain) {
      unregisterIpc(registeredIpc);
    }
    ipcMain.removeHandler?.(PC_APP_LOCAL_NODE_CHANNELS.getStatus);
    ipcMain.removeHandler?.(PC_APP_LOCAL_NODE_CHANNELS.installThisComputer);
    ipcMain.handle(PC_APP_LOCAL_NODE_CHANNELS.getStatus, handleGetStatus);
    ipcMain.handle(PC_APP_LOCAL_NODE_CHANNELS.installThisComputer, handleInstallThisComputer);
    registeredIpc = ipcMain;
  };

  return {
    getStatus,
    tryAutoClaimLocalNode,
    resetAutoClaimCooldown,
    notifyAuthSessionEnded,
    notifyAuthSessionCookieUpdated,
    installThisComputer,
    invalidateOriginContext,
    notifyChanged,
    registerIpc,
    unregisterIpc,
  };
}
