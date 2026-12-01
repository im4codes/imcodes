/**
 * Cron handler: clean child records/embeddings and convert expired retired
 * projections ('archived' or 'superseded' older than 90 days) into permanent
 * lightweight 'deleted' tombstones so daemon re-sync can never resurrect them.
 */
import type { Env } from '../env.js';
import logger from '../util/logger.js';

const ARCHIVED_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90 days

export async function memoryPruningCron(env: Env): Promise<void> {
  const now = Date.now();
  const cutoff = now - ARCHIVED_MAX_AGE_MS;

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

    if (counts.tombstoned > 0) {
      logger.info(counts, 'memory-pruning: converted expired retired projections to permanent tombstones');
    }
    return;
  }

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

  const tombstoned = result.changes;
  if (tombstoned > 0) {
    logger.info({ tombstoned }, 'memory-pruning: converted expired retired projections to tombstones');
  }
}
