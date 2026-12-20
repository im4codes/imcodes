/**
 * Server-side embedding generation.
 *
 * As of the worker-pool refactor, this module is a thin wrapper around
 * `EmbeddingPool` (`./embedding-pool.ts`), which runs the actual
 * `@huggingface/transformers` pipeline inside a `worker_threads` worker.
 * That keeps the model load (~1.4 s first time) and inference (~5 ms /
 * call) off the main event loop so request handling, WebSocket IO, and
 * cron jobs are never starved.
 *
 * Public API is unchanged from the pre-worker version — every existing
 * caller (`storeProjectionEmbedding`, `backfillEmbeddings`, the
 * `searchSemanticMemoryView` query path, the `/api/embedding` route)
 * gets the worker behavior automatically.
 */

import { EMBEDDING_MODEL, embeddingToSql } from '../../../shared/embedding-config.js';
import { redactSensitiveText } from '../../../shared/redact-secrets.js';
import logger from './logger.js';
import { getEmbeddingPool } from './embedding-pool.js';
import type { Database } from '../db/client.js';
import {
  completeMemoryMaintenancePending,
  enqueueMemoryMaintenancePending,
  isWatermarkAfter,
  markMemoryMaintenancePendingRetry,
  PENDING_RETRY_BASE_MS,
  readDueMemoryMaintenancePending,
  readMemoryMaintenanceWatermark,
  writeMemoryMaintenanceWatermark,
  type MemoryMaintenanceWatermark,
} from './memory-maintenance-watermark.js';

export { EMBEDDING_DIM, cosineSimilarity, embeddingToSql, sqlToEmbedding } from '../../../shared/embedding-config.js';

export const BACKFILL_EMBEDDINGS_WATERMARK_NAME = 'embedding_backfill';
export const DEFAULT_BACKFILL_BATCH_SIZE = 500;
export const DEFAULT_BACKFILL_MAX_BATCHES = 4;
export const DEFAULT_BACKFILL_MAX_EMBED_PER_RUN = 200;

export interface BackfillEmbeddingsOptions {
  batchSize?: number;
  maxBatches?: number;
  maxEmbedPerRun?: number;
}

/**
 * Generate a normalized embedding vector for a text string.
 * Returns a Float32Array of EMBEDDING_DIM dimensions, or null if the
 * worker pool is permanently unavailable on this host (e.g. transformers
 * not installed, onnxruntime native binding can't load).
 *
 * Transient errors (per-request timeout, worker crash) are swallowed and
 * surface as null too — callers treat null as "best-effort skipped".
 */
export async function generateEmbedding(text: string): Promise<Float32Array | null> {
  const pool = getEmbeddingPool();
  if (!pool.isAvailable()) return null;
  try {
    return await pool.embed(text);
  } catch (err) {
    logger.warn({ err }, 'generateEmbedding: pool rejected request');
    return null;
  }
}

/**
 * Check if the embedding worker is available.
 * Returns false once the pool has hit a sticky failure.
 */
export async function isEmbeddingAvailable(): Promise<boolean> {
  const pool = getEmbeddingPool();
  if (!pool.isAvailable()) return false;
  // Probe with a tiny payload — if the worker is alive but the model
  // hasn't loaded yet, this triggers the lazy load. A failure here
  // sticky-disables the pool and we return false.
  try {
    const v = await pool.embed('ping');
    return v !== null;
  } catch {
    return false;
  }
}

type StoreEmbeddingOutcome = 'stored' | 'skipped_changed' | 'failed';

async function storeProjectionEmbeddingWithStatus(
  db: Database,
  projectionId: string,
  summary: string,
): Promise<StoreEmbeddingOutcome> {
  const cleaned = redactSensitiveText(summary);
  const embedding = await generateEmbedding(cleaned);
  if (!embedding) return 'failed';

  const upsertSql = `INSERT INTO shared_context_embeddings (id, source_kind, source_id, embedding_model, embedding, created_at)
     VALUES ($1, 'projection', $2, $3, $4, $5)
     ON CONFLICT (id) DO UPDATE SET
       embedding = excluded.embedding,
       embedding_model = excluded.embedding_model,
       created_at = excluded.created_at`;
  const upsertParams = [`emb:${projectionId}`, projectionId, EMBEDDING_MODEL, embeddingToSql(embedding), Date.now()];

  if (typeof db.transaction === 'function') {
    return db.transaction(async (tx) => {
      const current = await tx.queryOne<{ status: string | null; summary: string }>(
        `SELECT status, summary
         FROM shared_context_projections
         WHERE id = $1
         FOR UPDATE`,
        [projectionId],
      );
      if (!current || (current.status ?? 'active') !== 'active') return 'skipped_changed';
      if (redactSensitiveText(current.summary) !== cleaned) return 'skipped_changed';
      await tx.execute(upsertSql, upsertParams);
      return 'stored';
    });
  }

  await db.execute(upsertSql, upsertParams);
  return 'stored';
}

