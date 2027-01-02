import { gzipSync } from 'node:zlib';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
  MiniAppError,
  type MiniAppManifest,
} from '../../../shared/mini-apps.js';
import { buildUstarTarGz } from '../../../src/daemon/mini-apps/backup.js';
import {
  deployMiniAppToRemote,
  packMiniAppForDeploy,
  parseUstarTarGz,
} from '../../../src/daemon/mini-apps/deploy.js';
import { MiniAppsRuntimeManager } from '../../../src/daemon/mini-apps/index.js';
import { executeMiniAppsRpc } from '../../../src/daemon/mini-apps/local-ipc.js';
import { createMiniAppsMcpToolHandler } from '../../../src/daemon/mini-apps/mcp-tools.js';
import { handleMiniAppsWsRpcRequest } from '../../../src/daemon/mini-apps/ws-handler.js';
import { runMiniAppsCli } from '../../../src/cli/mini-apps.js';

function writeRawTarHeader(
  name: string,
  typeChar: string,
  data: Buffer,
  opts?: { prefix?: string; mode?: number; badChecksum?: boolean },
): Buffer {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name, 'utf8')), 'utf8');
  const writeOctal = (offset: number, length: number, value: number) => {
    const str = value.toString(8).padStart(length - 1, '0').slice(-(length - 1));
    header.write(str, offset, length - 1, 'ascii');
    header[offset + length - 1] = 0;
  };
  writeOctal(100, 8, opts?.mode ?? 0o644);
  writeOctal(108, 8, 0);
  writeOctal(116, 8, 0);
  writeOctal(124, 12, data.length);
  writeOctal(136, 12, 1_700_000_000);
  header.fill(0x20, 148, 156);
  header[156] = typeChar.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (opts?.prefix) {
    header.write(opts.prefix, 345, Math.min(155, Buffer.byteLength(opts.prefix, 'utf8')), 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += header[i]!;
  if (opts?.badChecksum) sum += 7;
  const checksum = sum.toString(8).padStart(6, '0');
  header.write(checksum, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  const pad = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, pad > 0 ? Buffer.alloc(pad, 0) : Buffer.alloc(0)]);
}

function makeRawTarGz(blocks: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024, 0)]));
}

function buildHealthyServerCode(marker: string): string {
  return `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT);
const dataDir = process.env.IMCODES_APP_DATA_DIR;
const markerPath = path.join(dataDir, 'marker.txt');
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') {
    const markerVal = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8') : 'none';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, version: ${JSON.stringify(marker)}, marker: markerVal }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, host);
`;
}

function makeArchiveForApp(
  appId: string,
  serverCode: string,
  extraEntries: Array<{ relPath: string; data: Buffer | string }> = [],
  manifestOverrides: Partial<MiniAppManifest> = {},
): Buffer {
  const manifest: MiniAppManifest = {
    manifestVersion: 1,
    id: appId,
    name: `App ${appId}`,
    version: '1.0.0',
    description: 'test deploy app',
    entry: 'server.mjs',
    healthPath: '/api/health',
    schemaPath: '/api/schema',
    autoStart: true,
    env: {},
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...manifestOverrides,
  };
  return buildUstarTarGz([
    { relPath: 'app.json', mode: 0o600, mtimeSec: 1_700_000_000, data: Buffer.from(JSON.stringify(manifest)) },
    { relPath: 'server.mjs', mode: 0o644, mtimeSec: 1_700_000_000, data: Buffer.from(serverCode) },
    ...extraEntries.map((e) => ({
      relPath: e.relPath,
      mode: 0o644,
      mtimeSec: 1_700_000_000,
      data: Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data),
    })),
  ]);
}

