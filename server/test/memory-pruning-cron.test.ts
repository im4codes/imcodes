/**
 * Tests for the cloud memory pruning cron handler.
 *
 * Verifies that memoryPruningCron strips expired 'archived' / 'superseded'
 * projections (>90 days) into permanent lightweight 'deleted' tombstones
 * without physically deleting rows or touching active/recently retired items.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '../src/env.js';
import type { Database } from '../src/db/client.js';

interface ExecuteCall {
  sql: string;
  params: unknown[];
}

function makeMockDb(changedCount = 0) {
  const executeCalls: ExecuteCall[] = [];

  const db: Database = {
    queryOne: async () => null,
    query: async () => [],
    execute: async (sql: string, params: unknown[] = []) => {
      executeCalls.push({ sql, params });
      return { changes: changedCount };
    },
    exec: async () => {},
    close: async () => {},
  } as unknown as Database;

  return { db, executeCalls };
}

function makeEnv(db: Database): Env {
  return {
    DB: db,
    JWT_SIGNING_KEY: 'test-signing-key-32chars-padding!!',
    BOT_ENCRYPTION_KEY: 'abcdef0123456789'.repeat(2),
    SERVER_URL: 'https://app.im.codes',
    ALLOWED_ORIGINS: '',
    TRUSTED_PROXIES: '',
    BIND_HOST: '127.0.0.1',
    PORT: '3000',
    NODE_ENV: 'test',
    GITHUB_CLIENT_ID: '',
    GITHUB_CLIENT_SECRET: '',
    DATABASE_URL: '',
  } as Env;
}

describe('memoryPruningCron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('converts expired archived and superseded projections older than 90 days into permanent tombstones and sweeps orphans', async () => {
    const { db, executeCalls } = makeMockDb(3);
    const env = makeEnv(db);

    const { memoryPruningCron, ORPHAN_EMBEDDING_SWEEP_LIMIT } = await import('../src/cron/memory-pruning.js');
    await memoryPruningCron(env);

    expect(executeCalls).toHaveLength(2);
    const call = executeCalls[0]!;
    const sql = call.sql.toLowerCase();

    expect(sql).toContain("status in ('archived', 'superseded')");
    expect(sql).toContain("set status = 'deleted'");
    expect(sql).not.toContain('delete from shared_context_projections');

    const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
    const cutoff = call.params[1] as number;
    const expectedCutoff = Date.now() - NINETY_DAYS_MS;
    expect(cutoff).toBeGreaterThan(expectedCutoff - 5000);
    expect(cutoff).toBeLessThanOrEqual(expectedCutoff + 5000);

    const sweepCall = executeCalls[1]!;
    expect(sweepCall.sql.toLowerCase()).toContain('delete from shared_context_embeddings');
    expect(sweepCall.sql.toLowerCase()).toContain('left join shared_context_projections');
    expect(sweepCall.sql.toLowerCase()).toContain('p.id is null');
    expect(sweepCall.sql.toLowerCase()).toContain('limit $1');
    expect(ORPHAN_EMBEDDING_SWEEP_LIMIT).toBeLessThanOrEqual(5000);
    expect(sweepCall.params).toEqual([ORPHAN_EMBEDDING_SWEEP_LIMIT]);
  });

  it('does not touch active projections', async () => {
    const { db, executeCalls } = makeMockDb(0);
    const env = makeEnv(db);

    const { memoryPruningCron } = await import('../src/cron/memory-pruning.js');
    await memoryPruningCron(env);

    expect(executeCalls).toHaveLength(2);
    const sql = executeCalls[0]!.sql.toLowerCase();
    expect(sql).toContain("status in ('archived', 'superseded')");
    expect(sql).not.toContain("status = 'active'");
  });

  it('does not expire recently retired projections', async () => {
    const { db, executeCalls } = makeMockDb(0);
    const env = makeEnv(db);

    const { memoryPruningCron } = await import('../src/cron/memory-pruning.js');
    await memoryPruningCron(env);

    expect(executeCalls).toHaveLength(2);
    const call = executeCalls[0]!;
    expect(call.sql.toLowerCase()).toContain('coalesce(retired_at, updated_at) < $2');
    const cutoff = call.params[1] as number;
    expect(cutoff).toBeLessThan(Date.now());
  });

  it('sweeps orphan embeddings in bounded batches even when transactional tombstone query finds 0 expired rows', async () => {
    const executeCalls: ExecuteCall[] = [];
    const tx = {
      query: async () => [],
      queryOne: async () => null,
      execute: async () => ({ changes: 0 }),
    } as unknown as Database;
    const db: Database = {
      queryOne: async () => null,
      query: async () => [],
      execute: async (sql: string, params: unknown[] = []) => {
        executeCalls.push({ sql, params });
        return { changes: 42 };
      },
      transaction: async <T>(fn: (innerTx: Database) => Promise<T>) => fn(tx),
    } as unknown as Database;

    const { memoryPruningCron, ORPHAN_EMBEDDING_SWEEP_LIMIT } = await import('../src/cron/memory-pruning.js');
    await memoryPruningCron(makeEnv(db));

    expect(executeCalls).toHaveLength(1);
    expect(executeCalls[0]!.sql.toLowerCase()).toContain('delete from shared_context_embeddings');
    expect(executeCalls[0]!.params).toEqual([ORPHAN_EMBEDDING_SWEEP_LIMIT]);
    expect(ORPHAN_EMBEDDING_SWEEP_LIMIT).toBeLessThanOrEqual(5000);
  });
});
