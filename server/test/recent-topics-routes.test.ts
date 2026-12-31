import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RECENT_TOPICS_API_PATH,
  RECENT_TOPIC_ERRORS,
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_STATUSES,
  formatTopicMountQuote,
} from '../../shared/recent-topics.js';
import type { Database } from '../src/db/client.js';
import {
  enforceRecentTopicRetention,
  pruneExpiredRecentTopicsIfDue,
  recordRecentTopic,
  resetRecentTopicRetentionThrottleForTests,
} from '../src/db/recent-topics.js';
import type { Env } from '../src/env.js';

const { authState, authorityState, serverRoles, allowedSessions, notifySpy } = vi.hoisted(() => ({
  authState: { userId: 'user-1', role: 'user' },
  authorityState: {
    current: null as null | Record<string, unknown>,
  },
  serverRoles: new Map<string, string>(),
  allowedSessions: new Set<string>(),
  notifySpy: vi.fn(async () => {}),
}));

vi.mock('../src/services/global-task-hub.js', () => ({
  globalTaskHub: {
    notifyRecentTopicsUpdated: notifySpy,
  },
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', authState.userId);
    c.set('role', authState.role);
    await next();
  },
  resolveServerRole: async (_db: unknown, serverId: string, userId: string) => {
    return serverRoles.get(`${serverId}:${userId}`) ?? 'none';
  },
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: async () => (
    authorityState.current ?? {
      ok: true,
      kind: 'owner_user',
      actorUserId: authState.userId,
      role: authState.role,
    }
  ),
  daemonScopeFailure: (c: { json: (b: unknown, s?: number) => Response }, res: { error?: string; status?: number }) => (
    c.json({ error: res.error ?? 'forbidden' }, res.status ?? 403)
  ),
}));

vi.mock('../src/routes/timeline-session-access.js', () => ({
  authorizeTimelineSession: async (_db: unknown, params: { serverId: string; userId: string; sessionName: string }) => {
    const key = `${params.serverId}:${params.userId}:${params.sessionName}`;
    return allowedSessions.has(key) ? { ok: true } : { ok: false, error: 'forbidden' };
  },
}));

import { recentTopicsRoutes } from '../src/routes/recent-topics.js';

interface StoredTopic {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  project_name: string | null;
  project_dir: string | null;
  topic_key: string | null;
  title: string;
  summary: string;
  status: string;
  start_event_id: string | null;
  start_event_ts: number | null;
  end_event_id: string | null;
  end_event_ts: number | null;
  turn_count: number;
  pinned: boolean;
  archived: boolean;
  created_at: number;
  updated_at: number;
}

