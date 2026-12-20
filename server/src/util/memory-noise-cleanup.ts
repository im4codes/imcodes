import type { Database } from '../db/client.js';
import { isMemoryNoiseSummary } from '../../../shared/memory-noise-patterns.js';
import {
  completeMemoryMaintenancePending,
  isWatermarkAfter,
  markMemoryMaintenancePendingRetry,
  readDueMemoryMaintenancePending,
  readMemoryMaintenanceWatermark,
  writeMemoryMaintenanceWatermark,
  type MemoryMaintenanceWatermark,
} from './memory-maintenance-watermark.js';

export const NOISE_CLEANUP_WATERMARK_NAME = 'noise_cleanup';
export const DEFAULT_NOISE_CLEANUP_BATCH_SIZE = 1000;
export const DEFAULT_NOISE_CLEANUP_MAX_BATCHES = 5;

export interface NoiseCleanupOptions {
  batchSize?: number;
  maxBatches?: number;
}

interface NoiseDeleteOutcome {
  deleted: number;
  skippedIds: string[];
  keptIds: string[];
}

function placeholders(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => `$${index + 1 + offset}`).join(', ');
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return fallback;
  return Math.min(max, Math.floor(value));
}

function isActiveNoiseProjection(row: { summary?: string | null; status?: string | null }): boolean {
  return (
    (row.status ?? 'active') === 'active'
    && typeof row.summary === 'string'
    && row.summary.length > 0
    && isMemoryNoiseSummary(row.summary)
  );
}

