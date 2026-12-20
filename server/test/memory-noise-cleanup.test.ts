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
      query: async (sql: string) => {
        if (sql.includes('memory_maintenance_pending')) return [];
        return [
          { id: 'good-1', summary: 'Useful summary', updated_at: 100, status: 'active' },
          { id: 'bad-1', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 200, status: 'active' },
        ];
      },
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
      { id: 'a1', summary: 'Clean 1', updated_at: 100, status: 'active' },
      { id: 'a2', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 200, status: 'active' },
      { id: 'a3', summary: 'Clean 2', updated_at: 300, status: 'active' },
    ];
    let watermark: { watermark_updated_at: number; watermark_id: string } | null = null;
    const deletedIds: string[] = [];

    const db: Database = {
      queryOne: async (sql: string) => {
        if (sql.includes('memory_maintenance_watermarks')) return watermark;
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('memory_maintenance_pending')) return [];
        if (sql.includes('FROM shared_context_projections') && sql.includes('ORDER BY updated_at ASC, id ASC')) {
          const [wmTs, wmId, limit] = params as [number, string, number];
          return rows
            .filter((r) => r.status === 'active' && (r.updated_at > wmTs || (r.updated_at === wmTs && r.id > wmId)))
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

    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(1);
    expect(deletedIds).toEqual(['a2']);
    expect(watermark).toEqual({ watermark_updated_at: 200, watermark_id: 'a2' });

    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(0);
    expect(watermark).toEqual({ watermark_updated_at: 300, watermark_id: 'a3' });

    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(0);

    rows.push({ id: 'a4', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 300, status: 'active' });
    await expect(purgeRemoteMemoryNoiseProjections(db, { batchSize: 2, maxBatches: 1 })).resolves.toBe(1);
    expect(deletedIds).toEqual(['a2', 'a4']);
    expect(watermark).toEqual({ watermark_updated_at: 300, watermark_id: 'a4' });
  });

  it('re-evaluates summary and status under FOR UPDATE SKIP LOCKED and preserves concurrently fixed or retired rows', async () => {
    const txExecutes: Array<{ sql: string; params: unknown[] }> = [];
    const tx = {
      query: async () => [
        // bad-1 was updated to clean summary before lock was acquired -> MUST be kept!
        { id: 'bad-1', summary: 'Useful summary', status: 'active' },
        // bad-2 was retired before lock was acquired -> MUST be kept!
        { id: 'bad-2', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', status: 'archived' },
        // bad-3 is still active noise -> MUST be deleted!
        { id: 'bad-3', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', status: 'active' },
      ],
      queryOne: async () => null,
      execute: async (sql: string, params: unknown[] = []) => {
        txExecutes.push({ sql, params });
        return { changes: 1 };
      },
    } as unknown as Database;

    const db: Database = {
      queryOne: async () => null,
      query: async (sql: string) => {
        if (sql.includes('memory_maintenance_pending')) return [];
        return [
          { id: 'bad-1', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 100, status: 'active' },
          { id: 'bad-2', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 110, status: 'active' },
          { id: 'bad-3', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 120, status: 'active' },
        ];
      },
      execute: async () => ({ changes: 1 }),
      transaction: async <T>(fn: (innerTx: Database) => Promise<T>) => fn(tx),
    } as unknown as Database;

    await expect(purgeRemoteMemoryNoiseProjections(db)).resolves.toBe(1);
    expect(txExecutes).toEqual([
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_embeddings'),
        params: ['bad-3'],
      }),
      expect.objectContaining({
        sql: expect.stringContaining('DELETE FROM shared_context_projections'),
        params: ['bad-3'],
      }),
    ]);
  });

  it('holds cursor before SKIP LOCKED rows without blocking on pending writes, retries after unlock, and cleans late/out-of-order rows via pending', async () => {
    const projections = new Map<string, { id: string; summary: string; updated_at: number; status: string }>([
      ['a', { id: 'a', summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]', updated_at: 100, status: 'active' }],
    ]);
    const pending = new Map<string, { projection_id: string; generation: number; attempts: number; next_retry_at: number }>();
    let watermark: { watermark_updated_at: number; watermark_id: string } | null = null;
    let lockedId: string | null = 'a';
    const deletedIds: string[] = [];
    let pendingWriteCalls = 0;

    const makeTx = () => ({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          const ids = params[0] as string[];
          return ids
            .filter((id) => id !== lockedId && projections.has(id))
            .map((id) => projections.get(id)!);
        }
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('DELETE FROM shared_context_projections')) {
          for (const id of params as string[]) {
            projections.delete(id);
            pending.delete(id);
            deletedIds.push(id);
          }
        }
        return { changes: params.length };
      },
    } as unknown as Database);

    const db: Database = {
      queryOne: async (sql: string) => {
        if (sql.includes('memory_maintenance_watermarks')) return watermark;
        return null;
      },
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('FROM memory_maintenance_pending')) {
          const now = params[1] as number;
          return [...pending.values()]
            .filter((q) => q.next_retry_at <= now && q.projection_id !== lockedId)
            .map((q) => {
              const p = projections.get(q.projection_id);
              return { ...q, summary: p?.summary ?? null, status: p?.status ?? null };
            });
        }
        if (sql.includes('FROM shared_context_projections')) {
          const [wmTs, wmId, limit] = params as [number, string, number];
          return [...projections.values()]
            .filter((r) => r.status === 'active' && (r.updated_at > wmTs || (r.updated_at === wmTs && r.id > wmId)))
            .sort((x, y) => x.updated_at - y.updated_at || x.id.localeCompare(y.id))
            .slice(0, limit);
        }
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO memory_maintenance_watermarks')) {
          watermark = { watermark_updated_at: params[1] as number, watermark_id: params[2] as string };
          return { changes: 1 };
        }
        if (sql.includes('INSERT INTO memory_maintenance_pending')) {
          pendingWriteCalls++;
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
        return { changes: 0 };
      },
      transaction: async <T>(fn: (innerTx: Database) => Promise<T>) => fn(makeTx()),
    } as unknown as Database;

    // 1. Run while 'a' is locked -> does NOT write pending (zero lock wait!) and does NOT advance cursor past 'a'
    await expect(purgeRemoteMemoryNoiseProjections(db)).resolves.toBe(0);
    expect(watermark).toBeNull();
    expect(pendingWriteCalls).toBe(0);

    // 2. Late/out-of-order row 'b' with updated_at=99 enters pending via trigger
    projections.set('b', {
      id: 'b',
      summary: '**Assistant:** [API Error: Connection error. (cause: fetch failed)]',
      updated_at: 99,
      status: 'active',
    });
    pending.set('b', { projection_id: 'b', generation: 2, attempts: 0, next_retry_at: 0 });

    // 3. Unlock 'a' and re-run -> 'b' is deleted from pending and 'a' is deleted from cursor scan!
    lockedId = null;
    await expect(purgeRemoteMemoryNoiseProjections(db)).resolves.toBe(2);
    expect(deletedIds.sort()).toEqual(['a', 'b']);
    expect(watermark).toEqual({ watermark_updated_at: 100, watermark_id: 'a' });
    expect(pending.size).toBe(0);
  });
});
