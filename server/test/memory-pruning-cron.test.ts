/**
 * Tests for the cloud memory pruning cron handler.
 *
 * Verifies that memoryPruningCron:
 * - strips expired 'archived' / 'superseded' projections (>90 days) into permanent tombstones
 * - sweeps orphan projection embeddings in bounded chunks using MATERIALIZED CTE + ctid
 * - continues bounded noise cleanup & embedding backfill across ticks
 * - prevents overlapping in-process runs and honors advisory locks across pods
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

  it('converts expired archived and superseded projections older than 90 days into permanent tombstones and sweeps orphans with ctid binding', async () => {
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
    const sweepSql = sweepCall.sql.toLowerCase();
    expect(sweepSql).toContain('with candidates as materialized');
    expect(sweepSql).toContain('e.ctid as target_ctid');
    expect(sweepSql).toContain('e.ctid = c.target_ctid');
    expect(sweepSql).toContain('and e.id = c.id');
    expect(sweepSql).toContain('not exists');
    expect(sweepSql).toContain('limit $1');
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

  it('sweeps orphan embeddings and runs bounded noise/backfill continuation even when 0 expired retired rows exist', async () => {
    const executeCalls: ExecuteCall[] = [];
    const queries: string[] = [];
    const tx = {
      query: async () => [],
      queryOne: async () => null,
      execute: async () => ({ changes: 0 }),
    } as unknown as Database;
    const db: Database = {
      queryOne: async () => null,
      query: async (sql: string) => {
        queries.push(sql);
        return [];
      },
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
    // Both pending queues and historical cursor scans were invoked cleanly (0 rows -> instant exit)
    expect(queries.some((s) => s.includes('memory_maintenance_pending'))).toBe(true);
    expect(queries.some((s) => s.includes('ORDER BY updated_at ASC, id ASC'))).toBe(true);
    expect(queries.some((s) => s.includes('ORDER BY p.updated_at ASC, p.id ASC'))).toBe(true);
  });

  it('skips concurrent pod run when advisory lock is not acquired, releases lock on completion, and destroys connection if unlock fails', async () => {
    const calls: string[] = [];
    const seenOptions: Array<{ destroyOnError?: boolean } | undefined> = [];
    let acquired = false;
    let failUnlock = false;
    const conn = {
      queryOne: async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) {
          calls.push('try_lock');
          return { acquired };
        }
        if (sql.includes('pg_advisory_unlock')) {
          calls.push('unlock');
          if (failUnlock) throw new Error('unlock_canceled');
          return { pg_advisory_unlock: true };
        }
        return null;
      },
      query: async () => [],
      execute: async () => {
        calls.push('exec');
        return { changes: 0 };
      },
    } as unknown as Database;
    const db = {
      withConnection: async <T>(
        fn: (c: Database) => Promise<T>,
        options?: { destroyOnError?: boolean },
      ) => {
        seenOptions.push(options);
        return fn(conn);
      },
    } as unknown as Database;

    const { memoryPruningCron } = await import('../src/cron/memory-pruning.js');
    await memoryPruningCron(makeEnv(db));
    expect(calls).toEqual(['try_lock']); // Did not run body or unlock

    calls.length = 0;
    acquired = true;
    await memoryPruningCron(makeEnv(db));
    expect(calls[0]).toBe('try_lock');
    expect(calls).toContain('exec');
    expect(calls[calls.length - 1]).toBe('unlock');
    expect(seenOptions[1]).toEqual({ destroyOnError: true });

    // Unlock failure must throw so withConnection(destroyOnError: true) discards the session,
    // while still clearing local pruningInFlight so the next tick runs cleanly.
    calls.length = 0;
    failUnlock = true;
    await expect(memoryPruningCron(makeEnv(db))).rejects.toThrow('unlock_canceled');
    expect(seenOptions[2]).toEqual({ destroyOnError: true });

    failUnlock = false;
    calls.length = 0;
    await memoryPruningCron(makeEnv(db));
    expect(calls[0]).toBe('try_lock');
    expect(calls[calls.length - 1]).toBe('unlock');
  });
});
