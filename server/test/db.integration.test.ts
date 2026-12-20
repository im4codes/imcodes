/**
 * DB integration tests — runs against a real PostgreSQL via testcontainers.
 * Full coverage of every exported query function in queries.ts.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import {
  createUser,
  getUserById,
  getUserByUsername,
  listAllUsers,
  updateUserStatus,
  deleteUser,
  countActiveAdmins,
  getSetting,
  setSetting,
  getAllSettings,
  createServer,
  getServerById,
  updateServerHeartbeat,
  updateServerStatus,
  updateServerName,
  updateServerToken,
  deleteServer,
  upsertPlatformIdentity,
  getUserByPlatformId,
  getServersByUserId,
  upsertChannelBinding,
  getChannelBinding,
  findChannelBindingByPlatformChannel,
  getDbSessionsByServer,
  upsertDbSession,
  deleteDbSession,
  updateSessionLabel,
  updateProjectName,
  updateSession,
  getQuickData,
  upsertQuickData,
  getUserPref,
  setUserPref,
  deleteUserPref,
  createSubSession,
  getSubSessionsByServer,
  getSubSessionById,
  updateSubSession,
  reorderSubSessions,
  deleteSubSession,
  upsertDiscussion,
  getDiscussionById,
  getDiscussionsByServer,
  insertDiscussionRound,
  getDiscussionRounds,
  classifySessionTextTailEvent,
  getSessionTextTailCache,
  upsertSessionTextTailCacheEvent,
  SESSION_TEXT_TAIL_CACHE_LIMIT,
  SESSION_TEXT_TAIL_TEXT_MAX_CHARS,
  type SessionTextTailCacheItem,
  upsertOrchestrationRun,
  getOrchestrationRunById,
  getActiveOrchestrationRuns,
  getOrchestrationRunsByDiscussion,
  getRecentOrchestrationRuns,
  writeAuditLog,
  type DbOrchestrationRun,
} from '../src/db/queries.js';

// ── DB lifecycle — container is managed by globalSetup ────────────────────────

let db: Database;

beforeAll(async () => {
  // TEST_DATABASE_URL is set by test/setup/integration-global.ts
  db = createDatabase(process.env.TEST_DATABASE_URL!);
  await runMigrations(db);
});

afterAll(async () => {
  await db.close();
});

// ── 1. Migration ──────────────────────────────────────────────────────────────

describe('runMigrations', () => {
  it('creates all expected tables', async () => {
    const tables = [
      'users', 'platform_identities', 'servers', 'channel_bindings',
      'platform_bots', 'api_keys', 'refresh_tokens', 'idempotency_records',
      'auth_nonces', 'audit_log', 'pending_binds', 'sessions', 'session_text_tail_cache', 'cron_jobs', 'cron_executions',
      'teams', 'team_members', 'push_subscriptions',
    ];

    for (const table of tables) {
      const row = await db.queryOne<{ oid: string | null }>(
        "SELECT to_regclass($1) AS oid",
        [`public.${table}`],
      );
      expect(row?.oid, `table ${table} should exist`).not.toBeNull();
    }
  });

  it('is idempotent — second run does not throw', async () => {
    await expect(runMigrations(db)).resolves.not.toThrow();
  });

  it('cron_jobs has target_session_name column (migration 029)', async () => {
    const col = await db.queryOne<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'cron_jobs' AND column_name = 'target_session_name'`,
      [],
    );
    expect(col).not.toBeNull();
  });

  it('cron_jobs target_session_name round-trip insert and read', async () => {
    const uid = 'mig-cron-user-' + Math.random().toString(36).slice(2);
    const sid = 'mig-cron-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await createServer(db, sid, uid, 'mig-srv', 'hash-mig');

    const jobId = 'mig-test-job-' + Math.random().toString(36).slice(2);
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, target_session_name, action, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
      [jobId, sid, uid, 'test-job', '0 9 * * *', 'proj', 'brain', 'deck_sub_abc123', '{"type":"command","command":"test"}', 'active', Date.now()],
    );

    const row = await db.queryOne<{ target_session_name: string | null }>(
      'SELECT target_session_name FROM cron_jobs WHERE id = $1',
      [jobId],
    );
    expect(row?.target_session_name).toBe('deck_sub_abc123');

    // Verify NULL works
    await db.execute('UPDATE cron_jobs SET target_session_name = NULL WHERE id = $1', [jobId]);
    const row2 = await db.queryOne<{ target_session_name: string | null }>(
      'SELECT target_session_name FROM cron_jobs WHERE id = $1',
      [jobId],
    );
    expect(row2?.target_session_name).toBeNull();

    // Cleanup
    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('cron_jobs timezone column round-trip', async () => {
    const uid = 'mig-tz-user-' + Math.random().toString(36).slice(2);
    const sid = 'mig-tz-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await createServer(db, sid, uid, 'tz-srv', 'hash-tz');

    const jobId = 'mig-tz-job-' + Math.random().toString(36).slice(2);
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, timezone, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)`,
      [jobId, sid, uid, 'tz-job', '0 9 * * *', 'proj', 'brain', '{"type":"command","command":"test"}', 'Asia/Shanghai', 'active', Date.now()],
    );

    const row = await db.queryOne<{ timezone: string | null }>(
      'SELECT timezone FROM cron_jobs WHERE id = $1',
      [jobId],
    );
    expect(row?.timezone).toBe('Asia/Shanghai');

    // NULL timezone (server default)
    await db.execute('UPDATE cron_jobs SET timezone = NULL WHERE id = $1', [jobId]);
    const row2 = await db.queryOne<{ timezone: string | null }>(
      'SELECT timezone FROM cron_jobs WHERE id = $1',
      [jobId],
    );
    expect(row2?.timezone).toBeNull();

    await db.execute('DELETE FROM cron_jobs WHERE id = $1', [jobId]);
  });

  it('audit_log includes auth observability columns (migration 034)', async () => {
    for (const column of ['platform', 'app_version', 'bundle_version', 'outcome_code']) {
      const col = await db.queryOne<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
         WHERE table_name = 'audit_log' AND column_name = $1`,
        [column],
      );
      expect(col, `audit_log should include ${column}`).not.toBeNull();
    }
  });

  it('shared_context_embeddings exists with either pgvector or JSON fallback column (migration 038)', async () => {
    const table = await db.queryOne<{ oid: string | null }>(
      "SELECT to_regclass($1) AS oid",
      ['public.shared_context_embeddings'],
    );
    expect(table?.oid).not.toBeNull();

    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_name = 'shared_context_embeddings'`,
      [],
    );
    const names = new Set(columns.map((row) => row.column_name));
    expect(names.has('embedding') || names.has('embedding_json')).toBe(true);
    expect(names.has('source_kind')).toBe(true);
    expect(names.has('source_id')).toBe(true);
  });

  it('pg_trgm extension is enabled (migration 040)', async () => {
    const ext = await db.queryOne<{ extname: string }>(
      "SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'",
      [],
    );
    expect(ext?.extname).toBe('pg_trgm');
  });

  it('shared_context_projections drops legacy trigram/HNSW indexes and has active partial + cursor B-trees (migration 158)', async () => {
    const indexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE tablename IN ('shared_context_projections', 'shared_context_embeddings')
         AND indexname IN (
           'idx_shared_context_projections_active_user_proj',
           'idx_shared_context_projections_updated_id',
           'idx_shared_context_projections_summary_trgm',
           'idx_shared_context_embeddings_hnsw'
         )`,
      [],
    );
    const names = new Set(indexes.map((r) => r.indexname));
    expect(names.has('idx_shared_context_projections_active_user_proj')).toBe(true);
    expect(names.has('idx_shared_context_projections_updated_id')).toBe(true);
    expect(names.has('idx_shared_context_projections_summary_trgm')).toBe(false);
    expect(names.has('idx_shared_context_embeddings_hnsw')).toBe(false);
  });

  it('shared_context_projections has hit_count, last_used_at, status columns (migration 041)', async () => {
    const columns = await db.query<{ column_name: string; column_default: string | null }>(
      `SELECT column_name, column_default
       FROM information_schema.columns
       WHERE table_name = 'shared_context_projections'
         AND column_name IN ('hit_count', 'last_used_at', 'status')`,
      [],
    );
    const byName = new Map(columns.map((c) => [c.column_name, c.column_default]));
    expect(byName.has('hit_count')).toBe(true);
    expect(byName.has('last_used_at')).toBe(true);
    expect(byName.has('status')).toBe(true);
    // Verify defaults
    expect(byName.get('hit_count')).toContain('0');
    expect(byName.get('status')).toContain('active');
  });

  it('shared_context_projections has status index (migration 041)', async () => {
    const idx = await db.queryOne<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE tablename = 'shared_context_projections'
         AND indexname = 'idx_shared_context_projections_status'`,
      [],
    );
    expect(idx?.indexname).toBe('idx_shared_context_projections_status');
  });

  it('session_text_tail_cache has updated_at index (migration 043)', async () => {
    const idx = await db.queryOne<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE tablename = 'session_text_tail_cache'
         AND indexname = 'idx_session_text_tail_cache_updated_at'`,
      [],
    );
    expect(idx?.indexname).toBe('idx_session_text_tail_cache_updated_at');
  });

  it('cron_jobs and cron_executions have dispatch scheduler indexes (migration 109)', async () => {
    const jobsIdx = await db.queryOne<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE tablename = 'cron_jobs'
         AND indexname = 'idx_cron_jobs_active_next_run'`,
      [],
    );
    expect(jobsIdx?.indexname).toBe('idx_cron_jobs_active_next_run');
    expect(jobsIdx?.indexdef).toContain("WHERE (status = 'active'::text)");

    const execIdx = await db.queryOne<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE tablename = 'cron_executions'
         AND indexname = 'idx_cron_executions_status_created'`,
      [],
    );
    expect(execIdx?.indexname).toBe('idx_cron_executions_status_created');
    expect(execIdx?.indexdef).toContain('(status, created_at)');
  });
});

// ── 2. Database wrapper ─────────────────────────────────────────────────────

describe('Database wrapper', () => {
  it('.queryOne() returns null for missing row', async () => {
    const row = await db.queryOne('SELECT * FROM users WHERE id = $1', ['no-such-id']);
    expect(row).toBeNull();
  });

  it('.execute() returns changes count', async () => {
    const result = await db.execute(
      'INSERT INTO users (id, created_at) VALUES ($1, $2)',
      ['wrapper-test-user', Date.now()],
    );
    expect(result.changes).toBe(1);
  });

  it('.query() returns all matching rows', async () => {
    const userId = 'alltest-' + Math.random().toString(36).slice(2);
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [userId, Date.now()]);

    const rows = await db.query<{ id: string }>(
      'SELECT * FROM users WHERE id = $1',
      [userId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(userId);
  });
});

describe('session_text_tail_cache', () => {
  const serverId = `tail-srv-${Math.random().toString(36).slice(2)}`;
  const userId = `tail-user-${Math.random().toString(36).slice(2)}`;
  const sessionName = `deck_tail_${Math.random().toString(36).slice(2)}`;

  beforeAll(async () => {
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'tail-server', 'hash-tail');
  });

  it('classifies only completed non-empty text events', () => {
    expect(classifySessionTextTailEvent({
      eventId: 'e-user',
      sessionId: sessionName,
      ts: 1,
      type: 'user.message',
      payload: { text: 'hello' },
      source: 'daemon',
      confidence: 'high',
    })).toEqual({
      sessionName,
      item: {
        eventId: 'e-user',
        ts: 1,
        type: 'user.message',
        text: 'hello',
        source: 'daemon',
        confidence: 'high',
      },
    });

    expect(classifySessionTextTailEvent({
      eventId: 'e-stream',
      sessionId: sessionName,
      ts: 2,
      type: 'assistant.text',
      payload: { text: 'partial', streaming: true },
    })).toBeNull();

    expect(classifySessionTextTailEvent({
      eventId: 'e-empty',
      sessionId: sessionName,
      ts: 3,
      type: 'assistant.text',
      payload: { text: '   ' },
    })).toBeNull();

    expect(classifySessionTextTailEvent({
      eventId: 'e-tool',
      sessionId: sessionName,
      ts: 4,
      type: 'tool.call',
      payload: { text: 'nope' },
    })).toBeNull();
  });

  it('overwrites by eventId and retains only the newest 50 cached entries', async () => {
    await db.execute('DELETE FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2', [serverId, sessionName]);

    for (let i = 1; i <= SESSION_TEXT_TAIL_CACHE_LIMIT + 5; i++) {
      await upsertSessionTextTailCacheEvent(db, serverId, {
        eventId: `e-${i}`,
        sessionId: sessionName,
        ts: i,
        type: i % 2 === 0 ? 'assistant.text' : 'user.message',
        payload: { text: `message ${i}` },
      });
    }

    await upsertSessionTextTailCacheEvent(db, serverId, {
      eventId: `e-${SESSION_TEXT_TAIL_CACHE_LIMIT + 5}`,
      sessionId: sessionName,
      ts: SESSION_TEXT_TAIL_CACHE_LIMIT + 5,
      type: 'assistant.text',
      payload: { text: 'updated latest message' },
      source: 'daemon',
      confidence: 'high',
    });

    const events = await getSessionTextTailCache(db, serverId, sessionName);
    expect(events).toHaveLength(SESSION_TEXT_TAIL_CACHE_LIMIT);
    expect(events[0]?.eventId).toBe('e-6');
    expect(events.at(-1)).toEqual({
      eventId: `e-${SESSION_TEXT_TAIL_CACHE_LIMIT + 5}`,
      ts: SESSION_TEXT_TAIL_CACHE_LIMIT + 5,
      type: 'assistant.text',
      text: 'updated latest message',
      source: 'daemon',
      confidence: 'high',
    });
  });

  it('treats malformed rows as empty and rebuilds from the current event', async () => {
    const malformedSession = `${sessionName}-malformed`;
    await db.execute('DELETE FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2', [serverId, malformedSession]);
    await db.execute(
      `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW())`,
      [serverId, malformedSession, JSON.stringify({ bad: true }), 123],
    );

    await upsertSessionTextTailCacheEvent(db, serverId, {
      eventId: 'e-rebuild',
      sessionId: malformedSession,
      ts: 999,
      type: 'assistant.text',
      payload: { text: 'rebuilt' },
    });

    await expect(getSessionTextTailCache(db, serverId, malformedSession)).resolves.toEqual([
      {
        eventId: 'e-rebuild',
        ts: 999,
        type: 'assistant.text',
        text: 'rebuilt',
      },
    ]);
  });

  it('handles concurrent upserts, equal-ts tie-breaks, and updates latest_ts atomically', async () => {
    const concurrentSession = `${sessionName}-concurrent`;
    await db.execute('DELETE FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2', [serverId, concurrentSession]);

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        upsertSessionTextTailCacheEvent(db, serverId, {
          eventId: `c-${String(idx).padStart(2, '0')}`,
          sessionId: concurrentSession,
          ts: 1000 + Math.floor(idx / 3),
          type: idx % 2 === 0 ? 'user.message' : 'assistant.text',
          payload: { text: `concurrent ${idx}` },
        })),
    );

    const events = await getSessionTextTailCache(db, serverId, concurrentSession);
    expect(events).toHaveLength(12);
    expect(events.map((e) => e.eventId)).toEqual(
      Array.from({ length: 12 }, (_, idx) => `c-${String(idx).padStart(2, '0')}`),
    );

    // Overwriting the highest-ts event with an earlier ts must lower latest_ts accurately.
    await upsertSessionTextTailCacheEvent(db, serverId, {
      eventId: 'c-11',
      sessionId: concurrentSession,
      ts: 500,
      type: 'assistant.text',
      payload: { text: 'moved earlier' },
    });
    const row = await db.queryOne<{ latest_ts: number }>(
      'SELECT latest_ts FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2',
      [serverId, concurrentSession],
    );
    expect(row?.latest_ts).toBe(1003);
  });

  it('matches legacy JS parse+Map+localeCompare+slice merge semantics across differential counterexamples and bounds', async () => {
    const legacyParse = (raw: unknown): SessionTextTailCacheItem[] => {
      if (!Array.isArray(raw)) return [];
      const items: SessionTextTailCacheItem[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') return [];
        const r = entry as Record<string, unknown>;
        if (
          typeof r.eventId !== 'string'
          || typeof r.ts !== 'number'
          || (r.type !== 'user.message' && r.type !== 'assistant.text')
          || typeof r.text !== 'string'
        ) {
          return [];
        }
        const trimmed = r.text.trim();
        if (!trimmed) return [];
        const text = trimmed.length > SESSION_TEXT_TAIL_TEXT_MAX_CHARS
          ? trimmed.slice(0, SESSION_TEXT_TAIL_TEXT_MAX_CHARS)
          : trimmed;
        const item: SessionTextTailCacheItem = { eventId: r.eventId, ts: r.ts, type: r.type, text };
        if (typeof r.source === 'string' && r.source.trim()) item.source = r.source.trim();
        if (typeof r.confidence === 'string' && r.confidence.trim()) item.confidence = r.confidence.trim();
        items.push(item);
      }
      return items;
    };

    const legacyMerge = (rawExisting: unknown, rawIncoming: Record<string, unknown>): SessionTextTailCacheItem[] => {
      const parsedExisting = legacyParse(rawExisting);
      const classified = classifySessionTextTailEvent(rawIncoming)!;
      const deduped = new Map<string, SessionTextTailCacheItem>();
      for (const item of parsedExisting) deduped.set(item.eventId, item);
      deduped.set(classified.item.eventId, classified.item);
      const merged = [...deduped.values()].sort((a, b) => {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return a.eventId.localeCompare(b.eventId);
      });
      return merged.length > SESSION_TEXT_TAIL_CACHE_LIMIT
        ? merged.slice(merged.length - SESSION_TEXT_TAIL_CACHE_LIMIT)
        : merged;
    };

    const cases: Array<{ name: string; existing: unknown; incoming: Omit<Record<string, unknown>, 'sessionId'> }> = [
      {
        name: 'same-ts mixed case and non-ASCII localeCompare ordering',
        existing: [
          { eventId: 'A', ts: 100, type: 'assistant.text', text: 'upper A' },
          { eventId: 'a', ts: 100, type: 'assistant.text', text: 'lower a' },
          { eventId: 'é', ts: 100, type: 'user.message', text: 'accent e' },
          { eventId: 'e', ts: 100, type: 'user.message', text: 'plain e' },
          { eventId: '中', ts: 100, type: 'assistant.text', text: 'cjk' },
        ],
        incoming: { eventId: 'z-new', ts: 200, type: 'assistant.text', payload: { text: 'incoming' } },
      },
      {
        name: 'same-ts mixed case cutoff at 50-item limit',
        existing: [
          { eventId: 'a', ts: 100, type: 'user.message', text: 'lower-a-first-in-localeCompare' },
          { eventId: 'A', ts: 100, type: 'user.message', text: 'upper-A-kept' },
          ...Array.from({ length: 48 }, (_, i) => ({
            eventId: `keep-${String(i).padStart(2, '0')}`,
            ts: 200 + i,
            type: 'assistant.text',
            text: `msg-${i}`,
          })),
        ],
        incoming: { eventId: 'z-cap', ts: 999, type: 'assistant.text', payload: { text: 'triggers cutoff' } },
      },
      {
        name: 'duplicate eventIds already present inside existing array keep last existing then incoming',
        existing: [
          { eventId: 'dup', ts: 10, type: 'assistant.text', text: 'first' },
          { eventId: 'other', ts: 20, type: 'user.message', text: 'middle' },
          { eventId: 'dup', ts: 30, type: 'assistant.text', text: 'last' },
        ],
        incoming: { eventId: 'z-new', ts: 40, type: 'assistant.text', payload: { text: 'fresh' } },
      },
      {
        name: 'duplicate existing eventIds overwritten by incoming',
        existing: [
          { eventId: 'dup', ts: 50, type: 'assistant.text', text: 'first' },
          { eventId: 'dup', ts: 60, type: 'assistant.text', text: 'second' },
        ],
        incoming: { eventId: 'dup', ts: 25, type: 'assistant.text', payload: { text: 'incoming lower ts' } },
      },
      {
        name: 'missing ts in existing array resets corrupt cache cleanly',
        existing: [{ eventId: 'bad', type: 'assistant.text', text: 'bad old item' }],
        incoming: { eventId: 'z-recover', ts: 500, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'missing eventId / null type / non-object / float ts in existing resets corrupt cache cleanly',
        existing: [
          { eventId: 'ok', ts: 10, type: 'user.message', text: 'ok' },
          { eventId: null, ts: 11, type: 'user.message', text: 'null id' },
        ],
        incoming: { eventId: 'z-recover-null', ts: 501, type: 'user.message', payload: { text: 'recovered' } },
      },
      {
        name: 'float ts in existing element matches legacy number check and preserves item',
        existing: [
          { eventId: 'float-ts', ts: 12.5, type: 'assistant.text', text: 'float ts' },
        ],
        incoming: { eventId: 'z-after-float', ts: 502, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'unknown type / wrong text type / string ts / non-object array element resets cache cleanly',
        existing: [
          { eventId: 'ok', ts: 10, type: 'user.message', text: 'ok' },
          { eventId: 'bad-type', ts: 11, type: 'tool.call', text: 'bad type' },
        ],
        incoming: { eventId: 'z-recover-type', ts: 503, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'wrong text type in existing resets cache cleanly',
        existing: [
          { eventId: 'bad-text', ts: 11, type: 'assistant.text', text: 123 },
        ],
        incoming: { eventId: 'z-recover-text-type', ts: 504, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'string ts in existing resets cache cleanly',
        existing: [
          { eventId: 'bad-ts-str', ts: '11', type: 'assistant.text', text: 'string ts' },
        ],
        incoming: { eventId: 'z-recover-ts-str', ts: 505, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'non-object array element in existing resets cache cleanly',
        existing: [
          { eventId: 'ok', ts: 10, type: 'user.message', text: 'ok' },
          null,
        ],
        incoming: { eventId: 'z-recover-non-obj', ts: 506, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'unicode whitespace-only existing item resets corrupt cache cleanly',
        existing: [
          { eventId: 'ws', ts: 10, type: 'assistant.text', text: '\t\n\u00a0\u3000\ufeff' },
        ],
        incoming: { eventId: 'z-recover-ws', ts: 503, type: 'assistant.text', payload: { text: 'recovered' } },
      },
      {
        name: 'unicode whitespace trimming, 1024-char truncation, source/confidence normalization, extra field stripping',
        existing: [
          {
            eventId: 'norm-1',
            ts: 50,
            type: 'assistant.text',
            text: `\u00a0\t ${'x'.repeat(1100)} \u3000\n`,
            source: '  daemon  ',
            confidence: '   ',
            extraNoise: 'drop-me',
          },
        ],
        incoming: {
          eventId: 'norm-2',
          ts: 60,
          type: 'user.message',
          payload: { text: `\ufeff  ${'y'.repeat(1100)} \t` },
          source: ' web ',
          confidence: ' high ',
        },
      },
      {
        name: 'canonical equivalent NFC before NFD at same ts preserves insertion order without deterministic tie-break',
        existing: [
          { eventId: '\u00e9', ts: 100, type: 'assistant.text', text: 'nfc-first' },
          { eventId: 'e\u0301', ts: 100, type: 'assistant.text', text: 'nfd-second' },
        ],
        incoming: { eventId: 'z-next', ts: 200, type: 'assistant.text', payload: { text: 'next' } },
      },
      {
        name: 'canonical equivalent NFD before NFC at same ts preserves insertion order without deterministic tie-break',
        existing: [
          { eventId: 'e\u0301', ts: 100, type: 'assistant.text', text: 'nfd-first' },
          { eventId: '\u00e9', ts: 100, type: 'assistant.text', text: 'nfc-second' },
        ],
        incoming: { eventId: 'z-next', ts: 200, type: 'assistant.text', payload: { text: 'next' } },
      },
      {
        name: 'canonical equivalent eventIds remain distinct Map keys at 50-item cutoff',
        existing: [
          { eventId: '\u00e9', ts: 100, type: 'assistant.text', text: 'nfc-evicted' },
          { eventId: 'e\u0301', ts: 100, type: 'assistant.text', text: 'nfd-kept' },
          ...Array.from({ length: 48 }, (_, idx) => ({
            eventId: `keep-${idx}`,
            ts: 200 + idx,
            type: 'assistant.text',
            text: `msg-${idx}`,
          })),
        ],
        incoming: { eventId: 'keep-48', ts: 300, type: 'assistant.text', payload: { text: 'msg-48' } },
      },
      {
        name: 'combining-mark reordering, angstrom, and zero-weight codepoint equivalence preserve insertion order',
        existing: [
          { eventId: 'a\u0323\u0301', ts: 100, type: 'assistant.text', text: 'under-then-acute' },
          { eventId: 'a\u0301\u0323', ts: 100, type: 'assistant.text', text: 'acute-then-under' },
          { eventId: '\u212b', ts: 200, type: 'assistant.text', text: 'angstrom-sign' },
          { eventId: 'A\u030a', ts: 200, type: 'assistant.text', text: 'A-ring-nfd' },
          { eventId: '\u00c5', ts: 200, type: 'assistant.text', text: 'A-ring-nfc' },
          { eventId: 'a\u200bb', ts: 300, type: 'assistant.text', text: 'zwsp' },
          { eventId: 'ab', ts: 300, type: 'assistant.text', text: 'plain' },
        ],
        incoming: { eventId: 'z-tail', ts: 400, type: 'assistant.text', payload: { text: 'tail' } },
      },
      {
        name: 'UTF-16 code-unit 1024 truncation on existing astral emoji text (512 emojis = 1024 UTF-16 units)',
        existing: [
          { eventId: 'emoji-600', ts: 50, type: 'assistant.text', text: '😀'.repeat(600) },
          { eventId: 'mixed-emoji', ts: 60, type: 'user.message', text: `${'a'.repeat(10)}${'😀'.repeat(600)}` },
        ],
        incoming: { eventId: 'emoji-in', ts: 70, type: 'assistant.text', payload: { text: '😀'.repeat(600) } },
      },
    ];

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const diffSession = `${sessionName}-diff-${i}`;
      await db.execute('DELETE FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2', [serverId, diffSession]);
      await db.execute(
        `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
         VALUES ($1, $2, $3::jsonb, $4, NOW())`,
        [serverId, diffSession, JSON.stringify(c.existing), 1],
      );

      const fullIncoming = { ...c.incoming, sessionId: diffSession };
      const expectedEvents = legacyMerge(c.existing, fullIncoming);
      const expectedLatestTs = expectedEvents.at(-1)?.ts ?? null;

      await upsertSessionTextTailCacheEvent(db, serverId, fullIncoming);

      const actualEvents = await getSessionTextTailCache(db, serverId, diffSession);
      const rawRow = await db.queryOne<{ events: unknown; latest_ts: number | null }>(
        'SELECT events, latest_ts FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2',
        [serverId, diffSession],
      );

      expect(actualEvents, `case=${c.name} getSessionTextTailCache`).toEqual(expectedEvents);
      expect(rawRow?.events, `case=${c.name} stored jsonb`).toEqual(expectedEvents);
      expect(rawRow?.latest_ts, `case=${c.name} latest_ts`).toBe(expectedLatestTs);
    }

    // Surrogate-pair boundary on existing element: stops at 1023 UTF-16 units instead of splitting into an invalid lone JSONB surrogate.
    const surrogateSession = `${sessionName}-surrogate-boundary`;
    await db.execute('DELETE FROM session_text_tail_cache WHERE server_id = $1 AND session_name = $2', [serverId, surrogateSession]);
    await db.execute(
      `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW())`,
      [serverId, surrogateSession, JSON.stringify([{ eventId: 'surr-1', ts: 50, type: 'assistant.text', text: `${'a'.repeat(1023)}😀` }]), 50],
    );
    await upsertSessionTextTailCacheEvent(db, serverId, {
      eventId: 'surr-2',
      sessionId: surrogateSession,
      ts: 60,
      type: 'assistant.text',
      payload: { text: 'ok' },
    });
    const surrogateEvents = await getSessionTextTailCache(db, serverId, surrogateSession);
    expect(surrogateEvents.map((e) => [e.eventId, e.text.length])).toEqual([
      ['surr-1', 1023],
      ['surr-2', 2],
    ]);
  });

  it('recovers automatically when session_text_tail_icu collation is missing', async () => {
    const serverId = 'srv-tail-collation-recover-' + Math.random().toString(36).slice(2);
    const sessionName = 'recover-session';
    await db.execute(
      `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW())`,
      [serverId, sessionName, JSON.stringify([{ eventId: '\u00e9', ts: 10, type: 'assistant.text', text: 'first' }]), 10],
    );

    await db.execute('DROP COLLATION IF EXISTS session_text_tail_icu');
    await upsertSessionTextTailCacheEvent(db, serverId, {
      eventId: 'e\u0301',
      sessionId: sessionName,
      ts: 10,
      type: 'assistant.text',
      payload: { text: 'second' },
    });

    const events = await getSessionTextTailCache(db, serverId, sessionName);
    expect(events.map((e) => e.eventId)).toEqual(['\u00e9', 'e\u0301']);
    const collRow = await db.queryOne<{ collname: string }>(
      "SELECT collname FROM pg_collation WHERE collname = 'session_text_tail_icu'",
    );
    expect(collRow?.collname).toBe('session_text_tail_icu');
  });
});

// ── 3. ON CONFLICT ────────────────────────────────────────────────────────────

describe('ON CONFLICT', () => {
  it('DO NOTHING silently ignores duplicate', async () => {
    const id = 'conflict-test-' + Math.random().toString(36).slice(2);
    await db.execute('INSERT INTO users (id, created_at) VALUES ($1, $2)', [id, Date.now()]);

    // Second insert should not throw
    const result = await db.execute(
      'INSERT INTO users (id, created_at) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING',
      [id, Date.now()],
    );
    expect(result.changes).toBe(0); // nothing inserted
  });

  it('DO UPDATE upserts correctly', async () => {
    const userId = 'upsert-user-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);

    const data1 = JSON.stringify({ history: ['a'], commands: [], phrases: [] });
    const data2 = JSON.stringify({ history: ['b'], commands: [], phrases: [] });
    const now = Date.now();

    await db.execute(
      'INSERT INTO user_quick_data (user_id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at',
      [userId, data1, now],
    );

    // Upsert again — should update
    await db.execute(
      'INSERT INTO user_quick_data (user_id, data, updated_at) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at',
      [userId, data2, now + 1],
    );

    const row = await db.queryOne<{ data: string }>(
      'SELECT data FROM user_quick_data WHERE user_id = $1',
      [userId],
    );
    expect(JSON.parse(row!.data).history).toEqual(['b']);
  });
});

// ── 4. queries.ts helpers ─────────────────────────────────────────────────────

describe('queries.ts', () => {
  let userId: string;
  let serverId: string;

  beforeAll(async () => {
    userId = 'qtest-user-' + Math.random().toString(36).slice(2);
    serverId = 'qtest-server-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'test-server', 'hash-abc');
  });

  it('createUser / getUserById roundtrip', async () => {
    const u2 = 'qtest2-' + Math.random().toString(36).slice(2);
    await createUser(db, u2);
    const fetched = await getUserById(db, u2);
    expect(fetched?.id).toBe(u2);
    expect(fetched?.created_at).toBeGreaterThan(0);
  });

  it('getUserById returns null for unknown id', async () => {
    expect(await getUserById(db, 'does-not-exist')).toBeNull();
  });

  it('createServer / getServerById roundtrip', async () => {
    const s = await getServerById(db, serverId);
    expect(s?.id).toBe(serverId);
    expect(s?.user_id).toBe(userId);
    expect(s?.token_hash).toBe('hash-abc');
    expect(s?.status).toBe('offline');
  });

  it('updateServerHeartbeat changes status to online', async () => {
    await updateServerHeartbeat(db, serverId);
    const s = await getServerById(db, serverId);
    expect(s?.status).toBe('online');
    expect(s?.last_heartbeat_at).toBeGreaterThan(0);
  });

  it('getServersByUserId returns owned servers', async () => {
    const servers = await getServersByUserId(db, userId);
    expect(servers.some((s) => s.id === serverId)).toBe(true);
  });

  it('getUserByUsername roundtrip', async () => {
    const uid = 'uname-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await db.execute('UPDATE users SET username = $1 WHERE id = $2', ['testuser_' + uid, uid]);
    const fetched = await getUserByUsername(db, 'testuser_' + uid);
    expect(fetched?.id).toBe(uid);
    expect(await getUserByUsername(db, 'nonexistent-user')).toBeNull();
  });

  it('listAllUsers returns all users', async () => {
    const users = await listAllUsers(db);
    expect(users.length).toBeGreaterThan(0);
  });

  it('updateUserStatus changes user status', async () => {
    const uid = 'status-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await updateUserStatus(db, uid, 'disabled');
    const u = await getUserById(db, uid);
    expect(u?.status).toBe('disabled');
    await updateUserStatus(db, uid, 'active');
    const u2 = await getUserById(db, uid);
    expect(u2?.status).toBe('active');
  });

  it('deleteUser cascades credentials', async () => {
    const uid = 'del-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await deleteUser(db, uid);
    expect(await getUserById(db, uid)).toBeNull();
  });

  it('deleteUser does not prematurely commit when invoked inside an outer transaction that rolls back', async () => {
    const uid = 'del-nested-rb-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await expect(db.transaction(async (tx) => {
      await deleteUser(tx, uid);
      expect(await getUserById(tx, uid)).toBeNull();
      throw new Error('force_outer_rollback');
    })).rejects.toThrow('force_outer_rollback');

    expect(await getUserById(db, uid)).not.toBeNull();
    await deleteUser(db, uid);
    expect(await getUserById(db, uid)).toBeNull();
  });

  it('countActiveAdmins returns correct count', async () => {
    const uid = 'admin-cnt-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await db.execute('UPDATE users SET is_admin = TRUE, status = $1 WHERE id = $2', ['active', uid]);
    const cnt = await countActiveAdmins(db);
    expect(cnt).toBeGreaterThanOrEqual(1);
  });

  it('getSetting / setSetting / getAllSettings roundtrip', async () => {
    const key = 'test_key_' + Math.random().toString(36).slice(2);
    expect(await getSetting(db, key)).toBeNull();
    await setSetting(db, key, 'hello');
    expect(await getSetting(db, key)).toBe('hello');
    await setSetting(db, key, 'updated');
    expect(await getSetting(db, key)).toBe('updated');
    const all = await getAllSettings(db);
    expect(all[key]).toBe('updated');
  });

  it('updateServerStatus changes status', async () => {
    await updateServerStatus(db, serverId, 'offline');
    const s = await getServerById(db, serverId);
    expect(s?.status).toBe('offline');
  });

  it('updateServerName changes name', async () => {
    const ok = await updateServerName(db, serverId, userId, 'renamed-server');
    expect(ok).toBe(true);
    const s = await getServerById(db, serverId);
    expect(s?.name).toBe('renamed-server');
    // Wrong userId should fail
    const notOk = await updateServerName(db, serverId, 'wrong-user', 'bad-name');
    expect(notOk).toBe(false);
  });

  it('updateServerToken updates token hash', async () => {
    const ok = await updateServerToken(db, serverId, userId, 'new-hash', 'token-updated-server');
    expect(ok).toBe(true);
    const s = await getServerById(db, serverId);
    expect(s?.token_hash).toBe('new-hash');
    expect(s?.name).toBe('token-updated-server');
  });

  it('updateServerHeartbeat with daemonVersion', async () => {
    await updateServerHeartbeat(db, serverId, '1.2.3');
    const s = await getServerById(db, serverId);
    expect(s?.daemon_version).toBe('1.2.3');
    expect(s?.status).toBe('online');
  });

  it('deleteServer cascades and returns boolean', async () => {
    const sid = 'del-srv-' + Math.random().toString(36).slice(2);
    await createServer(db, sid, userId, 'to-delete', 'hash-del');
    const now = Date.now();
    await db.execute(
      `INSERT INTO cron_jobs (id, server_id, user_id, name, cron_expr, project_name, target_role, action, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      ['cron-' + sid, sid, userId, 'job', '0 * * * *', 'proj', 'brain', '{}', 'active', now, now],
    );
    await db.execute(
      `INSERT INTO controlled_node_enrollments_v2 (
         ticket_hash, code_hash, owner_user_id, os, arch, artifact_sha256, encrypted_code,
         ticket_expires_at, expires_at, created_at, used_at, redeemed_server_id, install_id, node_token_hash
       ) VALUES ($1, $2, $3, 'linux', 'x64', $4, 'enc', $5, $5, $5, $5, $6, 'inst-1', 'tok-hash-1')`,
      ['th-' + sid, 'ch-' + sid, userId, 'a'.repeat(64), now + 60_000, sid],
    );
    const ok = await deleteServer(db, sid, userId);
    expect(ok).toBe(true);
    expect(await getServerById(db, sid)).toBeNull();
    const notOk = await deleteServer(db, sid, userId);
    expect(notOk).toBe(false);
  });

  it('upsertPlatformIdentity DO NOTHING on duplicate', async () => {
    const pid = 'plat-' + Math.random().toString(36).slice(2);
    await upsertPlatformIdentity(db, pid, userId, 'discord', 'disc-user-1');
    // Second call with different id but same (platform, platform_user_id) — should not throw
    await expect(
      upsertPlatformIdentity(db, 'other-id', userId, 'discord', 'disc-user-1'),
    ).resolves.not.toThrow();

    // Only one row for that platform_user_id
    const u = await getUserByPlatformId(db, 'discord', 'disc-user-1');
    expect(u?.id).toBe(userId);
  });
});

// ── 5. Channel bindings ───────────────────────────────────────────────────────

describe('channel bindings', () => {
  let userId: string;
  let serverId: string;
  const botId = 'cb-bot-' + Math.random().toString(36).slice(2);

  beforeAll(async () => {
    userId = 'cb-user-' + Math.random().toString(36).slice(2);
    serverId = 'cb-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'cb-server', 'hash-cb');
    // Create a platform bot to satisfy FK constraint on channel_bindings
    const now = Date.now();
    await db.execute(
      'INSERT INTO platform_bots (id, user_id, platform, label, config_encrypted, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [botId, userId, 'discord', 'test-bot', 'encrypted', now, now],
    );
  });

  it('upsertChannelBinding / getChannelBinding roundtrip', async () => {
    const bid = 'bind-' + Math.random().toString(36).slice(2);
    await upsertChannelBinding(db, bid, serverId, 'discord', 'ch-123', 'session', 'brain', botId);
    const b = await getChannelBinding(db, 'discord', 'ch-123', serverId);
    expect(b?.binding_type).toBe('session');
    expect(b?.target).toBe('brain');
  });

  it('findChannelBindingByPlatformChannel works', async () => {
    const b = await findChannelBindingByPlatformChannel(db, 'discord', 'ch-123', botId);
    expect(b?.server_id).toBe(serverId);
    expect(await findChannelBindingByPlatformChannel(db, 'discord', 'ch-123', 'wrong-bot')).toBeNull();
  });

  it('upsertChannelBinding updates on conflict', async () => {
    await upsertChannelBinding(db, 'new-id', serverId, 'discord', 'ch-123', 'project', 'w1', botId);
    const b = await findChannelBindingByPlatformChannel(db, 'discord', 'ch-123', botId);
    expect(b?.binding_type).toBe('project');
    expect(b?.target).toBe('w1');
  });
});

// ── 6. Sessions ──────────────────────────────────────────────────────────────

describe('sessions', () => {
  let userId: string;
  let serverId: string;

  beforeAll(async () => {
    userId = 'sess-user-' + Math.random().toString(36).slice(2);
    serverId = 'sess-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'sess-server', 'hash-sess');
  });

  it('upsertDbSession / getDbSessionsByServer roundtrip', async () => {
    await upsertDbSession(db, 'sid-1', serverId, 'deck_proj_brain', 'myproj', 'brain', 'claude-code', '/home/dev', 'running');
    const sessions = await getDbSessionsByServer(db, serverId);
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.project_name).toBe('myproj');
    expect(s?.agent_type).toBe('claude-code');
  });

  it('upsertDbSession updates on conflict', async () => {
    await upsertDbSession(db, 'sid-1', serverId, 'deck_proj_brain', 'myproj', 'brain', 'claude-code', '/home/dev', 'idle');
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.state).toBe('idle');
  });

  it('upsertDbSession preserves an existing label when a later sync omits it', async () => {
    await upsertDbSession(db, 'sid-keep-label', serverId, 'deck_proj_brain', 'myproj', 'brain', 'claude-code', '/home/dev', 'idle', 'Readable Main');
    await upsertDbSession(db, 'sid-1', serverId, 'deck_proj_brain', 'myproj', 'brain', 'claude-code', '/home/dev', 'running');
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find((session) => session.name === 'deck_proj_brain');
    expect(s?.label).toBe('Readable Main');
    expect(s?.state).toBe('running');
  });

  it('updateSessionLabel sets label', async () => {
    await updateSessionLabel(db, serverId, 'deck_proj_brain', 'My Project');
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.label).toBe('My Project');
  });

  it('updateProjectName sets project_name', async () => {
    await updateProjectName(db, serverId, 'deck_proj_brain', 'new-proj');
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.project_name).toBe('new-proj');
  });

  it('updateSession sets description and project_dir', async () => {
    await updateSession(db, serverId, 'deck_proj_brain', { description: 'A test persona', project_dir: '/home/new' });
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.description).toBe('A test persona');
    expect(s?.project_dir).toBe('/home/new');
  });

  it('updateSession sets label without affecting other fields', async () => {
    await updateSession(db, serverId, 'deck_proj_brain', { label: 'Updated Label' });
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_proj_brain');
    expect(s?.label).toBe('Updated Label');
    expect(s?.description).toBe('A test persona'); // unchanged from previous test
  });

  it('updateSubSession sets description and cwd', async () => {
    await createSubSession(db, 'desc-sub-1', serverId, 'shell', null, '/old/path', 'test-sub', null);
    await updateSubSession(db, 'desc-sub-1', serverId, { description: 'Shell persona', cwd: '/new/path' });
    const sub = await getSubSessionById(db, 'desc-sub-1', serverId);
    expect(sub?.description).toBe('Shell persona');
    expect(sub?.cwd).toBe('/new/path');
  });

  it('deleteDbSession removes session', async () => {
    await upsertDbSession(db, 'sid-2', serverId, 'deck_proj_w1', 'myproj', 'w1', 'codex', '/home/dev', 'idle');
    await deleteDbSession(db, serverId, 'deck_proj_w1');
    const sessions = await getDbSessionsByServer(db, serverId);
    expect(sessions.find(s => s.name === 'deck_proj_w1')).toBeUndefined();
  });
});

describe('session_text_tail_cache', () => {
  let userId: string;
  let serverId: string;

  beforeAll(async () => {
    userId = 'tail-user-' + Math.random().toString(36).slice(2);
    serverId = 'tail-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'tail-server', 'hash-tail');
  });

  it('classifySessionTextTailEvent accepts non-empty user and completed assistant text only', () => {
    expect(classifySessionTextTailEvent({
      sessionId: 'deck_proj_brain',
      eventId: 'u1',
      ts: 10,
      type: 'user.message',
      payload: { text: ' hello ' },
      source: 'daemon',
    })).toEqual({
      sessionName: 'deck_proj_brain',
      item: { eventId: 'u1', ts: 10, type: 'user.message', text: 'hello', source: 'daemon' },
    });
    expect(classifySessionTextTailEvent({
      sessionId: 'deck_proj_brain',
      eventId: 'a1',
      ts: 11,
      type: 'assistant.text',
      payload: { text: ' done ', streaming: false },
      confidence: 'high',
    })).toEqual({
      sessionName: 'deck_proj_brain',
      item: { eventId: 'a1', ts: 11, type: 'assistant.text', text: 'done', confidence: 'high' },
    });
    expect(classifySessionTextTailEvent({
      sessionId: 'deck_proj_brain',
      eventId: 'a2',
      ts: 12,
      type: 'assistant.text',
      payload: { text: 'stream', streaming: true },
    })).toBeNull();
    expect(classifySessionTextTailEvent({
      sessionId: 'deck_proj_brain',
      eventId: 'x1',
      ts: 13,
      type: 'tool.call',
      payload: { text: 'nope' },
    })).toBeNull();
  });

  it('upsertSessionTextTailCacheEvent overwrites by eventId and returns ascending cached rows', async () => {
    const sessionName = `deck_proj_tail_${Math.random().toString(36).slice(2)}`;
    await upsertSessionTextTailCacheEvent(db, serverId, {
      sessionId: sessionName,
      eventId: 'dup-1',
      ts: 100,
      type: 'assistant.text',
      payload: { text: 'first value' },
    });
    await upsertSessionTextTailCacheEvent(db, serverId, {
      sessionId: sessionName,
      eventId: 'dup-1',
      ts: 110,
      type: 'assistant.text',
      payload: { text: 'final value' },
      confidence: 'high',
    });
    await upsertSessionTextTailCacheEvent(db, serverId, {
      sessionId: sessionName,
      eventId: 'u-1',
      ts: 90,
      type: 'user.message',
      payload: { text: 'older user' },
    });

    const cached = await getSessionTextTailCache(db, serverId, sessionName);
    expect(cached).toEqual([
      { eventId: 'u-1', ts: 90, type: 'user.message', text: 'older user' },
      { eventId: 'dup-1', ts: 110, type: 'assistant.text', text: 'final value', confidence: 'high' },
    ]);
  });

  it('treats malformed existing cache payloads as empty and rebuilds safely', async () => {
    const sessionName = `deck_proj_malformed_${Math.random().toString(36).slice(2)}`;
    await db.execute(
      `INSERT INTO session_text_tail_cache (server_id, session_name, events, latest_ts, updated_at)
       VALUES ($1, $2, $3::jsonb, $4, NOW())`,
      [serverId, sessionName, JSON.stringify({ nope: true }), 1],
    );

    await upsertSessionTextTailCacheEvent(db, serverId, {
      sessionId: sessionName,
      eventId: 'rebuild-1',
      ts: 200,
      type: 'assistant.text',
      payload: { text: 'rebuilt' },
    });

    const cached = await getSessionTextTailCache(db, serverId, sessionName);
    expect(cached).toEqual([
      { eventId: 'rebuild-1', ts: 200, type: 'assistant.text', text: 'rebuilt' },
    ]);
  });

  it('hard-retains only the newest 50 cached entries per session', async () => {
    const sessionName = `deck_proj_limit_${Math.random().toString(36).slice(2)}`;
    for (let i = 0; i < SESSION_TEXT_TAIL_CACHE_LIMIT + 5; i++) {
      await upsertSessionTextTailCacheEvent(db, serverId, {
        sessionId: sessionName,
        eventId: `ev-${i}`,
        ts: i,
        type: i % 2 === 0 ? 'user.message' : 'assistant.text',
        payload: { text: `msg-${i}` },
      });
    }

    const cached = await getSessionTextTailCache(db, serverId, sessionName);
    expect(cached).toHaveLength(SESSION_TEXT_TAIL_CACHE_LIMIT);
    expect(cached[0]?.eventId).toBe('ev-5');
    expect(cached.at(-1)?.eventId).toBe(`ev-${SESSION_TEXT_TAIL_CACHE_LIMIT + 4}`);
  });
});

// ── 7. Quick data ────────────────────────────────────────────────────────────

describe('quick data', () => {
  let userId: string;

  beforeAll(async () => {
    userId = 'qd-user-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
  });

  it('getQuickData returns empty default for new user', async () => {
    const qd = await getQuickData(db, userId);
    expect(qd.history).toEqual([]);
    expect(qd.commands).toEqual([]);
  });

  it('upsertQuickData / getQuickData roundtrip', async () => {
    await upsertQuickData(db, userId, { history: ['hello'], commands: ['/status'], phrases: ['hi'], sessionHistory: {} });
    const qd = await getQuickData(db, userId);
    expect(qd.history).toEqual(['hello']);
    expect(qd.commands).toEqual(['/status']);
  });

  it('upsertQuickData updates on conflict', async () => {
    await upsertQuickData(db, userId, { history: ['updated'], commands: [], phrases: [] });
    const qd = await getQuickData(db, userId);
    expect(qd.history).toEqual(['updated']);
  });
});

// ── 8. User preferences ──────────────────────────────────────────────────────

describe('user preferences', () => {
  let userId: string;

  beforeAll(async () => {
    userId = 'pref-user-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
  });

  it('getUserPref returns null for missing key', async () => {
    expect(await getUserPref(db, userId, 'nonexistent')).toBeNull();
  });

  it('setUserPref / getUserPref roundtrip', async () => {
    await setUserPref(db, userId, 'theme', 'dark');
    expect(await getUserPref(db, userId, 'theme')).toBe('dark');
  });

  it('setUserPref updates on conflict', async () => {
    await setUserPref(db, userId, 'theme', 'light');
    expect(await getUserPref(db, userId, 'theme')).toBe('light');
  });

  it('deleteUserPref removes the pref', async () => {
    await deleteUserPref(db, userId, 'theme');
    expect(await getUserPref(db, userId, 'theme')).toBeNull();
  });
});

// ── 9. Sub-session updateSubSession / reorderSubSessions ─────────────────────

describe('sub-session updates', () => {
  let userId: string;
  let serverId: string;

  beforeAll(async () => {
    userId = 'subupd-user-' + Math.random().toString(36).slice(2);
    serverId = 'subupd-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'sub-server', 'hash-sub');
  });

  it('updateSubSession sets label and gemini_session_id', async () => {
    await createSubSession(db, 'upd-sub-1', serverId, 'gemini', null, '/test', null, null);
    await updateSubSession(db, 'upd-sub-1', serverId, { label: 'My Agent', gemini_session_id: 'gid-456' });
    const s = await getSubSessionById(db, 'upd-sub-1', serverId);
    expect(s?.label).toBe('My Agent');
    expect(s?.gemini_session_id).toBe('gid-456');
  });

  it('updateSubSession sets closed_at', async () => {
    const closedAt = Date.now();
    await updateSubSession(db, 'upd-sub-1', serverId, { closed_at: closedAt });
    const s = await getSubSessionById(db, 'upd-sub-1', serverId);
    expect(s?.closed_at).toBe(closedAt);
  });

  it('reorderSubSessions sets sort_order', async () => {
    await createSubSession(db, 'ord-a', serverId, 'claude-code', null, '/a', null, null);
    await createSubSession(db, 'ord-b', serverId, 'claude-code', null, '/b', null, null);
    await reorderSubSessions(db, serverId, ['ord-b', 'ord-a']);
    const a = await getSubSessionById(db, 'ord-a', serverId);
    const b = await getSubSessionById(db, 'ord-b', serverId);
    expect(b?.sort_order).toBe(0);
    expect(a?.sort_order).toBe(1);
  });
});

// ── 10. Audit log ────────────────────────────────────────────────────────────

describe('writeAuditLog', () => {
  it('inserts audit log entry without throwing', async () => {
    const uid = 'audit-user-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    const logId = 'log-' + Math.random().toString(36).slice(2);
    await expect(writeAuditLog(db, logId, uid, null, 'test.action', { foo: 'bar' }, '127.0.0.1')).resolves.not.toThrow();
    const row = await db.queryOne<{ action: string }>('SELECT action FROM audit_log WHERE id = $1', [logId]);
    expect(row?.action).toBe('test.action');
  });
});

// ── 11. Orchestration getRecentOrchestrationRuns ─────────────────────────────

describe('getRecentOrchestrationRuns', () => {
  it('returns runs ordered by updated_at DESC', async () => {
    const uid = 'recent-user-' + Math.random().toString(36).slice(2);
    const sid = 'recent-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, uid);
    await createServer(db, sid, uid, 'recent-srv', 'hash-recent');
    const discId = 'recent-disc';
    await upsertDiscussion(db, { id: discId, serverId: sid, topic: 'Recent', state: 'done', maxRounds: 1, startedAt: Date.now() });

    const now = new Date().toISOString();
    const base: DbOrchestrationRun = {
      id: 'recent-run', discussion_id: discId, server_id: sid,
      main_session: 'brain', initiator_session: 'brain',
      current_target_session: null, final_return_session: 'brain',
      remaining_targets: '[]', mode_key: 'round-robin',
      status: 'completed', request_message_id: null,
      callback_message_id: null, context_ref: '{}',
      timeout_ms: 300000, result_summary: 'done', error: null, progress_snapshot: '{}',
      created_at: now, updated_at: now, completed_at: now,
    };
    await upsertOrchestrationRun(db, base);
    const runs = await getRecentOrchestrationRuns(db, sid, 10);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs.some(r => r.id === 'recent-run')).toBe(true);
  });
});

// ── 12. Composite PK multi-server isolation ──────────────────────────────────

describe('composite PK multi-server isolation', () => {
  let userId: string;
  let serverA: string;
  let serverB: string;

  beforeAll(async () => {
    userId = 'cpk-user-' + Math.random().toString(36).slice(2);
    serverA = 'cpk-srv-a-' + Math.random().toString(36).slice(2);
    serverB = 'cpk-srv-b-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverA, userId, 'server-a', 'hash-a');
    await createServer(db, serverB, userId, 'server-b', 'hash-b');
  });

  describe('sub_sessions', () => {
    const subId = 'same-sub-id'; // deliberately same id for both servers

    it('allows same id on different servers', async () => {
      await createSubSession(db, subId, serverA, 'claude-code', null, '/a', null, null);
      await createSubSession(db, subId, serverB, 'codex', null, '/b', null, null);

      const a = await getSubSessionById(db, subId, serverA);
      const b = await getSubSessionById(db, subId, serverB);
      expect(a?.type).toBe('claude-code');
      expect(a?.cwd).toBe('/a');
      expect(b?.type).toBe('codex');
      expect(b?.cwd).toBe('/b');
    });

    it('upsert on reconnect updates existing without creating duplicate', async () => {
      // Simulate daemon reconnect sync — same id, same server, updated cwd
      await createSubSession(db, subId, serverA, 'claude-code', null, '/a-updated', null, null);
      const a = await getSubSessionById(db, subId, serverA);
      expect(a?.cwd).toBe('/a-updated');
      expect(a?.closed_at).toBeNull(); // closed_at reset to NULL on upsert
    });

    it('getSubSessionsByServer returns only that server', async () => {
      const listA = await getSubSessionsByServer(db, serverA);
      const listB = await getSubSessionsByServer(db, serverB);
      expect(listA.every(s => s.server_id === serverA)).toBe(true);
      expect(listB.every(s => s.server_id === serverB)).toBe(true);
    });

    it('deleteSubSession only deletes from correct server', async () => {
      await deleteSubSession(db, subId, serverA);
      expect(await getSubSessionById(db, subId, serverA)).toBeNull();
      // serverB's copy still exists
      expect(await getSubSessionById(db, subId, serverB)).not.toBeNull();
    });
  });

  describe('discussions', () => {
    const discId = 'same-disc-id';

    it('allows same id on different servers', async () => {
      await upsertDiscussion(db, {
        id: discId, serverId: serverA, topic: 'Topic A', state: 'running',
        maxRounds: 3, startedAt: Date.now(),
      });
      await upsertDiscussion(db, {
        id: discId, serverId: serverB, topic: 'Topic B', state: 'done',
        maxRounds: 5, startedAt: Date.now(),
      });

      const a = await getDiscussionById(db, discId, serverA);
      const b = await getDiscussionById(db, discId, serverB);
      expect(a?.topic).toBe('Topic A');
      expect(a?.state).toBe('running');
      expect(b?.topic).toBe('Topic B');
      expect(b?.state).toBe('done');
    });

    it('getDiscussionsByServer returns only that server', async () => {
      const listA = await getDiscussionsByServer(db, serverA);
      const listB = await getDiscussionsByServer(db, serverB);
      expect(listA.every(d => d.server_id === serverA)).toBe(true);
      expect(listB.every(d => d.server_id === serverB)).toBe(true);
    });

    it('getDiscussionById returns null for wrong server', async () => {
      const wrongServer = 'cpk-srv-x-nonexistent';
      expect(await getDiscussionById(db, discId, wrongServer)).toBeNull();
    });
  });

  describe('discussion_rounds with server_id', () => {
    const discId = 'round-disc-id';

    beforeAll(async () => {
      await upsertDiscussion(db, {
        id: discId, serverId: serverA, topic: 'Rounds A', state: 'running',
        maxRounds: 3, startedAt: Date.now(),
      });
      await upsertDiscussion(db, {
        id: discId, serverId: serverB, topic: 'Rounds B', state: 'running',
        maxRounds: 3, startedAt: Date.now(),
      });
    });

    it('rounds are isolated by server_id', async () => {
      await insertDiscussionRound(db, {
        id: 'r1-a', discussionId: discId, serverId: serverA,
        round: 1, speakerRole: 'brain', speakerAgent: 'claude-code', response: 'Hello from A',
      });
      await insertDiscussionRound(db, {
        id: 'r1-b', discussionId: discId, serverId: serverB,
        round: 1, speakerRole: 'brain', speakerAgent: 'gemini', response: 'Hello from B',
      });

      const roundsA = await getDiscussionRounds(db, discId, serverA);
      const roundsB = await getDiscussionRounds(db, discId, serverB);
      expect(roundsA).toHaveLength(1);
      expect(roundsA[0].response).toBe('Hello from A');
      expect(roundsB).toHaveLength(1);
      expect(roundsB[0].response).toBe('Hello from B');
    });
  });

  describe('discussion_orchestration_runs', () => {
    const runId = 'same-run-id';
    const discId = 'orch-disc-id';

    beforeAll(async () => {
      await upsertDiscussion(db, {
        id: discId, serverId: serverA, topic: 'Orch A', state: 'running',
        maxRounds: 3, startedAt: Date.now(),
      });
      await upsertDiscussion(db, {
        id: discId, serverId: serverB, topic: 'Orch B', state: 'running',
        maxRounds: 3, startedAt: Date.now(),
      });
    });

    it('allows same run id on different servers', async () => {
      const now = new Date().toISOString();
      const base: DbOrchestrationRun = {
        id: runId, discussion_id: discId, server_id: serverA,
        main_session: 'brain', initiator_session: 'brain',
        current_target_session: 'w1', final_return_session: 'brain',
        remaining_targets: '[]', mode_key: 'round-robin',
        status: 'running', request_message_id: null,
        callback_message_id: null, context_ref: '{}',
        timeout_ms: 300000, result_summary: null, error: null, progress_snapshot: '{}',
        created_at: now, updated_at: now, completed_at: null,
      };
      await upsertOrchestrationRun(db, base);
      await upsertOrchestrationRun(db, { ...base, server_id: serverB, status: 'completed' });

      const a = await getOrchestrationRunById(db, runId, serverA);
      const b = await getOrchestrationRunById(db, runId, serverB);
      expect(a?.status).toBe('running');
      expect(b?.status).toBe('completed');
    });

    it('getActiveOrchestrationRuns returns only that server', async () => {
      const activeA = await getActiveOrchestrationRuns(db, serverA);
      const activeB = await getActiveOrchestrationRuns(db, serverB);
      expect(activeA.some(r => r.id === runId)).toBe(true);
      expect(activeB.some(r => r.id === runId)).toBe(false); // completed, not active
    });

    it('getOrchestrationRunById returns null for wrong server', async () => {
      expect(await getOrchestrationRunById(db, runId, 'nonexistent-srv')).toBeNull();
    });

    it('getOrchestrationRunsByDiscussion is scoped by server_id', async () => {
      const runsA = await getOrchestrationRunsByDiscussion(db, discId, serverA);
      const runsB = await getOrchestrationRunsByDiscussion(db, discId, serverB);
      expect(runsA).toHaveLength(1);
      expect(runsA[0].status).toBe('running');
      expect(runsB).toHaveLength(1);
      expect(runsB[0].status).toBe('completed');
      // Wrong server returns empty
      expect(await getOrchestrationRunsByDiscussion(db, discId, 'nonexistent-srv')).toHaveLength(0);
    });

    it('persists progress_snapshot for UI restore', async () => {
      const now = new Date().toISOString();
      const snapshotRunId = 'snapshot-run-id';
      const snapshot = {
        id: snapshotRunId,
        discussion_id: discId,
        status: 'running',
        current_round: 2,
        total_rounds: 3,
        total_hops: 2,
        completed_hops_count: 3,
        active_hop_number: 4,
        active_round_hop_number: 2,
        active_phase: 'hop',
        all_nodes: [
          { label: 'brain', status: 'done' },
          { label: 'w1', status: 'done' },
          { label: 'w2', status: 'active' },
        ],
      };

      await upsertOrchestrationRun(db, {
        id: snapshotRunId, discussion_id: discId, server_id: serverA,
        main_session: 'brain', initiator_session: 'brain',
        current_target_session: 'w2', final_return_session: 'brain',
        remaining_targets: '[]', mode_key: 'audit',
        status: 'running', request_message_id: null,
        callback_message_id: null, context_ref: '{}',
        timeout_ms: 300000, result_summary: null, error: null,
        progress_snapshot: JSON.stringify(snapshot),
        created_at: now, updated_at: now, completed_at: null,
      });

      const run = await getOrchestrationRunById(db, snapshotRunId, serverA);
      expect(run?.progress_snapshot).toBeTruthy();
      const parsed = typeof run?.progress_snapshot === 'string'
        ? JSON.parse(run.progress_snapshot)
        : run?.progress_snapshot;
      expect(parsed?.active_round_hop_number).toBe(2);
      expect(parsed?.current_round).toBe(2);
      expect(parsed?.all_nodes?.[2]?.status).toBe('active');
    });
  });

  describe('sub_session parentSession persistence', () => {
    const subId = 'parent-test-sub';

    it('createSubSession persists parentSession', async () => {
      await createSubSession(db, subId, serverA, 'claude-code', null, '/test', null, null, null, 'deck_proj_brain');
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.parent_session).toBe('deck_proj_brain');
    });

    it('upsert preserves parentSession on reconnect sync', async () => {
      // Simulate reconnect sync — same id, same server, parentSession included
      await createSubSession(db, subId, serverA, 'claude-code', null, '/test-updated', null, null, null, 'deck_proj_brain');
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.parent_session).toBe('deck_proj_brain');
      expect(row?.cwd).toBe('/test-updated');
    });
  });

  describe('sub_session geminiSessionId persistence', () => {
    const subId = 'gemini-test-sub';

    it('createSubSession persists geminiSessionId', async () => {
      await createSubSession(db, subId, serverA, 'gemini', null, '/gemini', null, null, 'gemini-uuid-123');
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.gemini_session_id).toBe('gemini-uuid-123');
    });

    it('upsert preserves geminiSessionId on reconnect sync', async () => {
      await createSubSession(db, subId, serverA, 'gemini', null, '/gemini', null, null, 'gemini-uuid-123');
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.gemini_session_id).toBe('gemini-uuid-123');
    });
  });

  describe('sub_session ccPresetId persistence', () => {
    const subId = 'ccpreset-test-sub';

    it('createSubSession persists ccPresetId', async () => {
      await createSubSession(db, subId, serverA, 'claude-code', null, '/cc', null, null, null, null, null, null, null, null, 'MiniMax');
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.cc_preset_id).toBe('MiniMax');
    });

    it('updateSubSession can set and clear ccPresetId', async () => {
      await createSubSession(db, subId, serverA, 'claude-code', null, '/cc', null, null);
      await updateSubSession(db, subId, serverA, { cc_preset_id: 'DeepSeek' });
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.cc_preset_id).toBe('DeepSeek');

      await updateSubSession(db, subId, serverA, { cc_preset_id: null });
      const row2 = await getSubSessionById(db, subId, serverA);
      expect(row2?.cc_preset_id).toBeNull();
    });

    it('upsert with null fields preserves existing non-null values (COALESCE)', async () => {
      // Initial: full record with description + ccPresetId
      // arg[12]=description, arg[13]=ccPresetId (14 positional params: pos 3-16)
      await createSubSession(db, subId, serverA, 'claude-code', null, '/cc', 'my-label', null, null, null, null, null, null, 'persona prompt', 'MiniMax');
      // Re-upsert with nulls — COALESCE should keep existing values
      await createSubSession(db, subId, serverA, 'claude-code', null, '/cc-updated', null, null, null, null, null, null, null, null, null);
      const row = await getSubSessionById(db, subId, serverA);
      expect(row?.cc_preset_id).toBe('MiniMax');       // preserved, not clobbered
      expect(row?.description).toBe('persona prompt'); // preserved, not clobbered
      expect(row?.label).toBe('my-label');             // label uses COALESCE, also preserved
    });
  });
});

// ── 13. Transport session metadata persistence ───────────────────────────────

describe('transport session metadata persistence', () => {
  let userId: string;
  let serverId: string;

  beforeAll(async () => {
    userId = 'tmd-user-' + Math.random().toString(36).slice(2);
    serverId = 'tmd-srv-' + Math.random().toString(36).slice(2);
    await createUser(db, userId);
    await createServer(db, serverId, userId, 'tmd-server', 'hash-tmd');
  });

  it('upsertDbSession with transport fields roundtrip', async () => {
    await upsertDbSession(
      db, 'tmd-sid-1', serverId, 'deck_transport_brain', 'tproj', 'brain', 'claude-code', '/home/dev',
      'running', null, null, 'transport', 'openclaw', 'oc-key-123', 'test persona',
    );
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_transport_brain');
    expect(s).toBeDefined();
    expect(s!.runtime_type).toBe('transport');
    expect(s!.provider_id).toBe('openclaw');
    expect(s!.provider_session_id).toBe('oc-key-123');
    expect(s!.description).toBe('test persona');
  });

  it('upsertDbSession update preserves transport fields', async () => {
    // Upsert same session with a new state — transport fields should survive
    await upsertDbSession(
      db, 'tmd-sid-1', serverId, 'deck_transport_brain', 'tproj', 'brain', 'claude-code', '/home/dev',
      'idle', null, null, 'transport', 'openclaw', 'oc-key-123', 'test persona', 'sonnet', 'sonnet', 'high', { provider: { mode: 'safe' } },
    );
    const sessions = await getDbSessionsByServer(db, serverId);
    const s = sessions.find(s => s.name === 'deck_transport_brain');
    expect(s).toBeDefined();
    expect(s!.state).toBe('idle');
    expect(s!.runtime_type).toBe('transport');
    expect(s!.provider_id).toBe('openclaw');
    expect(s!.provider_session_id).toBe('oc-key-123');
    expect(s!.description).toBe('test persona');
    expect(s!.requested_model).toBe('sonnet');
    expect(s!.active_model).toBe('sonnet');
    expect(s!.effort).toBe('high');
    expect(s!.transport_config).toEqual({ provider: { mode: 'safe' } });
  });

  it('createSubSession with transport fields roundtrip', async () => {
    await createSubSession(
      db, 'tmd-sub-1', serverId, 'claude-code', null, '/transport', null, null,
      null, null, 'transport', 'openclaw', 'oc-sub-456', 'sub persona', null, 'sonnet', 'sonnet', 'high', { provider: { mode: 'safe' } },
    );
    const sub = await getSubSessionById(db, 'tmd-sub-1', serverId);
    expect(sub).not.toBeNull();
    expect(sub!.runtime_type).toBe('transport');
    expect(sub!.provider_id).toBe('openclaw');
    expect(sub!.provider_session_id).toBe('oc-sub-456');
    expect(sub!.description).toBe('sub persona');
    expect(sub!.requested_model).toBe('sonnet');
    expect(sub!.active_model).toBe('sonnet');
    expect(sub!.effort).toBe('high');
    expect(sub!.transport_config).toEqual({ provider: { mode: 'safe' } });
  });
});
