import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/index.js';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { signJwt } from '../src/security/crypto.js';
import {
  MINI_APPS_API_PATH,
  MINI_APPS_LIMITS,
  MINI_APPS_WS_MESSAGE_TYPES,
} from '../../shared/mini-apps.js';
import { setMiniAppsRouteDepsForTests, type MiniAppsBridgeLike } from '../src/routes/mini-apps.js';
import {
  __clearPendingMiniAppsRpcsForTests,
  __pendingMiniAppsRpcCountForTests,
  forwardMiniAppsRpc,
  handleMiniAppsWsMessage,
} from '../src/ws/mini-apps-rpc.js';
import { activeUserAnswer } from './helpers/user-status.js';

const JWT_KEY = 'test-signing-key-32chars-padding!!';
const BOT_KEY = 'test-bot-encryption-key-32chars!!';

interface ServerRow {
  id: string;
  user_id: string;
  name: string;
  node_role: 'full' | 'controlled';
  revoked_at: number | null;
}

function makeMemDb(
  servers: ServerRow[],
  sharedParticipantUsers: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Database {
  const serversById = new Map(servers.map((s) => [s.id, s]));
  return {
    query: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return [activeUser as T];
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('from server_shares') || s.includes('from tab_shares')) {
        const userId = String(params[0] ?? '');
        const sharedServers = sharedParticipantUsers.get(userId);
        if (sharedServers && sharedServers.size > 0 && s.includes('from server_shares')) {
          return [...sharedServers].map((srvId) => ({
            id: `share-${srvId}`,
            server_id: srvId,
            target_kind: 'server',
            role: 'participant',
            grantee_user_id: userId,
            revoked_at: null,
            expires_at: null,
          })) as T[];
        }
        return [];
      }
      return [];
    },
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []): Promise<T | null> => {
      const activeUser = activeUserAnswer(sql);
      if (activeUser) return activeUser as T;
      const s = sql.toLowerCase().replace(/\s+/g, ' ');
      if (s.includes('select node_role, revoked_at from servers where id')) {
        const srv = serversById.get(String(params[0] ?? ''));
        return srv ? ({ node_role: srv.node_role, revoked_at: srv.revoked_at } as T) : null;
      }
      if (s.includes('from servers')) {
        const srv = serversById.get(String(params[0] ?? ''));
        if (!srv) return null;
        return {
          id: srv.id,
          user_id: srv.user_id,
          name: srv.name,
          node_role: srv.node_role,
          revoked_at: srv.revoked_at,
          owner_status: 'active',
          actor_status: 'active',
          status: 'active',
        } as T;
      }
      if (s.includes('from users where id')) {
        return { id: String(params[0]), is_admin: false, status: 'active' } as T;
      }
      return null;
    },
    execute: async () => {},
  } as unknown as Database;
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: JWT_KEY,
    BOT_ENCRYPTION_KEY: BOT_KEY,
    ENVIRONMENT: 'test',
  } as unknown as Env;
}

async function authHeaders(userId: string): Promise<Record<string, string>> {
  const token = await signJwt({ sub: userId, typ: 'access' }, JWT_KEY, 3600);
  return { Authorization: `Bearer ${token}` };
}

afterEach(() => {
  setMiniAppsRouteDepsForTests(null);
  __clearPendingMiniAppsRpcsForTests();
  vi.restoreAllMocks();
});

