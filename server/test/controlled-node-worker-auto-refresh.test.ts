import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CONTROLLED_NODE_OS_LINUX,
  CONTROLLED_NODE_OS_MAC,
  CONTROLLED_NODE_OS_WIN,
} from '../../shared/controlled-node-artifacts.js';
import {
  CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY,
  CONTROLLED_NODE_WORKER_REFRESH_MSG,
  CONTROLLED_NODE_WORKER_REFRESH_PHASE,
  CONTROLLED_NODE_WORKER_REFRESH_REASONS,
  CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS,
  CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS,
} from '../../shared/controlled-node-worker-refresh.js';
import { DAEMON_MSG } from '../../shared/daemon-events.js';
import {
  controlledNodeUpgradeRetryDelayMs,
  controlledNodeUpgradeStaggerMs,
} from '../../shared/daemon-upgrade.js';
import {
  REMOTE_DESKTOP_CAPABILITY,
  REMOTE_DESKTOP_PROTOCOL_VERSION,
  REMOTE_DESKTOP_SESSION_CAPABILITY,
} from '../../shared/remote-desktop.js';
import { WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN } from '../../shared/remote-desktop-qualification.js';
import {
  REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
  REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR,
  REMOTE_DESKTOP_MACOS_COMPONENT_ORDER,
  REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
  REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
  REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME,
  REMOTE_DESKTOP_MACOS_TEAM_ID,
  REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME,
  REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
  REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
  REMOTE_DESKTOP_WORKER_FILENAME,
  REMOTE_DESKTOP_WORKER_IPC_VERSION,
  REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX,
  REMOTE_DESKTOP_WORKER_SIDECAR_DIR,
  encodeRemoteDesktopMacosComponentSetPrefix,
  type RemoteDesktopMacosArchitecture,
} from '../../shared/remote-desktop-worker.js';
import { appleDesignatedRequirement } from '../../shared/macos-code-requirement.js';
import { NODE_ROLE } from '../../shared/remote-exec.js';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';
import { buildApp } from '../src/index.js';
import { sha256Hex, signJwt } from '../src/security/crypto.js';
import {
  ArtifactCatalog,
  resolveControlledNodeRemoteDesktopWorkerTarget,
} from '../src/services/controlled-node-artifact-catalog.js';
import { WsBridge } from '../src/ws/bridge.js';

class MockWs extends EventEmitter {
  readyState = 1;
  sentStrings: string[] = [];

  send(data: string | Buffer): void {
    if (typeof data === 'string') this.sentStrings.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.emit('close');
  }

  sentMessages(): Array<Record<string, unknown>> {
    return this.sentStrings.map((raw) => JSON.parse(raw) as Record<string, unknown>);
  }

  refreshRequestCount(): number {
    return this.sentMessages().filter((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST).length;
  }
}

const tempDirs: string[] = [];
const prevExeDir = process.env.IMCODES_NODE_EXE_DIR;
const prevAppVersion = process.env.APP_VERSION;
const prevDisableAuto = process.env.IMCODES_DISABLE_AUTO_UPGRADE;
const prevWinMin = process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION;

const realNow = Date.now;
const realSetTimeout = setTimeout;

async function waitForReal(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = realNow() + timeoutMs;
  while (!predicate()) {
    if (realNow() > deadline) throw new Error('waitForReal timeout');
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'imcodes-rd-auto-refresh-'));
  tempDirs.push(dir);
  return dir;
}

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

function writeWindowsWorker(dir: string, workerVersion: string, suffix = ''): { sha256: string } {
  const workerDir = join(dir, REMOTE_DESKTOP_WORKER_SIDECAR_DIR, 'win32-x64');
  mkdirSync(workerDir, { recursive: true });
  const workerBytes = Buffer.from(`win-rd-worker-${workerVersion}${suffix}`);
  const vdBytes = Buffer.from(`win-rd-vd-${workerVersion}${suffix}`);
  const exeSha = sha256(workerBytes);
  writeFileSync(join(workerDir, REMOTE_DESKTOP_WORKER_FILENAME), workerBytes);
  writeFileSync(join(workerDir, REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME), vdBytes);
  writeFileSync(
    join(workerDir, `${REMOTE_DESKTOP_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`),
    JSON.stringify({
      manifestVersion: 2,
      workerVersion,
      protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
      ipcVersion: REMOTE_DESKTOP_WORKER_IPC_VERSION,
      os: 'win32',
      arch: 'x64',
      fileName: REMOTE_DESKTOP_WORKER_FILENAME,
      size: workerBytes.length,
      sha256: exeSha,
      authenticodeSignerSha256: 'a'.repeat(64),
      libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
      virtualDisplay: {
        archiveFileName: REMOTE_DESKTOP_VIRTUAL_DISPLAY_ARCHIVE_FILENAME,
        packageManifestFileName: REMOTE_DESKTOP_VIRTUAL_DISPLAY_MANIFEST_FILENAME,
        size: vdBytes.length,
        sha256: sha256(vdBytes),
      },
      toolchain: {
        msvc: '14.40',
        windowsSdk: '10.0.22621',
        cmake: '3.30.0',
        ninja: '1.12.0',
        depotTools: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.depotToolsRevision,
      },
    }),
  );
  return { sha256: exeSha };
}

function writeLinuxWorker(dir: string, version: string, suffix = ''): { sha256: string } {
  const workerDir = join(dir, REMOTE_DESKTOP_WORKER_SIDECAR_DIR, REMOTE_DESKTOP_LINUX_WORKER_PLATFORM_DIR);
  mkdirSync(workerDir, { recursive: true });
  const workerBytes = Buffer.from(`linux-rd-worker-${version}${suffix}`);
  const exeSha = sha256(workerBytes);
  writeFileSync(join(workerDir, REMOTE_DESKTOP_LINUX_WORKER_FILENAME), workerBytes);
  writeFileSync(
    join(workerDir, `${REMOTE_DESKTOP_LINUX_WORKER_FILENAME}${REMOTE_DESKTOP_WORKER_MANIFEST_SUFFIX}`),
    JSON.stringify({
      schemaVersion: 1,
      artifact: {
        fileName: REMOTE_DESKTOP_LINUX_WORKER_FILENAME,
        os: 'linux',
        arch: 'x64',
        size: workerBytes.length,
        sha256: exeSha,
      },
      build: { source: 'test', version },
    }),
  );
  return { sha256: exeSha };
}