function makeInMemoryDb(opts?: {
  onBeforeOuterArchiveUpdate?: (rows: StoredTopic[]) => void;
  insertDelayMs?: number;
}) {
  const rows: StoredTopic[] = [];
  const executedSqlLog: string[] = [];
  const userLockTails = new Map<string, Promise<void>>();
  const activeTxLocks = new Map<object, { held: Set<string>; releases: Array<() => void> }>();
  let txSeq = 0;

  const acquireUserLock = async (txToken: object, key: string) => {
    let entry = activeTxLocks.get(txToken);
    if (!entry) {
      entry = { held: new Set(), releases: [] };
      activeTxLocks.set(txToken, entry);
    }
    if (entry.held.has(key)) return;
    entry.held.add(key);
    const prev = userLockTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    userLockTails.set(key, prev.then(() => next));
    await prev;
    entry.releases.push(() => {
      release();
      if (userLockTails.get(key) === next) {
        userLockTails.delete(key);
      }
    });
  };

  const releaseTxLocks = (txToken: object) => {
    const entry = activeTxLocks.get(txToken);
    if (!entry) return;
    activeTxLocks.delete(txToken);
    for (const rel of entry.releases) rel();
  };

  const servers = new Map<string, string>([
    ['srv-1', 'mini'],
    ['srv-2', 'server'],
  ]);
  const subs = new Map<string, { parent: string; label?: string }>([
    ['srv-1:sub12345', { parent: 'deck_cd_brain', label: 'SubWorker' }],
  ]);
  const sessions = new Map<string, { label: string; project_name: string }>([
    ['srv-1:deck_cd_brain', { label: 'CD Brain', project_name: 'imcodes' }],
    ['srv-2:deck_ops_brain', { label: 'Ops', project_name: 'ops' }],
  ]);

  const filterRows = (sql: string, params: unknown[]) => {
    let out = [...rows];
    const uid = params[0] as string;
    out = out.filter((r) => r.user_id === uid);
    if (sql.includes('archived = FALSE')) out = out.filter((r) => !r.archived);
    const serverEqMatches = [...sql.matchAll(/server_id = \$(\d+)/g)];
    for (const m of serverEqMatches) {
      const val = params[Number(m[1]) - 1];
      out = out.filter((r) => r.server_id === val);
    }
    if (sql.includes('session_name IS NOT NULL')) {
      out = out.filter((r) => r.session_name !== null);
    }
    const sessAnyMatch = /session_name = ANY\(\$(\d+)::text\[\]\)/.exec(sql);
    if (sessAnyMatch) {
      const allowed = new Set(params[Number(sessAnyMatch[1]) - 1] as string[]);
      out = out.filter((r) => r.session_name !== null && allowed.has(r.session_name));
    }
    const sessEqMatches = [...sql.matchAll(/session_name = \$(\d+)/g)];
    for (const m of sessEqMatches) {
      const val = params[Number(m[1]) - 1];
      out = out.filter((r) => r.session_name === val);
    }
    if (sql.includes('ILIKE')) {
      const m = /ILIKE \$(\d+)/.exec(sql);
      if (m) {
        const pattern = String(params[Number(m[1]) - 1] ?? '');
        let regexSrc = '^';
        for (let i = 0; i < pattern.length; i += 1) {
          const ch = pattern[i]!;
          if (ch === '\\' && i + 1 < pattern.length) {
            const next = pattern[i + 1]!;
            regexSrc += next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            i += 1;
          } else if (ch === '%') {
            regexSrc += '.*';
          } else if (ch === '_') {
            regexSrc += '.';
          } else {
            regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          }
        }
        regexSrc += '$';
        const re = new RegExp(regexSrc, 'i');
        out = out.filter((r) => (
          re.test(r.title)
          || re.test(r.summary)
          || re.test(r.topic_key ?? '')
        ));
      }
    }
    return out;
  };

  const makeScopedDb = (txToken?: object) => ({
    query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
      executedSqlLog.push(sql);
      if (sql.includes('FROM servers')) {
        const ids = params[0] as string[];
        return ids.filter((id) => servers.has(id)).map((id) => ({ id, name: servers.get(id)! })) as T[];
      }
      if (sql.includes('FROM sub_sessions')) {
        const sids = params[0] as string[];
        const subIds = params[1] as string[];
        const found: Array<{ id: string; server_id: string; parent_session: string; label?: string | null }> = [];
        for (const sid of sids) {
          for (const id of subIds) {
            const p = subs.get(`${sid}:${id}`);
            if (p) found.push({ id, server_id: sid, parent_session: p.parent, label: p.label ?? null });
          }
        }
        return found as T[];
      }
      if (sql.includes('FROM sessions')) {
        const sids = params[0] as string[];
        const names = params[1] as string[];
        const found: Array<{ server_id: string; name: string; label: string; project_name: string }> = [];
        for (const sid of sids) {
          for (const name of names) {
            const info = sessions.get(`${sid}:${name}`);
            if (info) found.push({ server_id: sid, name, ...info });
          }
        }
        return found as T[];
      }
      if (sql.includes('SELECT DISTINCT session_name')) {
        const seen = new Set<string>();
        for (const r of filterRows(sql, params)) {
          if (r.session_name) seen.add(r.session_name);
        }
        return Array.from(seen).map((session_name) => ({ session_name })) as T[];
      }
      if (sql.includes('WHERE id = ANY($1::text[])')) {
        const ids = new Set(params[0] as string[]);
        return rows.filter((r) => ids.has(r.id)).sort((a, b) => a.id.localeCompare(b.id)).map((r) => ({ ...r })) as T[];
      }
      if (sql.includes('FROM recent_topics')) {
        const filtered = filterRows(sql, params).sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          if (a.updated_at !== b.updated_at) return b.updated_at - a.updated_at;
          return b.id.localeCompare(a.id);
        });
        const limit = Number(params[params.length - 2] ?? 30);
        const offset = Number(params[params.length - 1] ?? 0);
        return filtered.slice(offset, offset + limit).map((r) => ({ ...r })) as T[];
      }
      return [];
    },
    queryOne: async <T,>(sql: string, params: unknown[] = []): Promise<T | null> => {
      executedSqlLog.push(sql);
      if (sql.includes('pg_advisory_xact_lock')) {
        if (txToken) {
          await acquireUserLock(txToken, String(params[0] ?? 'global'));
        }
        return {} as T;
      }
      if (sql.startsWith('INSERT INTO recent_topics')) {
        if (opts?.insertDelayMs) {
          await new Promise((r) => setTimeout(r, opts.insertDelayMs));
        }
        const row: StoredTopic = {
          id: params[0] as string,
          user_id: params[1] as string,
          server_id: (params[2] as string | null) ?? null,
          server_name: (params[3] as string | null) ?? null,
          session_name: (params[4] as string | null) ?? null,
          project_name: (params[5] as string | null) ?? null,
          project_dir: (params[6] as string | null) ?? null,
          topic_key: (params[7] as string | null) ?? null,
          title: params[8] as string,
          summary: params[9] as string,
          status: params[10] as string,
          start_event_id: (params[11] as string | null) ?? null,
          start_event_ts: (params[12] as number | null) ?? null,
          end_event_id: (params[13] as string | null) ?? null,
          end_event_ts: (params[14] as number | null) ?? null,
          turn_count: Math.max(1, Number(params[18] ?? 1)),
          pinned: Boolean(params[15]),
          archived: Boolean(params[16]),
          created_at: Number(params[17]),
          updated_at: Number(params[17]),
        };
        if (row.topic_key && rows.some((r) => (
          r.user_id === row.user_id
          && r.server_id === row.server_id
          && r.session_name === row.session_name
          && r.topic_key === row.topic_key
        ))) {
          const err = new Error('duplicate key') as Error & { code: string };
          err.code = '23505';
          throw err;
        }
        rows.push(row);
        return { ...row } as T;
      }
      if (sql.startsWith('UPDATE recent_topics') && sql.includes('turn_count = turn_count + 1')) {
        const row = rows.find((r) => r.id === params[0] && r.user_id === params[1]);
        if (!row) return null;
        row.title = params[2] as string;
        row.summary = params[3] as string;
        row.status = params[4] as string;
        row.start_event_id = (params[5] as string | null) ?? null;
        row.start_event_ts = (params[6] as number | null) ?? null;
        row.end_event_id = (params[7] as string | null) ?? null;
        row.end_event_ts = (params[8] as number | null) ?? null;
        row.turn_count += 1 + Number(params[15] ?? 0);
        row.pinned = Boolean(params[9]);
        row.archived = Boolean(params[10]);
        row.server_name = (params[11] as string | null) ?? null;
        row.project_name = (params[12] as string | null) ?? null;
        row.project_dir = (params[13] as string | null) ?? null;
        row.updated_at = Number(params[14]);
        return { ...row } as T;
      }
      if (sql.startsWith('UPDATE recent_topics')) {
        const row = rows.find((r) => r.id === params[0] && r.user_id === params[1]);
        if (!row) return null;
        row.title = params[2] as string;
        row.summary = params[3] as string;
        row.status = params[4] as string;
        row.pinned = Boolean(params[5]);
        row.archived = Boolean(params[6]);
        row.start_event_id = (params[7] as string | null) ?? null;
        row.start_event_ts = (params[8] as number | null) ?? null;
        row.end_event_id = (params[9] as string | null) ?? null;
        row.end_event_ts = (params[10] as number | null) ?? null;
        row.updated_at = Number(params[11]);
        return { ...row } as T;
      }
      if (sql.includes('COUNT(*)::int AS total')) {
        const filtered = filterRows(sql, params);
        return {
          total: filtered.length,
          pinned: filtered.filter((r) => r.pinned).length,
          active: filtered.filter((r) => r.status === 'active').length,
        } as T;
      }
      if (sql.includes('WHERE id = $1 AND user_id = $2')) {
        const found = rows.find((r) => r.id === params[0] && r.user_id === params[1]);
        return found ? ({ ...found } as T) : null;
      }
      if (sql.includes('topic_key = $4')) {
        const found = rows.find((r) => (
          r.user_id === params[0]
          && r.server_id === (params[1] ?? null)
          && r.session_name === (params[2] ?? null)
          && r.topic_key === params[3]
        ));
        return found ? ({ ...found } as T) : null;
      }
      return null;
    },
    execute: async (sql: string, params: unknown[] = []) => {
      executedSqlLog.push(sql);
      if (sql.startsWith('UPDATE recent_topics') && sql.includes('SET archived = TRUE') && sql.includes('updated_at < $2')) {
        const uid = params[0] as string;
        const cutoff = Number(params[1]);
        let changes = 0;
        for (const r of rows) {
          if (r.user_id === uid && !r.archived && !r.pinned && r.updated_at < cutoff) {
            r.archived = true;
            changes += 1;
          }
        }
        return { changes };
      }
      if (sql.startsWith('UPDATE recent_topics') && sql.includes('SET archived = TRUE') && sql.includes('OFFSET $2')) {
        const uid = params[0] as string;
        const offset = Number(params[1]);
        const candidates = rows
          .filter((r) => r.user_id === uid && !r.archived && !r.pinned)
          .sort((a, b) => (a.updated_at !== b.updated_at ? b.updated_at - a.updated_at : b.id.localeCompare(a.id)));
        const candidateIds = new Set(candidates.slice(offset).map((r) => r.id));
        if (opts?.onBeforeOuterArchiveUpdate) {
          opts.onBeforeOuterArchiveUpdate(rows);
        }
        const recheckPinned = sql.includes('AND pinned = FALSE');
        const recheckArchived = sql.includes('AND archived = FALSE');
        let changes = 0;
        for (const r of rows) {
          if (r.user_id !== uid || !candidateIds.has(r.id)) continue;
          if (recheckPinned && r.pinned) continue;
          if (recheckArchived && r.archived) continue;
          r.archived = true;
          changes += 1;
        }
        return { changes };
      }
      if (sql.startsWith('UPDATE recent_topics') && sql.includes('SET status = $5')) {
        let changes = 0;
        for (const r of rows) {
          if (
            r.user_id === params[0]
            && r.server_id === params[1]
            && r.session_name === params[2]
            && r.status === params[5]
            && !r.archived
            && r.id !== params[3]
          ) {
            r.status = params[4] as string;
            changes += 1;
          }
        }
        return { changes };
      }
      if (sql.includes('DELETE FROM recent_topics WHERE id = ANY($1::text[])')) {
        const ids = new Set(params[0] as string[]);
        const uid = params[1] as string;
        let changes = 0;
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (ids.has(rows[i]!.id) && rows[i]!.user_id === uid) {
            rows.splice(i, 1);
            changes += 1;
          }
        }
        return { changes };
      }
      if (sql.startsWith('DELETE FROM recent_topics')) {
        const idx = rows.findIndex((r) => r.id === params[0] && r.user_id === params[1]);
        if (idx >= 0) {
          rows.splice(idx, 1);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 0 };
    },
    transaction: async <T,>(fn: (tx: Database) => Promise<T>) => {
      const txToken = { id: ++txSeq };
      try {
        return await fn(makeScopedDb(txToken) as unknown as Database);
      } finally {
        releaseTxLocks(txToken);
      }
    },
  });

  const db = makeScopedDb();
  return { db: db as unknown as Database, rows, executedSqlLog };
}