describe('mini-apps WS RPC correlator', () => {
  it('correlates responses and ignores spoofed cross-server replies', async () => {
    let capturedRequestId = '';
    const promise = forwardMiniAppsRpc(
      'srv-1',
      (payload) => {
        const frame = JSON.parse(payload) as { requestId: string; type: string; action: string };
        expect(frame.type).toBe(MINI_APPS_WS_MESSAGE_TYPES.RPC_REQUEST);
        expect(frame.action).toBe(MINI_APPS_WS_MESSAGE_TYPES.LIST);
        capturedRequestId = frame.requestId;
        return true;
      },
      { action: MINI_APPS_WS_MESSAGE_TYPES.LIST },
      5_000,
    );

    // Spoofed reply from a different server must be ignored.
    handleMiniAppsWsMessage('srv-evil', {
      type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
      requestId: capturedRequestId,
      result: { ok: true, data: [{ spoofed: true }] },
    });
    expect(__pendingMiniAppsRpcCountForTests()).toBe(1);

    // Genuine reply from srv-1 resolves the pending RPC.
    handleMiniAppsWsMessage('srv-1', {
      type: MINI_APPS_WS_MESSAGE_TYPES.RPC_RESULT,
      requestId: capturedRequestId,
      result: { ok: true, data: [{ manifest: { id: 'ok-app' } }] },
    });
    const outcome = await promise;
    expect(outcome).toEqual({ ok: true, data: [{ manifest: { id: 'ok-app' } }] });
    expect(__pendingMiniAppsRpcCountForTests()).toBe(0);
  });

  it('returns daemon_offline immediately when direct send fails and timeout on no reply', async () => {
    const offline = await forwardMiniAppsRpc(
      'srv-1',
      () => false,
      { action: MINI_APPS_WS_MESSAGE_TYPES.STOP, appId: 'my-app' },
      5_000,
    );
    expect(offline).toMatchObject({ ok: false, error: 'daemon_offline' });

    const timedOut = await forwardMiniAppsRpc(
      'srv-1',
      () => true,
      { action: MINI_APPS_WS_MESSAGE_TYPES.GET, appId: 'my-app' },
      120,
    );
    expect(timedOut).toMatchObject({ ok: false, error: 'timeout' });
  });
});