function writeMacosWorkerSet(
  dir: string,
  arch: RemoteDesktopMacosArchitecture,
  version: string,
  suffix = '',
): { workerSha256: string; packageSha256: string } {
  const macDir = join(dir, REMOTE_DESKTOP_WORKER_SIDECAR_DIR, `darwin-${arch}`);
  mkdirSync(macDir, { recursive: true });
  const fileNames: Record<(typeof REMOTE_DESKTOP_MACOS_COMPONENT_ORDER)[number], string> = {
    worker: REMOTE_DESKTOP_MACOS_WORKER_FILENAME,
    launchAgent: REMOTE_DESKTOP_MACOS_LAUNCH_AGENT_FILENAME,
    disclosure: REMOTE_DESKTOP_MACOS_DISCLOSURE_FILENAME,
    virtualDisplayHelper: REMOTE_DESKTOP_MACOS_VIRTUAL_DISPLAY_HELPER_FILENAME,
  };
  const compData = new Map<(typeof REMOTE_DESKTOP_MACOS_COMPONENT_ORDER)[number], Buffer>();
  const components: Record<string, unknown> = {};
  const bundles: Record<string, unknown> = {};
  for (const kind of REMOTE_DESKTOP_MACOS_COMPONENT_ORDER) {
    const fileName = fileNames[kind];
    const bytes = Buffer.from(`mac-${arch}-${kind}-${version}${suffix}`);
    compData.set(kind, bytes);
    writeFileSync(join(macDir, fileName), bytes);
    const bundleIdentifier = `codes.im.test.${kind}`;
    components[kind] = {
      fileName,
      size: bytes.length,
      sha256: sha256(bytes),
      notarization: {
        status: 'accepted',
        submissionId: '11111111-1111-4111-8111-111111111111',
        ticketSha256: 'c'.repeat(64),
        stapled: false,
        stapleValidated: false,
        unstapledReason: 'artifact_format_cannot_carry_a_ticket',
      },
    };
    bundles[kind] = {
      bundleIdentifier,
      designatedRequirement: appleDesignatedRequirement(bundleIdentifier, REMOTE_DESKTOP_MACOS_TEAM_ID),
      hardenedRuntime: true,
    };
  }
  const manifestBytes = Buffer.from(JSON.stringify({
    manifestVersion: 4,
    artifactKind: 'macos-component-set',
    workerVersion: version,
    protocolVersion: REMOTE_DESKTOP_PROTOCOL_VERSION,
    ipcVersion: REMOTE_DESKTOP_WORKER_IPC_VERSION,
    os: 'darwin',
    arch,
    components,
    libwebrtcRevision: WINDOWS_REMOTE_DESKTOP_QUALIFICATION_PLAN.mediaStackDecision.libwebrtcRevision,
    minimumOsVersion: '13.0',
    codeSignature: { teamId: REMOTE_DESKTOP_MACOS_TEAM_ID, bundles },
    toolchain: { xcode: '16.0', macosSdk: '15.0', clang: '16.0' },
  }));
  writeFileSync(join(macDir, REMOTE_DESKTOP_MACOS_MANIFEST_FILENAME), manifestBytes);
  const archiveHash = createHash('sha256')
    .update(Buffer.from(encodeRemoteDesktopMacosComponentSetPrefix(manifestBytes.length)))
    .update(manifestBytes);
  for (const kind of REMOTE_DESKTOP_MACOS_COMPONENT_ORDER) {
    archiveHash.update(compData.get(kind)!);
  }
  return {
    workerSha256: sha256(compData.get('worker')!),
    packageSha256: archiveHash.digest('hex'),
  };
}

function writeLinuxDaemonArtifact(dir: string, version: string): void {
  const bytes = Buffer.from(`linux-daemon-${version}`);
  writeFileSync(join(dir, 'imcodes-node-linux'), bytes);
  writeFileSync(join(dir, 'imcodes-node-linux.manifest.json'), JSON.stringify({
    schemaVersion: 1,
    artifact: {
      os: 'linux',
      arch: 'x64',
      fileName: 'imcodes-node-linux',
      size: bytes.length,
      sha256: sha256(bytes),
    },
    build: { version },
  }));
}

function makeControlledDb(overrides: Record<string, unknown> = {}): Database {
  const row = {
    token_hash: sha256Hex('token'),
    owner_status: 'active',
    node_role: NODE_ROLE.CONTROLLED,
    revoked_at: null,
    user_id: 'owner-1',
    os: 'linux',
    arch: 'x64',
    claim_state: 'claimed',
    ...overrides,
  };
  const db: Database = {
    query: async () => [],
    queryOne: async () => row,
    execute: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('controlled_worker_refresh_attempt_id')) {
        Object.assign(row, {
          controlled_worker_refresh_attempt_id: params[0] ?? null,
          controlled_worker_refresh_phase: params[1] ?? null,
          controlled_worker_refresh_installed_version: params[2] ?? null,
          controlled_worker_refresh_target_version: params[3] ?? null,
          controlled_worker_refresh_artifact_sha256: params[4] ?? null,
          controlled_worker_refresh_reason: params[5] ?? null,
          controlled_worker_refresh_recorded_at: params[6] ?? null,
        });
      }
      return { changes: 1 };
    }),
    transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db),
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;
  return db;
}

