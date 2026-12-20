import type { Database } from '../db/client.js';

export type MemoryMaintenanceTaskKind = 'noise_cleanup' | 'embedding_backfill';

export interface MemoryMaintenanceWatermark {
  updatedAt: number;
  id: string;
}

export const PENDING_RETRY_BASE_MS = 30_000;
export const PENDING_RETRY_MAX_MS = 3_600_000;

function isMissingMaintenanceTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string'
    && /relation ["']?memory_maintenance_(?:watermarks|pending)["']? does not exist/i.test(message)
  );
}

export function isWatermarkAfter(
  candidate: MemoryMaintenanceWatermark,
  baseline: MemoryMaintenanceWatermark,
): boolean {
  if (candidate.updatedAt !== baseline.updatedAt) {
    return candidate.updatedAt > baseline.updatedAt;
  }
  return candidate.id > baseline.id;
}

export function computePendingRetryDelayMs(attempts: number): number {
  const exp = Math.max(0, Math.min(7, Math.trunc(attempts)));
  return Math.min(PENDING_RETRY_MAX_MS, PENDING_RETRY_BASE_MS * 2 ** exp);
}

export async function readMemoryMaintenanceWatermark(
  db: Database,
  name: string,
): Promise<MemoryMaintenanceWatermark | null> {
  if (typeof db.queryOne !== 'function') return null;
  try {
    const row = await db.queryOne<{
      watermark_updated_at: number | string | null;
      watermark_id: string | null;
    }>(
      `SELECT watermark_updated_at, watermark_id
       FROM memory_maintenance_watermarks
       WHERE name = $1`,
      [name],
    );
    if (!row) return null;
    const updatedAt = Number(row.watermark_updated_at ?? 0);
    const id = typeof row.watermark_id === 'string' ? row.watermark_id : '';
    if (!Number.isFinite(updatedAt)) return null;
    return { updatedAt, id };
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return null;
    throw err;
  }
}

export async function writeMemoryMaintenanceWatermark(
  db: Database,
  name: string,
  watermark: MemoryMaintenanceWatermark,
): Promise<void> {
  if (typeof db.execute !== 'function') return;
  try {
    await db.execute(
      `INSERT INTO memory_maintenance_watermarks (name, watermark_updated_at, watermark_id, updated_at)
       VALUES ($1, $2::bigint, $3::text, $4::bigint)
       ON CONFLICT (name) DO UPDATE SET
         watermark_updated_at = CASE
           WHEN (EXCLUDED.watermark_updated_at, EXCLUDED.watermark_id) >
                (memory_maintenance_watermarks.watermark_updated_at, memory_maintenance_watermarks.watermark_id)
             THEN EXCLUDED.watermark_updated_at
           ELSE memory_maintenance_watermarks.watermark_updated_at
         END,
         watermark_id = CASE
           WHEN (EXCLUDED.watermark_updated_at, EXCLUDED.watermark_id) >
                (memory_maintenance_watermarks.watermark_updated_at, memory_maintenance_watermarks.watermark_id)
             THEN EXCLUDED.watermark_id
           ELSE memory_maintenance_watermarks.watermark_id
         END,
         updated_at = GREATEST(memory_maintenance_watermarks.updated_at, EXCLUDED.updated_at)`,
      [name, Math.trunc(watermark.updatedAt), watermark.id, Date.now()],
    );
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return;
    throw err;
  }
}

export async function enqueueMemoryMaintenancePending(
  db: Database,
  taskKind: MemoryMaintenanceTaskKind,
  projectionId: string,
  delayMs = 0,
  lastError: string | null = null,
): Promise<void> {
  if (typeof db.execute !== 'function') return;
  const now = Date.now();
  const nextRetryAt = now + Math.max(0, Math.trunc(delayMs));
  try {
    // DO NOTHING on conflict so an existing trigger-owned generation/retry row is never stomped or blocked.
    await db.execute(
      `INSERT INTO memory_maintenance_pending (task_kind, projection_id, generation, enqueued_at, attempts, next_retry_at, last_error)
       VALUES ($1, $2, nextval('memory_maintenance_generation_seq'), $3::bigint, 0, $4::bigint, $5)
       ON CONFLICT (task_kind, projection_id) DO NOTHING`,
      [taskKind, projectionId, now, nextRetryAt, lastError],
    );
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return;
    throw err;
  }
}

export async function markMemoryMaintenancePendingRetry(
  db: Database,
  taskKind: MemoryMaintenanceTaskKind,
  projectionId: string,
  observedGeneration: number | string,
  currentAttempts: number,
  lastError: string | null = null,
): Promise<void> {
  if (typeof db.execute !== 'function') return;
  const nextAttempts = Math.max(0, Math.trunc(currentAttempts)) + 1;
  const nextRetryAt = Date.now() + computePendingRetryDelayMs(nextAttempts - 1);
  try {
    // Lock non-blockingly and match EXACT generation so concurrent trigger updates are never overwritten or awaited.
    await db.execute(
      `WITH target AS (
         SELECT task_kind, projection_id, generation
         FROM memory_maintenance_pending
         WHERE task_kind = $1
           AND projection_id = $2
           AND generation = $3::bigint
         FOR UPDATE SKIP LOCKED
       )
       UPDATE memory_maintenance_pending q
       SET attempts = $4,
           next_retry_at = $5::bigint,
           last_error = $6
       FROM target t
       WHERE q.task_kind = t.task_kind
         AND q.projection_id = t.projection_id
         AND q.generation = t.generation`,
      [taskKind, projectionId, String(observedGeneration), nextAttempts, nextRetryAt, lastError],
    );
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return;
    throw err;
  }
}

export async function completeMemoryMaintenancePending(
  db: Database,
  taskKind: MemoryMaintenanceTaskKind,
  projectionId: string,
  observedGeneration: number | string,
): Promise<void> {
  if (typeof db.execute !== 'function') return;
  try {
    // Lock non-blockingly and match EXACT generation so an older ACK never deletes a newer same-ms update.
    await db.execute(
      `WITH target AS (
         SELECT task_kind, projection_id, generation
         FROM memory_maintenance_pending
         WHERE task_kind = $1
           AND projection_id = $2
           AND generation = $3::bigint
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM memory_maintenance_pending q
       USING target t
       WHERE q.task_kind = t.task_kind
         AND q.projection_id = t.projection_id
         AND q.generation = t.generation`,
      [taskKind, projectionId, String(observedGeneration)],
    );
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return;
    throw err;
  }
}

export async function readDueMemoryMaintenancePending<T = { projection_id: string; generation: number | string; attempts: number }>(
  db: Database,
  sql: string,
  params: unknown[],
): Promise<T[]> {
  if (typeof db.query !== 'function') return [];
  try {
    return await db.query<T>(sql, params);
  } catch (err) {
    if (isMissingMaintenanceTableError(err)) return [];
    throw err;
  }
}
