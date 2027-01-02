import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MINI_APPS_MANIFEST_VERSION,
  MINI_APPS_WS_MESSAGE_TYPES,
} from '../../../shared/mini-apps.js';
import { buildUstarTarGz } from '../../../src/daemon/mini-apps/backup.js';
import {
  deployMiniAppToRemote,
  parseUstarTarGz,
} from '../../../src/daemon/mini-apps/deploy.js';
import { MiniAppsRuntimeManager } from '../../../src/daemon/mini-apps/index.js';
import { handleMiniAppsWsRpcRequest } from '../../../src/daemon/mini-apps/ws-handler.js';
import { createMiniAppsMcpToolHandler } from '../../../src/daemon/mini-apps/mcp-tools.js';
import { runMiniAppsCli } from '../../../src/cli/mini-apps.js';
import { executeMiniAppsRpc } from '../../../src/daemon/mini-apps/local-ipc.js';

function buildHealthyServerCode(version: string): string {
  return `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT);
const dataDir = process.env.APP_DATA_DIR || path.join(process.cwd(), 'data');
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    let marker = null;
    try { marker = fs.readFileSync(path.join(dataDir, 'marker.txt'), 'utf8'); } catch {}
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(version)}, marker }));
    return;
  }
  res.writeHead(404); res.end('not found');
});
server.listen(port, host);
`;
}

function makeArchive(
  appId: string,
  code: string,
  extra: Array<{ relPath: string; data: string | Buffer }> = [],
  manifestPatch: Record<string, unknown> = {},
): Buffer {
  const manifest = {
    manifestVersion: MINI_APPS_MANIFEST_VERSION,
    id: appId,
    name: `App ${appId}`,
    version: '1.0.0',
    entry: 'server.mjs',
    healthPath: '/api/health',
    schemaPath: '/api/schema',
    autoStart: false,
    env: {},
    ...manifestPatch,
  };
  return buildUstarTarGz([
    { relPath: 'app.json', mode: 0o644, mtimeSec: 1700000000, data: Buffer.from(JSON.stringify(manifest, null, 2)) },
    { relPath: 'server.mjs', mode: 0o644, mtimeSec: 1700000000, data: Buffer.from(code) },
    ...extra.map((item) => ({
      relPath: item.relPath,
      mode: 0o644,
      mtimeSec: 1700000000,
      data: Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data),
    })),
  ]);
}