async function connectAndWaitAuth(
  serverId: string,
  db: Database,
  authExtras: Record<string, unknown> = {},
): Promise<{ bridge: WsBridge; ws: MockWs }> {
  const bridge = WsBridge.get(serverId);
  const ws = new MockWs();
  bridge.handleDaemonConnection(ws as never, db, {} as never);
  ws.emit('message', Buffer.from(JSON.stringify({
    type: 'auth',
    serverId,
    token: 'token',
    nodeRole: NODE_ROLE.CONTROLLED,
    daemonVersion: '2026.12.1-dev.1',
    runtimeArch: 'x64',
    capabilities: [REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY],
    ...authExtras,
  })));
  await waitForReal(() => bridge.isDaemonConnected() && (bridge as unknown as { authPromise: unknown }).authPromise === null);
  return { bridge, ws };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  WsBridge.getAll().clear();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  if (prevExeDir === undefined) delete process.env.IMCODES_NODE_EXE_DIR;
  else process.env.IMCODES_NODE_EXE_DIR = prevExeDir;
  if (prevAppVersion === undefined) delete process.env.APP_VERSION;
  else process.env.APP_VERSION = prevAppVersion;
  if (prevDisableAuto === undefined) delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
  else process.env.IMCODES_DISABLE_AUTO_UPGRADE = prevDisableAuto;
  if (prevWinMin === undefined) delete process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION;
  else process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION = prevWinMin;
});

describe('controlled-node remote-desktop-worker target resolver', () => {
  it('resolves win/linux/mac worker version & sha256 and caches by file fingerprint', async () => {
    const dir = makeTempDir();
    const catalog = new ArtifactCatalog();
    const win = writeWindowsWorker(dir, '2026.12.10-dev.1');
    const linux = writeLinuxWorker(dir, '2026.12.10-dev.2');
    const macArm = writeMacosWorkerSet(dir, 'arm64', '2026.12.10-dev.3');

    const resWin = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_WIN, arch: 'x64', artifactDir: dir, artifactCatalog: catalog,
    });
    expect(resWin).toEqual({
      configured: true,
      available: true,
      version: '2026.12.10-dev.1',
      sha256: win.sha256,
      packageSha256: win.sha256,
    });

    const resLinux = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_LINUX, arch: 'x64', artifactDir: dir, artifactCatalog: catalog,
    });
    expect(resLinux).toEqual({
      configured: true,
      available: true,
      version: '2026.12.10-dev.2',
      sha256: linux.sha256,
      packageSha256: linux.sha256,
    });

    const resMac = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_MAC, arch: 'arm64', artifactDir: dir, artifactCatalog: catalog,
    });
    expect(resMac).toEqual({
      configured: true,
      available: true,
      version: '2026.12.10-dev.3',
      sha256: macArm.workerSha256,
      packageSha256: macArm.packageSha256,
    });
    expect(resMac.sha256).not.toBe(resMac.packageSha256);

    // Unsupported arch/OS or missing artifact directory returns unavailable cleanly without throwing.
    const resUnsupported = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_LINUX, arch: 'arm64', artifactDir: dir, artifactCatalog: catalog,
    });
    expect(resUnsupported.available).toBe(false);

    const unconfigured = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_LINUX, arch: 'x64', artifactDir: '', artifactCatalog: catalog,
    });
    expect(unconfigured).toEqual({
      configured: false,
      available: false,
      version: null,
      sha256: null,
      packageSha256: null,
      reason: 'executable_not_built',
    });

    // Updating the file changes fingerprint and invalidates cache.
    const linux2 = writeLinuxWorker(dir, '2026.12.10-dev.4');
    const resLinuxUpdated = await resolveControlledNodeRemoteDesktopWorkerTarget({
      os: CONTROLLED_NODE_OS_LINUX, arch: 'x64', artifactDir: dir, artifactCatalog: catalog,
    });
    expect(resLinuxUpdated.version).toBe('2026.12.10-dev.4');
    expect(resLinuxUpdated.sha256).toBe(linux2.sha256);
  });
});

