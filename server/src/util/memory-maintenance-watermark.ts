import type { Database } from '../db/client.js';

export interface MemoryMaintenanceWatermark {
  updatedAt: number;
  id: string;
}

function isMissingWatermarkTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === '42P01') return true;
  const message = (err as { message?: unknown }).message;
  return (
    typeof message === 'string'
    && /relation ["']?memory_maintenance_watermarks["']? does not exist/i.test(message)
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
    if (isMissingWatermarkTableError(err)) return null;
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
    if (isMissingWatermarkTableError(err)) return;
    throw err;
  }
}