describe('Mini-Apps Phase 3 archive parser (parseUstarTarGz)', () => {
  it('round-trips valid ustar archives and blocks unsafe entries', () => {
    const valid = buildUstarTarGz([
      { relPath: 'app.json', mode: 0o600, mtimeSec: 1_700_000_000, data: Buffer.from('{"id":"ok"}') },
      { relPath: 'nested/file.txt', mode: 0o644, mtimeSec: 1_700_000_000, data: Buffer.from('hello') },
    ]);
    const parsed = parseUstarTarGz(valid);
    expect(parsed.map((e) => e.relPath)).toEqual(['app.json', 'nested/file.txt']);
    expect(parsed[1]!.data.toString('utf8')).toBe('hello');

    // Symlink
    const sym = makeRawTarGz([writeRawTarHeader('evil', '2', Buffer.alloc(0))]);
    expect(() => parseUstarTarGz(sym)).toThrow(MiniAppError);

    // Hardlink
    const hard = makeRawTarGz([writeRawTarHeader('evil', '1', Buffer.alloc(0))]);
    expect(() => parseUstarTarGz(hard)).toThrow(MiniAppError);

    // PAX extended header
    const pax = makeRawTarGz([writeRawTarHeader('PaxHeaders/x', 'x', Buffer.from('10 a=b\n'))]);
    expect(() => parseUstarTarGz(pax)).toThrow(MiniAppError);

    // GNU longname
    const gnu = makeRawTarGz([writeRawTarHeader('././@LongLink', 'L', Buffer.from('long/name\0'))]);
    expect(() => parseUstarTarGz(gnu)).toThrow(MiniAppError);

    // Traversal
    const trav = makeRawTarGz([writeRawTarHeader('../escape.txt', '0', Buffer.from('x'))]);
    expect(() => parseUstarTarGz(trav)).toThrow(MiniAppError);

    // Absolute path
    const abs = makeRawTarGz([writeRawTarHeader('/etc/passwd', '0', Buffer.from('x'))]);
    expect(() => parseUstarTarGz(abs)).toThrow(MiniAppError);

    // logs/ entry rejected
    const logs = makeRawTarGz([writeRawTarHeader('logs/app.log', '0', Buffer.from('x'))]);
    expect(() => parseUstarTarGz(logs)).toThrow(MiniAppError);

    // Bad checksum
    const badSum = makeRawTarGz([writeRawTarHeader('a.txt', '0', Buffer.from('x'), { badChecksum: true })]);
    expect(() => parseUstarTarGz(badSum)).toThrow(MiniAppError);

    // Duplicate entry
    const dup = makeRawTarGz([
      writeRawTarHeader('a.txt', '0', Buffer.from('1')),
      writeRawTarHeader('a.txt', '0', Buffer.from('2')),
    ]);
    expect(() => parseUstarTarGz(dup)).toThrow(MiniAppError);

    // Not gzip
    expect(() => parseUstarTarGz(Buffer.from('plain text'))).toThrow(MiniAppError);
  });

  it('enforces compressed, uncompressed, single-file, and file-count tar-bomb caps', () => {
    const bigZero = Buffer.alloc(64 * 1024, 0);
    const bomb = buildUstarTarGz([
      { relPath: 'bomb.bin', mode: 0o644, mtimeSec: 1_700_000_000, data: bigZero },
    ]);
    expect(bomb.length).toBeLessThan(4096);
    expect(() => parseUstarTarGz(bomb, { maxUncompressedBytes: 16 * 1024 })).toThrow(/size/i);
    expect(() => parseUstarTarGz(bomb, { maxSingleFileBytes: 16 * 1024 })).toThrow(/single-file/i);
    expect(() => parseUstarTarGz(bomb, { maxArchiveBytes: 10 })).toThrow(/compressed/i);

    const many = buildUstarTarGz(
      Array.from({ length: 5 }, (_, i) => ({
        relPath: `f${i}.txt`,
        mode: 0o644,
        mtimeSec: 1_700_000_000,
        data: Buffer.from('x'),
      })),
    );
    expect(() => parseUstarTarGz(many, { maxFiles: 3 })).toThrow(/entry count/i);
  });
});

