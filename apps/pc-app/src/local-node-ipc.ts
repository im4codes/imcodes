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
const MAX_PUBLIC_IDENTITY_BYTES = 4096;
const MAX_SCRIPT_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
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
}

export type PcAppLocalNodeInstallResult =
  | { ok: true; nodeId: string | null; localBoundServerId: string | null }
  | { ok: false; errorCode: PcAppLocalNodeInstallErrorCode };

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
  openMacosPermissionOnboarding?: () => Promise<void> | void;
}

export interface PcAppLocalNodeController {
  getStatus: () => PcAppLocalNodeStatus;
  installThisComputer: () => Promise<PcAppLocalNodeInstallResult>;
  invalidateOriginContext: () => void;
  notifyChanged: () => void;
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
  let installing = false;
  let originEpoch = 0;
  let registeredIpc: PcAppIpcMainLike | null = null;

  const getCandidatePaths = () => deps.identityPaths ?? defaultPublicIdentityCandidatePaths(platform, env);

  const getStatusForOrigin = (originOverride?: string | null): PcAppLocalNodeStatus => {
    const currentOrigin = originOverride !== undefined
      ? normalizeHttpOrigin(originOverride)
      : normalizeHttpOrigin(deps.getCurrentTrustedOrigin());
    const identity = readLocalNodePublicIdentity(getCandidatePaths());
    const identityServerOrigin = identity?.serverUrl ?? null;
    const sameServer = Boolean(currentOrigin && identityServerOrigin && identityServerOrigin === currentOrigin);
    const boundToDifferentServer = Boolean(currentOrigin && identityServerOrigin && identityServerOrigin !== currentOrigin);
    const nodeId = sameServer && identity ? identity.nodeId : null;
    const localBoundServerId = currentOrigin ? deps.getLocalBoundServerId(currentOrigin) : null;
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

  const notifyChanged = (): void => {
    try {
      if (deps.getCurrentTrustedOrigin()) {
        deps.sendToRenderer?.(PC_APP_LOCAL_NODE_CHANNELS.changed, getStatus());
      }
    } catch {
      // Best-effort UI notification.
    }
  };

  const invalidateOriginContext = (): void => {
    originEpoch += 1;
    notifyChanged();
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

    installing = true;
    notifyChanged();
    try {
      const cookies = await deps.getSessionCookies(initiatedOrigin);
      if (!isSameTrustedContext()) return { ok: false, errorCode: 'untrusted_origin' };
      const sessionValue = cookies.sessionValue?.trim() ?? '';
      const csrfValue = cookies.csrfValue?.trim() ?? '';
      if (!sessionValue || !csrfValue) {
        return { ok: false, errorCode: 'not_authenticated' };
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
          // Best-effort post-install permission onboarding; never fail install.
        }
      };

      for (let i = 0; i < pollAttempts; i += 1) {
        if (!isSameTrustedContext()) {
          return { ok: false, errorCode: 'untrusted_origin' };
        }
        const current = getStatusForOrigin(initiatedOrigin);
        if (current.nodeId) {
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
      await triggerMacosOnboarding();
      return { ok: true, nodeId: finalStatus.nodeId, localBoundServerId: finalStatus.localBoundServerId };
    } finally {
      installing = false;
      notifyChanged();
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
    installThisComputer,
    invalidateOriginContext,
    notifyChanged,
    registerIpc,
    unregisterIpc,
  };
}
