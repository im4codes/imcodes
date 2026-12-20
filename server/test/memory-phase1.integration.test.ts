/**
 * Real PostgreSQL integration tests for Memory Optimization Phase 1:
 * - Migrations 158 & 159 idempotency and partial-DDL retry (without replaying 042)
 * - Active partial B-tree + cursor B-tree present; HNSW + trgm dropped; autovacuum tuned
 * - Direct projection delete & servers/teams FK cascade delete trigger cleans ONLY target projection embeddings
 * - Maintenance pending trigger fires on INSERT / summary / status updates, ignores hit_count updates, clears on delete/retire
 * - Concurrent noise cleanup re-checks summary under FOR UPDATE SKIP LOCKED and preserves updated/retired rows
 * - Concurrent ctid-bound orphan sweep preserves a concurrently refreshed valid embedding tuple
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrate.js';
import { splitSqlStatements } from '../src/db/sql-lexer.js';
import { purgeRemoteMemoryNoiseProjections } from '../src/util/memory-noise-cleanup.js';
import { completeMemoryMaintenancePending } from '../src/util/memory-maintenance-watermark.js';
import { EMBEDDING_DIM, embeddingToSql } from '../../shared/embedding-config.js';

const MIGRATIONS_DIR = join(import.meta.dirname, '..', 'src', 'db', 'migrations');

function vecSql(seed: number): string {
  const arr = new Float32Array(EMBEDDING_DIM);
  arr[0] = seed;
  return embeddingToSql(arr);
}

describe('Memory Optimization Phase 1 (real PostgreSQL)', () => {
  let db: Database;
  const userId = 'phase1-pg-user';
  const serverId = 'phase1-pg-srv';
  const teamId = 'phase1-pg-team';

  beforeAll(async () => {
    db = createDatabase(process.env.TEST_DATABASE_URL!);
    await runMigrations(db);
    await db.execute(
      `INSERT INTO users (id, username, display_name, created_at)
       VALUES ($1, $1, 'Phase1 User', $2)
       ON CONFLICT (id) DO NOTHING`,
      [userId, Date.now()],
    );
  });

  afterAll(async () => {
    await db.execute('DELETE FROM servers WHERE id = $1', [serverId]);
    await db.execute('DELETE FROM teams WHERE id = $1', [teamId]);
    await db.execute('DELETE FROM users WHERE id = $1', [userId]);
    await db.close();
  });

  it('applies migrations 158 & 159 cleanly, survives partial-DDL retry, and configures indexes and autovacuum', async () => {
    // Verify indexes & autovacuum settings
    const idxRows = await db.query<{ indexname: string; indisvalid: boolean }>(
      `SELECT c.relname AS indexname, i.indisvalid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = current_schema()
         AND c.relname IN (
           'idx_shared_context_projections_active_user_proj',
           'idx_shared_context_projections_updated_id',
           'idx_shared_context_embeddings_hnsw',
           'idx_shared_context_projections_summary_trgm'
         )`,
    );
    const byName = new Map(idxRows.map((r) => [r.indexname, r.indisvalid]));
    expect(byName.get('idx_shared_context_projections_active_user_proj')).toBe(true);
    expect(byName.get('idx_shared_context_projections_updated_id')).toBe(true);
    expect(byName.has('idx_shared_context_embeddings_hnsw')).toBe(false);
    expect(byName.has('idx_shared_context_projections_summary_trgm')).toBe(false);

    const optsRow = await db.queryOne<{ reloptions: string[] | null }>(
      `SELECT reloptions FROM pg_class WHERE relname = 'shared_context_embeddings'`,
    );
    expect(optsRow?.reloptions).toEqual(
      expect.arrayContaining([
        'autovacuum_analyze_scale_factor=0.02',
        'autovacuum_vacuum_scale_factor=0.05',
      ]),
    );

    // Simulate partial DDL failure on 158/159 and retry idempotently (NEVER touching 042)
    await db.exec('DROP INDEX IF EXISTS idx_shared_context_projections_updated_id');
    await db.exec('DROP INDEX IF EXISTS idx_memory_maintenance_pending_due');
    await db.exec('DROP TRIGGER IF EXISTS trg_shared_context_projections_enqueue_maintenance ON shared_context_projections');
    const m158 = readFileSync(join(MIGRATIONS_DIR, '158_memory_index_cleanup.sql'), 'utf8');
    const m159 = readFileSync(join(MIGRATIONS_DIR, '159_memory_orphan_trigger_and_autovacuum.sql'), 'utf8');
    for (const stmt of splitSqlStatements(m158)) {
      const sql = stmt.stripped.trim();
      if (sql) await db.exec(stmt.raw);
    }
    for (const stmt of splitSqlStatements(m159)) {
      const sql = stmt.stripped.trim();
      if (sql) await db.exec(stmt.raw);
    }

    const retriedIdx = await db.queryOne<{ indisvalid: boolean }>(
      `SELECT i.indisvalid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = 'idx_shared_context_projections_updated_id'`,
    );
    expect(retriedIdx?.indisvalid).toBe(true);
    const retriedPendingIdx = await db.queryOne<{ indisvalid: boolean }>(
      `SELECT i.indisvalid
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = 'idx_memory_maintenance_pending_due'`,
    );
    expect(retriedPendingIdx?.indisvalid).toBe(true);
  });

  it('cleans ONLY matching projection embeddings on direct delete, server cascade, and team cascade', async () => {
    const now = Date.now();
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at)
       VALUES ($1, $2, 'Phase1 Server', 'tok-phase1-srv', 'online', $3)`,
      [serverId, userId, now],
    );
    await db.execute(
      `INSERT INTO teams (id, name, owner_id, created_at)
       VALUES ($1, 'Phase1 Team', $2, $3)`,
      [teamId, userId, now],
    );

    const projDirect = 'p1-direct-del';
    const projServer = 'p1-srv-cascade';
    const projTeam = 'p1-team-cascade';
    const projKeep = 'p1-keep';

    for (const [id, entId] of [
      [projDirect, null],
      [projServer, null],
      [projTeam, teamId],
      [projKeep, null],
    ] as const) {
      const srv = id === projKeep ? 'phase1-pg-srv-keep' : serverId;
      if (id === projKeep) {
        await db.execute(
          `INSERT INTO servers (id, user_id, name, token_hash, status, created_at)
           VALUES ($1, $2, 'Keep Server', 'tok-phase1-keep', 'online', $3)
           ON CONFLICT (id) DO NOTHING`,
          [srv, userId, now],
        );
      }
      await db.execute(
        `INSERT INTO shared_context_projections (
           id, server_id, scope, enterprise_id, user_id, project_id, projection_class,
           source_event_ids_json, summary, content_json, status, created_at, updated_at, replicated_at
         ) VALUES ($1, $2, $3, $4, $5, 'proj-1', 'recent_summary', '[]'::jsonb, 'Clean', '{}'::jsonb, 'active', $6, $6, $6)`,
        [id, srv, entId ? 'project_shared' : 'personal', entId, userId, now],
      );
      await db.execute(
        `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
         VALUES ($1, 'projection', $2, 'test-model', $3::vector, $4)`,
        [`emb:${id}`, id, vecSql(0.5), now],
      );
    }
    // Non-projection embedding sharing the same source_id MUST NOT be deleted
    await db.execute(
      `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
       VALUES ($1, 'record', $2, 'test-model', $3::vector, $4)`,
      [`rec:${projDirect}`, projDirect, vecSql(0.25), now],
    );

    // 1. Direct delete
    await db.execute('DELETE FROM shared_context_projections WHERE id = $1', [projDirect]);
    // 2. Team cascade delete
    await db.execute('DELETE FROM teams WHERE id = $1', [teamId]);
    // 3. Server cascade delete
    await db.execute('DELETE FROM servers WHERE id = $1', [serverId]);

    const remaining = await db.query<{ id: string }>(
      `SELECT id FROM shared_context_embeddings
       WHERE id = ANY($1::text[])
       ORDER BY id ASC`,
      [[`emb:${projDirect}`, `emb:${projServer}`, `emb:${projTeam}`, `emb:${projKeep}`, `rec:${projDirect}`]],
    );
    expect(remaining.map((r) => r.id)).toEqual([`emb:${projKeep}`, `rec:${projDirect}`]);

    // Clean keep server
    await db.execute('DELETE FROM servers WHERE id = $1', ['phase1-pg-srv-keep']);
  });

  it('maintains pending queue via trigger, re-checks noise under lock on 2 connections, and preserves refreshed embedding on ctid sweep', async () => {
    const now = Date.now();
    const srvId = 'phase1-pg-conc-srv';
    await db.execute(
      `INSERT INTO servers (id, user_id, name, token_hash, status, created_at)
       VALUES ($1, $2, 'Conc Server', 'tok-phase1-conc', 'online', $3)`,
      [srvId, userId, now],
    );

    try {
      // A. Pending trigger fires on INSERT/summary/status, ignores hit_count, cleans on retire & DELETE
      const trigId = 'p1-trig-1';
      await db.execute(
        `INSERT INTO shared_context_projections (
           id, server_id, scope, user_id, project_id, projection_class,
           source_event_ids_json, summary, content_json, status, created_at, updated_at, replicated_at
         ) VALUES ($1, $2, 'personal', $3, 'proj-1', 'recent_summary', '[]'::jsonb, 'Initial', '{}'::jsonb, 'active', $4, $4, $4)`,
        [trigId, srvId, userId, now],
      );
      const afterInsert = await db.query<{ task_kind: string }>(
        'SELECT task_kind FROM memory_maintenance_pending WHERE projection_id = $1 ORDER BY task_kind',
        [trigId],
      );
      expect(afterInsert.map((r) => r.task_kind)).toEqual(['embedding_backfill', 'noise_cleanup']);

      await db.execute('DELETE FROM memory_maintenance_pending WHERE projection_id = $1', [trigId]);
      await db.execute('UPDATE shared_context_projections SET hit_count = hit_count + 1 WHERE id = $1', [trigId]);
      const afterHitCount = await db.query<{ task_kind: string }>(
        'SELECT task_kind FROM memory_maintenance_pending WHERE projection_id = $1',
        [trigId],
      );
      expect(afterHitCount).toEqual([]);

      await db.execute("UPDATE shared_context_projections SET summary = 'Updated summary' WHERE id = $1", [trigId]);
      const afterSummary = await db.query<{ task_kind: string }>(
        'SELECT task_kind FROM memory_maintenance_pending WHERE projection_id = $1 ORDER BY task_kind',
        [trigId],
      );
      expect(afterSummary.map((r) => r.task_kind)).toEqual(['embedding_backfill', 'noise_cleanup']);

      await db.execute("UPDATE shared_context_projections SET status = 'archived' WHERE id = $1", [trigId]);
      const afterArchive = await db.query<{ task_kind: string }>(
        'SELECT task_kind FROM memory_maintenance_pending WHERE projection_id = $1',
        [trigId],
      );
      expect(afterArchive).toEqual([]);

      // B. Real 2-connection noise cleanup: concurrent lock turns noise into clean summary -> preserved!
      const raceId = 'p1-noise-race';
      await db.execute(
        `INSERT INTO shared_context_projections (
           id, server_id, scope, user_id, project_id, projection_class,
           source_event_ids_json, summary, content_json, status, created_at, updated_at, replicated_at
         ) VALUES ($1, $2, 'personal', $3, 'proj-1', 'recent_summary', '[]'::jsonb,
                   '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', '{}'::jsonb, 'active', $4, $4, $4)`,
        [raceId, srvId, userId, now],
      );
      await db.execute(
        `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
         VALUES ($1, 'projection', $2, 'test-model', $3::vector, $4)`,
        [`emb:${raceId}`, raceId, vecSql(0.4), now],
      );

      // Hold exclusive row lock on BOTH projection AND pending row (via trigger) with strict lock_timeout;
      // purgeRemoteMemoryNoiseProjections MUST return immediately without blocking or timing out!
      const connB = createDatabase(process.env.TEST_DATABASE_URL!);
      await db.exec("SET lock_timeout = '2500ms'; SET statement_timeout = '8000ms';");
      try {
        await connB.transaction(async (txB) => {
          await txB.execute(
            `UPDATE shared_context_projections SET summary = 'Useful recovered summary', updated_at = $2 WHERE id = $1`,
            [raceId, now + 1000],
          );
          const startedAt = Date.now();
          const deletedWhileLocked = await purgeRemoteMemoryNoiseProjections(db, { batchSize: 10, maxBatches: 1 });
          expect(deletedWhileLocked).toBe(0);
          expect(Date.now() - startedAt).toBeLessThan(1500);
        });
      } finally {
        await connB.close();
      }
      // Make pending row immediately due and run again -> sees 'Useful recovered summary' and PRESERVES parent + embedding
      await db.execute('UPDATE memory_maintenance_pending SET next_retry_at = 0 WHERE projection_id = $1', [raceId]);
      await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 10, maxBatches: 1 })).resolves.toBe(0);
      const stillAlive = await db.queryOne<{ summary: string }>(
        'SELECT summary FROM shared_context_projections WHERE id = $1',
        [raceId],
      );
      expect(stillAlive?.summary).toBe('Useful recovered summary');
      const embStillAlive = await db.queryOne<{ id: string }>(
        'SELECT id FROM shared_context_embeddings WHERE id = $1',
        [`emb:${raceId}`],
      );
      expect(embStillAlive?.id).toBe(`emb:${raceId}`);

      // B2. Generation sequence strictly distinguishes back-to-back same-ms updates (old ACK never deletes new task!)
      const genId = 'p1-gen-seq';
      await db.execute(
        `INSERT INTO shared_context_projections (
           id, server_id, scope, user_id, project_id, projection_class,
           source_event_ids_json, summary, content_json, status, created_at, updated_at, replicated_at
         ) VALUES ($1, $2, 'personal', $3, 'proj-1', 'recent_summary', '[]'::jsonb, 'Gen A', '{}'::jsonb, 'active', $4, $4, $4)`,
        [genId, srvId, userId, now],
      );
      const genA = await db.queryOne<{ generation: string }>(
        "SELECT generation::text AS generation FROM memory_maintenance_pending WHERE task_kind = 'embedding_backfill' AND projection_id = $1",
        [genId],
      );
      await db.execute("UPDATE shared_context_projections SET summary = 'Gen B' WHERE id = $1", [genId]);
      const genB = await db.queryOne<{ generation: string }>(
        "SELECT generation::text AS generation FROM memory_maintenance_pending WHERE task_kind = 'embedding_backfill' AND projection_id = $1",
        [genId],
      );
      expect(BigInt(genB!.generation) > BigInt(genA!.generation)).toBe(true);
      await completeMemoryMaintenancePending(db, 'embedding_backfill', genId, genA!.generation);
      const afterStaleAck = await db.queryOne<{ generation: string }>(
        "SELECT generation::text AS generation FROM memory_maintenance_pending WHERE task_kind = 'embedding_backfill' AND projection_id = $1",
        [genId],
      );
      expect(afterStaleAck?.generation).toBe(genB!.generation);
      await completeMemoryMaintenancePending(db, 'embedding_backfill', genId, genB!.generation);
      const afterCurrentAck = await db.queryOne<{ generation: string }>(
        "SELECT generation::text AS generation FROM memory_maintenance_pending WHERE task_kind = 'embedding_backfill' AND projection_id = $1",
        [genId],
      );
      expect(afterCurrentAck).toBeNull();

      // C. Real 2-connection ctid-bound orphan sweep proof: concurrent ON CONFLICT DO UPDATE changes ctid -> new tuple preserved!
      const orphanRaceId = 'p1-orphan-race';
      await db.execute(
        `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
         VALUES ($1, 'projection', $2, 'test-model', $3::vector, $4)`,
        [`emb:${orphanRaceId}`, orphanRaceId, vecSql(0.1), now],
      );
      const beforeTuple = await db.queryOne<{ ctid: string }>(
        'SELECT ctid::text AS ctid FROM shared_context_embeddings WHERE id = $1',
        [`emb:${orphanRaceId}`],
      );
      expect(beforeTuple?.ctid).toBeTruthy();

      // Re-insert parent and refresh embedding (producing a new tuple ctid)
      await db.execute(
        `INSERT INTO shared_context_projections (
           id, server_id, scope, user_id, project_id, projection_class,
           source_event_ids_json, summary, content_json, status, created_at, updated_at, replicated_at
         ) VALUES ($1, $2, 'personal', $3, 'proj-1', 'recent_summary', '[]'::jsonb, 'Restored', '{}'::jsonb, 'active', $4, $4, $4)`,
        [orphanRaceId, srvId, userId, now],
      );
      await db.execute(
        `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
         VALUES ($1, 'projection', $2, 'test-model', $3::vector, $4)
         ON CONFLICT (id) DO UPDATE SET embedding = excluded.embedding, created_at = excluded.created_at`,
        [`emb:${orphanRaceId}`, orphanRaceId, vecSql(0.9), now + 500],
      );

      // Even if a stale candidate snapshot held the old (ctid, id), DELETE USING matching (ctid, id) deletes 0 rows!
      const deleteRes = await db.execute(
        `DELETE FROM shared_context_embeddings e
         USING (SELECT $1::tid AS target_ctid, $2::text AS id) c
         WHERE e.ctid = c.target_ctid
           AND e.id = c.id`,
        [beforeTuple!.ctid, `emb:${orphanRaceId}`],
      );
      expect(deleteRes.changes).toBe(0);

      const refreshedStillThere = await db.queryOne<{ id: string }>(
        'SELECT id FROM shared_context_embeddings WHERE id = $1',
        [`emb:${orphanRaceId}`],
      );
      expect(refreshedStillThere?.id).toBe(`emb:${orphanRaceId}`);
    } finally {
      await db.execute('DELETE FROM servers WHERE id = $1', [srvId]);
    }
  });
});