describe('mini-apps REST routes', () => {
  const servers: ServerRow[] = [
    { id: 'srv-full', user_id: 'owner-1', name: 'Host 1', node_role: 'full', revoked_at: null },
    { id: 'srv-ctrl', user_id: 'owner-1', name: 'Node 1', node_role: 'controlled', revoked_at: null },
  ];

  it('requires serverId and rejects controlled nodes and non-owners (including whole-server participants)', async () => {
    const sharedMap = new Map<string, ReadonlySet<string>>([
      ['shared-user', new Set(['srv-full'])],
    ]);
    const app = buildApp(makeEnv(makeMemDb(servers, sharedMap)));
    const sendMiniAppsRpc = vi.fn(async () => ({ ok: true, data: [] }));
    setMiniAppsRouteDepsForTests({
      getBridge: () => ({ isDaemonConnected: () => true, sendMiniAppsRpc }),
    });

    const missingServer = await app.request(MINI_APPS_API_PATH, {
      headers: await authHeaders('owner-1'),
    });
    expect(missingServer.status).toBe(400);

    const controlled = await app.request(`${MINI_APPS_API_PATH}?serverId=srv-ctrl`, {
      headers: await authHeaders('owner-1'),
    });
    expect(controlled.status).toBe(403);
    expect(await controlled.json()).toMatchObject({ error: 'controlled_node_denied' });

    const stranger = await app.request(`${MINI_APPS_API_PATH}?serverId=srv-full`, {
      headers: await authHeaders('stranger'),
    });
    expect(stranger.status).toBe(403);

    const participant = await app.request(`${MINI_APPS_API_PATH}?serverId=srv-full`, {
      headers: await authHeaders('shared-user'),
    });
    expect(participant.status).toBe(403);
    expect(sendMiniAppsRpc).not.toHaveBeenCalled();
  });

  it('triggers daemonPodRebalancer when daemon is offline or missing and returns 503', async () => {
    const app = buildApp(makeEnv(makeMemDb(servers)));
    const rebalance = vi.fn();
    setMiniAppsRouteDepsForTests({
      getBridge: () => null,
      requestDaemonRebalance: rebalance,
    });

    const res = await app.request(`${MINI_APPS_API_PATH}?serverId=srv-full`, {
      headers: await authHeaders('owner-1'),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: 'daemon_offline' });
    expect(rebalance).toHaveBeenCalledWith('srv-full', expect.anything());
  });

  it('routes all 9 operations and maps version-skew unsupported/timeout statuses cleanly', async () => {
    const app = buildApp(makeEnv(makeMemDb(servers)));
    const sendMiniAppsRpc = vi.fn(async (params) => {
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.LIST) return { ok: true, data: [{ id: 'demo' }] };
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.GET) return { ok: true, data: { id: 'demo' } };
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.LOGS) return { ok: true, data: { appId: 'demo', lines: ['hi'], truncated: false, totalLines: 1 } };
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.SCHEMA) return { ok: false, error: 'unsupported' as const, message: 'old daemon' };
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.START) return { ok: false, error: 'timeout' as const, message: 'timed out' };
      if (params.action === MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL) return { ok: true, data: { appId: 'demo', keepBookmark: params.keepBookmark } };
      return { ok: true, data: { state: 'healthy' } };
    });
    setMiniAppsRouteDepsForTests({
      getBridge: () => ({ isDaemonConnected: () => true, sendMiniAppsRpc } satisfies MiniAppsBridgeLike),
    });
    const headers = await authHeaders('owner-1');

    expect((await app.request(`${MINI_APPS_API_PATH}?serverId=srv-full`, { headers })).status).toBe(200);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo?serverId=srv-full`, { headers })).status).toBe(200);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo/stop?serverId=srv-full`, { method: 'POST', headers })).status).toBe(200);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo/restart?serverId=srv-full`, { method: 'POST', headers })).status).toBe(200);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo/logs?serverId=srv-full&lines=50`, { headers })).status).toBe(200);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo/schema?serverId=srv-full`, { headers })).status).toBe(501);
    expect((await app.request(`${MINI_APPS_API_PATH}/demo/start?serverId=srv-full`, { method: 'POST', headers })).status).toBe(504);

    const del = await app.request(`${MINI_APPS_API_PATH}/demo?serverId=srv-full&keepBookmark=1`, {
      method: 'DELETE',
      headers,
    });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ ok: true, data: { appId: 'demo', keepBookmark: true } });
    expect(sendMiniAppsRpc).toHaveBeenCalledWith({
      action: MINI_APPS_WS_MESSAGE_TYPES.UNINSTALL,
      appId: 'demo',
      keepBookmark: true,
    });

    const badId = await app.request(`${MINI_APPS_API_PATH}/BAD_ID!?serverId=srv-full`, { headers });
    expect(badId.status).toBe(400);
  });

  it('streams binary backup with sanitized Content-Disposition and enforces 10 MB cap', async () => {
    const app = buildApp(makeEnv(makeMemDb(servers)));
    const payloadBytes = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);
    const sendMiniAppsRpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          appId: 'notes-app',
          filename: 'evil"\r\nX-Injected: 1.tar.gz',
          createdAt: 1_700_000_000_000,
          dataBase64: payloadBytes.toString('base64'),
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          appId: 'notes-app',
          createdAt: 1_700_000_000_000,
          dataBase64: Buffer.alloc(MINI_APPS_LIMITS.BACKUP_DOWNLOAD_MAX_BYTES + 1).toString('base64'),
        },
      });
    setMiniAppsRouteDepsForTests({
      getBridge: () => ({ isDaemonConnected: () => true, sendMiniAppsRpc }),
    });
    const headers = await authHeaders('owner-1');

    const okRes = await app.request(`${MINI_APPS_API_PATH}/notes-app/backup?serverId=srv-full`, {
      method: 'POST',
      headers,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('Content-Type')).toBe('application/gzip');
    expect(okRes.headers.get('Content-Disposition')).toBe('attachment; filename="notes-app-backup-1700000000000.tar.gz"');
    expect(okRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(okRes.headers.get('Cache-Control')).toBe('no-store');
    expect(Buffer.from(await okRes.arrayBuffer()).equals(payloadBytes)).toBe(true);

    const tooLargeRes = await app.request(`${MINI_APPS_API_PATH}/notes-app/backup?serverId=srv-full`, {
      method: 'POST',
      headers,
    });
    expect(tooLargeRes.status).toBe(413);
    expect(await tooLargeRes.json()).toMatchObject({ error: 'backup_too_large' });
  });

  it('POST /api/mini-apps/deploy forwards valid owner deploys, blocks controlled nodes, enforces size cap, and triggers rebalance offline', async () => {
    const app = buildApp(makeEnv(makeMemDb(servers)));
    const headers = await authHeaders('owner-1');
    const sendMiniAppsRpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        appId: 'notes-app',
        upgraded: false,
        runtime: { state: 'healthy', port: 18412 },
        bookmarkId: 'bm-123',
        bookmarkSynced: true,
      },
    });
    const requestDaemonRebalance = vi.fn();
    setMiniAppsRouteDepsForTests({
      getBridge: (srvId) => (srvId === 'srv-full' ? { isDaemonConnected: () => true, sendMiniAppsRpc } : null),
      requestDaemonRebalance,
    });

    const okRes = await app.request(`${MINI_APPS_API_PATH}/deploy?serverId=srv-full`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: 'notes-app',
        archiveBase64: Buffer.from('gzip-bytes').toString('base64'),
        preserveData: true,
        autoStart: true,
        pinned: true,
      }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ ok: true, data: { appId: 'notes-app', bookmarkId: 'bm-123' } });
    expect(sendMiniAppsRpc).toHaveBeenCalledWith(expect.objectContaining({
      action: MINI_APPS_WS_MESSAGE_TYPES.DEPLOY,
      appId: 'notes-app',
      preserveData: true,
      autoStart: true,
      pinned: true,
    }));

    // Bare controlled node rejected fail-closed
    const cnRes = await app.request(`${MINI_APPS_API_PATH}/deploy?serverId=srv-ctrl`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archiveBase64: 'AAAA' }),
    });
    expect(cnRes.status).toBe(403);
    expect(await cnRes.json()).toMatchObject({ error: 'controlled_node_denied' });

    // Oversized archive rejected with 413
    const hugeBase64 = 'A'.repeat(Math.ceil(MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES / 3) * 4 + 32);
    const bigRes = await app.request(`${MINI_APPS_API_PATH}/deploy?serverId=srv-full`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archiveBase64: hugeBase64 }),
    });
    expect(bigRes.status).toBe(413);
    expect(await bigRes.json()).toMatchObject({ error: 'deploy_too_large' });

    // Offline daemon returns 503 and schedules pod rebalance
    setMiniAppsRouteDepsForTests({
      getBridge: () => null,
      requestDaemonRebalance,
    });
    const offlineRes = await app.request(`${MINI_APPS_API_PATH}/deploy?serverId=srv-full`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ archiveBase64: 'AAAA' }),
    });
    expect(offlineRes.status).toBe(503);
    expect(await offlineRes.json()).toMatchObject({ error: 'daemon_offline' });
    expect(requestDaemonRebalance).toHaveBeenCalledWith('srv-full', expect.anything());
  });

  it('aborts chunked POST /api/mini-apps/deploy without Content-Length when streaming bytes exceed cap and forwards ephemeral=1 on backup', async () => {
    const sendMiniAppsRpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        appId: 'notes-app',
        filename: 'notes-app.tar.gz',
        createdAt: 1700000000000,
        dataBase64: Buffer.from('gz-bytes').toString('base64'),
      },
    });
    setMiniAppsRouteDepsForTests({
      getBridge: () => ({ isDaemonConnected: () => true, sendMiniAppsRpc }),
      requestDaemonRebalance: vi.fn(),
    });
    const app = buildApp(makeEnv(makeMemDb(servers)));
    const headers = await authHeaders('owner-1');

    const maxBase64Len = Math.ceil(MINI_APPS_LIMITS.DEPLOY_MAX_ARCHIVE_BYTES / 3) * 4 + 16;
    const maxBodyBytes = maxBase64Len + 4096;
    const chunkSize = 512 * 1024;
    let chunksSent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent * chunkSize > maxBodyBytes + chunkSize * 2) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(0x41));
      },
    });
    const reqInit = {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit;
    const streamRes = await app.request(`${MINI_APPS_API_PATH}/deploy?serverId=srv-full`, reqInit);
    expect(streamRes.status).toBe(413);
    expect(await streamRes.json()).toMatchObject({ error: 'deploy_too_large' });
    expect(sendMiniAppsRpc).not.toHaveBeenCalled();

    const ephRes = await app.request(`${MINI_APPS_API_PATH}/notes-app/backup?serverId=srv-full&ephemeral=1`, {
      method: 'POST',
      headers,
    });
    expect(ephRes.status).toBe(200);
    expect(sendMiniAppsRpc).toHaveBeenCalledWith(expect.objectContaining({
      action: MINI_APPS_WS_MESSAGE_TYPES.BACKUP,
      appId: 'notes-app',
      ephemeral: true,
    }));
  });
});