function writeDirEntryHeader(name: string): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  h.write('0000755\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write('00000000000\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h[156] = '5'.charCodeAt(0);
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += h[i]!;
  h.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

describe('Mini-Apps Phase 3 Round 2 regression suite', () => {
  let stateDir: string;
  let prevHome: string | undefined;
  let manager: MiniAppsRuntimeManager;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-p3r2-'));
    prevHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = stateDir;
    manager = new MiniAppsRuntimeManager({
      minPort: 18660,
      maxPort: 18720,
      startupTimeoutMs: 6_000,
      stopGraceMs: 1_000,
      bookmarkSync: null,
    });
  });

  afterEach(async () => {
    await manager.stopAllApps();
    if (prevHome === undefined) delete process.env.IMCODES_HOME;
    else process.env.IMCODES_HOME = prevHome;
    rmSync(stateDir, { recursive: true, force: true });
  });

  it('rolls back dir, data, registry, and running service when registry write fails with ENOSPC (preserveData=false)', async () => {
    const v1 = makeArchive(
      'tx-app',
      buildHealthyServerCode('v1'),
      [{ relPath: 'data/marker.txt', data: 'old-durable-marker' }],
      { version: '1.0.0' },
    );
    const installed = await manager.deployFromArchive({ archiveBuffer: v1, startImmediately: true });
    const port = installed.runtime.port!;
    const markerPath = join(manager.store.resolveAppDataDir('tx-app'), 'marker.txt');
    expect(readFileSync(markerPath, 'utf8')).toBe('old-durable-marker');

    const origWriteReg = (manager.store as unknown as { writeRegistryUnlocked: (r: unknown) => void }).writeRegistryUnlocked.bind(manager.store);
    let injected = false;
    vi.spyOn(manager.store as unknown as { writeRegistryUnlocked: (r: unknown) => void }, 'writeRegistryUnlocked')
      .mockImplementation((reg: unknown) => {
        if (!injected) {
          injected = true;
          const err = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
          throw err;
        }
        return origWriteReg(reg);
      });

    const v2 = makeArchive(
      'tx-app',
      buildHealthyServerCode('v2'),
      [{ relPath: 'data/marker.txt', data: 'new-should-not-win' }],
      { version: '2.0.0' },
    );
    await expect(
      manager.deployFromArchive({
        archiveBuffer: v2,
        expectedAppId: 'tx-app',
        preserveData: false,
        startImmediately: true,
      }),
    ).rejects.toMatchObject({ code: 'deploy_failed' });

    // Previous version, data marker, registry entry, and running healthy service must ALL survive.
    expect(readFileSync(markerPath, 'utf8')).toBe('old-durable-marker');
    const restoredManifest = await manager.store.getApp('tx-app');
    expect(restoredManifest.version).toBe('1.0.0');
    const h = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json() as { version: string; marker: string };
    expect(h).toEqual({ ok: true, version: 'v1', marker: 'old-durable-marker' });
  }, 20_000);

  it('restarts previous app on initial rename EBUSY and persistent ENOSPC, and leaves previously stopped apps stopped', async () => {
    const fsMod = await import('node:fs');
    const v1 = makeArchive(
      'ebusy-app',
      buildHealthyServerCode('v1'),
      [{ relPath: 'data/marker.txt', data: 'durable-ebusy' }],
      { version: '1.0.0' },
    );
    const installed = await manager.deployFromArchive({ archiveBuffer: v1, startImmediately: true });
    const port = installed.runtime.port!;
    const v2 = makeArchive(
      'ebusy-app',
      buildHealthyServerCode('v2'),
      [{ relPath: 'data/marker.txt', data: 'new-ebusy' }],
      { version: '2.0.0' },
    );

    // 1. Persistent ENOSPC on EVERY writeRegistryUnlocked call must still restore dir and restart healthy v1 without calling restoreRegistryEntry.
    const restoreSpy = vi.spyOn(manager.store, 'restoreRegistryEntry');
    const writeSpy = vi.spyOn(
      manager.store as unknown as { writeRegistryUnlocked: (r: unknown) => void },
      'writeRegistryUnlocked',
    ).mockImplementation(() => {
      throw Object.assign(new Error('disk permanently full'), { code: 'ENOSPC' });
    });
    await expect(
      manager.deployFromArchive({ archiveBuffer: v2, expectedAppId: 'ebusy-app', preserveData: false, startImmediately: true }),
    ).rejects.toMatchObject({ code: 'deploy_failed' });
    expect(restoreSpy).not.toHaveBeenCalled();
    expect((await manager.store.getApp('ebusy-app')).version).toBe('1.0.0');
    expect(await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).toEqual({
      ok: true,
      version: 'v1',
      marker: 'durable-ebusy',
    });
    writeSpy.mockRestore();
    restoreSpy.mockRestore();

    // 2. Failure inside stopAndRunLocked BEFORE targetDir rename/swap must restart healthy v1 (stop=1, start=1).
    const { deployMiniAppFromArchive } = await import('../../../src/daemon/mini-apps/deploy.js');
    let stopCalls = 0;
    let startCalls = 0;
    let running = true;
    const mockSupervisor = {
      isLiveChild: () => running,
      getAppStatus: () => ({ id: 'ebusy-app', state: running ? 'healthy' : 'stopped', port, pid: running ? 12345 : null }),
      getRuntimeSnapshot: () => ({}),
      stopAndRunLocked: async (_id: string, fn: () => Promise<void>) => {
        stopCalls += 1;
        running = false;
        await fn();
      },
      startApp: async () => {
        startCalls += 1;
        running = true;
        return { id: 'ebusy-app', state: 'healthy', port, pid: 12346 };
      },
      forgetApp: () => { /* noop */ },
    };
    const readRegSpy = vi.spyOn(manager.store, 'readRegistry').mockImplementationOnce(async () => {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    });
    await expect(
      deployMiniAppFromArchive(
        {
          store: manager.store,
          portAllocator: manager.portAllocator,
          supervisor: mockSupervisor as never,
          bookmarkSync: null,
        },
        { archiveBuffer: v2, expectedAppId: 'ebusy-app', preserveData: false, startImmediately: true },
      ),
    ).rejects.toMatchObject({ code: 'deploy_failed' });
    readRegSpy.mockRestore();
    expect(stopCalls).toBe(1);
    expect(startCalls).toBe(1);

    // 3. Previously stopped app failing before swap MUST stay stopped (startCalls=0).
    running = false;
    stopCalls = 0;
    startCalls = 0;
    const readRegSpy2 = vi.spyOn(manager.store, 'readRegistry').mockImplementationOnce(async () => {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    });
    await expect(
      deployMiniAppFromArchive(
        {
          store: manager.store,
          portAllocator: manager.portAllocator,
          supervisor: mockSupervisor as never,
          bookmarkSync: null,
        },
        { archiveBuffer: v2, expectedAppId: 'ebusy-app', preserveData: false, startImmediately: true },
      ),
    ).rejects.toMatchObject({ code: 'deploy_failed' });
    readRegSpy2.mockRestore();
    expect(stopCalls).toBe(1);
    expect(startCalls).toBe(0);
  }, 25_000);

  it('prevents concurrent cross-app deploys from reserving duplicate preferred ports', async () => {
    const freeProbeMgr = new MiniAppsRuntimeManager({
      minPort: 18610,
      maxPort: 18620,
      probePort: async () => true,
      bookmarkSync: null,
    });
    const a1 = makeArchive('conc-a', buildHealthyServerCode('a'), [], { port: 18612 });
    const a2 = makeArchive('conc-b', buildHealthyServerCode('b'), [], { port: 18612 });
    const [r1, r2] = await Promise.all([
      freeProbeMgr.deployFromArchive({ archiveBuffer: a1, startImmediately: false }),
      freeProbeMgr.deployFromArchive({ archiveBuffer: a2, startImmediately: false }),
    ]);
    expect(r1.manifest.port).not.toBe(r2.manifest.port);
    const reg = await freeProbeMgr.store.readRegistry();
    expect(reg.apps['conc-a']?.port).toBe(r1.manifest.port);
    expect(reg.apps['conc-b']?.port).toBe(r2.manifest.port);
    await freeProbeMgr.stopAllApps();
  });

  it('counts directory entries against maxFiles cap in parseUstarTarGz', async () => {
    const { gzipSync } = await import('node:zlib');
    const rawTar = Buffer.concat([
      writeDirEntryHeader('d1/'),
      writeDirEntryHeader('d2/'),
      writeDirEntryHeader('d3/'),
      Buffer.alloc(1024, 0),
    ]);
    const gz = gzipSync(rawTar);
    expect(() => parseUstarTarGz(gz, { maxFiles: 2 })).toThrowError(/maximum entry count/i);
  });

  it('enforces target bookmark enabled=true, default pinned=true, preserves path, and reports sync failure without rollback', async () => {
    const capturedPayloads: Array<Record<string, unknown>> = [];
    let failSync = false;
    const targetMgr = new MiniAppsRuntimeManager({
      minPort: 18620,
      maxPort: 18640,
      startupTimeoutMs: 6_000,
      stopGraceMs: 1_000,
      probePort: async () => true,
      bookmarkSync: {
        getEndpoint: () => ({ serverId: 'srv-target', workerUrl: 'http://127.0.0.1:19999', token: 'tok' }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          capturedPayloads.push(body);
          if (failSync) {
            return new Response(JSON.stringify({ ok: false, error: 'server_busy' }), { status: 503 });
          }
          return new Response(JSON.stringify({ ok: true, id: 'bm-target-1', bookmark: { id: 'bm-target-1', ...body } }), { status: 200 });
        },
      },
    });
    try {
      const srcDisabled = makeArchive('bm-app', buildHealthyServerCode('v1'), [], {
        bookmark: { enabled: false, pinned: false, path: '/custom' },
      });
      const res1 = await targetMgr.deployFromArchive({ archiveBuffer: srcDisabled });
      expect(res1.manifest.bookmark?.enabled).toBe(true);
      expect(res1.manifest.bookmark?.pinned).toBe(true);
      expect(res1.manifest.bookmark?.path).toBe('/custom');
      expect(res1.bookmarkSynced).toBe(true);
      expect(capturedPayloads[0]).toMatchObject({ serverId: 'srv-target', pinned: true, path: '/custom' });

      // Explicit pinned=false keeps unpinned.
      const res2 = await targetMgr.deployFromArchive({ archiveBuffer: srcDisabled, pinned: false });
      expect(res2.manifest.bookmark?.pinned).toBe(false);

      // Temporary bookmark sync failure must report bookmarkSynced=false without rolling back healthy app.
      failSync = true;
      const res3 = await targetMgr.deployFromArchive({ archiveBuffer: srcDisabled, pinned: true });
      expect(res3.runtime.state).toBe('healthy');
      expect(res3.bookmarkSynced).toBe(false);
      expect(res3.bookmarkSyncError).toBeTruthy();
    } finally {
      await targetMgr.stopAllApps();
    }
  }, 20_000);

  it('rejects unrecovered authority invalidation & malformed payloads, and completes full source->HTTP->WS->target deploy chain + ephemeral backup', async () => {
    const srcApp = await manager.createApp({
      id: 'chain-app',
      name: 'Chain App',
      startImmediately: false,
      files: { 'server.mjs': buildHealthyServerCode('chain-v1') },
    });

    // 1. Unrecovered authority invalidation must throw forbidden (never return null/empty success).
    await expect(
      deployMiniAppToRemote(
        {
          store: manager.store,
          getEndpoint: () => ({ serverId: 'srv-src', workerUrl: 'http://127.0.0.1:19998', token: 'tok' }),
          loadSharedMachineAuthority: async () => 'auth-stale',
          refreshSharedMachineAuthority: async () => ({ retry: false }),
          fetchImpl: async () => new Response(JSON.stringify({ ok: false, error: 'shared_machine_authority_invalid' }), { status: 403 }),
        },
        { appId: srcApp.manifest.id, targetServerId: 'srv-target' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });

    // 2. Empty HTTP 200 payload must fail instead of reporting success.
    await expect(
      deployMiniAppToRemote(
        {
          store: manager.store,
          getEndpoint: () => ({ serverId: 'srv-src', workerUrl: 'http://127.0.0.1:19998', token: 'tok' }),
          fetchImpl: async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
        },
        { appId: srcApp.manifest.id, targetServerId: 'srv-target' },
      ),
    ).rejects.toMatchObject({ code: 'deploy_failed' });

    // 3. Ephemeral WS backup packs without creating permanent files in apps/.backups/.
    const backupsDir = join(manager.store.getAppsRootDir(), '.backups');
    const sent: Array<Record<string, unknown>> = [];
    const srcLink = {
      send: (f: object) => sent.push(f as Record<string, unknown>),
      trySend: (f: object) => { sent.push(f as Record<string, unknown>); return true; },
    };
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'req-eph-1', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'chain-app', ephemeral: true },
      { getManager: () => manager, getServerLink: () => srcLink },
    );
    expect((sent[0]?.result as { ok?: boolean } | undefined)?.ok).toBe(true);
    expect(!existsSync(backupsDir) || readdirSync(backupsDir).length === 0).toBe(true);

    // 4. Full in-process source -> deployMiniAppToRemote/MCP/CLI -> target WS RPC -> target install + health + bookmark sync.
    const targetHome = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-p3r2-target-'));
    const bookmarkCalls: Array<Record<string, unknown>> = [];
    const savedHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = targetHome;
    const targetManager = new MiniAppsRuntimeManager({
      minPort: 18641,
      maxPort: 18650,
      startupTimeoutMs: 6_000,
      stopGraceMs: 1_000,
      probePort: async () => true,
      bookmarkSync: {
        getEndpoint: () => ({ serverId: 'srv-target', workerUrl: 'http://127.0.0.1:19999', token: 'tok' }),
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          bookmarkCalls.push(body);
          return new Response(JSON.stringify({ ok: true, id: 'bm-chain-1', bookmark: { id: 'bm-chain-1', ...body } }), { status: 200 });
        },
      },
    });
    process.env.IMCODES_HOME = savedHome;
    try {
      const fakeServerFetch: typeof fetch = async (input, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        const urlStr = String(input);
        expect(urlStr).toContain('/api/mini-apps/deploy?serverId=srv-target');
        const replies: Array<Record<string, unknown>> = [];
        const targetLink = {
          send: (f: object) => replies.push(f as Record<string, unknown>),
          trySend: (f: object) => { replies.push(f as Record<string, unknown>); return true; },
        };
        const prev = process.env.IMCODES_HOME;
        process.env.IMCODES_HOME = targetHome;
        try {
          await handleMiniAppsWsRpcRequest(
            {
              type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
              requestId: 'req-chain-1',
              action: MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
              ...parsedBody,
            },
            { getManager: () => targetManager, getServerLink: () => targetLink },
          );
        } finally {
          process.env.IMCODES_HOME = prev;
        }
        const reply = (replies[0]?.result ?? {}) as Record<string, unknown>;
        return new Response(JSON.stringify(reply), { status: reply.ok ? 200 : 500 });
      };

      const invokeRemote = async (req: Record<string, unknown>) => {
        if (req.action === 'deploy_remote') {
          const deploy = await manager.deployToRemote(
            {
              appId: String(req.appId),
              targetServerId: String(req.targetServerId),
              ...(typeof req.preserveData === 'boolean' ? { preserveData: req.preserveData } : {}),
              ...(typeof req.pinned === 'boolean' ? { pinned: req.pinned } : {}),
            },
            {
              getEndpoint: () => ({ serverId: 'srv-src', workerUrl: 'http://127.0.0.1:19997', token: 'tok' }),
              fetchImpl: fakeServerFetch,
            },
          );
          return { ok: true as const, deploy };
        }
        return await executeMiniAppsRpc({ manager }, req);
      };

      const mcpHandler = createMiniAppsMcpToolHandler(
        { sessionName: 'deck_test_brain', isParticipantTurn: false } as never,
        { invokeRpc: invokeRemote },
      );
      const mcpRes = await mcpHandler({
        action: 'deploy_remote',
        appId: 'chain-app',
        targetServerId: 'srv-target',
        preserveData: true,
        pinned: true,
      });
      expect(mcpRes, JSON.stringify(mcpRes)).toMatchObject({ status: 'ok' });
      expect((mcpRes as unknown as { deploy: { bookmarkId: string; bookmarkSynced: boolean; runtime: { state: string } } }).deploy).toMatchObject({
        bookmarkId: 'bm-chain-1',
        bookmarkSynced: true,
        runtime: { state: 'healthy' },
      });
      expect(bookmarkCalls.length).toBeGreaterThanOrEqual(1);
      expect(bookmarkCalls[bookmarkCalls.length - 1]).toMatchObject({ serverId: 'srv-target', pinned: true, managedAppId: 'chain-app' });

      const cliRes = await runMiniAppsCli(
        ['deploy', 'chain-app', '--server', 'srv-target', '--json'],
        {
          invokeRpc: invokeRemote,
        },
      );
      expect(cliRes.exitCode).toBe(0);
      expect(JSON.parse(cliRes.stdout).deploy.bookmarkSynced).toBe(true);
    } finally {
      await targetManager.stopAllApps();
      rmSync(targetHome, { recursive: true, force: true });
    }
  }, 25_000);
});
