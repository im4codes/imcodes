import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  deleteSessionIdentityProfile,
  upsertSessionIdentityProfile,
} from '../src/db/session-identity-queries.js';
import {
  listServerSessionIdentityHistory,
  restoreServerSessionIdentityFromHistory,
} from '../src/db/session-identity-history-queries.js';
import {
  deleteServerIdentityReportAtomic,
  mutateServerIdentityReportAtomic,
} from '../src/services/session-identity-report.js';
import {
  handleSessionIdentityHistoryGet,
  handleSessionIdentityRestore,
} from '../src/routes/session-identity-http.js';
import { WsBridge } from '../src/ws/bridge.js';
import { SESSION_IDENTITY_GUARD_ERROR } from '../../shared/session-identity-guard.js';

interface StoredProfile {
  user_id: string;
  scope: 'user' | 'project' | 'session' | 'pair';
  scope_key: string;
  content: string | null;
  content_hash: string;
  revision: number;
  updated_at: number;
  source: 'web' | 'mcp';
  source_file: string | null;
  deleted_at: number | null;
}

interface StoredHistory {
  id: number;
  user_id: string;
  scope: 'user' | 'project';
  scope_key: string;
  content: string;
  content_hash: string;
  revision: number;
  source: 'web' | 'mcp';
  action: string;
  change_summary: string | null;
  is_deleted: boolean;
  created_at: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeFakePgDb() {
  const profiles = new Map<string, StoredProfile>();
  const history: StoredHistory[] = [];
  const metadata = new Map<string, Record<string, unknown>>();
  const notifications: Array<{ channel: string; payload: string }> = [];
  let nextHistoryId = 1;
  let lockQueue = Promise.resolve();

  const pKey = (u: string, s: string, k: string) => `${u}\0${s}\0${k}`;

  async function runQuery<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q === 'SELECT pg_advisory_xact_lock(hashtext($1))' || q === 'SELECT pg_notify($1, $2)') {
      if (q.includes('pg_notify')) {
        notifications.push({ channel: String(params[0]), payload: String(params[1]) });
      }
      return [];
    }
    if (q.startsWith('SELECT scope, scope_key, content, content_hash, revision, updated_at, source, source_file, deleted_at FROM session_identity_profiles')) {
      const row = profiles.get(pKey(String(params[0]), String(params[1]), String(params[2])));
      if (!row) return [];
      if (q.includes('AND deleted_at IS NULL') && row.deleted_at !== null) return [];
      return [row as unknown as T];
    }
    if (q.startsWith('INSERT INTO session_identity_profiles')) {
      const [user_id, scope, scope_key, content, content_hash, source, updated_at, source_file] = params;
      const key = pKey(String(user_id), String(scope), String(scope_key));
      const existing = profiles.get(key);
      const next: StoredProfile = {
        user_id: String(user_id),
        scope: scope as StoredProfile['scope'],
        scope_key: String(scope_key),
        content: content === null ? null : String(content),
        content_hash: String(content_hash),
        revision: existing ? existing.revision + 1 : 1,
        updated_at: Number(updated_at),
        source: (source === 'web' ? 'web' : 'mcp'),
        source_file: source_file === null || source_file === undefined ? null : String(source_file),
        deleted_at: q.includes('VALUES ($1, $2, $3, NULL') ? Number(updated_at) : null,
      };
      profiles.set(key, next);
      return [next as unknown as T];
    }
    if (q.startsWith('UPDATE session_identity_profiles SET content = NULL')) {
      const [user_id, scope, scope_key, deleted_at, source] = params;
      const key = pKey(String(user_id), String(scope), String(scope_key));
      const existing = profiles.get(key);
      if (!existing || existing.deleted_at !== null) return [];
      const next: StoredProfile = {
        ...existing,
        content: null,
        content_hash: '',
        deleted_at: Number(deleted_at),
        revision: existing.revision + 1,
        updated_at: Number(deleted_at),
        source: source === 'web' ? 'web' : 'mcp',
        source_file: null,
      };
      profiles.set(key, next);
      return [next as unknown as T];
    }
    if (q.startsWith('DELETE FROM session_identity_history WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND content_hash = $4 AND is_deleted = $5')) {
      const [u, s, k, h, d] = params;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && entry.content_hash === h && entry.is_deleted === Boolean(d)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (q.startsWith('INSERT INTO session_identity_history')) {
      const [user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at] = params;
      const entry: StoredHistory = {
        id: nextHistoryId++,
        user_id: String(user_id),
        scope: scope as 'user' | 'project',
        scope_key: String(scope_key),
        content: String(content),
        content_hash: String(content_hash),
        revision: Number(revision),
        source: source === 'web' ? 'web' : 'mcp',
        action: String(action),
        change_summary: change_summary === null ? null : String(change_summary),
        is_deleted: Boolean(is_deleted),
        created_at: Number(created_at),
      };
      history.push(entry);
      return [{ id: entry.id } as unknown as T];
    }
    if (q.startsWith('DELETE FROM session_identity_history WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND id <> $4')) {
      const [u, s, k, pinnedId, limit] = params;
      const scoped = history.filter((e) => e.user_id === u && e.scope === s && e.scope_key === k).sort((a, b) => b.id - a.id);
      const keep = new Set<number>([Number(pinnedId), ...scoped.slice(0, Number(limit)).map((e) => e.id)]);
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && !keep.has(entry.id)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (q.startsWith('DELETE FROM session_identity_history WHERE user_id = $1 AND scope = $2 AND scope_key = $3 AND id NOT IN')) {
      const [u, s, k, limit] = params;
      const scoped = history.filter((e) => e.user_id === u && e.scope === s && e.scope_key === k).sort((a, b) => b.id - a.id);
      const keep = new Set(scoped.slice(0, Number(limit)).map((e) => e.id));
      for (let i = history.length - 1; i >= 0; i -= 1) {
        const entry = history[i]!;
        if (entry.user_id === u && entry.scope === s && entry.scope_key === k && !keep.has(entry.id)) {
          history.splice(i, 1);
        }
      }
      return [];
    }
    if (q.startsWith('SELECT id, user_id, scope, scope_key, content, content_hash, revision, source, action, change_summary, is_deleted, created_at FROM session_identity_history')) {
      if (q.includes('WHERE id = $1')) {
        const hit = history.find((e) => e.id === Number(params[0]) && e.user_id === params[1] && e.scope === params[2] && e.scope_key === params[3]);
        return hit ? [hit as unknown as T] : [];
      }
      const list = history
        .filter((e) => e.user_id === params[0] && e.scope === params[1] && e.scope_key === params[2])
        .sort((a, b) => b.id - a.id)
        .slice(0, Number(params[3] ?? 15));
      return list as unknown as T[];
    }
    if (q.startsWith('INSERT INTO session_identity_metadata')) {
      metadata.set(pKey(String(params[0]), String(params[1]), String(params[2])), { content_hash: params[3] });
      return [];
    }
    if (q.startsWith('DELETE FROM session_identity_metadata')) {
      metadata.delete(pKey(String(params[0]), String(params[1]), String(params[2])));
      return [];
    }
    return [];
  }

  const db = {
    query: async <T>(sql: string, params?: unknown[]) => runQuery<T>(sql, params),
    queryOne: async <T>(sql: string, params?: unknown[]) => (await runQuery<T>(sql, params))[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      await runQuery(sql, params);
      return { changes: 1 };
    },
    transaction: async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => {
      let release!: () => void;
      const prev = lockQueue;
      lockQueue = new Promise<void>((resolve) => { release = resolve; });
      await prev;
      try {
        return await fn(db);
      } finally {
        release();
      }
    },
  } as unknown as Database;

  return { db, profiles, history, metadata, notifications };
}

describe('server session identity CAS, soft-delete tombstones, and 15-version history restore', () => {
  it('supports positive expectedRevision updates (fixing legacy 0-row bug) and monotonic tombstones on user delete', async () => {
    const { db, profiles } = makeFakePgDb();

    const v1 = await upsertSessionIdentityProfile(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      content: 'User v1',
      contentHash: sha256('User v1'),
      source: 'web',
    });
    expect(v1).not.toBe('revision_conflict');
    if (v1 === 'revision_conflict') return;
    expect(v1.revision).toBe(1);

    const badRev = await upsertSessionIdentityProfile(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      content: 'Should conflict',
      contentHash: sha256('Should conflict'),
      expectedRevision: 99,
      source: 'web',
    });
    expect(badRev).toBe('revision_conflict');

    // Positive expectedRevision === 1 MUST succeed (previously always returned revision_conflict).
    const v2 = await upsertSessionIdentityProfile(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      content: 'User v2',
      contentHash: sha256('User v2'),
      expectedRevision: 1,
      source: 'web',
    });
    expect(v2).not.toBe('revision_conflict');
    if (v2 === 'revision_conflict') return;
    expect(v2.revision).toBe(2);

    // Delete creates a tombstone (revision increments to 3, row retained).
    await expect(deleteSessionIdentityProfile(db, 'u1', 'user', '', 2, 'web')).resolves.toBe('deleted');
    expect(profiles.get('u1\0user\0')?.deleted_at).not.toBeNull();
    expect(profiles.get('u1\0user\0')?.revision).toBe(3);

    // Recreate continues monotonically at revision 4.
    const v4 = await upsertSessionIdentityProfile(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      content: 'User v4 recreated',
      contentHash: sha256('User v4 recreated'),
      source: 'web',
    });
    expect(v4).not.toBe('revision_conflict');
    if (v4 === 'revision_conflict') return;
    expect(v4.revision).toBe(4);
  });

  it('blocks destructive MCP writes/deletes even without baseContentHash and pins oldest entry on restore', async () => {
    const { db } = makeFakePgDb();

    // Seed 16 versions so history caps at 15 unique previous entries.
    for (let i = 1; i <= 16; i += 1) {
      await mutateServerIdentityReportAtomic(db, {
        userId: 'u1',
        scope: 'user',
        scopeKey: '',
        source: 'web',
        content: `Rule version ${i} detailed text`,
      });
    }

    const hist = await listServerSessionIdentityHistory(db, 'u1', 'user', '', false);
    expect(hist).toHaveLength(15);
    const oldest = hist[hist.length - 1]!;

    // Legacy MCP report omitting baseContentHash is still blocked by anti-replacement guard.
    const blocked = await mutateServerIdentityReportAtomic(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      content: 'Completely unrelated short replacement',
    });
    expect(blocked.ack.ok).toBe(false);
    expect(blocked.ack.status).toBe('blocked');
    expect(blocked.ack.code).toBe(SESSION_IDENTITY_GUARD_ERROR.DESTRUCTIVE_REPLACEMENT_BLOCKED);

    // MCP delete without hash/review is blocked; filler review is blocked; substantive hash+review succeeds.
    const delBlocked = await deleteServerIdentityReportAtomic(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
    });
    expect(delBlocked.ack.ok).toBe(false);
    expect(delBlocked.ack.code).toBe(SESSION_IDENTITY_GUARD_ERROR.BASE_HASH_REQUIRED);

    const delFiller = await deleteServerIdentityReportAtomic(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      baseContentHash: sha256('Rule version 16 detailed text'),
      clearReason: 'clear',
      previousContentReview: 'old',
    });
    expect(delFiller.ack.ok).toBe(false);
    expect(delFiller.ack.code).toBe(SESSION_IDENTITY_GUARD_ERROR.CLEAR_CONFIRMATION_REQUIRED);

    // Restore oldest 15th entry cleanly without losing target row during prune.
    const restored = await restoreServerSessionIdentityFromHistory(db, {
      userId: 'u1',
      scope: 'user',
      scopeKey: '',
      historyId: oldest.id,
    });
    expect(restored.status).toBe('restored');
    if (restored.status === 'restored') {
      expect(restored.profile?.content).toBe('Rule version 1 detailed text');
    }
  });

  it('serves owner-scoped GET /history and POST /restore routes while rejecting non-canonical project keys', async () => {
    const { db } = makeFakePgDb();
    const app = new Hono<{ Bindings: { DB: Database }; Variables: { userId: string } }>();
    app.use('*', async (c, next) => {
      c.env = { DB: db };
      c.set('userId', 'owner-1');
      await next();
    });
    app.get('/api/session-identities/history', (c) => handleSessionIdentityHistoryGet(c, 'owner-1'));
    app.post('/api/session-identities/restore', (c) => handleSessionIdentityRestore(c, 'owner-1'));

    await mutateServerIdentityReportAtomic(db, {
      userId: 'owner-1',
      scope: 'user',
      scopeKey: '',
      source: 'web',
      content: 'Owner rule alpha',
    });
    await mutateServerIdentityReportAtomic(db, {
      userId: 'owner-1',
      scope: 'user',
      scopeKey: '',
      source: 'web',
      content: 'Owner rule beta',
    });

    // Rejects non-canonical project history key.
    const badRes = await app.request('/api/session-identities/history?scope=project&scopeKey=tmp');
    expect(badRes.status).toBe(400);

    // Lists owner user history.
    const listRes = await app.request('/api/session-identities/history?scope=user');
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { entries: Array<{ id: number; preview: string }> };
    expect(listBody.entries).toHaveLength(1);
    expect(listBody.entries[0]?.preview).toContain('Owner rule alpha');

    // Restores owner rule alpha.
    const restoreRes = await app.request('/api/session-identities/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'user', historyId: listBody.entries[0]!.id }),
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = await restoreRes.json() as { restored: boolean; profile: { content: string } };
    expect(restoreBody.restored).toBe(true);
    expect(restoreBody.profile.content).toBe('Owner rule alpha');

    // Rejects pair scope for history and restore (pair remains exempt).
    const pairHistRes = await app.request('/api/session-identities/history?scope=pair&scopeKey=tsk_1');
    expect(pairHistRes.status).toBe(400);
    const pairRestoreRes = await app.request('/api/session-identities/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'pair', scopeKey: 'tsk_1', historyId: 1 }),
    });
    expect(pairRestoreRes.status).toBe(400);
  });

  it('proxies session scope history and restore to owning daemon via LOCAL_REQUEST', async () => {
    const { db } = makeFakePgDb();
    const calls: Array<Record<string, unknown>> = [];
    const { WsBridge } = await import('../src/ws/bridge.js');
    const origGet = WsBridge.get;
    const origBroadcast = WsBridge.broadcastSessionIdentityChanged;
    WsBridge.broadcastSessionIdentityChanged = () => {};
    WsBridge.get = ((serverId: string) => ({
      isDaemonConnected: () => serverId === 'srv-1',
      sendSessionIdentityLocalRequest: async (_reqId: string, payload: Record<string, unknown>) => {
        calls.push(payload);
        if (payload.op === 'history') {
          return {
            status: 'ok',
            entries: [{ id: 7, scope: 'session', scopeKey: payload.scopeKey, preview: 'old session', revision: 1 }],
          };
        }
        return {
          status: 'ok',
          restored: true,
          deleted: false,
          content: 'old session',
          contentHash: sha256('old session'),
          revision: 3,
          updatedAt: 1234,
          previousHistoryId: 8,
        };
      },
    })) as unknown as typeof WsBridge.get;
    // Seed server ownership check row
    const origQueryOne = db.queryOne;
    (db as unknown as { queryOne: typeof db.queryOne }).queryOne = async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM servers')) {
        return {
          id: 'srv-1',
          user_id: 'owner-1',
          owner_user_id: 'owner-1',
          owner_status: 'active',
          actor_status: 'active',
          visibility: 'private',
        } as never;
      }
      return origQueryOne.call(db, sql, params);
    };

    try {
      const app = new Hono<{ Bindings: { DB: Database }; Variables: { userId: string } }>();
      app.use('*', async (c, next) => {
        c.env = { DB: db };
        c.set('userId', 'owner-1');
        await next();
      });
      app.get('/api/session-identities/history', (c) => handleSessionIdentityHistoryGet(c, 'owner-1', c.req.query('serverId')));
      app.post('/api/session-identities/restore', (c) => handleSessionIdentityRestore(c, 'owner-1', c.req.query('serverId')));

      const histRes = await app.request('/api/session-identities/history?scope=session&serverId=srv-1&scopeKey=srv-1:deck_proj_brain');
      expect(histRes.status).toBe(200);
      expect(await histRes.json()).toMatchObject({
        scope: 'session',
        scopeKey: 'srv-1:deck_proj_brain',
        entries: [{ id: 7, preview: 'old session' }],
      });
      expect(calls[0]).toMatchObject({ op: 'history', scope: 'session', scopeKey: 'srv-1:deck_proj_brain' });

      const restoreRes = await app.request('/api/session-identities/restore?serverId=srv-1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', historyId: 7 }),
      });
      expect(restoreRes.status).toBe(200);
      expect(await restoreRes.json()).toMatchObject({
        restored: true,
        profile: { scope: 'session', scopeKey: 'srv-1:deck_proj_brain', content: 'old session', revision: 3 },
      });
      expect(calls[1]).toMatchObject({ op: 'restore', scope: 'session', scopeKey: 'srv-1:deck_proj_brain', historyId: 7 });
    } finally {
      WsBridge.get = origGet;
      WsBridge.broadcastSessionIdentityChanged = origBroadcast;
    }
  });

  it('denies history/restore to whole-server and session participants while allowing the server owner', async () => {
    const { db } = makeFakePgDb();
    const origGet = WsBridge.get;
    const origQueryOne = db.queryOne;
    let roleMode: 'whole_server_participant' | 'session_participant' | 'owner' = 'whole_server_participant';
    WsBridge.get = (() => ({
      isDaemonConnected: () => true,
      sendSessionIdentityLocalRequest: async () => ({ status: 'ok', entries: [], restored: true, deleted: false, content: 'ok', contentHash: sha256('ok'), revision: 2, updatedAt: 100 }),
    })) as unknown as typeof WsBridge.get;
    (db as unknown as { queryOne: typeof db.queryOne }).queryOne = async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM servers')) {
        return {
          id: 'srv-1',
          user_id: 'owner-1',
          owner_user_id: 'owner-1',
          owner_status: 'active',
          actor_status: 'active',
          visibility: 'private',
        } as never;
      }
      if (sql.includes('FROM resource_shares') || sql.includes('FROM server_shares')) {
        if (roleMode === 'whole_server_participant') {
          return {
            id: 'share-1',
            scope_type: 'server',
            role: 'participant',
            effective_role: 'participant',
            status: 'active',
          } as never;
        }
        if (roleMode === 'session_participant') {
          return {
            id: 'share-2',
            scope_type: 'session',
            session_name: 'deck_proj_brain',
            role: 'participant',
            effective_role: 'participant',
            status: 'active',
          } as never;
        }
        return null;
      }
      return origQueryOne.call(db, sql, params);
    };

    const makeApp = (actingUserId: string) => {
      const app = new Hono<{ Bindings: { DB: Database }; Variables: { userId: string } }>();
      app.use('*', async (c, next) => {
        c.env = { DB: db };
        c.set('userId', actingUserId);
        await next();
      });
      app.get('/api/session-identities/history', (c) => handleSessionIdentityHistoryGet(c, actingUserId, c.req.query('serverId')));
      app.post('/api/session-identities/restore', (c) => handleSessionIdentityRestore(c, actingUserId, c.req.query('serverId')));
      return app;
    };

    try {
      roleMode = 'whole_server_participant';
      const participantApp = makeApp('member-1');
      expect((await participantApp.request('/api/session-identities/history?scope=session&serverId=srv-1&scopeKey=srv-1:deck_proj_brain')).status).toBe(403);
      expect((await participantApp.request('/api/session-identities/restore?serverId=srv-1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', historyId: 1 }),
      })).status).toBe(403);

      roleMode = 'session_participant';
      expect((await participantApp.request('/api/session-identities/history?scope=session&serverId=srv-1&scopeKey=srv-1:deck_proj_brain')).status).toBe(403);

      roleMode = 'owner';
      const ownerApp = makeApp('owner-1');
      expect((await ownerApp.request('/api/session-identities/history?scope=session&serverId=srv-1&scopeKey=srv-1:deck_proj_brain')).status).toBe(200);
      expect((await ownerApp.request('/api/session-identities/restore?serverId=srv-1', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'session', scopeKey: 'srv-1:deck_proj_brain', historyId: 1 }),
      })).status).toBe(200);
    } finally {
      WsBridge.get = origGet;
    }
  });

  it('prevents late pre-delete reports and stale addRules from resurrecting tombstoned cloud identities', async () => {
    const { db } = makeFakePgDb();

    const created = await mutateServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      content: 'Original user rule',
      baseContentHash: null,
    });
    expect(created.ack.ok).toBe(true);
    expect(created.ack.revision).toBe(1);
    expect(created.ack.deleted).toBe(false);

    const deleted = await deleteServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'web',
    });
    expect(deleted.ack.ok).toBe(true);
    expect(deleted.ack.deleted).toBe(true);
    expect(deleted.ack.revision).toBe(2);

    // Late create without baseRevision or with stale baseRevision=1 is rejected with tombstone revision 2.
    const lateNoRev = await mutateServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      content: 'Late pre-delete write',
      baseContentHash: null,
    });
    expect(lateNoRev.ack).toMatchObject({ ok: false, status: 'conflict', deleted: true, revision: 2, profile: null });

    const lateStaleRev = await mutateServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      content: 'Late pre-delete write 2',
      baseContentHash: null,
      baseRevision: 1,
    });
    expect(lateStaleRev.ack).toMatchObject({ ok: false, status: 'conflict', deleted: true, revision: 2, profile: null });

    const staleAddRules = await mutateServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      addRules: ['Should not resurrect'],
    });
    expect(staleAddRules.ack).toMatchObject({ ok: false, status: 'conflict', deleted: true, revision: 2 });

    // Explicit recreate observing tombstone revision 2 succeeds at revision 3.
    const recreated = await mutateServerIdentityReportAtomic(db, {
      userId: 'u-tomb',
      scope: 'user',
      scopeKey: '',
      source: 'mcp',
      content: 'Recreated after observing delete',
      baseContentHash: null,
      baseRevision: 2,
    });
    expect(recreated.ack).toMatchObject({ ok: true, status: 'saved', deleted: false, revision: 3 });
  });

  it('includes committed tombstone revision and updatedAt on user delete PUSH broadcasts', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const instances = (WsBridge as unknown as { instances: Map<string, unknown> }).instances;
    instances.set('srv-peer', {
      serverId: 'srv-peer',
      authenticated: true,
      daemonWs: {},
      db: {},
      daemonNodeRole: 'full',
      daemonOwnerUserId: 'u-push-del',
      lastUserIdentityPublishAttemptPushed: 0,
      sendToDaemon: (raw: string) => sent.push(JSON.parse(raw)),
    });
    try {
      await WsBridge.pushSessionIdentityUserDeleteToOnlineDaemonsForUser('u-push-del', undefined, {
        revision: 7,
        updatedAt: 77_000,
      });
      expect(sent).toEqual([
        expect.objectContaining({ type: 'session_identity.push', scope: 'user', deleted: true, revision: 7, updatedAt: 77_000 }),
      ]);
    } finally {
      instances.delete('srv-peer');
    }
  });

  it('pushes versioned tombstone on reconnect handshake when user identity was deleted offline', async () => {
    const { db } = makeFakePgDb();
    await mutateServerIdentityReportAtomic(db, {
      userId: 'u-reconn',
      scope: 'user',
      scopeKey: '',
      source: 'web',
      content: 'Old online rule',
      baseContentHash: null,
    });
    const del = await deleteServerIdentityReportAtomic(db, {
      userId: 'u-reconn',
      scope: 'user',
      scopeKey: '',
      source: 'web',
    });
    expect(del.revision).toBe(2);

    const sent: Array<Record<string, unknown>> = [];
    const fakeWs = {};
    const fakeBridge = {
      serverId: 'srv-reconn',
      daemonWs: fakeWs,
      daemonGeneration: 1,
      authenticated: true,
      daemonNodeRole: 'full',
      db,
      lastUserIdentityPublishAttemptPushed: 0,
      sendToDaemon: (raw: string) => sent.push(JSON.parse(raw)),
      sendSessionIdentityUserPush: (profile: Record<string, unknown>) => sent.push({ type: 'session_identity.push', scope: 'user', ...profile }),
    };
    const fn = (WsBridge.prototype as unknown as {
      syncEffectiveUserIdentityOnConnect: (db: Database, userId: string, ws: unknown, gen: number) => Promise<void>;
    }).syncEffectiveUserIdentityOnConnect;
    await fn.call(fakeBridge, db, 'u-reconn', fakeWs, 1);

    expect(sent).toEqual([
      expect.objectContaining({
        type: 'session_identity.push',
        scope: 'user',
        deleted: true,
        revision: 2,
      }),
    ]);
  });
});