/**
 * Generate an embedding for a projection summary and store it in shared_context_embeddings.
 * Upserts — safe to call multiple times for the same projection.
 *
 * Defense-in-depth redaction: replicated daemon summaries are already redacted at
 * the producer, but a misbehaving daemon (or a custom-pattern miss) must not be
 * able to leak secrets into the server's vector store. We re-run the deterministic
 * baseline redaction here before generating the embedding. Query embeddings are
 * NOT redacted by design — redacting user query text would degrade retrieval
 * intent. The security boundary lives on stored projection vectors.
 * (memory-system-1.1-foundations spec.md:178)
 */
export async function storeProjectionEmbedding(db: Database, projectionId: string, summary: string): Promise<void> {
  await storeProjectionEmbeddingWithStatus(db, projectionId, summary);
}

interface PendingEmbeddingRow {
  projection_id: string;
  enqueued_at: number | string;
  attempts: number;
  summary: string | null;
  status: string | null;
  existing_source_id: string | null;
  existing_created_at: number | string | null;
}

async function drainPendingEmbeddingBackfill(
  db: Database,
  batchSize: number,
  maxEmbedAttempts: number,
): Promise<{ filled: number; attemptsUsed: number; workerUnavailable: boolean }> {
  const now = Date.now();
  const pendingRows = await readDueMemoryMaintenancePending<PendingEmbeddingRow>(
    db,
    `SELECT q.projection_id, q.enqueued_at, q.attempts,
            p.summary, p.status,
            e.source_id AS existing_source_id, e.created_at AS existing_created_at
     FROM memory_maintenance_pending q
     LEFT JOIN shared_context_projections p ON p.id = q.projection_id
     LEFT JOIN shared_context_embeddings e ON e.source_id = q.projection_id AND e.source_kind = 'projection'
     WHERE q.task_kind = $1
       AND q.next_retry_at <= $2::bigint
     ORDER BY q.next_retry_at ASC, q.enqueued_at ASC, q.projection_id ASC
     LIMIT $3`,
    [BACKFILL_EMBEDDINGS_WATERMARK_NAME, now, batchSize],
  );
  if (pendingRows.length === 0) return { filled: 0, attemptsUsed: 0, workerUnavailable: false };

  let filled = 0;
  let attemptsUsed = 0;

  for (const row of pendingRows) {
    const enqueuedAt = Number(row.enqueued_at);
    if ((row.status ?? 'active') !== 'active' || !row.summary) {
      await completeMemoryMaintenancePending(db, BACKFILL_EMBEDDINGS_WATERMARK_NAME, row.projection_id, enqueuedAt);
      continue;
    }
    const existingCreatedAt = row.existing_created_at === null || row.existing_created_at === undefined
      ? null
      : Number(row.existing_created_at);
    if (row.existing_source_id && existingCreatedAt !== null && Number.isFinite(existingCreatedAt) && existingCreatedAt >= enqueuedAt) {
      await completeMemoryMaintenancePending(db, BACKFILL_EMBEDDINGS_WATERMARK_NAME, row.projection_id, enqueuedAt);
      continue;
    }
    if (attemptsUsed >= maxEmbedAttempts) {
      break;
    }
    if (!getEmbeddingPool().isAvailable()) {
      return { filled, attemptsUsed, workerUnavailable: true };
    }
    attemptsUsed++;
    try {
      const outcome = await storeProjectionEmbeddingWithStatus(db, row.projection_id, row.summary);
      if (outcome === 'failed' || !getEmbeddingPool().isAvailable()) {
        await markMemoryMaintenancePendingRetry(
          db,
          BACKFILL_EMBEDDINGS_WATERMARK_NAME,
          row.projection_id,
          enqueuedAt,
          row.attempts,
          'embedding_failed',
        );
        if (!getEmbeddingPool().isAvailable()) {
          return { filled, attemptsUsed, workerUnavailable: true };
        }
        continue;
      }
      if (outcome === 'stored') {
        filled++;
      }
      await completeMemoryMaintenancePending(db, BACKFILL_EMBEDDINGS_WATERMARK_NAME, row.projection_id, enqueuedAt);
    } catch (err) {
      await markMemoryMaintenancePendingRetry(
        db,
        BACKFILL_EMBEDDINGS_WATERMARK_NAME,
        row.projection_id,
        enqueuedAt,
        row.attempts,
        err instanceof Error ? err.message.slice(0, 200) : 'embedding_error',
      );
    }
  }

  return { filled, attemptsUsed, workerUnavailable: false };
}

/**
 * Backfill embeddings for active projections that don't have one yet.
 * Drains the durable pending queue (covering late/out-of-order writes, retries,
 * and summary updates) and advances a bounded `(updated_at, id)` cursor over
 * historical rows so routine restarts never run a full-table anti-join.
 */
