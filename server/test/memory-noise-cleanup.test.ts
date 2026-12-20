import { describe, expect, it } from 'vitest';
import type { Database } from '../src/db/client.js';
import {
  NOISE_CLEANUP_WATERMARK_NAME,
  purgeRemoteMemoryNoiseProjections,
} from '../src/util/memory-noise-cleanup.js';

describe('purgeRemoteMemoryNoiseProjections', () => {
  it('deletes noisy remote projections and their embeddings', async () => {
    const executeCalls: Array<{ sql: string; params: unknown[] }> = [];
    const db: Database = {
      query: async () => [
        { id: 'good-1', summary: 'Useful summary', updated_at: 100 },
        { id: 'bad-1', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 200 },
      ],
      queryOne: async () => null,
      execute: async (sql: string, params: unknown[] = []) => {
        executeCalls.push({ sql, params });
        return { changes: 1 };
      },
      exec: async () => {},
      close: async () => {},
    } as unknown as Database;

    await expect(purgeRemoteMemoryNoiseProjections(db)).resolves.toBe(1);
    expect(executeCalls.slice(0, 2)).toEqual([
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_embeddings'),
        params: ['bad-1'],
      }),
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_projections'),
        params: ['bad-1'],
      }),
    ]);
    expect(executeCalls[2]).toEqual(
      expect.objectContaining({
        sql: expect.stringContaining('INSERT INTO memory_maintenance_watermarks'),
        params: expect.arrayContaining([NOISE_CLEANUP_WATERMARK_NAME, 200, 'bad-1']),
      }),
    );
  });

  it('scans in bounded batches, skips already-scanned rows via persisted watermark, and processes new rows', async () => {
    const rows = [
      { id: 'a1', summary: 'Clean 1', updated_at: 100 },
      { id: 'a2', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 200 },
      { id: 'a3', summary: 'Clean 2', updated_at: 300 },
    ];
    let watermark: { watermark_updated_at: number; watermark_id: string } | null = null;
    const deletedIds: string[] = [];
    const scanQueries: Array<{ sql: string; params: unknown[] }> = [];

    const db: Database = {
      queryOne: async (sql: string) => {
        if (sql.includes('memory_maintenance_watermarks')) return watermark;
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM shared_context_projections') && sql.includes('ORDER BY updated_at ASC, id ASC')) {
          scanQueries.push({ sql, params });
          const [wmTs, wmId, limit] = params as [number, string, number];
          return rows
            .filter((r) => r.updated_at > wmTs || (r.updated_at === wmTs && r.id > wmId))
            .sort((a, b) => a.updated_at - b.updated_at || a.id.localeCompare(b.id))
            .slice(0, limit);
        }
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('memory_maintenance_watermarks')) {
          watermark = { watermark_updated_at: params[1] as number, watermark_id: params[2] as string };
          return { changes: 1 };
        }
        if (sql.includes('DELETE FROM shared_context_projections')) {
          deletedIds.push(...(params as string[]));
        }
        return { changes: params.length };
      },
      exec: async () => {},
      close: async () => {},
    } as unknown as Database;

    // First boot with batchSize=2, maxBatches=1 processes only first 2 rows (bounded!)
    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(1);
    expect(deletedIds).toEqual(['a2']);
    expect(watermark).toEqual({ watermark_updated_at: 200, watermark_id: 'a2' });

    // Second boot resumes strictly after watermark (a3 only)
    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(0);
    expect(watermark).toEqual({ watermark_updated_at: 300, watermark_id: 'a3' });

    // Third boot with no new rows returns 0 immediately without deleting anything
    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(0);

    // Newly inserted noisy row after watermark IS caught on next boot
    rows.push({ id: 'a4', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 300 });
    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(1);
    expect(deletedIds).toEqual(['a2', 'a4']);
    expect(watermark).toEqual({ watermark_updated_at: 300, watermark_id: 'a4' });
  });

  it('locks candidate parent rows FOR UPDATE SKIP LOCKED inside a transaction and deletes only locked IDs', async () => {
    const txQueries: Array<{ sql: string; params: unknown[] }> = [];
    const txExecutes: Array<{ sql: string; params: unknown[] }> = [];
    let transactionCalled = false;

    const tx = {
      query: async (sql: string, params: unknown[] = []) => {
        txQueries.push({ sql, params });
        // Simulate bad-2 being concurrently locked/deleted -> only bad-1 locked
        return [{ id: 'bad-1' }];
      },
      queryOne: async () => null,
      execute: async (sql: string, params: unknown[] = []) => {
        txExecutes.push({ sql, params });
        return { changes: 1 };
      },
    } as unknown as Database;

    const db: Database = {
      queryOne: async () => null,
      query: async () => [
        { id: 'bad-1', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 10 },
        { id: 'bad-2', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 20 },
      ],
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (innerTx: Database) => Promise<T>) => {
        transactionCalled = true;
        return fn(tx);
      },
    } as unknown as Database;

    await expect(purgeRemoteMemoryNoiseProjections(db)).resolves.toBe(1);
    expect(transactionCalled).toBe(true);
    expect(txQueries[0]!.sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(txQueries[0]!.params).toEqual([['bad-1', 'bad-2']]);
    expect(txExecutes).toEqual([
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_embeddings'),
        params: ['bad-1'],
      }),
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_projections'),
        params: ['bad-1'],
      }),
    ]);
  });
});
