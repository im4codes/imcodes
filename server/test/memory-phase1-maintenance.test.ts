import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { Database } from '../src/db/client.js';
import type { Env } from '../src/env.js';

const { poolState, embedMock } = vi.hoisted(() => ({
  poolState: { available: true },
  embedMock: vi.fn<() => Promise<Float32Array | null>>(),
}));

vi.mock('../src/util/embedding-pool.js', () => ({
  getEmbeddingPool: () => ({
    isAvailable: () => poolState.available,
    embed: (...args: []) => embedMock(...args),
  }),
}));

vi.mock('../src/security/authorization.js', () => ({
  requireAuth: () => async (c: { set: (k: string, v: string) => void }, next: () => Promise<void>) => {
    c.set('userId', 'user-1');
    c.set('role', 'user');
    await next();
  },
  resolveServerRole: vi.fn(async () => 'owner'),
}));

vi.mock('../src/security/daemon-scope.js', () => ({
  resolveDaemonCallerAuthority: vi.fn(async () => ({
    ok: true,
    actorUserId: 'user-1',
    isDaemon: false,
    serverId: null,
  })),
  daemonScopeFailure: vi.fn((c: { json: (body: unknown, status?: number) => Response }) =>
    c.json({ error: 'forbidden' }, 403),
  ),
}));

vi.mock('../src/db/queries.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/queries.js')>();
  return {
    ...actual,
    getUserPref: vi.fn(async () => null),
  };
});

import { deletePersonalMemoryProjection } from '../src/util/memory-delete.js';
import {
  BACKFILL_EMBEDDINGS_WATERMARK_NAME,
  backfillEmbeddings,
} from '../src/util/embedding.js';
import {
  completeMemoryMaintenancePending,
  isWatermarkAfter,
  readMemoryMaintenanceWatermark,
  writeMemoryMaintenanceWatermark,
} from '../src/util/memory-maintenance-watermark.js';
import { buildScopedWhereClause } from '../src/util/semantic-memory-view.js';
import { sharedContextRoutes } from '../src/routes/shared-context.js';
import logger from '../src/util/logger.js';

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'src', 'db', 'migrations');