export async function backfillEmbeddings(
  db: Database,
  options?: BackfillEmbeddingsOptions,
): Promise<number> {
  const batchSize =
    Number.isFinite(options?.batchSize) && (options?.batchSize ?? 0) > 0
      ? Math.min(2000, Math.floor(options!.batchSize!))
      : DEFAULT_BACKFILL_BATCH_SIZE;
  const maxBatches =
    Number.isFinite(options?.maxBatches) && (options?.maxBatches ?? 0) > 0
      ? Math.min(100, Math.floor(options!.maxBatches!))
      : DEFAULT_BACKFILL_MAX_BATCHES;
  const maxEmbedPerRun =
    Number.isFinite(options?.maxEmbedPerRun) && (options?.maxEmbedPerRun ?? 0) > 0
      ? Math.min(2000, Math.floor(options!.maxEmbedPerRun!))
      : DEFAULT_BACKFILL_MAX_EMBED_PER_RUN;

  const pendingResult = await drainPendingEmbeddingBackfill(db, batchSize, maxEmbedPerRun);
  let totalFilled = pendingResult.filled;
  let remainingEmbedBudget = maxEmbedPerRun - pendingResult.attemptsUsed;
  if (pendingResult.workerUnavailable || remainingEmbedBudget <= 0) {
    return totalFilled;
  }

  let cursor: MemoryMaintenanceWatermark = (await readMemoryMaintenanceWatermark(db, BACKFILL_EMBEDDINGS_WATERMARK_NAME)) ?? {
    updatedAt: 0,
    id: '',
  };

  for (let batch = 0; batch < maxBatches; batch++) {
    const candidates = await db.query<{ id: string; summary: string; updated_at?: number | string | null }>(
      `SELECT p.id, p.summary, p.updated_at
       FROM shared_context_projections p
       WHERE p.status = 'active'
         AND p.summary IS NOT NULL
         AND p.summary != ''
         AND (p.updated_at, p.id) > ($1::bigint, $2::text)
       ORDER BY p.updated_at ASC, p.id ASC
       LIMIT $3`,
      [Math.trunc(cursor.updatedAt), cursor.id, batchSize],
    );

    if (candidates.length === 0) break;

    const candidateIds = candidates.map((row) => row.id);
    const existingRows = await db.query<{ source_id: string }>(
      `SELECT source_id
       FROM shared_context_embeddings
       WHERE source_kind = 'projection'
         AND source_id = ANY($1::text[])`,
      [candidateIds],
    );
    const existingIds = new Set(existingRows.map((row) => row.source_id));
    const missingCount = candidates.reduce((acc, row) => acc + (existingIds.has(row.id) ? 0 : 1), 0);

    if (missingCount > 0) {
      if (!getEmbeddingPool().isAvailable()) {
        // Worker unavailable: do not advance watermark past unembedded rows.
        break;
      }
      logger.info({ count: missingCount, scanned: candidates.length }, 'Backfilling embeddings for projections...');
    }

    let filled = 0;
    let safeCursor: MemoryMaintenanceWatermark | null = null;
    let blocked = false;
    let failedCount = 0;

    for (const row of candidates) {
      const rowUpdatedAt = Number(row.updated_at ?? 0);
      if (!existingIds.has(row.id)) {
        if (remainingEmbedBudget <= 0 || !getEmbeddingPool().isAvailable()) {
          blocked = true;
          break;
        }
        remainingEmbedBudget--;
        try {
          const outcome = await storeProjectionEmbeddingWithStatus(db, row.id, row.summary);
          if (outcome === 'failed' || !getEmbeddingPool().isAvailable()) {
            if (!getEmbeddingPool().isAvailable()) {
              blocked = true;
              break;
            }
            // Enqueue failed row for retry so it never blocks subsequent rows permanently.
            await enqueueMemoryMaintenancePending(
              db,
              BACKFILL_EMBEDDINGS_WATERMARK_NAME,
              row.id,
              PENDING_RETRY_BASE_MS,
              'embedding_failed',
            );
            failedCount++;
          } else if (outcome === 'stored') {
            filled++;
          }
        } catch (err) {
          await enqueueMemoryMaintenancePending(
            db,
            BACKFILL_EMBEDDINGS_WATERMARK_NAME,
            row.id,
            PENDING_RETRY_BASE_MS,
            err instanceof Error ? err.message.slice(0, 200) : 'embedding_error',
          );
          failedCount++;
        }
      }
      if (Number.isFinite(rowUpdatedAt)) {
        safeCursor = { updatedAt: rowUpdatedAt, id: row.id };
      }
    }

    totalFilled += filled;

    if (safeCursor && isWatermarkAfter(safeCursor, cursor)) {
      cursor = safeCursor;
      await writeMemoryMaintenanceWatermark(db, BACKFILL_EMBEDDINGS_WATERMARK_NAME, cursor);
    }

    if (missingCount > 0) {
      logger.info({ filled, failed: failedCount, total: missingCount, blocked }, 'Embedding backfill batch complete');
    }

    if (blocked || candidates.length < batchSize) break;
  }

  return totalFilled;
}
