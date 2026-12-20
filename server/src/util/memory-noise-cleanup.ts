import type { Database } from '../db/client.js';
import { isMemoryNoiseSummary } from '../../../shared/memory-noise-patterns.js';
import {
  isWatermarkAfter,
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

function placeholders(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, index) => `$${index + 1 + offset}`).join(', ');
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return fallback;
  return Math.min(max, Math.floor(value));
}

async function deleteNoiseBatch(db: Database, badIds: string[]): Promise<number> {
  if (badIds.length === 0) return 0;

  if (typeof db.transaction === 'function') {
    return db.transaction(async (tx) => {
      const locked = await tx.query<{ id: string }>(
        `SELECT id
         FROM shared_context_projections
         WHERE id = ANY($1::text[])
         ORDER BY id ASC
         FOR UPDATE SKIP LOCKED`,
        [badIds],
      );
      const lockedIds = locked.map((row) => row.id);
      if (lockedIds.length === 0) return 0;

      const idsSql = placeholders(lockedIds.length);
      await tx.execute(
        `DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id IN (${idsSql})`,
        lockedIds,
      );
      await tx.execute(
        `DELETE FROM shared_context_projections WHERE id IN (${idsSql})`,
        lockedIds,
      );
      return lockedIds.length;
    });
  }

  const idsSql = placeholders(badIds.length);
  await db.execute(
    `DELETE FROM shared_context_embeddings WHERE source_kind = 'projection' AND source_id IN (${idsSql})`,
    badIds,
  );
  await db.execute(
    `DELETE FROM shared_context_projections WHERE id IN (${idsSql})`,
    badIds,
  );
  return badIds.length;
}

export async function purgeRemoteMemoryNoiseProjections(
  db: Database,
  options?: NoiseCleanupOptions,
): Promise<number> {
  const batchSize = clampPositiveInt(options?.batchSize, DEFAULT_NOISE_CLEANUP_BATCH_SIZE, 5000);
  const maxBatches = clampPositiveInt(options?.maxBatches, DEFAULT_NOISE_CLEANUP_MAX_BATCHES, 100);

  let cursor: MemoryMaintenanceWatermark = (await readMemoryMaintenanceWatermark(db, NOISE_CLEANUP_WATERMARK_NAME)) ?? {
    updatedAt: 0,
    id: '',
  };
  let totalDeleted = 0;

  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await db.query<{ id: string; summary: string; updated_at?: number | string | null }>(
      `SELECT id, summary, updated_at
       FROM shared_context_projections
       WHERE summary IS NOT NULL
         AND summary != ''
         AND (updated_at, id) > ($1::bigint, $2::text)
       ORDER BY updated_at ASC, id ASC
       LIMIT $3`,
      [Math.trunc(cursor.updatedAt), cursor.id, batchSize],
    );
    if (rows.length === 0) break;

    const badIds = rows.filter((row) => isMemoryNoiseSummary(row.summary)).map((row) => row.id);
    if (badIds.length > 0) {
      totalDeleted += await deleteNoiseBatch(db, badIds);
    }

    const lastRow = rows[rows.length - 1]!;
    const lastUpdatedAt = Number(lastRow.updated_at ?? 0);
    if (Number.isFinite(lastUpdatedAt)) {
      const nextCursor: MemoryMaintenanceWatermark = { updatedAt: lastUpdatedAt, id: lastRow.id };
      if (isWatermarkAfter(nextCursor, cursor)) {
        cursor = nextCursor;
        await writeMemoryMaintenanceWatermark(db, NOISE_CLEANUP_WATERMARK_NAME, cursor);
      }
    }

    if (rows.length < batchSize) break;
  }

  return totalDeleted;
}
