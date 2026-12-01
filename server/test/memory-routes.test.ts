/**
 * Tests for the cross-server projection source routes:
 *
 *   - GET /api/memory/projection-owner?projectionId=...
 *   - GET /api/memory/sources?serverId=...&projectionId=...
 *
 * Both routes use the project's query-string `?serverId=` pod-sticky
 * convention. The projection-owner route is cloud-only (PG lookup scoped to
 * the authenticated user); the sources route is pod-sticky and forwards to
 * the daemon WS via `WsBridge.sendMemorySourcesRequest`.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Hono } from 'hono';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';
import { WsBridge } from '../src/ws/bridge.js';
import { MEMORY_WS } from '../../shared/memory-ws.js';

// ── Hoisted auth mock ────────────────────────────────────────────────────

const mockResolveServerRole = vi.fn<() => Promise<string>>();
const mockResolveServerMemberAccessOrShareDeny = vi.fn();

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (key: string, value: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'member');
    await next();
  },
  resolveServerRole: (...args: unknown[]) => mockResolveServerRole(...args as []),
}));

vi.mock('../src/routes/share-http-auth.js', () => ({
  resolveServerMemberAccessOrShareDeny: (...args: unknown[]) => mockResolveServerMemberAccessOrShareDeny(...args),
}));

vi.mock('../src/security/crypto.js', () => ({
  sha256Hex: (_s: string) => 'valid-hash',
  randomHex: (n: number) => 'a'.repeat(n * 2),
}));

// ── Mock WebSocket ───────────────────────────────────────────────────────

class MockWs extends EventEmitter {
  sent: string[] = [];
  closed = false;
  readyState = 1;
  send(data: string | Buffer, _opts?: unknown, callback?: (err?: Error) => void) {
    if (this.closed) {
      const err = new Error('socket closed');
      if (callback) { callback(err); return; }
      throw err;
    }
    this.sent.push(typeof data === 'string' ? data : data.toString());
    callback?.();
  }
  close() { this.closed = true; this.readyState = 3; this.emit('close'); }
}

// ── Test scaffolding ─────────────────────────────────────────────────────

function makeDb(overrides: Partial<Database> = {}): Database {
  return {
    queryOne: async () => null,
    query: async () => [],
    execute: async () => ({ changes: 0 }),
    exec: async () => {},
    close: async () => {},
    ...overrides,
  } as unknown as Database;
}

function makeProjectionRow(input: {
  id: string;
  serverId: string;
  projectId?: string;
  summary?: string | null;
  contentJson?: Record<string, unknown>;
  sourceEventIds?: string[];
}): Record<string, unknown> {
  return {
    id: input.id,
    server_id: input.serverId,
    project_id: input.projectId ?? 'repo-1',
    source_event_ids_json: input.sourceEventIds ?? [`evt-${input.id}`],
    summary: input.summary === undefined ? `authorized projection ${input.id}` : input.summary,
    content_json: input.contentJson ?? {},
    origin: 'chat_compacted',
    created_at: 123,
  };
}

function makeDbWithProjection(row: Record<string, unknown>): Database {
  return makeDb({
    queryOne: async <T>(sql: string, params: unknown[] = []) => {
      if (sql.toLowerCase().includes('from shared_context_projections')) {
        const serverOk = !sql.includes('server_id = $') || params.includes(row.server_id);
        const projectOk = !sql.includes('project_id = $') || params.includes(row.project_id);
        return params[0] === row.id && serverOk && projectOk
          ? row as T
          : null as T;
      }
      return null as T;
    },
  });
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'test',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    DATABASE_URL: '',
  } as Env;
}

async function buildTestApp(db: Database) {
  const { memoryRoutes } = await import('../src/routes/memory.js');
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    if (!c.env) (c as unknown as { env: Env }).env = {} as Env;
    Object.assign(c.env, makeEnv(db));
    await next();
  });
  app.route('/api', memoryRoutes);
  return app;
}

async function flushAsync() {
  for (let i = 0; i < 5; i++) await new Promise((r) => process.nextTick(r));
}

async function authDaemon(bridge: WsBridge, daemon: MockWs, db: Database) {
  // Daemon auth flow expects: row from `SELECT token_hash FROM servers WHERE id`.
  const dbWithAuth = {
    ...db,
    queryOne: async () => ({ token_hash: 'valid-hash', owner_status: 'active' }),
  } as unknown as Database;
  bridge.handleDaemonConnection(daemon as never, dbWithAuth, {} as never);
  daemon.emit('message', Buffer.from(JSON.stringify({ type: 'auth', serverId: 'irrelevant', token: 'tok' })));
  await flushAsync();
}

// ── projection-owner ─────────────────────────────────────────────────────

describe('GET /api/memory/projection-owner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveServerRole.mockResolvedValue('owner');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
  });
  afterEach(() => WsBridge.getAll().clear());

  it('400s when projectionId is missing', async () => {
    const app = await buildTestApp(makeDb());
    const res = await app.request('/api/memory/projection-owner');
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('projection_id_required');
  });

  it('404s when projectId is missing', async () => {
    const db = makeDb({
      queryOne: async <T>() => ({ server_id: 'srv-owner' }) as T,
    });
    const app = await buildTestApp(db);
    const res = await app.request('/api/memory/projection-owner?projectionId=proj-1');
    expect(res.status).toBe(404);
  });

  it('returns originServerId for a projection owned by the caller project', async () => {
    const db = makeDb({
      queryOne: async <T>(_sql: string, params: unknown[] = []) => (
        params.includes('repo-1') ? { server_id: 'srv-owner' } as T : null as T
      ),
    });
    const app = await buildTestApp(db);
    const res = await app.request('/api/memory/projection-owner?projectionId=proj-1&projectId=repo-1');
    expect(res.status).toBe(200);
    const body = await res.json() as { originServerId: string };
    expect(body.originServerId).toBe('srv-owner');
  });

  it('404s when the projection is unknown or not visible to the caller', async () => {
    const db = makeDb({
      queryOne: async () => null, // simulated cross-user / missing row
    });
    const app = await buildTestApp(db);
    const res = await app.request('/api/memory/projection-owner?projectionId=proj-1&projectId=repo-1');
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('not_found');
  });
});

// ── memory/sources (pod-sticky proxy) ─────────────────────────────────────

describe('GET /api/memory/sources', () => {
  let serverId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveServerRole.mockResolvedValue('owner');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: true, role: 'owner' });
    serverId = `test-mem-${Math.random().toString(36).slice(2)}`;
  });
  afterEach(() => WsBridge.getAll().clear());

  it('400s when serverId is missing', async () => {
    const app = await buildTestApp(makeDb());
    const res = await app.request('/api/memory/sources?projectionId=proj-1');
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('server_id_required');
  });

  it('400s when projectionId is missing', async () => {
    const app = await buildTestApp(makeDb());
    const res = await app.request(`/api/memory/sources?serverId=${serverId}`);
    expect(res.status).toBe(400);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('projection_id_required');
  });

  it('403s when the caller does not own the serverId', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'not_authorized_for_server' });
    const app = await buildTestApp(makeDb());
    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-1&projectId=repo-1`);
    expect(res.status).toBe(403);
  });

  it('403s with share-direct-surface-denied for share-only callers without shared-projection authorization before daemon dispatch', async () => {
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({
      ok: false,
      reason: 'share-direct-surface-denied',
    });
    const queryOne = vi.fn().mockResolvedValue(null);
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    daemon.sent.length = 0;
    const app = await buildTestApp(makeDb({ queryOne }));

    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-1&projectId=repo-1`);

    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'forbidden', reason: 'share-direct-surface-denied' });
    expect(daemon.sent.some((message) => message.includes(MEMORY_WS.GET_SOURCES_REQUEST))).toBe(false);
  });

  it('rejects scope=user_private rows when caller lacks server access (never bypasses device gate)', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'not_authorized_for_server' });
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    daemon.sent.length = 0;
    const db = makeDb({
      queryOne: async <T>(sql: string) => {
        if (sql.toLowerCase().includes('from shared_context_projections')) {
          return {
            id: 'proj-user-priv',
            server_id: serverId,
            scope: 'user_private',
            user_id: 'user-1',
            project_id: 'repo-1',
            status: 'active',
            source_event_ids_json: ['evt-up-1'],
            summary: 'Private summary',
            content_json: {},
            origin: 'chat_compacted',
            created_at: 123,
          } as T;
        }
        return null as T;
      },
    });
    const app = await buildTestApp(db);

    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-user-priv&projectId=repo-1`);
    expect(res.status).toBe(403);
    expect(daemon.sent.some((m) => m.includes(MEMORY_WS.GET_SOURCES_REQUEST))).toBe(false);
  });

  it('routes authorized non-personal shared projections across servers without device ownership (online, share-only, offline fallback, and mid-flight revocation)', async () => {
    mockResolveServerRole.mockResolvedValue('none');
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'not_authorized_for_server' });

    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    expect(bridge.isDaemonConnected()).toBe(true);

    let activePhase: 'authorized' | 'revoked' | 'downgraded_personal' = 'authorized';
    const db = makeDb({
      queryOne: async <T>(sql: string, params: unknown[] = []) => {
        if (sql.toLowerCase().includes('from shared_context_projections')) {
          if (activePhase === 'revoked') return null as T;
          if (params[0] !== 'proj-shared-xdev' || params[1] !== 'repo-1' || params[2] !== serverId) return null as T;
          return {
            id: 'proj-shared-xdev',
            server_id: serverId,
            scope: activePhase === 'downgraded_personal' ? 'personal' : 'project_shared',
            enterprise_id: 'team-xdev',
            workspace_id: 'ws-xdev',
            user_id: 'other-colleague',
            project_id: 'repo-1',
            status: 'active',
            source_event_ids_json: ['evt-sx-1'],
            summary: 'Shared architectural decision',
            content_json: {},
            origin: 'chat_compacted',
            created_at: 456,
          } as T;
        }
        if (sql.toLowerCase().includes('from team_members')) {
          return { role: 'member' } as T;
        }
        return null as T;
      },
    });
    const app = await buildTestApp(db);

    // 1. Authorized non-personal shared projection routes to colleague originServerId and returns sources
    const waitReq = () => new Promise<{ requestId: string; expectedScope?: string; expectedUserId?: string; expectedEnterpriseId?: string }>((resolve) => {
      const idx = daemon.sent.length;
      const tick = () => {
        const sent = daemon.sent.slice(idx).find((s) => s.includes(MEMORY_WS.GET_SOURCES_REQUEST));
        if (sent) resolve(JSON.parse(sent));
        else setImmediate(tick);
      };
      tick();
    });

    let reqPromise = waitReq();
    let resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-shared-xdev&projectId=repo-1`);
    let sentFrame = await reqPromise;
    expect(sentFrame.expectedScope).toBe('project_shared');
    expect(sentFrame.expectedUserId).toBe('other-colleague');
    expect(sentFrame.expectedEnterpriseId).toBe('team-xdev');

    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId: sentFrame.requestId,
      status: 'ok',
      projectionId: 'proj-shared-xdev',
      sourceEventCount: 1,
      sources: [{ eventId: 'evt-sx-1', status: 'archived', content: 'cross-daemon shared raw source', eventType: 'chat.assistant', createdAt: 456 }],
      partial: false,
      originServerId: serverId,
    })));
    await flushAsync();
    const okRes = await resPromise;
    expect(okRes.status).toBe(200);
    await expect(okRes.json()).resolves.toMatchObject({
      status: 'ok',
      originServerId: serverId,
      projectionId: 'proj-shared-xdev',
      sources: [expect.objectContaining({ content: 'cross-daemon shared raw source' })],
    });

    // 2. Also permitted when caller happens to hold a collaborative tab share on origin server
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'share-direct-surface-denied' });
    reqPromise = waitReq();
    resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-shared-xdev&projectId=repo-1`);
    sentFrame = await reqPromise;
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId: sentFrame.requestId,
      status: 'ok',
      projectionId: 'proj-shared-xdev',
      sourceEventCount: 1,
      sources: [{ eventId: 'evt-sx-1', status: 'archived', content: 'tab-share plus shared-team allowed', eventType: 'chat.assistant', createdAt: 456 }],
      partial: false,
      originServerId: serverId,
    })));
    await flushAsync();
    expect((await resPromise).status).toBe(200);

    // 3. Mid-flight downgrade to personal scope without device access fails closed with 404 (leaks zero sources)
    mockResolveServerMemberAccessOrShareDeny.mockResolvedValue({ ok: false, reason: 'not_authorized_for_server' });
    reqPromise = waitReq();
    resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-shared-xdev&projectId=repo-1`);
    sentFrame = await reqPromise;
    activePhase = 'downgraded_personal';
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId: sentFrame.requestId,
      status: 'ok',
      projectionId: 'proj-shared-xdev',
      sourceEventCount: 1,
      sources: [{ eventId: 'evt-sx-1', status: 'archived', content: 'MUST_NOT_LEAK', eventType: 'chat.assistant', createdAt: 456 }],
      partial: false,
      originServerId: serverId,
    })));
    await flushAsync();
    const downgradedRes = await resPromise;
    expect(downgradedRes.status).toBe(404);
    expect(await downgradedRes.json()).toEqual({ error: 'not_found' });

    // 4. Mid-flight revocation fails closed with 404 (leaks zero sources)
    activePhase = 'authorized';
    reqPromise = waitReq();
    resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-shared-xdev&projectId=repo-1`);
    sentFrame = await reqPromise;
    activePhase = 'revoked';
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId: sentFrame.requestId,
      status: 'ok',
      projectionId: 'proj-shared-xdev',
      sourceEventCount: 1,
      sources: [{ eventId: 'evt-sx-1', status: 'archived', content: 'MUST_NOT_LEAK_REVOKED', eventType: 'chat.assistant', createdAt: 456 }],
      partial: false,
      originServerId: serverId,
    })));
    await flushAsync();
    const revokedRes = await resPromise;
    expect(revokedRes.status).toBe(404);
    expect(await revokedRes.json()).toEqual({ error: 'not_found' });
  });

  it('409s when no daemon is connected for the target serverId', async () => {
    // No WsBridge.handleDaemonConnection — daemon is offline.
    WsBridge.get(serverId); // create the bridge but no socket attached
    const app = await buildTestApp(makeDbWithProjection(makeProjectionRow({
      id: 'proj-1',
      serverId,
      summary: null,
      contentJson: {},
      sourceEventIds: [],
    })));
    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-1&projectId=repo-1`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('daemon_offline');
  });

  it('404s and does not contact daemon when the projection is not cloud-authorized for the caller', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    const app = await buildTestApp(makeDb());

    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=foreign-proj&projectId=repo-1`);
    expect(res.status).toBe(404);
    const body = await res.json() as { error: string };
    expect(body.error).toBe('not_found');
    const sourceRequests = daemon.sent.filter((message) => message.includes(MEMORY_WS.GET_SOURCES_REQUEST));
    expect(sourceRequests).toHaveLength(0);
  });

  it('does not allow team membership to authorize personal projection rows', async () => {
    const db = makeDb({
      queryOne: async <T>(sql: string) => {
        if (sql.toLowerCase().includes('from shared_context_projections')) {
          return {
            id: 'foreign-personal-proj',
            server_id: serverId,
            scope: 'personal',
            enterprise_id: 'ent-1',
            user_id: 'other-user',
            project_id: 'repo-1',
            status: 'active',
            source_event_ids_json: ['evt-foreign'],
            summary: 'Private note',
            content_json: {},
            origin: 'chat_compacted',
            created_at: 123,
          } as T;
        }
        if (sql.toLowerCase().includes('from team_members')) {
          return { role: 'owner' } as T;
        }
        return null as T;
      },
    });
    const app = await buildTestApp(db);

    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=foreign-personal-proj&projectId=repo-1`);
    expect(res.status).toBe(404);
  });

  it('proxies the request to the daemon and returns the response', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    expect(bridge.isDaemonConnected()).toBe(true);

    const app = await buildTestApp(makeDbWithProjection(makeProjectionRow({ id: 'proj-42', serverId })));

    // Snoop the daemon-side message so we can synthesize a reply with the
    // matching requestId. The route assigns a random requestId; we read it
    // off the wire.
    const requestArrived = new Promise<{ requestId: string; projectionId: string; expectedProjectId?: string }>((resolve) => {
      const tick = () => {
        const sent = daemon.sent.find((s) => s.includes(MEMORY_WS.GET_SOURCES_REQUEST));
        if (sent) {
          const parsed = JSON.parse(sent) as { requestId: string; projectionId: string; expectedProjectId?: string };
          resolve(parsed);
        } else {
          setImmediate(tick);
        }
      };
      tick();
    });

    const responsePromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-42&projectId=repo-1`);
    const { requestId, projectionId, expectedProjectId } = await requestArrived;
    expect(projectionId).toBe('proj-42');
    expect(expectedProjectId).toBe('repo-1');

    // Simulate the daemon's reply.
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'ok',
      projectionId: 'proj-42',
      sourceEventCount: 2,
      sources: [
        { eventId: 'e1', status: 'archived', content: 'event one', eventType: 'chat.assistant', createdAt: 1 },
        { eventId: 'e2', status: 'archived', content: 'event two', eventType: 'chat.assistant', createdAt: 2 },
      ],
      partial: false,
      originServerId: serverId,
    })));
    await flushAsync();

    const res = await responsePromise;
    expect(res.status).toBe(200);
    const body = await res.json() as { status: string; sourceEventCount: number; originServerId: string };
    expect(body.status).toBe('ok');
    expect(body.sourceEventCount).toBe(2);
    expect(body.originServerId).toBe(serverId);
  });

  it('stamps originServerId on the response even when daemon omits it', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    const app = await buildTestApp(makeDbWithProjection(makeProjectionRow({ id: 'proj-1', serverId })));

    const requestArrived = new Promise<{ requestId: string }>((resolve) => {
      const tick = () => {
        const sent = daemon.sent.find((s) => s.includes(MEMORY_WS.GET_SOURCES_REQUEST));
        if (sent) resolve(JSON.parse(sent) as { requestId: string });
        else setImmediate(tick);
      };
      tick();
    });
    const resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-1&projectId=repo-1`);
    const { requestId } = await requestArrived;
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'ok',
      projectionId: 'proj-1',
      sourceEventCount: 0,
      sources: [],
      // Intentionally omit originServerId — the route must fill it from
      // the path so callers always see a non-empty value.
    })));
    await flushAsync();
    const res = await resPromise;
    const body = await res.json() as { originServerId: string };
    expect(body.originServerId).toBe(serverId);
  });

  it('falls back to the cloud projection summary when daemon returns no source content', async () => {
    const bridge = WsBridge.get(serverId);
    const daemon = new MockWs();
    await authDaemon(bridge, daemon, makeDb());
    const db = makeDb({
      queryOne: async <T>(sql: string, params: unknown[] = []) => {
        if (sql.toLowerCase().includes('from shared_context_projections')) {
          if (params[0] !== 'proj-cloud-fallback' || params[2] !== serverId) return null as T;
          return {
            id: 'proj-cloud-fallback',
            server_id: serverId,
            source_event_ids_json: ['evt-missing-cloud'],
            summary: 'mock cloud memory says alpha.test.im.codes is canary',
            content_json: { ownerUserId: 'user-1' },
            origin: 'chat_compacted',
            created_at: 123,
          } as T;
        }
        return null;
      },
    });
    const app = await buildTestApp(db);

    const requestArrived = new Promise<{ requestId: string }>((resolve) => {
      const tick = () => {
        const sent = daemon.sent.find((s) => s.includes(MEMORY_WS.GET_SOURCES_REQUEST));
        if (sent) resolve(JSON.parse(sent) as { requestId: string });
        else setImmediate(tick);
      };
      tick();
    });
    const resPromise = app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-cloud-fallback&projectId=repo-1`);
    const { requestId } = await requestArrived;
    daemon.emit('message', Buffer.from(JSON.stringify({
      type: MEMORY_WS.GET_SOURCES_RESPONSE,
      requestId,
      status: 'ok',
      projectionId: 'proj-cloud-fallback',
      sourceEventCount: 0,
      sources: [],
      originServerId: serverId,
    })));
    await flushAsync();

    const res = await resPromise;
    expect(res.status).toBe(200);
    const body = await res.json() as {
      sourceEventCount: number;
      partial: boolean;
      projectionSource: { eventId: string; status: string; content: string };
      sources: Array<{ eventId: string; status: string; content: string }>;
    };
    expect(body.sourceEventCount).toBe(1);
    expect(body.partial).toBe(false);
    expect(body.projectionSource).toMatchObject({
      eventId: 'evt-missing-cloud',
      status: 'projection',
      content: 'mock cloud memory says alpha.test.im.codes is canary',
    });
    expect(body.sources).toEqual([
      expect.objectContaining({
        eventId: 'evt-missing-cloud',
        status: 'projection',
        content: 'mock cloud memory says alpha.test.im.codes is canary',
      }),
    ]);
    expect(JSON.stringify(body.sources)).not.toContain('ownerUserId');
  });

  it('can return cloud projection summary even when the daemon is offline', async () => {
    WsBridge.get(serverId);
    const db = makeDb({
      queryOne: async <T>(sql: string, params: unknown[] = []) => {
        if (sql.toLowerCase().includes('from shared_context_projections')) {
          if (params[0] !== 'proj-offline-fallback' || params[2] !== serverId) return null as T;
          return {
            id: 'proj-offline-fallback',
            server_id: serverId,
            source_event_ids_json: [],
            summary: 'mock offline memory remains expandable from cloud DB',
            content_json: {},
            origin: 'chat_compacted',
            created_at: 456,
          } as T;
        }
        return null;
      },
    });
    const app = await buildTestApp(db);

    const res = await app.request(`/api/memory/sources?serverId=${serverId}&projectionId=proj-offline-fallback&projectId=repo-1`);
    expect(res.status).toBe(200);
    const body = await res.json() as { sources: Array<{ eventId: string; content: string }>; originServerId: string };
    expect(body.originServerId).toBe(serverId);
    expect(body.sources[0]).toMatchObject({
      eventId: 'projection:proj-offline-fallback',
      content: 'mock offline memory remains expandable from cloud DB',
    });
  });
});
