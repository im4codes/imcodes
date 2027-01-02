import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MINI_APPS_FILES,
  MINI_APPS_LIMITS,
  MINI_APPS_MANIFEST_VERSION,
  MINI_APPS_WS_MESSAGE_TYPES,
  MiniAppError,
  type MiniAppRecord,
  type MiniAppRuntimeStatus,
  type MiniAppWsRpcOutcome,
} from '../../../shared/mini-apps.js';
import {
  handleMiniAppsWsRpcRequest,
  isMiniAppsWsRpcFrame,
} from '../../../src/daemon/mini-apps/ws-handler.js';
import { readMiniAppLogTailWithMeta } from '../../../src/daemon/mini-apps/log-rotator.js';
import type { MiniAppsRuntimeManager } from '../../../src/daemon/mini-apps/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeAppDir(appId: string): string {
  const root = mkdtempSync(join(tmpdir(), `mini-apps-ws-${appId}-`));
  tempDirs.push(root);
  const appDir = join(root, appId);
  mkdirSync(join(appDir, MINI_APPS_FILES.LOGS_DIR), { recursive: true });
  mkdirSync(join(appDir, MINI_APPS_FILES.BACKUPS_DIR), { recursive: true });
  return appDir;
}

function makeRecord(appId: string, state: MiniAppRuntimeStatus['state'] = 'healthy', port: number | null = 18401, pid: number | null = state === 'stopped' ? null : 1234): MiniAppRecord {
  return {
    manifest: {
      manifestVersion: MINI_APPS_MANIFEST_VERSION,
      id: appId,
      name: 'Sample App',
      version: '1.0.0',
      description: 'Test app',
      entry: 'server.mjs',
      port: 18401,
      healthPath: '/api/health',
      schemaPath: '/api/schema',
      autoStart: true,
      env: { FOO: 'bar' },
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
    runtime: {
      id: appId,
      state,
      pid,
      port,
      url: port !== null && pid !== null ? `http://127.0.0.1:${port}` : null,
      startedAt: state === 'stopped' || pid === null ? null : 1_700_000_000_000,
      lastHealthyAt: state === 'healthy' ? 1_700_000_005_000 : null,
      lastExitCode: null,
      lastExitSignal: null,
      lastError: null,
      restartCountInWindow: 0,
      nextRetryAt: null,
      crashLogTail: [],
      storage: 'sqlite',
    },
  };
}

function makeHarness(appDir: string, record: MiniAppRecord) {
  const sent: Array<{ type: string; requestId: string; result: MiniAppWsRpcOutcome }> = [];
  const manager = {
    listApps: vi.fn(async () => [record]),
    getApp: vi.fn(async (id: string) => {
      if (id !== record.manifest.id) throw new MiniAppError('app_not_found', 'Not found');
      return record;
    }),
    isAppRunning: vi.fn(() => (
      record.runtime.pid !== null
      && record.runtime.port !== null
      && (record.runtime.state === 'healthy' || record.runtime.state === 'starting' || record.runtime.state === 'unhealthy')
    )),
    refreshHealth: vi.fn(async () => record.runtime),
    startApp: vi.fn(async () => ({ ...record.runtime, state: 'healthy' as const })),
    stopApp: vi.fn(async () => ({ ...record.runtime, state: 'stopped' as const, pid: null })),
    restartApp: vi.fn(async () => ({ ...record.runtime, state: 'healthy' as const, pid: 4567 })),
    exportBackup: vi.fn(async (id: string) => {
      const archivePath = join(appDir, MINI_APPS_FILES.BACKUPS_DIR, `${id}.tar.gz`);
      writeFileSync(archivePath, Buffer.from('gzip-bytes'));
      return {
        appId: id,
        archivePath,
        sizeBytes: 10,
        fileCount: 2,
        sqliteSnapshots: ['data/app.sqlite'],
        skippedSymlinks: 0,
        createdAt: 1_700_000_010_000,
      };
    }),
    uninstallApp: vi.fn(async () => {}),
    store: {
      resolveSafeAppDir: vi.fn(() => appDir),
    },
  } as unknown as MiniAppsRuntimeManager;

  const getServerLink = () => ({
    send: (msg: object) => {
      sent.push(msg as { type: string; requestId: string; result: MiniAppWsRpcOutcome });
    },
    trySend: (msg: unknown) => {
      sent.push(msg as { type: string; requestId: string; result: MiniAppWsRpcOutcome });
      return true;
    },
  });

  return { sent, manager, getServerLink };
}

describe('mini-apps daemon WS RPC handler', () => {
  it('recognizes both wrapped rpc_request and direct action frames', () => {
    expect(isMiniAppsWsRpcFrame({ type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST })).toBe(true);
    expect(isMiniAppsWsRpcFrame({ type: MINI_APPS_WS_MESSAGE_TYPES.LIST })).toBe(true);
    expect(isMiniAppsWsRpcFrame({ type: MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL })).toBe(true);
    expect(isMiniAppsWsRpcFrame({ type: 'session.send' })).toBe(false);
    expect(isMiniAppsWsRpcFrame({ type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT })).toBe(false);
  });

  it('returns unsupported when runtime manager is not initialized', async () => {
    const sent: Array<{ result: MiniAppWsRpcOutcome }> = [];
    const handled = await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'req_uninit',
        action: MINI_APPS_WS_MESSAGE_TYPES.LIST,
      },
      {
        getManager: () => null,
        getServerLink: () => ({ send: (m) => sent.push(m as { result: MiniAppWsRpcOutcome }) }),
      },
    );
    expect(handled).toBe(true);
    expect(sent[0]?.result.ok).toBe(false);
    expect(sent[0]?.result.error).toBe('unsupported');
  });

  it('handles list (compact projection), get, start, stop, restart, and uninstall (with keepBookmark)', async () => {
    const appDir = makeAppDir('demo-app');
    const record = makeRecord('demo-app');
    record.runtime.crashLogTail = ['crash line 1', 'crash line 2'];
    record.manifest.description = 'A'.repeat(250);
    const { sent, manager, getServerLink } = makeHarness(appDir, record);
    const deps = { getManager: () => manager, getServerLink };

    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'r1', action: MINI_APPS_WS_MESSAGE_TYPES.LIST },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.GET, requestId: 'r2', appId: 'demo-app' },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'r3', action: MINI_APPS_WS_MESSAGE_TYPES.START, appId: 'demo-app' },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'r4', action: MINI_APPS_WS_MESSAGE_TYPES.STOP, appId: 'demo-app' },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'r5', action: MINI_APPS_WS_MESSAGE_TYPES.RESTART, appId: 'demo-app' },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'r6',
        action: MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL,
        appId: 'demo-app',
        keepBookmark: true,
      },
      deps,
    );

    expect(sent.map((m) => [m.requestId, m.result.ok])).toEqual([
      ['r1', true],
      ['r2', true],
      ['r3', true],
      ['r4', true],
      ['r5', true],
      ['r6', true],
    ]);
    const listData = sent[0]?.result.data as MiniAppRecord[];
    expect(listData[0]?.manifest.env).toEqual({});
    expect(listData[0]?.runtime.crashLogTail).toEqual([]);
    expect(listData[0]?.manifest.description.length).toBeLessThanOrEqual(MINI_APPS_LIMITS.LIST_DESCRIPTION_MAX_LEN);
    // GET still returns full detail.
    const getData = sent[1]?.result.data as MiniAppRecord;
    expect(getData.runtime.crashLogTail).toEqual(['crash line 1', 'crash line 2']);
    expect(getData.runtime.storage).toBe('sqlite');
    expect(manager.uninstallApp).toHaveBeenCalledWith('demo-app', { keepBookmark: true });
  });

  it('keeps 32 apps with 256 KiB crash logs comfortably inside transport queue budget on list', async () => {
    const appDir = makeAppDir('many-apps');
    const bigTail = Array.from({ length: 10 }, () => 'x'.repeat(25_600));
    const records = Array.from({ length: 32 }, (_, i) => {
      const r = makeRecord(`app-${i + 1}`);
      r.runtime.crashLogTail = bigTail;
      return r;
    });
    const { sent, manager, getServerLink } = makeHarness(appDir, records[0]!);
    (manager.listApps as ReturnType<typeof vi.fn>).mockResolvedValueOnce(records);

    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'list_many', action: MINI_APPS_WS_MESSAGE_TYPES.LIST },
      { getManager: () => manager, getServerLink },
    );
    expect(sent[0]?.result.ok).toBe(true);
    const bytes = Buffer.byteLength(JSON.stringify(sent[0]), 'utf8');
    expect(bytes).toBeLessThan(256 * 1024);
  });

  it('sends immediate fallback error when trySend returns false instead of leaving caller to timeout', async () => {
    const appDir = makeAppDir('queue-full');
    const harness = makeHarness(appDir, makeRecord('queue-full'));
    const frames: Array<{ result: MiniAppWsRpcOutcome }> = [];
    let attempt = 0;
    const link = {
      send: () => {},
      trySend: (msg: unknown) => {
        attempt += 1;
        // Simulate first large reply rejected by full CoreLaneSocket queue; tiny fallback succeeds.
        if (attempt === 1) return false;
        frames.push(msg as { result: MiniAppWsRpcOutcome });
        return true;
      },
    };
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'b_full', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'queue-full' },
      { getManager: () => harness.manager, getServerLink: () => link },
    );
    expect(attempt).toBe(2);
    expect(harness.manager.exportBackup).toHaveBeenCalledTimes(1);
    expect(frames[0]?.result).toMatchObject({ ok: false, error: 'backup_too_large' });
  });

  it('refreshes live health on list/get across healthy -> 503 unhealthy -> healthy transitions', async () => {
    const appDir = makeAppDir('live-health');
    const record = makeRecord('live-health', 'healthy', 18409, 9999);
    const { sent, manager, getServerLink } = makeHarness(appDir, record);
    const refreshMock = manager.refreshHealth as ReturnType<typeof vi.fn>;
    refreshMock
      .mockResolvedValueOnce({ ...record.runtime, state: 'unhealthy', lastError: 'Health probe failed: HTTP 503' })
      .mockResolvedValueOnce({ ...record.runtime, state: 'healthy', lastError: null });

    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'lh1', action: MINI_APPS_WS_MESSAGE_TYPES.GET, appId: 'live-health' },
      { getManager: () => manager, getServerLink },
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'lh2', action: MINI_APPS_WS_MESSAGE_TYPES.LIST },
      { getManager: () => manager, getServerLink },
    );
    expect((sent[0]?.result.data as MiniAppRecord).runtime.state).toBe('unhealthy');
    expect(((sent[1]?.result.data as MiniAppRecord[])[0]!).runtime.state).toBe('healthy');
  });

  it('rejects invalid appId and unsupported action fail-closed', async () => {
    const appDir = makeAppDir('demo-app');
    const { sent, manager, getServerLink } = makeHarness(appDir, makeRecord('demo-app'));
    const deps = { getManager: () => manager, getServerLink };

    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'bad1', action: MINI_APPS_WS_MESSAGE_TYPES.GET, appId: '../etc/passwd' },
      deps,
    );
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'bad2', action: 'mini_apps.exec' },
      deps,
    );

    expect(sent[0]?.result).toMatchObject({ ok: false, error: 'invalid_app_id' });
    expect(sent[1]?.result).toMatchObject({ ok: false, error: 'invalid_request' });
  });

  it('distinguishes exact 500 vs 501 log lines and enforces UTF-8 byte cap', async () => {
    const appDir = makeAppDir('boundary-log');
    const logPath = join(appDir, MINI_APPS_FILES.LOGS_DIR, MINI_APPS_FILES.LOG_FILE);

    writeFileSync(logPath, `${Array.from({ length: 500 }, (_, i) => `l-${i + 1}`).join('\n')}\n`, 'utf8');
    expect(readMiniAppLogTailWithMeta(appDir, 500)).toMatchObject({ hasMore: false });
    const h500 = makeHarness(appDir, makeRecord('boundary-log'));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'l500', action: MINI_APPS_WS_MESSAGE_TYPES.LOGS, appId: 'boundary-log', lines: 500 },
      { getManager: () => h500.manager, getServerLink: h500.getServerLink },
    );
    expect(h500.sent[0]?.result.data).toMatchObject({ truncated: false, totalLines: 500 });

    writeFileSync(logPath, `${Array.from({ length: 501 }, (_, i) => `l-${i + 1}`).join('\n')}\n`, 'utf8');
    const h501 = makeHarness(appDir, makeRecord('boundary-log'));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'l501', action: MINI_APPS_WS_MESSAGE_TYPES.LOGS, appId: 'boundary-log', lines: 500 },
      { getManager: () => h501.manager, getServerLink: h501.getServerLink },
    );
    expect(h501.sent[0]?.result.data).toMatchObject({ truncated: true, totalLines: 500 });

    const bigLine = 'x'.repeat(MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES + 20_000);
    writeFileSync(logPath, `old-line\n${bigLine}\n`, 'utf8');
    const hBig = makeHarness(appDir, makeRecord('boundary-log'));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'logs_big', action: MINI_APPS_WS_MESSAGE_TYPES.LOGS, appId: 'boundary-log', lines: 100 },
      { getManager: () => hBig.manager, getServerLink: hBig.getServerLink },
    );
    const payload = hBig.sent[0]?.result.data as { lines: string[]; truncated: boolean };
    expect(payload.truncated).toBe(true);
    expect(Buffer.byteLength(payload.lines.join('\n'), 'utf8')).toBeLessThanOrEqual(
      MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES,
    );
  });

  it('refuses schema probe on exited app keeping stale port and discards stale schema on mid-probe restart', async () => {
    const appDir = makeAppDir('schema-app');
    const fetchSchema = vi.fn(async () => ({
      ok: true,
      statusCode: 200,
      latencyMs: 5,
      body: { appId: 'schema-app', endpoints: ['/api/items'] },
    }));

    // Exited app with stale port retained (state=unhealthy, pid=null, port=18405) must NOT probe port 18405.
    const exitedHarness = makeHarness(appDir, makeRecord('schema-app', 'unhealthy', 18405, null));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 's_exit', action: MINI_APPS_WS_MESSAGE_TYPES.SCHEMA, appId: 'schema-app' },
      { getManager: () => exitedHarness.manager, getServerLink: exitedHarness.getServerLink, fetchSchema },
    );
    expect(fetchSchema).not.toHaveBeenCalled();
    expect(exitedHarness.sent[0]?.result.data).toEqual({
      appId: 'schema-app',
      available: false,
      reason: 'app_not_running',
      statusCode: null,
      schema: null,
    });

    // Mid-probe PID change discards stale schema.
    const runningRec = makeRecord('schema-app', 'healthy', 18405, 1111);
    const replacedRec = makeRecord('schema-app', 'healthy', 18406, 2222);
    const swapHarness = makeHarness(appDir, runningRec);
    (swapHarness.manager.getApp as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce(runningRec)
      .mockResolvedValueOnce(replacedRec);
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 's_swap', action: MINI_APPS_WS_MESSAGE_TYPES.SCHEMA, appId: 'schema-app' },
      { getManager: () => swapHarness.manager, getServerLink: swapHarness.getServerLink, fetchSchema },
    );
    expect(fetchSchema).toHaveBeenCalledTimes(1);
    expect(swapHarness.sent[0]?.result.data).toEqual({
      appId: 'schema-app',
      available: false,
      reason: 'app_not_running',
      statusCode: null,
      schema: null,
    });
  });

  it('allows 4 MiB backup and rejects 4 MiB + 1 with backup_too_large (CoreLaneSocket safe)', async () => {
    const appDir = makeAppDir('backup-app');
    const harness = makeHarness(appDir, makeRecord('backup-app'));
    const exactPath = join(appDir, MINI_APPS_FILES.BACKUPS_DIR, 'exact.tar.gz');
    writeFileSync(exactPath, Buffer.alloc(MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES, 0x42));
    (harness.manager.exportBackup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      appId: 'backup-app',
      archivePath: exactPath,
      sizeBytes: MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES,
      fileCount: 1,
      sqliteSnapshots: [],
      skippedSymlinks: 0,
      createdAt: 1_700_000_010_000,
    });
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'b_ok', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'backup-app' },
      { getManager: () => harness.manager, getServerLink: harness.getServerLink },
    );
    expect(harness.sent[0]?.result.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(harness.sent[0]), 'utf8')).toBeLessThan(MINI_APPS_LIMITS.WS_RESPONSE_MAX_BYTES);

    (harness.manager.exportBackup as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      appId: 'backup-app',
      archivePath: join(appDir, MINI_APPS_FILES.BACKUPS_DIR, 'huge.tar.gz'),
      sizeBytes: MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES + 1,
      fileCount: 1,
      sqliteSnapshots: [],
      skippedSymlinks: 0,
      createdAt: 1_700_000_020_000,
    });
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'b_big', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'backup-app' },
      { getManager: () => harness.manager, getServerLink: harness.getServerLink },
    );
    expect(harness.sent[1]?.result).toMatchObject({
      ok: false,
      error: 'backup_too_large',
    });
  });
});