async function deleteNoiseBatch(db: Database, candidateIds: string[]): Promise<NoiseDeleteOutcome> {
  if (candidateIds.length === 0) return { deleted: 0, skippedIds: [], keptIds: [] };

  if (typeof db.transaction === 'function') {
    return db.transaction(async (tx) => {
      // Re-read summary & status UNDER the row lock so concurrent updates turning a noisy
      // projection back into clean memory (or retired tombstones) are never deleted.
      const locked = await tx.query<{ id: string; summary: string | null; status: string | null }>(
        `SELECT id, summary, status
         FROM shared_context_projections
         WHERE id = ANY($1::text[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [candidateIds],
      );
      const lockedIdSet = new Set(locked.map((row) => row.id));
      const skippedIds = candidateIds.filter((id) => !lockedIdSet.has(id));
      const confirmedBadIds: string[] = [];
      const keptIds: string[] = [];
      for (const row of locked) {
        if (isActiveNoiseProjection(row)) {
          confirmedBadIds.push(row.id);
        } else {
          keptIds.push(row.id);
        }
      }
      if (confirmedBadIds.length === 0) {
        return { deleted: 0, skippedIds, keptIds };
      }

      const idsSql = placeholders(confirmedBadIds.length);
      await tx.execute(
        `DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id IN (${idsSql})`,
        confirmedBadIds,
      );
      await tx.execute(
        `DELETE FROM shared_context_projections WHERE id IN (${idsSql})`,
        confirmedBadIds,
      );
      return { deleted: confirmedBadIds.length, skippedIds, keptIds };
    });
  }

  const idsSql = placeholders(candidateIds.length);
  await db.execute(
    `DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id IN (${idsSql})`,
    candidateIds,
  );
  await db.execute(
    `DELETE FROM shared_context_projections WHERE id IN (${idsSql})`,
    candidateIds,
  );
  return { deleted: candidateIds.length, skippedIds: [], keptIds: [] };
}

interface PendingNoiseRow {
  projection_id: string;
  generation: number | string;
  attempts: number;
  summary: string | null;
  status: string | null;
}

async function drainPendingNoiseCleanup(db: Database, batchSize: number): Promise<number> {
  const now = Date.now();
  // FOR UPDATE OF q SKIP LOCKED skips any pending row held by an uncommitted writer tx immediately.
  const pendingRows = await readDueMemoryMaintenancePending<PendingNoiseRow>(
    db,
    `SELECT q.projection_id, q.generation, q.attempts, p.summary, p.status
     FROM memory_maintenance_pending q
     LEFT JOIN shared_context_projections p ON p.id = q.projection_id
     WHERE q.task_kind = $1
       AND q.next_retry_at <= $2::bigint
     ORDER BY q.next_retry_at ASC, q.generation ASC, q.projection_id ASC
     LIMIT $3
     FOR UPDATE OF q SKIP LOCKED`,
    [NOISE_CLEANUP_WATERMARK_NAME, now, batchSize],
  );
  if (pendingRows.length === 0) return 0;

  const byId = new Map(pendingRows.map((row) => [row.projection_id, row]));
  const badIds: string[] = [];
  for (const row of pendingRows) {
    if (isActiveNoiseProjection(row)) {
      badIds.push(row.projection_id);
    } else {
      await completeMemoryMaintenancePending(db, NOISE_CLEANUP_WATERMARK_NAME, row.projection_id, row.generation);
    }
  }

  if (badIds.length === 0) return 0;

  const outcome = await deleteNoiseBatch(db, badIds);
  const skippedSet = new Set(outcome.skippedIds);

  for (const id of badIds) {
    const row = byId.get(id)!;
    if (skippedSet.has(id)) {
      // Non-blocking retry mark (exact generation + SKIP LOCKED); if a writer holds the row it stays queued.
      await markMemoryMaintenancePendingRetry(db, NOISE_CLEANUP_WATERMARK_NAME, id, row.generation, row.attempts, 'row_locked');
    } else {
      await completeMemoryMaintenancePending(db, NOISE_CLEANUP_WATERMARK_NAME, id, row.generation);
    }
  }
  return outcome.deleted;
}

export async function purgeRemoteMemoryNoiseProjections(
  db: Database,
  options?: NoiseCleanupOptions,
): Promise<number> {
  const batchSize = clampPositiveInt(options?.batchSize, DEFAULT_NOISE_CLEANUP_BATCH_SIZE, 5000);
  const maxBatches = clampPositiveInt(options?.maxBatches, DEFAULT_NOISE_CLEANUP_MAX_BATCHES, 100);

  let totalDeleted = await drainPendingNoiseCleanup(db, batchSize);

  let cursor: MemoryMaintenanceWatermark = (await readMemoryMaintenanceWatermark(db, NOISE_CLEANUP_WATERMARK_NAME)) ?? {
    updatedAt: 0,
    id: '',
  };

  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await db.query<{ id: string; summary: string; updated_at?: number | string | null; status?: string | null }>(
      `SELECT id, summary, updated_at, status
       FROM shared_context_projections
       WHERE status = 'active'
         AND summary IS NOT NULL
         AND summary != ''
         AND (updated_at, id) > ($1::bigint, $2::text)
       ORDER BY updated_at ASC, id ASC
       LIMIT $3`,
      [Math.trunc(cursor.updatedAt), cursor.id, batchSize],
    );
    if (rows.length === 0) break;

    const badIds = rows.filter((row) => isActiveNoiseProjection(row)).map((row) => row.id);
    let skippedSet = new Set<string>();
    if (badIds.length > 0) {
      const outcome = await deleteNoiseBatch(db, badIds);
      totalDeleted += outcome.deleted;
      skippedSet = new Set(outcome.skippedIds);
    }

    // Advance the historical cursor strictly up to the last contiguous non-skipped row.
    // Never write into memory_maintenance_pending while a writer holds the parent lock (avoids lock waits/deadlocks);
    // lock-skipped rows are revisited on the next tick once unlocked (and trigger-updated rows are enqueued atomically).
    let safeCursor: MemoryMaintenanceWatermark | null = null;
    for (const row of rows) {
      if (skippedSet.has(row.id)) break;
      const rowUpdatedAt = Number(row.updated_at ?? 0);
      if (Number.isFinite(rowUpdatedAt)) {
        safeCursor = { updatedAt: rowUpdatedAt, id: row.id };
      }
    }

    if (safeCursor && isWatermarkAfter(safeCursor, cursor)) {
      cursor = safeCursor;
      await writeMemoryMaintenanceWatermark(db, NOISE_CLEANUP_WATERMARK_NAME, cursor);
    }

    if (skippedSet.size > 0 || rows.length < batchSize) break;
  }

  return totalDeleted;
}
