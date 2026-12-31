/**
 * Cron handler: clean child records/embeddings, convert expired retired
 * projections ('archived' or 'superseded' older than 90 days) into permanent
 * lightweight 'deleted' tombstones so daemon re-sync can never resurrect them,
 * sweep orphan projection embeddings safely in bounded chunks (binding ctid so
 * concurrent upserts are never deleted), and continue bounded background noise
 * cleanup and embedding backfill across ticks.
 */
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import logger from '../util/logger.js';
import { purgeRemoteMemoryNoiseProjections } from '../util/memory-noise-cleanup.js';
import { backfillEmbeddings } from '../util/embedding.js';
import {
  backfillCloudDocVectorIndexes,
  getRegisteredCloudDocVectorStorage,
} from '../cloud-docs/vector-index.js';
import { CLOUD_DOC_BACKFILL_DEFAULT_LIMIT } from '../../../shared/cloud-doc-search.js';

const ARCHIVED_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 days
export const ORPHAN_EMBEDDING_SWEEP_LIMIT = 5000;
const MEMORY_PRUNING_ADVISORY_LOCK_KEY = 42_159_001;

let pruningInFlight = false;

async function sweepOrphanProjectionEmbeddings(db: Database): Promise<number> {
  // Bind each selected tuple by (ctid, id) in a MATERIALIZED CTE so a concurrent
  // INSERT/ON CONFLICT DO UPDATE refreshing the same emb:<id> is never deleted.
  const result = await db.execute(
    `WITH candidates AS MATERIALIZED (
       SELECT e.ctid AS target_ctid, e.id
       FROM shared_context_embeddings e
       WHERE e.source_kind = 'projection'
         AND NOT EXISTS (
           SELECT 1
           FROM shared_context_projections p
           WHERE p.id = e.source_id
         )
       LIMIT $1
     )
     DELETE FROM shared_context_embeddings e
     USING candidates c
     WHERE e.ctid = c.target_ctid
       AND e.id = c.id`,
    [ORPHAN_EMBEDDING_SWEEP_LIMIT],
  );
  return result.changes;
}

async function runMemoryPruningBody(env: Env): Promise<void> {
  const now = Date.now();
  const cutoff = now - ARCHIVED_MAX_AGE_MS;
  let tombstoned = 0;

  if (typeof env.DB.transaction === 'function') {
    const counts = await env.DB.transaction(async (tx) => {
      const expired = await tx.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM shared_context_projections
         WHERE status IN ('archived', 'superseded')
           AND COALESCE(retired_at, updated_at) < $1
         ORDER BY id ASC
         FOR UPDATE`,
        [cutoff],
      );
      if (expired.length === 0) return { tombstoned: 0 };

      const allIds = expired.map((row) => row.id);

      // Lock/clean children before updating parent tombstones; keep projection IDs forever.
      await tx.execute(
        'DELETE FROM shared_context_records WHERE projection_id = ANY($1::text[])',
        [allIds],
      );
      await tx.execute(
        "DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id = ANY($1::text[])",
        [allIds],
      );

      const res = await tx.execute(
        `UPDATE shared_context_projections
         SET status = 'deleted',
             superseded_by_id = NULL,
             summary = '',
             content_json = '{}'::jsonb,
             source_event_ids_json = '[]'::jsonb,
             content_hash = NULL,
             retired_at = COALESCE(retired_at, $1),
             updated_at = $1
         WHERE id = ANY($2::text[])`,
        [now, allIds],
      );

      return { tombstoned: res.changes };
    });
    tombstoned = counts.tombstoned;
  } else {
    const result = await env.DB.execute(
      `UPDATE shared_context_projections
       SET status = 'deleted',
           superseded_by_id = NULL,
           summary = '',
           content_json = '{}'::jsonb,
           source_event_ids_json = '[]'::jsonb,
           content_hash = NULL,
           retired_at = COALESCE(retired_at, $1),
           updated_at = $1
       WHERE status IN ('archived', 'superseded')
         AND COALESCE(retired_at, updated_at) < $2`,
      [now, cutoff],
    );
    tombstoned = result.changes;
  }

  const orphansDeleted = await sweepOrphanProjectionEmbeddings(env.DB);
  const noiseDeleted = await purgeRemoteMemoryNoiseProjections(env.DB, {
    batchSize: 1000,
    maxBatches: 2,
  }).catch((err) => {
    logger.warn({ err }, 'memory-pruning: bounded noise cleanup continuation failed');
    return 0;
  });
  const embeddingsBackfilled = await backfillEmbeddings(env.DB, {
    batchSize: 500,
    maxBatches: 4,
    maxEmbedPerRun: 200,
  }).catch((err) => {
    logger.warn({ err }, 'memory-pruning: bounded embedding backfill continuation failed');
    return 0;
  });
  const cloudDocStorage = getRegisteredCloudDocVectorStorage();
  const cloudDocsIndexed = cloudDocStorage
    ? await backfillCloudDocVectorIndexes(env.DB, cloudDocStorage, {
      limit: CLOUD_DOC_BACKFILL_DEFAULT_LIMIT,
    }).catch((err) => {
      logger.warn({ err }, 'memory-pruning: bounded cloud-doc vector backfill failed');
      return { processed: 0, indexed: 0, lexicalOnly: 0, skipped: 0, failed: 0 };
    })
    : { processed: 0, indexed: 0, lexicalOnly: 0, skipped: 0, failed: 0 };

  if (tombstoned > 0 || orphansDeleted > 0 || noiseDeleted > 0 || embeddingsBackfilled > 0 || cloudDocsIndexed.processed > 0) {
    logger.info(
      { tombstoned, orphansDeleted, noiseDeleted, embeddingsBackfilled, cloudDocsIndexed },
      'memory-pruning: maintenance tick completed',
    );
  }
}

export async function memoryPruningCron(env: Env): Promise<void> {
  if (pruningInFlight) return;
  pruningInFlight = true;
  try {
    if (typeof env.DB.withConnection === 'function') {
      await env.DB.withConnection(async (conn) => {
        const lock = await conn.queryOne<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1::bigint) AS acquired',
          [MEMORY_PRUNING_ADVISORY_LOCK_KEY],
        );
        if (!lock?.acquired) return;
        try {
          await runMemoryPruningBody({ ...env, DB: conn });
        } finally {
          try {
            await conn.queryOne('SELECT pg_advisory_unlock($1::bigint)', [MEMORY_PRUNING_ADVISORY_LOCK_KEY]);
          } catch (unlockErr) {
            logger.error({ err: unlockErr }, 'memory-pruning: failed to release advisory lock; destroying connection');
            throw unlockErr;
          }
        }
      }, { destroyOnError: true });
      return;
    }
    await runMemoryPruningBody(env);
  } finally {
    pruningInFlight = false;
  }
}
