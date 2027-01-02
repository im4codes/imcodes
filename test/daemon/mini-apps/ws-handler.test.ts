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

function makeRecord(appId: string, state: MiniAppRuntimeStatus['state'] = 'healthy', port: number | null = 18401): MiniAppRecord {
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
      env: {},
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
    runtime: {
      id: appId,
      state,
      pid: state === 'stopped' ? null : 1234,
      port,
      url: port !== null ? `http://127.0.0.1:${port}` : null,
      startedAt: state === 'stopped' ? null : 1_700_000_000_000,
      lastHealthyAt: state === 'healthy' ? 1_700_000_005_000 : null,
      lastExitCode: null,
      lastExitSignal: null,
      lastError: null,
      restartCountInWindow: 0,
      nextRetryAt: null,
      crashLogTail: [],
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

  it('handles list, get, start, stop, restart, and uninstall (with keepBookmark)', async () => {
    const appDir = makeAppDir('demo-app');
    const record = makeRecord('demo-app');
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
    expect(sent[0]?.result.data).toEqual([record]);
    expect(manager.uninstallApp).toHaveBeenCalledWith('demo-app', { keepBookmark: true });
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

  it('clamps logs lines and marks truncation accurately', async () => {
    const appDir = makeAppDir('log-app');
    const logPath = join(appDir, MINI_APPS_FILES.LOGS_DIR, MINI_APPS_FILES.LOG_FILE);
    const lines = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    writeFileSync(logPath, `${lines.join('\n')}\n`, 'utf8');

    const { sent, manager, getServerLink } = makeHarness(appDir, makeRecord('log-app'));
    await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'logs1',
        action: MINI_APPS_WS_MESSAGE_TYPES.LOGS,
        appId: 'log-app',
        lines: 5,
      },
      { getManager: () => manager, getServerLink },
    );
    expect(sent[0]?.result.ok).toBe(true);
    expect(sent[0]?.result.data).toEqual({
      appId: 'log-app',
      lines: ['line-16', 'line-17', 'line-18', 'line-19', 'line-20'],
      truncated: true,
      totalLines: 5,
    });
  });

  it('enforces UTF-8 byte cap on oversized log tails', async () => {
    const appDir = makeAppDir('biglog-app');
    const logPath = join(appDir, MINI_APPS_FILES.LOGS_DIR, MINI_APPS_FILES.LOG_FILE);
    const bigLine = 'x'.repeat(MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES + 20_000);
    writeFileSync(logPath, `old-line\n${bigLine}\n`, 'utf8');

    const { sent, manager, getServerLink } = makeHarness(appDir, makeRecord('biglog-app'));
    await handleMiniAppsWsRpcRequest(
      {
        type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST,
        requestId: 'logs_big',
        action: MINI_APPS_WS_MESSAGE_TYPES.LOGS,
        appId: 'biglog-app',
        lines: 100,
      },
      { getManager: () => manager, getServerLink },
    );
    const payload = sent[0]?.result.data as { lines: string[]; truncated: boolean };
    expect(sent[0]?.result.ok).toBe(true);
    expect(payload.truncated).toBe(true);
    expect(Buffer.byteLength(payload.lines.join('\n'), 'utf8')).toBeLessThanOrEqual(
      MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES,
    );
  });

  it('handles schema when running vs stopped', async () => {
    const appDir = makeAppDir('schema-app');
    const runningHarness = makeHarness(appDir, makeRecord('schema-app', 'healthy', 18405));
    const fetchSchema = vi.fn(async () => ({
      ok: true,
      statusCode: 200,
      latencyMs: 5,
      body: { appId: 'schema-app', endpoints: ['/api/items'] },
    }));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 's1', action: MINI_APPS_WS_MESSAGE_TYPES.SCHEMA, appId: 'schema-app' },
      { getManager: () => runningHarness.manager, getServerLink: runningHarness.getServerLink, fetchSchema },
    );
    expect(runningHarness.sent[0]?.result).toEqual({
      ok: true,
      data: {
        appId: 'schema-app',
        available: true,
        statusCode: 200,
        schema: { appId: 'schema-app', endpoints: ['/api/items'] },
      },
    });
    expect(fetchSchema).toHaveBeenCalledWith(18405, '/api/schema', expect.any(Object));

    const stoppedHarness = makeHarness(appDir, makeRecord('schema-app', 'stopped', null));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 's2', action: MINI_APPS_WS_MESSAGE_TYPES.SCHEMA, appId: 'schema-app' },
      { getManager: () => stoppedHarness.manager, getServerLink: stoppedHarness.getServerLink, fetchSchema },
    );
    expect(stoppedHarness.sent[0]?.result).toEqual({
      ok: true,
      data: {
        appId: 'schema-app',
        available: false,
        reason: 'app_not_running',
        statusCode: null,
        schema: null,
      },
    });
  });

  it('returns base64 archive for normal backup and backup_too_large above 10 MB', async () => {
    const appDir = makeAppDir('backup-app');
    const harness = makeHarness(appDir, makeRecord('backup-app'));
    await handleMiniAppsWsRpcRequest(
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'b1', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'backup-app' },
      { getManager: () => harness.manager, getServerLink: harness.getServerLink },
    );
    const data = harness.sent[0]?.result.data as { filename: string; dataBase64: string; sizeBytes: number };
    expect(harness.sent[0]?.result.ok).toBe(true);
    expect(data.filename).toBe('backup-app-backup-1700000010000.tar.gz');
    expect(Buffer.from(data.dataBase64, 'base64').toString('utf8')).toBe('gzip-bytes');
    expect(data.sizeBytes).toBe(10);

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
      { type: MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST, requestId: 'b2', action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP, appId: 'backup-app' },
      { getManager: () => harness.manager, getServerLink: harness.getServerLink },
    );
    expect(harness.sent[1]?.result).toMatchObject({
      ok: false,
      error: 'backup_too_large',
    });
  });
});