function makeApp(db: Database) {
  const app = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();
  app.use('*', async (c, next) => {
    c.env = { ...(c.env ?? {}), DB: db } as Env;
    await next();
  });
  app.route('/api', recentTopicsRoutes);
  return app;
}

describe('shared/recent-topics formatTopicMountQuote', () => {
  it('formats concise ZH and EN mount quotes within 160 chars', () => {
    const zh = formatTopicMountQuote({ title: '修复侧边栏跳跃', summary: '改为外部 store 并补齐回归测试' }, 'zh-CN');
    expect(zh).toBe('[关于话题「修复侧边栏跳跃」：改为外部 store 并补齐回归测试]');
    expect(zh.length).toBeLessThanOrEqual(160);

    const enLong = formatTopicMountQuote({ title: 'Refactor timeline sync', summary: 'a'.repeat(300) }, 'en');
    expect(enLong.startsWith('[Regarding topic "Refactor timeline sync": ')).toBe(true);
    expect(enLong.length).toBeLessThanOrEqual(160);
    expect(enLong.endsWith('…]')).toBe(true);

    expect(formatTopicMountQuote({ title: 'Same', summary: 'Same' }, 'en')).toBe('[Regarding topic "Same"]');
  });
});

describe('178_recent_topics.sql migration', () => {
  it('uses no-transaction, invalid concurrent index cleanup, and CONCURRENTLY indexes', () => {
    const sql = readFileSync(resolve(__dirname, '../src/db/migrations/178_recent_topics.sql'), 'utf8');
    expect(sql).toContain('-- imcodes:no-transaction');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS recent_topics');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_order');
    expect(sql).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_server_session');
    expect(sql).toContain('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_recent_topics_user_scope_key');
    expect(sql).toContain('NOT i.indisvalid');
  });
});