describe('Memory Optimization Phase 1', () => {
  beforeEach(() => {
    poolState.available = true;
    embedMock.mockReset();
    embedMock.mockResolvedValue(new Float32Array(384).fill(0.1));
  });

  it('ships idempotent migrations 158 and 159 without touching migration 042', () => {
    const m158 = readFileSync(join(MIGRATIONS_DIR, '158_memory_index_cleanup.sql'), 'utf8');
    expect(m158).toContain('-- imcodes:no-transaction');
    expect(m158).toContain('NOT i.indisvalid');
    expect(m158).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_active_user_proj');
    expect(m158).toContain("WHERE status = 'active'");
    expect(m158).toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_shared_context_projections_updated_id');
    expect(m158).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_shared_context_embeddings_hnsw;');
    expect(m158).toContain('DROP INDEX CONCURRENTLY IF EXISTS idx_shared_context_projections_summary_trgm;');

    const m159 = readFileSync(join(MIGRATIONS_DIR, '159_memory_orphan_trigger_and_autovacuum.sql'), 'utf8');
    expect(m159).toContain('CREATE SEQUENCE IF NOT EXISTS memory_maintenance_generation_seq;');
    expect(m159).toContain('CREATE OR REPLACE FUNCTION trg_delete_projection_embedding()');
    expect(m159).toContain('DROP TRIGGER IF EXISTS trg_shared_context_projections_delete_embedding');
    expect(m159).toContain('AFTER DELETE ON shared_context_projections');
    expect(m159).toContain('autovacuum_analyze_scale_factor = 0.02');
    expect(m159).toContain('autovacuum_vacuum_scale_factor = 0.05');
    expect(m159).toContain('CREATE TABLE IF NOT EXISTS memory_maintenance_watermarks');
    expect(m159).toContain('CREATE TABLE IF NOT EXISTS memory_maintenance_pending');
    expect(m159).toContain("nextval('memory_maintenance_generation_seq')");

    const m042 = readFileSync(join(MIGRATIONS_DIR, '042_pgvector_embeddings.sql'), 'utf8');
    expect(m042).toContain('DROP TABLE IF EXISTS shared_context_embeddings;');
  });

  it('deletePersonalMemoryProjection locks parent row FOR UPDATE before deleting child embeddings and parent', async () => {
    const ops: Array<{ kind: 'queryOne' | 'execute'; sql: string; params: unknown[] }> = [];
    const tx = {
      queryOne: async (sql: string, params: unknown[] = []) => {
        ops.push({ kind: 'queryOne', sql, params });
        return { id: 'proj-1' };
      },
      execute: async (sql: string, params: unknown[] = []) => {
        ops.push({ kind: 'execute', sql, params });
        return { changes: 1 };
      },
    } as unknown as Database;

    const db = {
      transaction: async <T>(fn: (innerTx: Database) => Promise<T>) => fn(tx),
    } as unknown as Database;

    await expect(deletePersonalMemoryProjection(db, 'user-1', 'proj-1')).resolves.toBe(true);
    expect(ops).toHaveLength(3);
    expect(ops[0]!.kind).toBe('queryOne');
    expect(ops[0]!.sql).toContain('FOR UPDATE');
    expect(ops[1]!.sql).toContain('DELETE FROM shared_context_embeddings');
    expect(ops[2]!.sql).toContain('DELETE FROM shared_context_projections');
  });

  it('backfillEmbeddings uses p.status = active, generation-versioned pending retries (ignoring future embedding clock), and continues past 500 embedded rows', async () => {
    const projections: Array<{ id: string; summary: string; updated_at: number; status: string }> = [
      { id: 'p1', summary: 'One', updated_at: 100, status: 'active' },
      { id: 'p2', summary: 'Two', updated_at: 200, status: 'active' },
      { id: 'p3', summary: 'Three', updated_at: 300, status: 'active' },
    ];
    const embeddings = new Map<string, number>([['p1', 1000]]);
    const pending = new Map<string, { projection_id: string; generation: number; attempts: number; next_retry_at: number }>();
    let nextGen = 1;
    let watermark: { watermark_updated_at: number; watermark_id: string } | null = null;
    const candidateSqls: string[] = [];
    let existingProbeCount = 0;

    const makeDb = (): Database => ({
      queryOne: async (sql: string) => {
        if (sql.includes('memory_maintenance_watermarks')) return watermark;
        if (sql.includes('FROM shared_context_projections')) {
          return { status: 'active', summary: projections[projections.length - 1]?.summary ?? 'Three' };
        }
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM memory_maintenance_pending')) {
          const now = params[1] as number;
          return [...pending.values()]
            .filter((q) => q.next_retry_at <= now)
            .map((q) => {
              const p = projections.find((r) => r.id === q.projection_id);
              return {
                ...q,
                summary: p?.summary ?? null,
                status: p?.status ?? null,
              };
            });
        }
        if (sql.includes('FROM shared_context_projections p')) {
          candidateSqls.push(sql);
          const [wmTs, wmId, limit] = params as [number, string, number];
          return projections
            .filter((p) => p.status === 'active' && (p.updated_at > wmTs || (p.updated_at === wmTs && p.id > wmId)))
            .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
            .slice(0, limit);
        }
        if (sql.includes('FROM shared_context_embeddings')) {
          existingProbeCount++;
          const ids = params[0] as string[];
          return ids.filter((id) => embeddings.has(id)).map((id) => ({ source_id: id }));
        }
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO memory_maintenance_watermarks')) {
          watermark = { watermark_updated_at: params[1] as number, watermark_id: params[2] as string };
          return { changes: 1 };
        }
        if (sql.includes('INSERT INTO memory_maintenance_pending')) {
          const id = params[1] as string;
          if (!pending.has(id)) {
            pending.set(id, {
              projection_id: id,
              generation: nextGen++,
              attempts: 0,
              next_retry_at: 0,
            });
          }
          return { changes: 1 };
        }
        if (sql.includes('DELETE FROM memory_maintenance_pending')) {
          const id = params[1] as string;
          const gen = Number(params[2]);
          if (pending.get(id)?.generation === gen) {
            pending.delete(id);
            return { changes: 1 };
          }
          return { changes: 0 };
        }
        if (sql.includes('INSERT INTO shared_context_embeddings')) {
          embeddings.set(params[1] as string, Date.now());
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    } as unknown as Database);

    const db = makeDb();

    // Fail embedding on p2 first -> p2 is enqueued for retry, p3 STILL embeds in the same pass!
    embedMock
      .mockRejectedValueOnce(new Error('transient_worker_err'))
      .mockResolvedValueOnce(new Float32Array(384).fill(0.3));
    await expect(backfillEmbeddings(db, { batchSize: 10, maxBatches: 1 })).resolves.toBe(1);
    expect(candidateSqls[0]).toContain("p.status = 'active'");
    expect(candidateSqls[0]).not.toContain('COALESCE(p.status');
    expect(embeddings.has('p2')).toBe(false);
    expect(embeddings.has('p3')).toBe(true);
    expect(pending.has('p2')).toBe(true);
    expect(watermark).toEqual({ watermark_updated_at: 300, watermark_id: 'p3' });

    // Next tick drains p2 from pending queue and succeeds!
    embedMock.mockResolvedValueOnce(new Float32Array(384).fill(0.2));
    await expect(backfillEmbeddings(db, { batchSize: 10, maxBatches: 1 })).resolves.toBe(1);
    expect(embeddings.has('p2')).toBe(true);
    expect(pending.has('p2')).toBe(false);

    // Idle boot with 0 new rows does NOT probe shared_context_embeddings at all
    const probesBeforeIdleBoot = existingProbeCount;
    await expect(backfillEmbeddings(db, { batchSize: 10, maxBatches: 1 })).resolves.toBe(0);
    expect(existingProbeCount).toBe(probesBeforeIdleBoot);

    // First 500 embedded + row 501 missing: default multi-batch scan walks past 500 and embeds row 501 in one call!
    for (let i = 1; i <= 500; i++) {
      const id = `bulk-${String(i).padStart(4, '0')}`;
      projections.push({ id, summary: `Bulk ${i}`, updated_at: 1000 + i, status: 'active' });
      embeddings.set(id, 2000 + i);
    }
    projections.push({ id: 'bulk-0501', summary: 'Missing 501', updated_at: 2000, status: 'active' });
    embedMock.mockResolvedValueOnce(new Float32Array(384).fill(0.5));
    await expect(backfillEmbeddings(db)).resolves.toBe(1);
    expect(embeddings.has('bulk-0501')).toBe(true);

    // Late/out-of-order row (updated_at=50 < watermark) with a FUTURE-timestamped old embedding MUST still re-embed!
    projections.push({ id: 'late-0', summary: 'Late summary v2', updated_at: 50, status: 'active' });
    embeddings.set('late-0', Date.now() + 60_000);
    pending.set('late-0', { projection_id: 'late-0', generation: nextGen++, attempts: 0, next_retry_at: 0 });
    embedMock.mockResolvedValueOnce(new Float32Array(384).fill(0.6));
    await expect(backfillEmbeddings(db)).resolves.toBe(1);
    expect(pending.has('late-0')).toBe(false);

    // Old generation ACK MUST NOT delete a newer same-ms generation!
    const oldGen = nextGen++;
    const newGen = nextGen++;
    pending.set('same-ms', { projection_id: 'same-ms', generation: newGen, attempts: 0, next_retry_at: 0 });
    await completeMemoryMaintenancePending(db, 'embedding_backfill', 'same-ms', oldGen);
    expect(pending.has('same-ms')).toBe(true);
    expect(pending.get('same-ms')?.generation).toBe(newGen);

    // Unavailable embedding worker does not advance watermark past unembedded row
    const wmBeforeUnavailable = watermark;
    projections.push({ id: 'p-unavail', summary: 'Unavail', updated_at: 3000, status: 'active' });
    poolState.available = false;
    await expect(backfillEmbeddings(db, { batchSize: 10, maxBatches: 1 })).resolves.toBe(0);
    expect(watermark).toEqual(wmBeforeUnavailable);
    expect(BACKFILL_EMBEDDINGS_WATERMARK_NAME).toBe('embedding_backfill');
  });

  it('watermark helper gracefully ignores missing table (42P01) and breaks updated_at ties by id', async () => {
    expect(isWatermarkAfter({ updatedAt: 10, id: 'b' }, { updatedAt: 10, id: 'a' })).toBe(true);
    expect(isWatermarkAfter({ updatedAt: 10, id: 'a' }, { updatedAt: 10, id: 'a' })).toBe(false);
    expect(isWatermarkAfter({ updatedAt: 11, id: '0' }, { updatedAt: 10, id: 'z' })).toBe(true);

    const err42p01 = Object.assign(new Error('relation "memory_maintenance_watermarks" does not exist'), { code: '42P01' });
    const db = {
      queryOne: async () => { throw err42p01; },
      execute: async () => { throw err42p01; },
    } as unknown as Database;

    await expect(readMemoryMaintenanceWatermark(db, 'noise_cleanup')).resolves.toBeNull();
    await expect(writeMemoryMaintenanceWatermark(db, 'noise_cleanup', { updatedAt: 10, id: 'a' })).resolves.toBeUndefined();
  });

  it('semantic-memory-view emits status = active without COALESCE', () => {
    const personal = buildScopedWhereClause({
      db: {} as Database,
      userId: 'u1',
      scope: 'personal',
      query: 'hello',
    }, false);
    expect(personal.clause).toContain("status = 'active'");
    expect(personal.clause).not.toContain('COALESCE');

    const enterprise = buildScopedWhereClause({
      db: {} as Database,
      userId: 'u1',
      scope: 'enterprise',
      enterpriseId: 'ent-1',
      query: 'hello',
    }, true);
    expect(enterprise.clause).toContain("p.status = 'active'");
    expect(enterprise.clause).not.toContain('COALESCE');
  });

  it('POST /memory/search uses p.status = active, logs slow ILIKE without raw query, and recall bounds trigram fallback', async () => {
    const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
    const executedSqls: Array<{ sql: string; params: unknown[] }> = [];
    let simulateSlowSearch = false;

    const mockDb = {
      queryOne: async () => null,
      query: async (sql: string, params: unknown[] = []) => {
        executedSqls.push({ sql, params });
        if (simulateSlowSearch && sql.includes('p.summary ILIKE')) {
          await new Promise((resolve) => setTimeout(resolve, 220));
          return [];
        }
        return [];
      },
      execute: async () => ({ changes: 0 }),
    } as unknown as Database;

    const app = new Hono<{ Bindings: Env }>();
    app.route('/api', sharedContextRoutes);
    const env = {
      DB: mockDb,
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
      MEMORY_QUICK_SEARCH_ENABLED: 'true',
    } as unknown as Env;

    simulateSlowSearch = true;
    const searchRes = await app.request(
      '/api/memory/search',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'secret-phrase-do-not-log', projectId: 'proj-1', scope: 'personal' }),
      },
      env,
    );
    expect(searchRes.status).toBe(200);
    const ilikeQuery = executedSqls.find((entry) => entry.sql.includes('p.summary ILIKE'));
    expect(ilikeQuery).toBeDefined();
    expect(ilikeQuery!.sql).toContain("p.status = 'active'");
    expect(ilikeQuery!.sql).not.toContain('COALESCE(p.status');

    const slowLogCall = infoSpy.mock.calls.find((call) => call[1] === 'memory-search: slow non-empty ILIKE query');
    expect(slowLogCall).toBeDefined();
    expect(JSON.stringify(slowLogCall![0])).not.toContain('secret-phrase-do-not-log');
    expect(slowLogCall![0]).toMatchObject({ hasProjectId: true, scope: 'personal', rowCount: 0 });
    infoSpy.mockRestore();

    // Recall trigram fallback (when embedding pool is unavailable) uses status = 'active' and inner recency LIMIT <= 5000
    poolState.available = false;
    executedSqls.length = 0;
    const recallRes = await app.request(
      '/api/srv-1/shared-context/memory/recall',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'deploy fix', projectId: 'proj-1' }),
      },
      env,
    );
    expect(recallRes.status).toBe(200);
    const trigramSqls = executedSqls.filter((entry) => entry.sql.includes('similarity('));
    expect(trigramSqls.length).toBeGreaterThanOrEqual(1);
    for (const trigramSql of trigramSqls) {
      expect(trigramSql.sql).toContain("status = 'active'");
      expect(trigramSql.sql).not.toContain('COALESCE(status');
      expect(trigramSql.sql).not.toContain('COALESCE(p.status');
      expect(trigramSql.params).toContain(5000);
    }
  });
});