describe('Mini-Apps Phase 3 transactional deploy, rollback, RPC, MCP, and CLI', () => {
  let stateDir: string;
  let prevHome: string | undefined;
  let manager: MiniAppsRuntimeManager;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-deploy-test-'));
    prevHome = process.env.IMCODES_HOME;
    process.env.IMCODES_HOME = stateDir;
    manager = new MiniAppsRuntimeManager({
      minPort: 18500,
      maxPort: 18530,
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

  it('installs fresh, strips source bookmarkId, upgrades preserving data/port, and rolls back broken redeploy', async () => {
    // 1. Fresh install with spoofed source bookmarkId
    const v1Archive = makeArchiveForApp(
      'deploy-demo',
      buildHealthyServerCode('v1'),
      [{ relPath: 'data/marker.txt', data: 'initial-v1' }],
      { bookmarkId: 'bm_source_should_be_stripped', autoStart: true },
    );
    const installRes = await manager.deployFromArchive({
      archiveBuffer: v1Archive,
      pinned: true,
    });
    expect(installRes.upgraded).toBe(false);
    expect(installRes.runtime.state).toBe('healthy');
    expect(installRes.manifest.bookmarkId).toBeUndefined();
    expect(installRes.manifest.bookmark?.pinned).toBe(true);
    const assignedPort = installRes.runtime.port!;
    expect(assignedPort).toBeGreaterThanOrEqual(18500);

    // Mutate live data on target before upgrade
    const markerPath = join(manager.store.resolveAppDataDir('deploy-demo'), 'marker.txt');
    writeFileSync(markerPath, 'persisted-target-data', 'utf8');

    // Verify v1 responds
    const h1 = await (await fetch(`http://127.0.0.1:${assignedPort}/api/health`)).json() as { version: string; marker: string };
    expect(h1).toEqual({ ok: true, version: 'v1', marker: 'persisted-target-data' });

    // 2. Upgrade to v2 with preserveData=true -> must keep target data and port
    const v2Archive = makeArchiveForApp(
      'deploy-demo',
      buildHealthyServerCode('v2'),
      [{ relPath: 'data/marker.txt', data: 'incoming-should-not-overwrite' }],
      { version: '2.0.0' },
    );
    const upgradeRes = await manager.deployFromArchive({
      archiveBuffer: v2Archive,
      expectedAppId: 'deploy-demo',
      preserveData: true,
    });
    expect(upgradeRes.upgraded).toBe(true);
    expect(upgradeRes.preservedData).toBe(true);
    expect(upgradeRes.runtime.port).toBe(assignedPort);
    const h2 = await (await fetch(`http://127.0.0.1:${assignedPort}/api/health`)).json() as { version: string; marker: string };
    expect(h2).toEqual({ ok: true, version: 'v2', marker: 'persisted-target-data' });

    // 3. Broken redeploy -> fails health check and automatically rolls back to healthy v2 with intact data
    const brokenArchive = makeArchiveForApp(
      'deploy-demo',
      'process.exit(1);',
      [{ relPath: 'data/marker.txt', data: 'corrupted' }],
      { version: '3.0.0-broken' },
    );
    await expect(
      manager.deployFromArchive({
        archiveBuffer: brokenArchive,
        expectedAppId: 'deploy-demo',
        preserveData: true,
      }),
    ).rejects.toMatchObject({ code: 'deploy_failed' });

    expect(readFileSync(markerPath, 'utf8')).toBe('persisted-target-data');
    const hAfterRollback = await (await fetch(`http://127.0.0.1:${assignedPort}/api/health`)).json() as { version: string; marker: string };
    expect(hAfterRollback).toEqual({ ok: true, version: 'v2', marker: 'persisted-target-data' });

    // 4. Broken fresh install leaves zero files or registry entries
    const brokenFresh = makeArchiveForApp('broken-fresh', 'process.exit(2);');
    await expect(
      manager.deployFromArchive({ archiveBuffer: brokenFresh }),
    ).rejects.toMatchObject({ code: 'deploy_failed' });
    expect(existsSync(join(manager.store.getAppsRootDir(), 'broken-fresh'))).toBe(false);
    const reg = await manager.store.readRegistry();
    expect(reg.apps['broken-fresh']).toBeUndefined();
  }, 30_000);

  it('packs without logs/, handles WS RPC deploy validation, MCP deploy_remote, and CLI deploy', async () => {
    const appRes = await manager.createApp({
      id: 'pack-demo',
      name: 'Pack Demo',
      startImmediately: false,
      files: { 'server.mjs': buildHealthyServerCode('pack-v1') },
    });
    const logsDir = manager.store.resolveAppLogsDir('pack-demo', { create: true });
    writeFileSync(join(logsDir, 'app.log'), 'should-not-be-packed\n', 'utf8');

    const packed = await packMiniAppForDeploy(manager.store, appRes.manifest.id);
    const entries = parseUstarTarGz(packed.archiveBuffer);
    expect(entries.some((e) => e.relPath.startsWith('logs/'))).toBe(false);
    expect(entries.some((e) => e.relPath === 'app.json')).toBe(true);

    // WS handler rejects missing archiveBase64 and oversized base64
    const sent: Record<string, unknown>[] = [];
    const link = {
      send: (frame: object) => sent.push(frame as Record<string, unknown>),
      trySend: (frame: object) => {
        sent.push(frame as Record<string, unknown>);
        return true;
      },
    };
    await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'req-1',
        action: MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
        appId: 'pack-demo',
      },
      { getManager: () => manager, getServerLink: () => link as never },
    );
    expect((sent[0]!.result as { ok: boolean; error: string }).error).toBe('invalid_archive');

    const oversizedB64 = 'A'.repeat(Math.ceil(MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES / 3) * 4 + 32);
    await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'req-2',
        action: MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
        archiveBase64: oversizedB64,
      },
      { getManager: () => manager, getServerLink: () => link as never },
    );
    expect((sent[1]!.result as { ok: boolean; error: string }).error).toBe('deploy_too_large');

    // Remote uploader posts to /api/mini-apps/deploy?serverId=... with owner daemon token
    const fetchSpy = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toContain('/api/mini-apps/deploy?serverId=srv-target');
      const body = JSON.parse(String(init?.body)) as { appId: string; archiveBase64: string; preserveData: boolean };
      expect(body.appId).toBe('pack-demo');
      expect(body.preserveData).toBe(true);
      expect(body.archiveBase64.length).toBeGreaterThan(20);
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            appId: 'pack-demo',
            manifest: appRes.manifest,
            runtime: { ...appRes.runtime, state: 'healthy', port: 18444 },
            upgraded: false,
            preservedData: false,
            fileCount: 2,
            bookmarkId: 'bm-1',
            bookmarkSynced: true,
            deployedAt: Date.now(),
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    const remoteRes = await deployMiniAppToRemote(
      {
        store: manager.store,
        getEndpoint: () => ({ serverId: 'srv-src', workerUrl: 'https://example.invalid', token: 'tok-123' }),
        fetchImpl: fetchSpy as unknown as typeof fetch,
      },
      { appId: 'pack-demo', targetServerId: 'srv-target', preserveData: true },
    );
    expect(remoteRes.bookmarkId).toBe('bm-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // local-ipc validation rejects missing targetServerId
    const ipcMissing = await executeMiniAppsRpc(manager, { action: 'deploy_remote', appId: 'pack-demo' });
    expect(ipcMissing.ok).toBe(false);

    // MCP schema & handler accept deploy_remote
    const mcpHandler = createMiniAppsMcpToolHandler(
      { sessionName: 'deck_app_brain', isParticipantTurn: false } as never,
      {
        invokeRpc: async (req) => ({ ok: true, deploy: { appId: req.appId, target: req.targetServerId } }),
      },
    );
    const mcpOk = await mcpHandler({
      action: 'deploy_remote',
      appId: 'pack-demo',
      targetServerId: 'srv-target',
      preserveData: true,
      pinned: true,
    });
    expect(mcpOk.status).toBe('ok');

    // CLI `imcodes apps deploy`
    const cliMissing = await runMiniAppsCli(['deploy', 'pack-demo']);
    expect(cliMissing.exitCode).toBe(1);
    const cliOk = await runMiniAppsCli(
      ['deploy', 'pack-demo', '--server', 'srv-target', '--preserve-data', '--json'],
      {
        invokeRpc: async (req) => {
          expect(req).toMatchObject({ action: 'deploy_remote', appId: 'pack-demo', targetServerId: 'srv-target', preserveData: true });
          return {
            ok: true,
            deploy: { appId: 'pack-demo', upgraded: false, runtime: { state: 'healthy', port: 18444 }, bookmarkId: 'bm-1' },
          };
        },
      },
    );
    expect(cliOk.exitCode).toBe(0);
    expect(JSON.parse(cliOk.stdout).deploy.bookmarkId).toBe('bm-1');
  });

  it('exports default backup when .backups/ does not exist yet and still rejects symlinked .backups/', async () => {
    const appRes = await manager.createApp({
      id: 'bak-clean-dir',
      name: 'Backup Clean Dir',
      startImmediately: false,
      files: { 'server.mjs': buildHealthyServerCode('bak-v1') },
    });
    const backupsDir = join(manager.store.getAppsRootDir(), '.backups');
    expect(existsSync(backupsDir)).toBe(false);

    const backup = await manager.exportBackup(appRes.manifest.id);
    expect(existsSync(backup.archivePath)).toBe(true);
    expect(backup.archivePath.startsWith(backupsDir)).toBe(true);

    // Symlinked .backups/ must still be rejected before mkdir/write.
    rmSync(backupsDir, { recursive: true, force: true });
    const outsideDir = mkdtempSync(join(tmpdir(), 'imcodes-miniapp-outside-'));
    try {
      symlinkSync(outsideDir, backupsDir);
      await expect(manager.exportBackup(appRes.manifest.id)).rejects.toMatchObject({ code: 'symlink_escape' });
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