describe('recent-topics HTTP routes', () => {
  beforeEach(() => {
    authState.userId = 'user-1';
    authState.role = 'user';
    authorityState.current = null;
    serverRoles.clear();
    allowedSessions.clear();
    notifySpy.mockClear();
    resetRecentTopicRetentionThrottleForTests();
    serverRoles.set('srv-1:user-1', 'owner');
    serverRoles.set('srv-2:user-1', 'owner');
    serverRoles.set('srv-1:user-2', 'none');
    allowedSessions.add('srv-1:user-1:deck_sub_sub12345');
    allowedSessions.add('srv-1:user-1:deck_cd_brain');
    allowedSessions.add('srv-2:user-1:deck_ops_brain');
  });

  it('populates candidate start anchor on new topicKey, preserves it on repeat, clears mismatched ts on explicit override, and rejects foreign anchors', async () => {
    const { db } = makeInMemoryDb();
    const app = makeApp(db);

    const r1 = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        topicKey: 'auth-fix',
        title: '修复登录重试',
        summary: '排查重试风暴并定位根因',
        status: RECENT_TOPIC_STATUSES.ACTIVE,
        defaultStartEventId: 'E1',
        defaultStartEventTs: 1000,
        defaultEndEventId: 'E1',
        defaultEndEventTs: 1000,
      }),
    });
    expect(r1.status).toBe(201);
    const j1 = await r1.json() as { created: boolean; topic: Record<string, unknown> };
    expect(j1.created).toBe(true);
    expect(j1.topic.startEventId).toBe('E1');
    expect(j1.topic.startEventTs).toBe(1000);
    expect(j1.topic.endEventId).toBe('E1');
    expect(j1.topic.turnCount).toBe(1);
    expect(j1.topic.serverName).toBe('mini');
    expect(j1.topic.mainSessionName).toBe('deck_cd_brain');
    expect(j1.topic.mainSessionLabel).toBe('CD Brain');
    expect(j1.topic.subSessionLabel).toBe('SubWorker');
    expect(notifySpy).toHaveBeenLastCalledWith(expect.anything(), 'user-1', expect.objectContaining({
      action: 'upsert',
      topicId: j1.topic.id,
      serverId: 'srv-1',
      sessionName: 'deck_sub_sub12345',
    }));
    const topicId = j1.topic.id as string;

    // Repeat with same topicKey and new candidate defaultStart/defaultEnd -> keeps E1@1000, advances end to E2@2000.
    const r2 = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        topicKey: 'auth-fix',
        summary: '增加退避策略与单测',
        defaultStartEventId: 'E2',
        defaultStartEventTs: 2000,
        defaultEndEventId: 'E2',
        defaultEndEventTs: 2000,
      }),
    });
    expect(r2.status).toBe(200);
    const j2 = await r2.json() as { created: boolean; topic: Record<string, unknown> };
    expect(j2.created).toBe(false);
    expect(j2.topic.startEventId).toBe('E1');
    expect(j2.topic.startEventTs).toBe(1000);
    expect(j2.topic.endEventId).toBe('E2');
    expect(j2.topic.endEventTs).toBe(2000);
    expect(j2.topic.turnCount).toBe(2);

    // Foreign session metadata-only update ignores foreign defaultEndEventId.
    const rForeignMeta = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        serverId: 'srv-2',
        sessionName: 'deck_ops_brain',
        summary: '跨会话补充结论',
        defaultEndEventId: 'FOREIGN_EV',
        defaultEndEventTs: 9999,
      }),
    });
    expect(rForeignMeta.status).toBe(200);
    const jForeignMeta = await rForeignMeta.json() as { topic: Record<string, unknown> };
    expect(jForeignMeta.topic.endEventId).toBe('E2');
    expect(jForeignMeta.topic.endEventTs).toBe(2000);

    // Foreign session explicit anchor mutation is rejected.
    const rForeignAnchor = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        serverId: 'srv-2',
        sessionName: 'deck_ops_brain',
        endEventId: 'FOREIGN_EV',
        endEventTs: 9999,
      }),
    });
    expect(rForeignAnchor.status).toBe(400);

    // Explicit startEventId override without startEventTs clears stale timestamp 1000 to null.
    const rOverride = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        startEventId: 'E3-manual',
        status: RECENT_TOPIC_STATUSES.DONE,
      }),
    });
    expect(rOverride.status).toBe(200);
    const jOverride = await rOverride.json() as { topic: Record<string, unknown> };
    expect(jOverride.topic.startEventId).toBe('E3-manual');
    expect(jOverride.topic.startEventTs).toBeNull();
    expect(jOverride.topic.status).toBe('done');

    // Empty timeline update with bare defaultEndEventTs (no defaultEndEventId) must preserve E2@2000.
    const rBareDefault = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        summary: '空时间线更新',
        defaultEndEventTs: 999999,
      }),
    });
    expect(rBareDefault.status).toBe(200);
    const jBareDefault = await rBareDefault.json() as { topic: Record<string, unknown> };
    expect(jBareDefault.topic.endEventId).toBe('E2');
    expect(jBareDefault.topic.endEventTs).toBe(2000);

    // Explicit endEventTs-only on POST clears stale endEventId E2.
    const rEndTsOnly = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topicId,
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        endEventTs: 5000,
      }),
    });
    expect(rEndTsOnly.status).toBe(200);
    const jEndTsOnly = await rEndTsOnly.json() as { topic: Record<string, unknown> };
    expect(jEndTsOnly.topic.endEventId).toBeNull();
    expect(jEndTsOnly.topic.endEventTs).toBe(5000);

    // Explicit startEventTs-only on PATCH clears stale startEventId E3-manual.
    const rPatchStartTsOnly = await app.request(`${RECENT_TOPICS_API_PATH}/${topicId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startEventTs: 1500 }),
    });
    expect(rPatchStartTsOnly.status).toBe(200);
    const jPatchStartTsOnly = await rPatchStartTsOnly.json() as { topic: Record<string, unknown> };
    expect(jPatchStartTsOnly.topic.startEventId).toBeNull();
    expect(jPatchStartTsOnly.topic.startEventTs).toBe(1500);

    // INSERT with explicit endEventTs-only must NOT pair defaultEndEventId.
    const rInsertTsOnly = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        title: '仅时间戳新建',
        endEventTs: 7777,
        defaultEndEventId: 'E_DEFAULT',
        defaultEndEventTs: 8888,
      }),
    });
    expect(rInsertTsOnly.status).toBe(201);
    const jInsertTsOnly = await rInsertTsOnly.json() as { topic: Record<string, unknown> };
    expect(jInsertTsOnly.topic.endEventId).toBeNull();
    expect(jInsertTsOnly.topic.endEventTs).toBe(7777);

    // Existing timestamp-only start anchor (startEventId=null, startEventTs=100) must be preserved
    // on normal topicKey continuation instead of being overwritten by defaultStart later@200.
    const rTsStartCreate = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        topicKey: 'ts-start-only',
        title: '纯时间起点',
        startEventTs: 100,
        endEventTs: 100,
      }),
    });
    expect(rTsStartCreate.status).toBe(201);
    const jTsStartCreate = await rTsStartCreate.json() as { topic: Record<string, unknown> };
    expect(jTsStartCreate.topic.startEventId).toBeNull();
    expect(jTsStartCreate.topic.startEventTs).toBe(100);

    const rTsStartContinue = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        topicKey: 'ts-start-only',
        summary: '后续续写',
        defaultStartEventId: 'later',
        defaultStartEventTs: 200,
        defaultEndEventId: 'later',
        defaultEndEventTs: 200,
      }),
    });
    expect(rTsStartContinue.status).toBe(200);
    const jTsStartContinue = await rTsStartContinue.json() as { topic: Record<string, unknown> };
    expect(jTsStartContinue.topic.startEventId).toBeNull();
    expect(jTsStartContinue.topic.startEventTs).toBe(100);
    expect(jTsStartContinue.topic.endEventId).toBe('later');
    expect(jTsStartContinue.topic.endEventTs).toBe(200);
  });

  it('allows session-shared browser participants to create, filter, and pin their own topic while isolating other sessions', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);

    // user-2 has NO server role on srv-1, only session share on deck_sub_sub12345.
    authState.userId = 'user-2';
    allowedSessions.add('srv-1:user-2:deck_sub_sub12345');

    const createRes = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_sub_sub12345',
        title: 'Shared sub topic',
        summary: 'Created by shared participant',
      }),
    });
    expect(createRes.status).toBe(201);
    const { topic } = await createRes.json() as { topic: { id: string } };

    // Insert a stale topic belonging to user-2 in a session they no longer have access to.
    rows.push({
      id: 'rtop_revoked',
      user_id: 'user-2',
      server_id: 'srv-1',
      server_name: 'mini',
      session_name: 'deck_other_private',
      project_name: null,
      project_dir: null,
      topic_key: null,
      title: 'Revoked session topic',
      summary: 'Should not appear',
      status: 'active',
      start_event_id: null,
      start_event_ts: null,
      end_event_id: null,
      end_event_ts: null,
      turn_count: 1,
      pinned: false,
      archived: false,
      created_at: 100,
      updated_at: 100,
    });

    // Can filter scope=session for authorized shared session.
    const sessOk = await app.request(`${RECENT_TOPICS_API_PATH}?scope=session&serverId=srv-1&sessionName=deck_sub_sub12345`);
    expect(sessOk.status).toBe(200);
    expect(((await sessOk.json()) as { items: Array<{ id: string }> }).items.map((x) => x.id)).toEqual([topic.id]);

    // Cannot filter scope=session for unauthorized sibling session.
    const sessDenied = await app.request(`${RECENT_TOPICS_API_PATH}?scope=session&serverId=srv-1&sessionName=deck_other_private`);
    expect(sessDenied.status).toBe(403);

    // scope=server filters out revoked/unauthorized session rows.
    const srvFiltered = await app.request(`${RECENT_TOPICS_API_PATH}?scope=server&serverId=srv-1`);
    expect(srvFiltered.status).toBe(200);
    expect(((await srvFiltered.json()) as { items: Array<{ id: string }> }).items.map((x) => x.id)).toEqual([topic.id]);

    // Pre-pagination authorization: 30 newer unauthorized rows must NOT push authorized rows off page 1,
    // and total/totalPages/counts must reflect ALL authorized rows (2 total, 2 pages at pageSize=1).
    const olderAuthTopic = {
      id: 'rtop_auth_older',
      user_id: 'user-2',
      server_id: 'srv-1',
      server_name: 'mini',
      session_name: 'deck_sub_sub12345',
      project_name: null,
      project_dir: null,
      topic_key: null,
      title: 'Older authorized topic',
      summary: 'Page 2 item',
      status: 'active',
      start_event_id: null,
      start_event_ts: null,
      end_event_id: null,
      end_event_ts: null,
      turn_count: 1,
      pinned: false,
      archived: false,
      created_at: 50,
      updated_at: 50,
    };
    rows.push(olderAuthTopic);
    for (let i = 0; i < 30; i += 1) {
      rows.push({
        id: `rtop_unauth_${i}`,
        user_id: 'user-2',
        server_id: 'srv-1',
        server_name: 'mini',
        session_name: 'deck_other_private',
        project_name: null,
        project_dir: null,
        topic_key: null,
        title: `Unauthorized ${i}`,
        summary: 'Revoked',
        status: 'active',
        start_event_id: null,
        start_event_ts: null,
        end_event_id: null,
        end_event_ts: null,
        turn_count: 1,
        pinned: false,
        archived: false,
        created_at: Date.now() + 1000 + i,
        updated_at: Date.now() + 1000 + i,
      });
    }
    const p1 = await app.request(`${RECENT_TOPICS_API_PATH}?scope=server&serverId=srv-1&page=1&pageSize=1`);
    expect(p1.status).toBe(200);
    const jP1 = await p1.json() as {
      items: Array<{ id: string }>;
      total: number;
      totalPages: number;
      counts: { total: number; active: number };
    };
    expect(jP1.items.map((x) => x.id)).toEqual([topic.id]);
    expect(jP1.total).toBe(2);
    expect(jP1.totalPages).toBe(2);
    expect(jP1.counts.total).toBe(2);
    expect(jP1.counts.active).toBe(2);

    const p2 = await app.request(`${RECENT_TOPICS_API_PATH}?scope=server&serverId=srv-1&page=2&pageSize=1`);
    expect(p2.status).toBe(200);
    const jP2 = await p2.json() as { items: Array<{ id: string }>; total: number; totalPages: number };
    expect(jP2.items.map((x) => x.id)).toEqual(['rtop_auth_older']);
    expect(jP2.total).toBe(2);
    expect(jP2.totalPages).toBe(2);

    // Same-name session on another server (srv-2) MUST NOT leak into scope=all&serverId=srv-1.
    rows.push({
      id: 'rtop_srv2_samename',
      user_id: 'user-2',
      server_id: 'srv-2',
      server_name: 'other',
      session_name: 'deck_sub_sub12345',
      project_name: null,
      project_dir: null,
      topic_key: null,
      title: 'Other server same session name',
      summary: 'Unauthorized on srv-2',
      status: 'active',
      start_event_id: null,
      start_event_ts: null,
      end_event_id: null,
      end_event_ts: null,
      turn_count: 1,
      pinned: false,
      archived: false,
      created_at: Date.now() + 9999,
      updated_at: Date.now() + 9999,
    });
    const allWithServer = await app.request(`${RECENT_TOPICS_API_PATH}?scope=all&serverId=srv-1&page=1&pageSize=10`);
    expect(allWithServer.status).toBe(200);
    const jAllWithServer = await allWithServer.json() as {
      items: Array<{ id: string }>;
      total: number;
      totalPages: number;
      counts: { total: number; active: number };
    };
    expect(jAllWithServer.items.map((x) => x.id)).toEqual([topic.id, 'rtop_auth_older']);
    expect(jAllWithServer.total).toBe(2);
    expect(jAllWithServer.totalPages).toBe(1);
    expect(jAllWithServer.counts.total).toBe(2);

    // Normal global scope=all without serverId still returns all user-owned topics.
    const globalAll = await app.request(`${RECENT_TOPICS_API_PATH}?scope=all&page=1&pageSize=10`);
    expect(globalAll.status).toBe(200);
    const jGlobalAll = await globalAll.json() as { items: Array<{ id: string }> };
    expect(jGlobalAll.items.some((x) => x.id === 'rtop_srv2_samename')).toBe(true);

    // Can PATCH/pin their own topic on the authorized shared session.
    const pinOk = await app.request(`${RECENT_TOPICS_API_PATH}/${topic.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(pinOk.status).toBe(200);
    expect(((await pinOk.json()) as { topic: { pinned: boolean } }).topic.pinned).toBe(true);
  });

  it('enforces cross-user isolation and participant_daemon scope boundaries fail-closed', async () => {
    const { db } = makeInMemoryDb();
    const app = makeApp(db);

    const createRes = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serverId: 'srv-1',
        sessionName: 'deck_cd_brain',
        title: 'User 1 topic',
        summary: 'Private summary',
      }),
    });
    const { topic } = await createRes.json() as { topic: { id: string } };

    authState.userId = 'user-2';
    const u2List = await (await app.request(RECENT_TOPICS_API_PATH)).json() as { items: unknown[] };
    expect(u2List.items).toHaveLength(0);
    const u2Patch = await app.request(`${RECENT_TOPICS_API_PATH}/${topic.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(u2Patch.status).toBe(404);
    const u2Del = await (await app.request(`${RECENT_TOPICS_API_PATH}/${topic.id}`, { method: 'DELETE' })).json() as { deleted: boolean };
    expect(u2Del.deleted).toBe(false);

    authState.userId = 'user-1';
    authorityState.current = {
      ok: true,
      kind: 'participant_daemon',
      actorUserId: 'user-1',
      sourceServerId: 'srv-1',
      claims: { shareTarget: { kind: 'session' }, sessionName: 'deck_other_session' },
    };
    const forbiddenSrv = await app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serverId: 'srv-2', sessionName: 'deck_other_session', title: 'Cross server' }),
    });
    expect(forbiddenSrv.status).toBe(403);
    expect((await forbiddenSrv.json() as { error: string }).error).toBe(RECENT_TOPIC_ERRORS.FORBIDDEN);

    const forbiddenSess = await app.request(`${RECENT_TOPICS_API_PATH}?scope=session&sessionName=deck_cd_brain`);
    expect(forbiddenSess.status).toBe(403);

    const patchOtherSess = await app.request(`${RECENT_TOPICS_API_PATH}/${topic.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(patchOtherSess.status).toBe(404);
  });

  it('supports soft interleaved boundaries (closePreviousActive) without touching updated_at or other sessions', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);

    const post = (body: Record<string, unknown>) => app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const aRes = await post({ serverId: 'srv-1', sessionName: 'deck_cd_brain', title: 'Topic A' });
    const a = (await aRes.json() as { topic: { id: string; updatedAt: number; status: string } }).topic;
    const otherRes = await post({ serverId: 'srv-2', sessionName: 'deck_ops_brain', title: 'Other Session' });
    const other = (await otherRes.json() as { topic: { id: string } }).topic;

    // Parallel active topic B (closePreviousActive omitted): A stays active.
    const bRes = await post({ serverId: 'srv-1', sessionName: 'deck_cd_brain', title: 'Topic B' });
    const b = (await bRes.json() as { topic: { id: string } }).topic;
    expect(rows.find((r) => r.id === a.id)?.status).toBe('active');
    expect(rows.find((r) => r.id === b.id)?.status).toBe('active');

    // Pin an earlier timestamp on A so we prove closePreviousActive does NOT overwrite updated_at.
    const rowA = rows.find((r) => r.id === a.id)!;
    const originalUpdatedAtA = 123456;
    rowA.updated_at = originalUpdatedAtA;

    // Topic C with closePreviousActive=true marks A and B done in same (user, server, session), leaves other session active.
    const cRes = await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Topic C',
      closePreviousActive: true,
    });
    expect(cRes.status).toBe(201);
    const c = (await cRes.json() as { topic: { id: string } }).topic;
    expect(rows.find((r) => r.id === a.id)?.status).toBe('done');
    expect(rows.find((r) => r.id === a.id)?.updated_at).toBe(originalUpdatedAtA);
    expect(rows.find((r) => r.id === b.id)?.status).toBe('done');
    expect(rows.find((r) => r.id === c.id)?.status).toBe('active');
    expect(rows.find((r) => r.id === other.id)?.status).toBe('active');
  });

  it('atomically merges same-session topics, rejects cross-session/user/oversized mergeTopicIds, and pushes notify on PATCH/DELETE', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);

    const post = (body: Record<string, unknown>) => app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const t1 = (await (await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Part A',
      startEventId: 'ev-100',
      startEventTs: 100,
      pinned: true,
    })).json() as { topic: { id: string } }).topic;

    const t2 = (await (await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Part B',
      startEventId: 'ev-200',
      startEventTs: 200,
    })).json() as { topic: { id: string } }).topic;

    const otherSess = (await (await post({
      serverId: 'srv-2',
      sessionName: 'deck_ops_brain',
      title: 'Foreign Session Topic',
    })).json() as { topic: { id: string } }).topic;

    // >5 IDs rejected with 400.
    const tooMany = await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Overflow',
      mergeTopicIds: ['1', '2', '3', '4', '5', '6'],
    });
    expect(tooMany.status).toBe(400);

    // Cross-session merge rejected with 403 and NO partial mutation.
    const crossSess = await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Bad Merge',
      mergeTopicIds: [t1.id, otherSess.id],
    });
    expect(crossSess.status).toBe(403);
    expect(rows.some((r) => r.id === t1.id)).toBe(true);
    expect(rows.some((r) => r.id === otherSess.id)).toBe(true);

    // Cross-user merge rejected with 403.
    authState.userId = 'user-2';
    serverRoles.set('srv-1:user-2', 'owner');
    allowedSessions.add('srv-1:user-2:deck_cd_brain');
    const crossUser = await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Steal',
      mergeTopicIds: [t1.id],
    });
    expect(crossUser.status).toBe(403);
    expect(rows.some((r) => r.id === t1.id)).toBe(true);

    // Valid merge of t1 + t2 + missing ID + self ID succeeds, preserves earliest start anchor, pinned=true, summed turnCount, and deletes absorbed rows.
    authState.userId = 'user-1';
    const mergedRes = await post({
      topicId: t2.id,
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: '讨论了 A 和 B',
      mergeTopicIds: [t1.id, t2.id, 'rtop_missing'],
    });
    expect(mergedRes.status).toBe(200);
    const merged = (await mergedRes.json() as { topic: { id: string; title: string; startEventId: string; startEventTs: number; pinned: boolean; turnCount: number } }).topic;
    expect(merged.id).toBe(t2.id);
    expect(merged.title).toBe('讨论了 A 和 B');
    expect(merged.startEventId).toBe('ev-100');
    expect(merged.startEventTs).toBe(100);
    expect(merged.pinned).toBe(true);
    expect(merged.turnCount).toBe(3); // t2(1) + update(1) + t1(1)
    expect(rows.some((r) => r.id === t1.id)).toBe(false);

    // PATCH notifies with action='update'.
    notifySpy.mockClear();
    const patchRes = await app.request(`${RECENT_TOPICS_API_PATH}/${t2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    expect(patchRes.status).toBe(200);
    expect(notifySpy).toHaveBeenCalledWith(expect.anything(), 'user-1', expect.objectContaining({
      action: 'update',
      topicId: t2.id,
    }));

    // DELETE missing row does NOT notify; deleting real row notifies with action='delete'.
    notifySpy.mockClear();
    const delMissing = await app.request(`${RECENT_TOPICS_API_PATH}/rtop_does_not_exist`, { method: 'DELETE' });
    expect((await delMissing.json() as { deleted: boolean }).deleted).toBe(false);
    expect(notifySpy).not.toHaveBeenCalled();

    const delReal = await app.request(`${RECENT_TOPICS_API_PATH}/${t2.id}`, { method: 'DELETE' });
    expect((await delReal.json() as { deleted: boolean }).deleted).toBe(true);
    expect(notifySpy).toHaveBeenCalledWith(expect.anything(), 'user-1', expect.objectContaining({
      action: 'delete',
      topicId: t2.id,
    }));
  });

  it('preserves original target earliest start anchor and pinned=true during merge even when request passes later start and pinned=false', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);

    const post = (body: Record<string, unknown>) => app.request(RECENT_TOPICS_API_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    const target = (await (await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Target Earlier Pinned',
      startEventId: 'ev-100',
      startEventTs: 100,
      pinned: true,
    })).json() as { topic: { id: string } }).topic;

    const source = (await (await post({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Source Later Unpinned',
      startEventId: 'ev-200',
      startEventTs: 200,
      pinned: false,
    })).json() as { topic: { id: string } }).topic;

    const mergedRes = await post({
      topicId: target.id,
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      title: 'Merged Target',
      startEventId: 'ev-300',
      startEventTs: 300,
      pinned: false,
      mergeTopicIds: [source.id],
    });
    expect(mergedRes.status).toBe(200);
    const merged = (await mergedRes.json() as { topic: { startEventId: string; startEventTs: number; pinned: boolean; turnCount: number } }).topic;
    expect(merged.startEventId).toBe('ev-100');
    expect(merged.startEventTs).toBe(100);
    expect(merged.pinned).toBe(true);
    expect(merged.turnCount).toBe(3);
    expect(rows.some((r) => r.id === source.id)).toBe(false);

    // Ordinary non-merge update still allows explicitly unpinning.
    const unpinRes = await post({
      topicId: target.id,
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      pinned: false,
    });
    expect(unpinRes.status).toBe(200);
    const unpinned = (await unpinRes.json() as { topic: { pinned: boolean } }).topic;
    expect(unpinned.pinned).toBe(false);
  });

  it('auto-archives unpinned topics older than 30 days or beyond 200 cap while exempting pinned and isolating users', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);
    const now = Date.now() - 5000;
    const thirtyDaysMs = RECENT_TOPIC_LIMITS.AUTO_ARCHIVE_MAX_AGE_MS;

    const pushRow = (overrides: Partial<StoredTopic> & { id: string }) => {
      rows.push({
        user_id: 'user-1',
        server_id: 'srv-1',
        server_name: 'mini',
        session_name: 'deck_cd_brain',
        project_name: 'imcodes',
        project_dir: '/repo',
        topic_key: null,
        title: overrides.id,
        summary: '',
        status: 'active',
        start_event_id: null,
        start_event_ts: null,
        end_event_id: null,
        end_event_ts: null,
        turn_count: 1,
        pinned: false,
        archived: false,
        created_at: now,
        updated_at: now,
        ...overrides,
      });
    };

    // 1) 250 unpinned + 10 pinned (all 60 days old) -> ALL 10 pinned stay unarchived, all 250 unpinned archived.
    for (let i = 0; i < 250; i += 1) {
      pushRow({ id: `old_u_${i}`, updated_at: now - 60 * 86_400_000, created_at: now - 60 * 86_400_000 });
    }
    for (let i = 0; i < 10; i += 1) {
      pushRow({ id: `old_p_${i}`, pinned: true, updated_at: now - 60 * 86_400_000, created_at: now - 60 * 86_400_000 });
    }
    // User B topic older than 30 days should NOT be touched by User A's retention.
    pushRow({ id: 'u2_old', user_id: 'user-2', updated_at: now - 60 * 86_400_000, created_at: now - 60 * 86_400_000 });

    await enforceRecentTopicRetention(db, { userId: 'user-1', now });
    expect(rows.filter((r) => r.id.startsWith('old_p_') && !r.archived)).toHaveLength(10);
    expect(rows.filter((r) => r.id.startsWith('old_u_') && r.archived)).toHaveLength(250);
    expect(rows.find((r) => r.id === 'old_u_0')?.updated_at).toBe(now - 60 * 86_400_000);
    expect(rows.find((r) => r.id === 'u2_old')?.archived).toBe(false);

    // 2) Exact age boundary: now - 30d stays unarchived, now - 30d - 1ms gets archived.
    rows.length = 0;
    pushRow({ id: 'edge_keep', updated_at: now - thirtyDaysMs });
    pushRow({ id: 'edge_archive', updated_at: now - thirtyDaysMs - 1 });
    await enforceRecentTopicRetention(db, { userId: 'user-1', now });
    expect(rows.find((r) => r.id === 'edge_keep')?.archived).toBe(false);
    expect(rows.find((r) => r.id === 'edge_archive')?.archived).toBe(true);

    // 3) Exact count boundary: 200 unpinned within 30d -> 0 archived; 201st inserted -> oldest 1 archived.
    rows.length = 0;
    for (let i = 0; i < 200; i += 1) {
      pushRow({ id: `fresh_${String(i).padStart(3, '0')}`, updated_at: now - (200 - i) * 1000 });
    }
    pushRow({ id: 'u2_keep', user_id: 'user-2', updated_at: now - 500_000 });
    await enforceRecentTopicRetention(db, { userId: 'user-1', now });
    expect(rows.filter((r) => r.id.startsWith('fresh_') && r.archived)).toHaveLength(0);

    const created201 = await recordRecentTopic(db, {
      userId: 'user-1',
      now: now + 1000,
      input: { serverId: 'srv-1', sessionName: 'deck_cd_brain', title: 'Topic 201' },
    });
    expect(created201.status).toBe('ok');
    expect(rows.find((r) => r.id === 'fresh_000')?.archived).toBe(true);
    expect(rows.find((r) => r.id === 'fresh_000')?.updated_at).toBe(now - 200_000);
    expect(rows.filter((r) => r.user_id === 'user-1' && !r.archived && !r.pinned)).toHaveLength(200);
    expect(rows.find((r) => r.id === 'u2_keep')?.archived).toBe(false);

    // 4) Unpinning a pinned topic when already at 200 unpinned archives the oldest unpinned.
    pushRow({ id: 'pin_then_unpin', pinned: true, updated_at: now });
    const unpinRes = await app.request(`${RECENT_TOPICS_API_PATH}/pin_then_unpin`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    });
    expect(unpinRes.status).toBe(200);
    expect(rows.find((r) => r.id === 'fresh_001')?.archived).toBe(true);
    expect(rows.filter((r) => r.user_id === 'user-1' && !r.archived && !r.pinned)).toHaveLength(200);

    // 5) Default GET excludes archived topics; includeArchived=true returns them.
    const defaultList = await (await app.request(`${RECENT_TOPICS_API_PATH}?pageSize=100`)).json() as { total: number; items: Array<{ id: string }> };
    expect(defaultList.total).toBe(200);
    expect(defaultList.items.some((it) => it.id === 'fresh_000')).toBe(false);
    const archivedList = await (await app.request(`${RECENT_TOPICS_API_PATH}?includeArchived=true&pageSize=100`)).json() as { total: number };
    expect(archivedList.total).toBe(202);
  });

  it('throttles retention pruning on GET reads and escapes LIKE wildcards safely in search q', async () => {
    const { db, rows } = makeInMemoryDb();
    const app = makeApp(db);
    const realNow = Date.now();

    rows.push({
      id: 'stale_1',
      user_id: 'user-1',
      server_id: 'srv-1',
      server_name: 'mini',
      session_name: 'deck_cd_brain',
      project_name: 'imcodes',
      project_dir: '/repo',
      topic_key: 'wild_100%_key\\x',
      title: '100% real_match\\path',
      summary: 'escaped search check',
      status: 'active',
      start_event_id: null,
      start_event_ts: null,
      end_event_id: null,
      end_event_ts: null,
      turn_count: 1,
      pinned: false,
      archived: false,
      created_at: realNow - 40 * 86_400_000,
      updated_at: realNow - 40 * 86_400_000,
    });
    rows.push({
      id: 'decoy_1',
      user_id: 'user-1',
      server_id: 'srv-1',
      server_name: 'mini',
      session_name: 'deck_cd_brain',
      project_name: 'imcodes',
      project_dir: '/repo',
      topic_key: 'normal-key',
      title: '100X realZmatchYpath',
      summary: 'should not match escaped wildcards',
      status: 'active',
      start_event_id: null,
      start_event_ts: null,
      end_event_id: null,
      end_event_ts: null,
      turn_count: 1,
      pinned: false,
      archived: false,
      created_at: realNow,
      updated_at: realNow,
    });

    // includeArchived=true MUST skip automatic retention pruning.
    const incArch = await (await app.request(`${RECENT_TOPICS_API_PATH}?includeArchived=true`)).json() as { total: number };
    expect(incArch.total).toBe(2);
    expect(rows.find((r) => r.id === 'stale_1')?.archived).toBe(false);

    // First default GET prunes stale_1.
    const firstDefault = await (await app.request(RECENT_TOPICS_API_PATH)).json() as { total: number; items: Array<{ id: string }> };
    expect(firstDefault.total).toBe(1);
    expect(firstDefault.items.map((x) => x.id)).toEqual(['decoy_1']);
    expect(rows.find((r) => r.id === 'stale_1')?.archived).toBe(true);

    // A stale row appearing within the 1h throttle window is NOT pruned yet.
    rows.push({
      ...rows[1]!,
      id: 'stale_throttled',
      updated_at: realNow - 40 * 86_400_000,
      created_at: realNow - 40 * 86_400_000,
    });
    await pruneExpiredRecentTopicsIfDue(db, 'user-1', realNow + 60_000);
    expect(rows.find((r) => r.id === 'stale_throttled')?.archived).toBe(false);

    // After 1h window passes, pruneExpiredRecentTopicsIfDue runs again.
    await pruneExpiredRecentTopicsIfDue(db, 'user-1', realNow + 61 * 60_000);
    expect(rows.find((r) => r.id === 'stale_throttled')?.archived).toBe(true);

    // Escaped LIKE search with %, _, \ matches ONLY the literal row (not decoy_1).
    const qWild = encodeURIComponent('100% real_match\\path');
    const searchRes = await (await app.request(`${RECENT_TOPICS_API_PATH}?includeArchived=true&q=${qWild}`)).json() as {
      total: number;
      items: Array<{ id: string }>;
    };
    expect(searchRes.total).toBe(1);
    expect(searchRes.items.map((x) => x.id)).toEqual(['stale_1']);

    // Query > MAX_QUERY_CHARS rejected with 400.
    const tooLong = await app.request(`${RECENT_TOPICS_API_PATH}?q=${'a'.repeat(RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS + 1)}`);
    expect(tooLong.status).toBe(400);
  });

  it('serializes concurrent inserts at 199 topics via per-user advisory lock and re-checks pinned/archived on outer UPDATE', async () => {
    // 1) Two concurrent inserts starting from 199 unpinned topics must end with strictly 200 unpinned (1 archived).
    const concurrent = makeInMemoryDb({ insertDelayMs: 15 });
    const now = Date.now() - 5000;
    for (let i = 0; i < 199; i += 1) {
      concurrent.rows.push({
        id: `c_${String(i).padStart(3, '0')}`,
        user_id: 'user-1',
        server_id: 'srv-1',
        server_name: 'mini',
        session_name: 'deck_cd_brain',
        project_name: 'imcodes',
        project_dir: '/repo',
        topic_key: null,
        title: `Topic ${i}`,
        summary: '',
        status: 'active',
        start_event_id: null,
        start_event_ts: null,
        end_event_id: null,
        end_event_ts: null,
        turn_count: 1,
        pinned: false,
        archived: false,
        created_at: now - (200 - i) * 1000,
        updated_at: now - (200 - i) * 1000,
      });
    }

    const [rA, rB] = await Promise.all([
      recordRecentTopic(concurrent.db, {
        userId: 'user-1',
        now: now + 1000,
        input: { serverId: 'srv-1', sessionName: 'deck_cd_brain', title: 'Concurrent A' },
      }),
      recordRecentTopic(concurrent.db, {
        userId: 'user-1',
        now: now + 1001,
        input: { serverId: 'srv-2', sessionName: 'deck_ops_brain', title: 'Concurrent B' },
      }),
    ]);
    expect(rA.status).toBe('ok');
    expect(rB.status).toBe('ok');
    expect(concurrent.rows.filter((r) => r.user_id === 'user-1' && !r.archived && !r.pinned)).toHaveLength(200);
    expect(concurrent.rows.find((r) => r.id === 'c_000')?.archived).toBe(true);
    // Advisory lock MUST precede row queries/writes.
    expect(concurrent.executedSqlLog[0]).toContain('pg_advisory_xact_lock');

    // 2) Lock order verification on update (PATCH) and delete (DELETE).
    const firstId = 'c_001';
    const app = makeApp(concurrent.db);
    concurrent.executedSqlLog.length = 0;
    const patchRes = await app.request(`${RECENT_TOPICS_API_PATH}/${firstId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pinned: true }),
    });
    expect(patchRes.status).toBe(200);
    const patchLockIdx = concurrent.executedSqlLog.findIndex((s) => s.includes('pg_advisory_xact_lock'));
    const patchForUpdateIdx = concurrent.executedSqlLog.findIndex((s) => s.includes('FOR UPDATE'));
    expect(patchLockIdx).toBeGreaterThanOrEqual(0);
    expect(patchLockIdx).toBeLessThan(patchForUpdateIdx);

    concurrent.executedSqlLog.length = 0;
    const delRes = await app.request(`${RECENT_TOPICS_API_PATH}/${firstId}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const delLockIdx = concurrent.executedSqlLog.findIndex((s) => s.includes('pg_advisory_xact_lock'));
    const delForUpdateIdx = concurrent.executedSqlLog.findIndex((s) => s.includes('FOR UPDATE'));
    expect(delLockIdx).toBeGreaterThanOrEqual(0);
    expect(delLockIdx).toBeLessThan(delForUpdateIdx);

    // 3) Outer UPDATE re-checks pinned = FALSE and archived = FALSE when a candidate is pinned concurrently.
    let raceInjected = false;
    const race = makeInMemoryDb({
      onBeforeOuterArchiveUpdate: (rs) => {
        if (raceInjected) return;
        raceInjected = true;
        const victim = rs.find((r) => r.id === 'r_000');
        if (victim) victim.pinned = true;
      },
    });
    for (let i = 0; i < 201; i += 1) {
      race.rows.push({
        id: `r_${String(i).padStart(3, '0')}`,
        user_id: 'user-1',
        server_id: 'srv-1',
        server_name: 'mini',
        session_name: 'deck_cd_brain',
        project_name: 'imcodes',
        project_dir: '/repo',
        topic_key: null,
        title: `Race ${i}`,
        summary: '',
        status: 'active',
        start_event_id: null,
        start_event_ts: null,
        end_event_id: null,
        end_event_ts: null,
        turn_count: 1,
        pinned: false,
        archived: false,
        created_at: now - (205 - i) * 1000,
        updated_at: now - (205 - i) * 1000,
      });
    }
    await enforceRecentTopicRetention(race.db, { userId: 'user-1', now });
    expect(race.rows.find((r) => r.id === 'r_000')?.pinned).toBe(true);
    expect(race.rows.find((r) => r.id === 'r_000')?.archived).toBe(false);
    expect(race.executedSqlLog.some((s) => (
      s.includes('SET archived = TRUE')
      && s.includes('AND archived = FALSE')
      && s.includes('AND pinned = FALSE')
      && s.includes('OFFSET $2')
    ))).toBe(true);
  });
});