describe('WsBridge automatic remote-desktop worker synchronization', () => {
  it('auto-triggers refresh after auth stagger when daemon is current and worker telemetry mismatches', async () => {
    const dir = makeTempDir();
    const target = writeLinuxWorker(dir, '2026.12.2-dev.2');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;
    delete process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-mismatch-1';
    const { ws } = await connectAndWaitAuth(serverId, makeControlledDb(), {
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.2-dev.2',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: 'b'.repeat(64), // same version, different sha256
    });

    expect(ws.refreshRequestCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);

    // Matching both version and sha256 skips refresh cleanly.
    const serverIdMatched = 'auto-worker-matched-1';
    const matched = await connectAndWaitAuth(serverIdMatched, makeControlledDb(), {
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.2-dev.2',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: target.sha256,
    });
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverIdMatched) + 10);
    expect(matched.ws.refreshRequestCount()).toBe(0);
  });

  it('skips when IMCODES_DISABLE_AUTO_UPGRADE=1 while manual refresh remains available', async () => {
    const dir = makeTempDir();
    writeLinuxWorker(dir, '2026.12.2-dev.2');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    process.env.IMCODES_DISABLE_AUTO_UPGRADE = '1';

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-env-disabled';
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb());
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 20);
    expect(ws.refreshRequestCount()).toBe(0);

    expect(bridge.tryRefreshControlledNodeRemoteDesktopWorker(1)).toBe('sent');
    expect(ws.refreshRequestCount()).toBe(1);
  });

  it('waits when daemon upgrade applies so daemon.upgrade and worker refresh never run concurrently', async () => {
    const dir = makeTempDir();
    writeLinuxDaemonArtifact(dir, '2026.12.9-dev.9');
    writeLinuxWorker(dir, '2026.12.9-dev.9');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.9-dev.9';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-mutex-daemon-upgrade';
    const { ws } = await connectAndWaitAuth(serverId, makeControlledDb(), {
      daemonVersion: '2026.12.1-dev.1',
    });

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 20);
    const msgs = ws.sentMessages();
    expect(msgs.some((m) => m.type === 'daemon.upgrade')).toBe(true);
    expect(ws.refreshRequestCount()).toBe(0);
  });

  it('defers while remote desktop session is active or node replies worker_busy, and flushes at idle boundary', async () => {
    const dir = makeTempDir();
    writeLinuxWorker(dir, '2026.12.5-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-rd-busy';
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb());

    let rdActive = true;
    const rdRouter = (bridge as unknown as {
      remoteDesktopRouter: { hasActiveSessions: () => boolean };
    }).remoteDesktopRouter;
    vi.spyOn(rdRouter, 'hasActiveSessions').mockImplementation(() => rdActive);

    // 1) Stagger fires while RD session is active -> skipped & marked deferred.
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(0);

    // 2) RD idle edge -> flushes automatically once.
    rdActive = false;
    (bridge as unknown as { scheduleAutoUpgradeFlushAtIdleBoundary(): void }).scheduleAutoUpgradeFlushAtIdleBoundary();
    await flushMicrotasks();
    await new Promise((resolve) => realSetTimeout(resolve, 10));
    expect(ws.refreshRequestCount()).toBe(1);

    // 3) Suppose node replied deferred (worker_busy) while another RD session spun up, then cleared.
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-busy-0001',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED,
      installedVersion: '2026.12.1-dev.1',
      reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.BUSY,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    rdActive = false;
    (bridge as unknown as { scheduleAutoUpgradeFlushAtIdleBoundary(): void }).scheduleAutoUpgradeFlushAtIdleBoundary();
    await new Promise((resolve) => realSetTimeout(resolve, 10));
    expect(ws.refreshRequestCount()).toBe(2);
  });

  it('dedupes while started, backs off on failed, resets on new target, and keeps legacy nodes compatible', async () => {
    const dir = makeTempDir();
    const macSet = writeMacosWorkerSet(dir, 'arm64', '2026.12.3-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    // 1) Legacy macOS node (no telemetry in auth) with persisted succeeded matching component-set packageSha256 skips refresh!
    const legacyMatchedId = 'auto-worker-legacy-matched';
    const legacyMatched = await connectAndWaitAuth(
      legacyMatchedId,
      makeControlledDb({
        os: CONTROLLED_NODE_OS_MAC,
        arch: 'arm64',
        controlled_worker_refresh_attempt_id: 'attempt-legacy-ok-1',
        controlled_worker_refresh_phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
        controlled_worker_refresh_installed_version: '2026.12.3-dev.1',
        controlled_worker_refresh_target_version: '2026.12.3-dev.1',
        controlled_worker_refresh_artifact_sha256: macSet.packageSha256,
        controlled_worker_refresh_recorded_at: Date.now() - 1_000,
      }),
      { runtimeArch: 'arm64' },
    );
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(legacyMatchedId) + 10);
    expect(legacyMatched.ws.refreshRequestCount()).toBe(0);

    // 2) Legacy node with no DB record triggers refresh; started dedupes; worker_current converges without looping;
    //    and stale persisted started from prior socket does NOT block new connection!
    const legacyRunId = 'auto-worker-legacy-run';
    const legacyRun = await connectAndWaitAuth(
      legacyRunId,
      makeControlledDb({
        os: CONTROLLED_NODE_OS_MAC,
        arch: 'arm64',
        controlled_worker_refresh_attempt_id: 'attempt-stale-started',
        controlled_worker_refresh_phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
        controlled_worker_refresh_recorded_at: Date.now() - 5_000,
      }),
      { runtimeArch: 'arm64' },
    );
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(legacyRunId) + 10);
    expect(legacyRun.ws.refreshRequestCount()).toBe(1);

    // Node emits STARTED on current generation -> duplicate evaluation must not send.
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-run-0001',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(legacyRun.ws.refreshRequestCount()).toBe(1);

    // Node replies FAILED -> enters bounded backoff; heartbeats inside backoff do NOT resend; advancing backoff retries.
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-run-0001',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'network_timeout',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(legacyRun.ws.refreshRequestCount()).toBe(1);

    // Manual refresh still succeeds even while auto backoff is active.
    const legacyGen = (legacyRun.bridge as unknown as { daemonGeneration: number }).daemonGeneration;
    expect(legacyRun.bridge.tryRefreshControlledNodeRemoteDesktopWorker(legacyGen)).toBe('sent');
    expect(legacyRun.ws.refreshRequestCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeRetryDelayMs(1) + 50);
    expect(legacyRun.ws.refreshRequestCount()).toBe(3);

    // Node replies SUCCEEDED with worker_current -> converges cleanly; future heartbeats do not resend.
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-run-0002',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.3-dev.1',
      targetVersion: '2026.12.3-dev.1',
      reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.CURRENT,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 100);
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(legacyRun.ws.refreshRequestCount()).toBe(3);

    // Server publishes a newer worker version -> after check interval elapses, heartbeat detects change and triggers auto-refresh!
    writeMacosWorkerSet(dir, 'arm64', '2026.12.4-dev.1');
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    legacyRun.ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await waitForReal(() => legacyRun.ws.refreshRequestCount() === 4);
    expect(legacyRun.ws.refreshRequestCount()).toBe(4);
  });

  it('cancels pending retry timer on disconnect so stale timers never fire onto a later connection generation', async () => {
    const dir = makeTempDir();
    const target = writeLinuxWorker(dir, '2026.12.7-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-gen-safety';
    const db = makeControlledDb();
    const first = await connectAndWaitAuth(serverId, db, {
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.0-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: 'd'.repeat(64),
    });

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(first.ws.refreshRequestCount()).toBe(1);

    first.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-gen1-fail',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'transient_err',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Disconnect gen 1 before backoff fires, then reconnect gen 2 with converged worker telemetry.
    first.ws.close();
    await flushMicrotasks();

    const second = await connectAndWaitAuth(serverId, db, {
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.7-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: target.sha256,
    });

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeRetryDelayMs(1) + controlledNodeUpgradeStaggerMs(serverId) + 100);
    expect(first.ws.refreshRequestCount()).toBe(1);
    expect(second.ws.refreshRequestCount()).toBe(0);
  });

  it('throttles periodic heartbeat target probes inside TTL and triggers on heartbeat worker telemetry drift', async () => {
    const dir = makeTempDir();
    const target = writeLinuxWorker(dir, '2026.12.8-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    const probeSpy = vi.spyOn(ArtifactCatalog.prototype, 'resolveRemoteDesktopWorkerTarget');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    const serverId = 'auto-worker-hb-throttle';
    const { ws } = await connectAndWaitAuth(serverId, makeControlledDb(), {
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.8-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: target.sha256,
    });
    expect(probeSpy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(0);

    // Heartbeats inside CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS do NOT re-probe disk artifacts.
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS - 20_000);
    ws.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      daemonVersion: '2026.12.1-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.8-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: target.sha256,
    })));
    await flushMicrotasks();
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(ws.refreshRequestCount()).toBe(0);

    // Advancing past TTL triggers one target probe on heartbeat.
    await vi.advanceTimersByTimeAsync(25_000);
    ws.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      daemonVersion: '2026.12.1-dev.1',
    })));
    await waitForReal(() => probeSpy.mock.calls.length === 2);
    expect(ws.refreshRequestCount()).toBe(0);

    // Heartbeat reporting drifted/older installed worker telemetry immediately triggers refresh.
    ws.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      daemonVersion: '2026.12.1-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.7-dev.9',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: 'e'.repeat(64),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(1);
  });

  it('does not attribute in-flight worker_current from target A to newly published target B', async () => {
    const dir = makeTempDir();
    writeLinuxWorker(dir, '2026.12.10-dev.1', '-build-a');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-a-then-b';
    const { ws } = await connectAndWaitAuth(serverId, makeControlledDb());

    // Start refresh for target A (no telemetry — legacy node).
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-target-a',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // While A is in flight, server publishes target B with the SAME version string but different binary SHA256.
    const targetB = writeLinuxWorker(dir, '2026.12.10-dev.1', '-build-b');
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await waitForReal(() => {
      const targetSha = (WsBridge.get(serverId) as unknown as { controlledNodeWorkerTargetSha256: string | null }).controlledNodeWorkerTargetSha256;
      return targetSha === targetB.sha256;
    });
    // Still blocked while A's active turn hasn't reported completion.
    expect(ws.refreshRequestCount()).toBe(1);

    // Target A's attempt reports worker_current without B's SHA -> MUST NOT mark B converged; immediately dispatches B!
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-target-a',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.10-dev.1',
      targetVersion: '2026.12.10-dev.1',
      reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.CURRENT,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(2);
  });

  it('preserves failure backoff across disconnect and reconnect for the same target and clears on new target', async () => {
    const dir = makeTempDir();
    writeWindowsWorker(dir, '2026.12.11-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-reconnect-backoff';
    const db = makeControlledDb({ os: CONTROLLED_NODE_OS_WIN, arch: 'x64' });
    const winCaps = [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY];
    const winDaemonVersion = '2026.12.9999-dev.1';
    const first = await connectAndWaitAuth(serverId, db, { daemonVersion: winDaemonVersion, capabilities: winCaps });

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(first.ws.refreshRequestCount()).toBe(1);

    first.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-win-fail-1',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'checksum_error',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Disconnect (>10s grace so WsBridge is even disposed and reconstructed from DB) and reconnect for the SAME target.
    first.ws.close();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(15_000);

    const second = await connectAndWaitAuth(serverId, db, { daemonVersion: winDaemonVersion, capabilities: winCaps });
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 1_000);
    // Backoff from attempt 1 must be preserved — no immediate resend on reconnect!
    expect(second.ws.refreshRequestCount()).toBe(0);

    // Once remaining backoff finishes, auto-refresh retries once on connection 2.
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeRetryDelayMs(1));
    expect(second.ws.refreshRequestCount()).toBe(1);

    // Fail again, disconnect, publish NEW target B, and reconnect -> new target resets backoff immediately.
    second.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'attempt-win-fail-2',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'checksum_error',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    second.ws.close();
    await flushMicrotasks();

    writeWindowsWorker(dir, '2026.12.12-dev.1');
    const third = await connectAndWaitAuth(serverId, db, { daemonVersion: winDaemonVersion, capabilities: winCaps });
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(third.ws.refreshRequestCount()).toBe(1);
  });

  it('POST /api/machines/:serverId/remote-desktop-worker/refresh accepts macOS and Linux session capabilities and rejects missing refresh cap', async () => {
    const jwtKey = 'test-signing-key-32chars-padding!!';
    const token = signJwt({ sub: 'owner-1', role: 'user' }, jwtKey);
    const capsByServer = new Map<string, string[]>([
      ['mac-api-srv', [REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY]],
      ['linux-api-srv', [REMOTE_DESKTOP_SESSION_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY]],
      ['missing-cap-srv', [REMOTE_DESKTOP_SESSION_CAPABILITY]],
    ]);
    const osByServer = new Map<string, string>([
      ['mac-api-srv', CONTROLLED_NODE_OS_MAC],
      ['linux-api-srv', CONTROLLED_NODE_OS_LINUX],
      ['missing-cap-srv', CONTROLLED_NODE_OS_MAC],
    ]);
    const rowsByServer = new Map<string, Record<string, unknown>>();
    for (const sid of ['mac-api-srv', 'linux-api-srv', 'missing-cap-srv']) {
      rowsByServer.set(sid, {
        id: sid,
        user_id: 'owner-1',
        name: sid,
        display_name: sid,
        ref_name: sid,
        node_id: '1234567890',
        token_hash: sha256Hex('token'),
        owner_status: 'active',
        node_role: NODE_ROLE.CONTROLLED,
        revoked_at: null,
        status: 'online',
        last_heartbeat_at: Date.now(),
        os: osByServer.get(sid) ?? 'linux',
        arch: 'arm64',
        claim_state: 'claimed',
        controlled_capabilities: capsByServer.get(sid)!,
        access_role: 'owner',
        access_source: 'owner',
      });
    }
    const db = {
      query: async () => [],
      queryOne: async (sql: string, params: unknown[] = []) => {
        const candidateId = params.find((p) => typeof p === 'string' && rowsByServer.has(p)) as string | undefined;
        if (candidateId) return rowsByServer.get(candidateId)!;
        if (sql.includes('FROM users')) {
          return { status: 'active' };
        }
        return null;
      },
      execute: vi.fn(async () => ({ changes: 1 })),
      transaction: async <T>(fn: (tx: Database) => Promise<T>) => fn(db as unknown as Database),
      exec: async () => {},
      close: async () => {},
    } as unknown as Database;

    const app = buildApp({
      DB: db,
      JWT_SIGNING_KEY: jwtKey,
      BOT_ENCRYPTION_KEY: 'test-bot-encryption-key-32chars!!',
      NODE_ENV: 'test',
    } as unknown as Env);

    const macConn = await connectAndWaitAuth('mac-api-srv', db, {
      runtimeArch: 'arm64',
      capabilities: capsByServer.get('mac-api-srv'),
    });
    const linuxConn = await connectAndWaitAuth('linux-api-srv', db, {
      runtimeArch: 'x64',
      capabilities: capsByServer.get('linux-api-srv'),
    });
    await connectAndWaitAuth('missing-cap-srv', db, {
      runtimeArch: 'arm64',
      capabilities: capsByServer.get('missing-cap-srv'),
    });

    const macRes = await app.request('/api/machines/mac-api-srv/remote-desktop-worker/refresh', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(macRes.status).toBe(202);
    expect(macConn.ws.refreshRequestCount()).toBe(1);

    const linuxRes = await app.request('/api/machines/linux-api-srv/remote-desktop-worker/refresh', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(linuxRes.status).toBe(202);
    expect(linuxConn.ws.refreshRequestCount()).toBe(1);

    const missingRes = await app.request('/api/machines/missing-cap-srv/remote-desktop-worker/refresh', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(missingRes.status).toBe(409);
    expect(await missingRes.json()).toEqual({ error: 'remote_desktop_worker_refresh_unsupported' });
  });

  it('syncs same-version changed-SHA artifacts on Windows/Linux and backs off if a buggy legacy node conflicts on heartbeats', async () => {
    const dir = makeTempDir();
    const winA = writeWindowsWorker(dir, '2026.12.20-dev.1', '-build-a');
    const linA = writeLinuxWorker(dir, '2026.12.20-dev.1', '-build-a');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const winId = 'auto-worker-win-rebuild';
    const winConn = await connectAndWaitAuth(
      winId,
      makeControlledDb({ os: CONTROLLED_NODE_OS_WIN, arch: 'x64' }),
      {
        daemonVersion: '2026.12.9999-dev.1',
        capabilities: [REMOTE_DESKTOP_CAPABILITY, CONTROLLED_NODE_WORKER_REFRESH_CAPABILITY],
        [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.20-dev.1',
        [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: winA.sha256,
      },
    );
    const linId = 'auto-worker-lin-rebuild';
    const linConn = await connectAndWaitAuth(
      linId,
      makeControlledDb({ os: CONTROLLED_NODE_OS_LINUX, arch: 'x64' }),
      {
        [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.20-dev.1',
        [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: linA.sha256,
      },
    );
    await vi.advanceTimersByTimeAsync(20_000);
    expect(winConn.ws.refreshRequestCount()).toBe(0);
    expect(linConn.ws.refreshRequestCount()).toBe(0);

    // Publish same version 2026.12.20-dev.1 with changed binaries (SHA B) -> both detect on heartbeat and refresh once!
    const winB = writeWindowsWorker(dir, '2026.12.20-dev.1', '-build-b');
    const linB = writeLinuxWorker(dir, '2026.12.20-dev.1', '-build-b');
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    winConn.ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.9999-dev.1' })));
    linConn.ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await waitForReal(() => winConn.ws.refreshRequestCount() === 1 && linConn.ws.refreshRequestCount() === 1);

    // Modern Windows node updates cleanly and subsequent heartbeat reports SHA B -> converges at 1 request.
    const winReq = winConn.ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
    winConn.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: winReq.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.20-dev.1',
      targetVersion: '2026.12.20-dev.1',
      artifactSha256: winB.sha256,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    winConn.ws.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      daemonVersion: '2026.12.9999-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.20-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: winB.sha256,
    })));
    await flushMicrotasks();
    expect(winConn.ws.refreshRequestCount()).toBe(1);

    // Suppose a buggy Linux node claims worker_current with SHA B while heartbeat still reports disk SHA A -> must enter bounded backoff (no ping-pong)!
    const linReq = linConn.ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
    linConn.ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: linReq.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.20-dev.1',
      targetVersion: '2026.12.20-dev.1',
      artifactSha256: linB.sha256,
      reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.CURRENT,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    // Immediate conflict against disk SHA A -> backed off; even heartbeat with SHA A inside backoff window must NOT resend!
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    linConn.ws.emit('message', Buffer.from(JSON.stringify({
      type: 'heartbeat',
      daemonVersion: '2026.12.1-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.VERSION]: '2026.12.20-dev.1',
      [CONTROLLED_NODE_WORKER_TELEMETRY_FIELDS.SHA256]: linA.sha256,
    })));
    await flushMicrotasks();
    expect(linConn.ws.refreshRequestCount()).toBe(1);
    expect(linB.sha256).not.toBe(linA.sha256);
  });

  it('converges telemetry-less macOS nodes on SUCCEEDED (updated) with packageSha256 without duplicate requests', async () => {
    const dir = makeTempDir();
    const macSet = writeMacosWorkerSet(dir, 'arm64', '2026.12.25-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-mac-updated-no-telemetry';
    const { ws } = await connectAndWaitAuth(
      serverId,
      makeControlledDb({ os: CONTROLLED_NODE_OS_MAC, arch: 'arm64' }),
      { runtimeArch: 'arm64' },
    );

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);
    const req = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
    expect(typeof req.attemptId).toBe('string');

    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: req.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // macOS edge sends updated (no reason: worker_current) with installedVersion and packageSha256 (which != worker sha256)
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: req.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.25-dev.1',
      targetVersion: '2026.12.25-dev.1',
      artifactSha256: macSet.packageSha256,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 100);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(1);
  });

  it('keeps in-flight auto refresh intact across manual refresh DEFERRED and evaluates new target immediately on old target FAILED', async () => {
    const dir = makeTempDir();
    writeLinuxWorker(dir, '2026.12.30-dev.1', '-v1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-interleaved-manual';
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb());

    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);
    const autoReq1 = ws.sentMessages().filter((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)[0]!;
    expect(typeof autoReq1.attemptId).toBe('string');

    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: autoReq1.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Manual refresh fires while auto 1 is active -> node defers manual with its own attemptId & refresh_in_progress
    const gen = (bridge as unknown as { daemonGeneration: number }).daemonGeneration;
    expect(bridge.tryRefreshControlledNodeRemoteDesktopWorker(gen)).toBe('sent');
    expect(ws.refreshRequestCount()).toBe(2);
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'manual-req-edge-id-1',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.DEFERRED,
      reason: 'refresh_in_progress',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Auto 1 MUST still be treated as active on this generation: heartbeats/re-evaluations must NOT dispatch another auto request!
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(
      (bridge as unknown as { hasInFlightControlledNodeWorkerRefresh(): boolean }).hasInFlightControlledNodeWorkerRefresh(),
    ).toBe(true);
    expect(ws.refreshRequestCount()).toBe(2);

    // Publish newer target B (same version, different SHA) while A is STILL in flight, then A finishes FAILED!
    const targetB = writeLinuxWorker(dir, '2026.12.30-dev.1', '-v2');
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await waitForReal(() => (bridge as unknown as { controlledNodeWorkerTargetSha256: string | null }).controlledNodeWorkerTargetSha256 === targetB.sha256);
    expect(ws.refreshRequestCount()).toBe(2);

    // Delayed FAILED from auto A must NOT put target B into 10m backoff; it immediately dispatches auto B!
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: autoReq1.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'network_reset',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(3);
  });

  it('enforces bidirectional mutual exclusion between worker refresh and daemon.upgrade when worker starts first', async () => {
    const dir = makeTempDir();
    writeLinuxDaemonArtifact(dir, '2026.12.40-dev.1');
    writeLinuxWorker(dir, '2026.12.40-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-first-mutex';
    // Authenticate with daemon ALREADY at 2026.12.40-dev.1? No: initially APP_VERSION == 2026.12.1-dev.1 so daemon is current, worker mismatches.
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb(), {
      daemonVersion: '2026.12.1-dev.1',
    });
    // Override controlledNodeArtifactTargetVersion to current so worker starts first cleanly, then daemon upgrade arrives mid-refresh.
    (bridge as unknown as { controlledNodeArtifactTargetVersion: string | null }).controlledNodeArtifactTargetVersion = '2026.12.1-dev.1';
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);
    const req = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: req.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Now daemon upgrade target is set to 2026.12.40-dev.1 while worker refresh is STARTED -> daemon.upgrade MUST stay pending_offline!
    (bridge as unknown as { controlledNodeArtifactTargetVersion: string | null }).controlledNodeArtifactTargetVersion = '2026.12.40-dev.1';
    process.env.APP_VERSION = '2026.12.40-dev.1';
    const upgRes = bridge.requestDaemonUpgrade({ targetVersion: '2026.12.40-dev.1', source: 'auto' });
    expect(upgRes.deliveryStatus).toBe('pending_offline');
    expect(ws.sentMessages().some((m) => m.type === 'daemon.upgrade')).toBe(false);

    // Worker refresh reaches terminal state (e.g. FAILED for another reason or SUCCEEDED) -> daemon.upgrade flushes IMMEDIATELY before any worker retry!
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: req.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.FAILED,
      reason: 'download_failed',
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.sentMessages().some((m) => m.type === 'daemon.upgrade')).toBe(true);
    expect(ws.refreshRequestCount()).toBe(1);
  });

  it.each([
    { label: 'manual with targetA sha256', initiator: 'manual' as const, includeSha: true, reason: undefined },
    { label: 'manual without optional sha256', initiator: 'manual' as const, includeSha: false, reason: undefined },
    { label: 'manual worker_current without optional sha256', initiator: 'manual' as const, includeSha: false, reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.CURRENT },
    { label: 'external STARTED without optional sha256', initiator: 'external' as const, includeSha: false, reason: undefined },
  ])('catches up newly published target B when $label is already in flight on a telemetry-less edge', async ({ initiator, includeSha, reason }) => {
    const dir = makeTempDir();
    const targetA = writeLinuxWorker(dir, '2026.12.50-dev.1', '-a');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = `auto-worker-catchup-${initiator}-${includeSha ? 'sha' : 'nosha'}-${reason ?? 'upd'}`;
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb());

    let inFlightAttemptId = 'external-started-id-1';
    let expectedTotalAfterCatchup = 1;
    if (initiator === 'manual') {
      const gen = (bridge as unknown as { daemonGeneration: number }).daemonGeneration;
      expect(bridge.tryRefreshControlledNodeRemoteDesktopWorker(gen)).toBe('sent');
      expect(ws.refreshRequestCount()).toBe(1);
      const manReq = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
      expect(typeof manReq.attemptId).toBe('string');
      inFlightAttemptId = String(manReq.attemptId);
      expectedTotalAfterCatchup = 2;
    }

    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: inFlightAttemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Publish target B (same version string, different SHA) while A is in flight!
    const targetB = writeLinuxWorker(dir, '2026.12.50-dev.1', '-b');
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await waitForReal(() => (bridge as unknown as { controlledNodeWorkerTargetSha256: string | null }).controlledNodeWorkerTargetSha256 === targetB.sha256);
    expect(ws.refreshRequestCount()).toBe(expectedTotalAfterCatchup - 1);

    // In-flight A finishes SUCCEEDED (with or without optional artifactSha256) -> MUST NOT mark B converged; immediately triggers auto B!
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: inFlightAttemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.50-dev.1',
      targetVersion: '2026.12.50-dev.1',
      ...(includeSha ? { artifactSha256: targetA.sha256 } : {}),
      ...(reason ? { reason } : {}),
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(expectedTotalAfterCatchup);
    const autoReqB = ws.sentMessages().filter((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)[expectedTotalAfterCatchup - 1]!;
    expect(autoReqB.attemptId).not.toBe(inFlightAttemptId);

    // Auto B succeeds -> converges cleanly and subsequent heartbeats stay at expectedTotalAfterCatchup requests.
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: autoReqB.attemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.50-dev.1',
      targetVersion: '2026.12.50-dev.1',
      artifactSha256: targetB.sha256,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(expectedTotalAfterCatchup);
  });

  it.each([
    { label: 'auto without optional sha256', initiator: 'auto' as const, reason: undefined },
    { label: 'manual without optional sha256', initiator: 'manual' as const, reason: undefined },
    { label: 'manual worker_current without optional sha256', initiator: 'manual' as const, reason: CONTROLLED_NODE_WORKER_REFRESH_REASONS.CURRENT },
    { label: 'external STARTED without optional sha256', initiator: 'external' as const, reason: undefined },
  ])('does not re-dispatch when target stays A across staggered check and $label succeeds', async ({ initiator, reason }) => {
    const dir = makeTempDir();
    writeLinuxWorker(dir, '2026.12.50-dev.1', '-a');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = `auto-worker-same-target-${initiator}-${reason ?? 'upd'}`;
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb());

    let inFlightAttemptId = 'external-same-target-id-1';
    let expectedTotal = 0;
    if (initiator === 'auto') {
      await vi.advanceTimersByTimeAsync(125_000);
      await flushMicrotasks();
      expect(ws.refreshRequestCount()).toBe(1);
      const autoReq = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
      inFlightAttemptId = String(autoReq.attemptId);
      expectedTotal = 1;
    } else if (initiator === 'manual') {
      const gen = (bridge as unknown as { daemonGeneration: number }).daemonGeneration;
      expect(bridge.tryRefreshControlledNodeRemoteDesktopWorker(gen)).toBe('sent');
      expect(ws.refreshRequestCount()).toBe(1);
      const manReq = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
      inFlightAttemptId = String(manReq.attemptId);
      expectedTotal = 1;
    }

    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: inFlightAttemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();

    // Advance past stagger & target check interval without changing target A; periodic check sets pendingKey = targetA while in flight.
    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(expectedTotal);

    // Same-target A finishes SUCCEEDED without optional artifactSha256 -> MUST converge and NOT emit a duplicate refresh.
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: inFlightAttemptId,
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.50-dev.1',
      targetVersion: '2026.12.50-dev.1',
      ...(reason ? { reason } : {}),
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(expectedTotal);

    await vi.advanceTimersByTimeAsync(CONTROLLED_NODE_WORKER_TARGET_CHECK_INTERVAL_MS + 50);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'heartbeat', daemonVersion: '2026.12.1-dev.1' })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(expectedTotal);
  });

  it('blocks concurrent auto refresh and daemon.upgrade while manual refresh is sent-but-unacked, binds legacy STARTED cleanly, and flushes daemon first on terminal', async () => {
    const dir = makeTempDir();
    writeLinuxDaemonArtifact(dir, '2026.12.60-dev.1');
    writeLinuxWorker(dir, '2026.12.60-dev.1');
    process.env.IMCODES_NODE_EXE_DIR = dir;
    process.env.APP_VERSION = '2026.12.1-dev.1';
    delete process.env.IMCODES_DISABLE_AUTO_UPGRADE;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const serverId = 'auto-worker-manual-unacked-mutex';
    const { bridge, ws } = await connectAndWaitAuth(serverId, makeControlledDb(), {
      daemonVersion: '2026.12.1-dev.1',
    });
    (bridge as unknown as { controlledNodeArtifactTargetVersion: string | null }).controlledNodeArtifactTargetVersion = '2026.12.1-dev.1';

    // Manual refresh dispatched BEFORE stagger timer fires and BEFORE any STARTED ACK arrives.
    const gen = (bridge as unknown as { daemonGeneration: number }).daemonGeneration;
    expect(bridge.tryRefreshControlledNodeRemoteDesktopWorker(gen)).toBe('sent');
    expect(ws.refreshRequestCount()).toBe(1);
    const manReq = ws.sentMessages().find((m) => m.type === CONTROLLED_NODE_WORKER_REFRESH_MSG.REQUEST)!;
    expect(typeof manReq.attemptId).toBe('string');

    // Before STARTED ACK: stagger timer fires AND daemon.upgrade is requested -> BOTH MUST be held back!
    (bridge as unknown as { controlledNodeArtifactTargetVersion: string | null }).controlledNodeArtifactTargetVersion = '2026.12.60-dev.1';
    process.env.APP_VERSION = '2026.12.60-dev.1';
    const upgRes = bridge.requestDaemonUpgrade({ targetVersion: '2026.12.60-dev.1', source: 'auto' });
    expect(upgRes.deliveryStatus).toBe('pending_offline');
    await vi.advanceTimersByTimeAsync(controlledNodeUpgradeStaggerMs(serverId) + 10);
    expect(ws.refreshRequestCount()).toBe(1);
    expect(ws.sentMessages().some((m) => m.type === 'daemon.upgrade')).toBe(false);

    // Legacy edge sends STARTED with its own attemptId -> binds cleanly to manual request, keeping both auto & daemon blocked.
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'legacy-edge-manual-1',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.STARTED,
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.refreshRequestCount()).toBe(1);
    expect(ws.sentMessages().some((m) => m.type === 'daemon.upgrade')).toBe(false);

    // Manual finishes (even if stale/old version) -> daemon.upgrade flushes FIRST!
    ws.emit('message', Buffer.from(JSON.stringify({
      type: DAEMON_MSG.CONTROLLED_NODE_WORKER_REFRESH_STATUS,
      attemptId: 'legacy-edge-manual-1',
      phase: CONTROLLED_NODE_WORKER_REFRESH_PHASE.SUCCEEDED,
      installedVersion: '2026.12.59-dev.1',
      targetVersion: '2026.12.59-dev.1',
      artifactSha256: 'f'.repeat(64),
      recordedAt: Date.now(),
    })));
    await flushMicrotasks();
    expect(ws.sentMessages().some((m) => m.type === 'daemon.upgrade')).toBe(true);
    expect(ws.refreshRequestCount()).toBe(1);
  });
});
