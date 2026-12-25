/**
 * Native PostgreSQL database wrapper.
 * Thin convenience layer over pg.Pool — no ORM, no abstraction leaks.
 */

import pg from 'pg';
import logger from '../util/logger.js';
const { Pool } = pg;

export type { Pool };
type Queryable = Pick<pg.Pool, 'query'>;

export const DEFAULT_DB_POOL_MAX = 50;
export const DEFAULT_DB_POOL_CONNECTION_TIMEOUT_MS = 5_000;
export const DEFAULT_DB_POOL_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 15_000;

export interface DatabasePoolOptions {
  max?: number;
  connectionTimeoutMillis?: number;
  idleTimeoutMillis?: number;
  statementTimeoutMs?: number;
}

function parsePositiveInt(value: string | number | undefined, fallback: number, min = 1, max = 600_000): number {
  if (value === undefined) return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed)) return fallback;
  const int = Math.trunc(parsed);
  if (int < min || int > max) return fallback;
  return int;
}

/** Resolve pg.Pool configuration from explicit options, environment overrides, and safe defaults. */
export function resolveDatabasePoolConfig(
  databaseUrl: string,
  options?: DatabasePoolOptions,
  env: NodeJS.ProcessEnv = process.env,
): pg.PoolConfig {
  return {
    connectionString: databaseUrl,
    max: parsePositiveInt(options?.max ?? env.DB_POOL_MAX, DEFAULT_DB_POOL_MAX, 1, 500),
    connectionTimeoutMillis: parsePositiveInt(
      options?.connectionTimeoutMillis ?? env.DB_POOL_CONNECTION_TIMEOUT_MS,
      DEFAULT_DB_POOL_CONNECTION_TIMEOUT_MS,
      100,
      120_000,
    ),
    idleTimeoutMillis: parsePositiveInt(
      options?.idleTimeoutMillis ?? env.DB_POOL_IDLE_TIMEOUT_MS,
      DEFAULT_DB_POOL_IDLE_TIMEOUT_MS,
      1_000,
      3_600_000,
    ),
    statement_timeout: parsePositiveInt(
      options?.statementTimeoutMs ?? env.DB_STATEMENT_TIMEOUT_MS,
      DEFAULT_DB_STATEMENT_TIMEOUT_MS,
      100,
      600_000,
    ),
  };
}

export interface DatabaseConnectionOptions {
  /** Destroy the underlying PoolClient instead of returning it to the pool when an error occurs. */
  destroyOnError?: boolean;
}

/**
 * Lightweight database wrapper backed by pg.Pool.
 * All SQL uses native PostgreSQL $1,$2,... placeholders.
 */
export class Database {
  private inTransaction = false;

  constructor(
    private queryable: Queryable,
    private pool?: pg.Pool,
    private singleConnection = false,
  ) {}

  /** True when this wrapper owns a pg.Pool capable of lending dedicated physical clients. */
  hasPool(): boolean {
    return Boolean(this.pool);
  }

  /** True when this wrapper is pinned to a single dedicated physical PoolClient. */
  isDedicatedConnection(): boolean {
    return this.singleConnection;
  }

  /** Query returning all matching rows. */
  async query<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const { rows } = await this.queryable.query(sql, params);
    return rows as T[];
  }

  /** Query returning the first row, or null. */
  async queryOne<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    const { rows } = await this.queryable.query(sql, params);
    return (rows[0] as T) ?? null;
  }

  /** Execute a statement, returning the number of affected rows. */
  async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const result = await this.queryable.query(sql, params);
    return { changes: result.rowCount ?? 0 };
  }

  /**
   * Execute a single statement on a dedicated borrowed PoolClient with a strict
   * wall-clock deadline covering both connection acquisition and query execution.
   * On timeout, destroys the underlying physical socket and releases the client
   * with the timeout error so pool slots are reclaimed immediately and retries
   * never stack wedged queries.
   */
  async executeWithTimeout(
    sql: string,
    params: unknown[] = [],
    timeoutMs: number,
  ): Promise<{ changes: number }> {
    if (!this.pool) {
      return this.execute(sql, params);
    }
    const effectiveTimeoutMs = Math.max(1, timeoutMs);
    const deadline = Date.now() + effectiveTimeoutMs;
    const connectTimeoutErr = new Error(`db_connect_timeout_${effectiveTimeoutMs}ms`);
    const client = await new Promise<pg.PoolClient>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(connectTimeoutErr);
      }, effectiveTimeoutMs);
      timer.unref?.();
      this.pool!.connect().then(
        (c) => {
          if (settled) {
            try { c.release(connectTimeoutErr); } catch { /* ignore late release error */ }
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(c);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });

    let released = false;
    const destroyClient = (err: Error) => {
      if (released) return;
      released = true;
      try {
        const stream = (client as unknown as { connection?: { stream?: { destroy?: (e?: Error) => void } } }).connection?.stream;
        stream?.destroy?.(err);
      } catch {
        // ignore stream teardown errors
      }
      try {
        client.release(err);
      } catch {
        // ignore release errors
      }
    };

    const remainingMs = Math.max(1, deadline - Date.now());
    const queryPromise = client.query(sql, params);
    queryPromise.catch(() => {});
    let queryTimer: ReturnType<typeof setTimeout> | null = null;
    let queryTimedOut = false;
    const executeTimeoutErr = new Error(`db_execute_timeout_${effectiveTimeoutMs}ms`);
    try {
      const result = await Promise.race([
        queryPromise,
        new Promise<never>((_resolve, reject) => {
          queryTimer = setTimeout(() => {
            queryTimedOut = true;
            queryTimer = null;
            destroyClient(executeTimeoutErr);
            reject(executeTimeoutErr);
          }, remainingMs);
          queryTimer.unref?.();
        }),
      ]);
      return { changes: result.rowCount ?? 0 };
    } finally {
      if (queryTimer !== null) clearTimeout(queryTimer);
      if (!released) {
        released = true;
        client.release();
      }
      if (queryTimedOut) {
        await Promise.race([
          queryPromise.catch(() => {}),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 250);
            t.unref?.();
          }),
        ]);
      }
    }
  }

  /** Execute a raw SQL string (used for migrations). */
  async exec(sql: string): Promise<void> {
    await this.queryable.query(sql);
  }

  /**
   * Pin a single physical PoolClient for session-scoped operations (advisory locks,
   * CONCURRENTLY statements outside transactions, per-statement session GUCs).
   * Falls back to `fn(this)` for unpooled/mock Database instances.
   */
  async withConnection<T>(
    fn: (conn: Database) => Promise<T>,
    options?: DatabaseConnectionOptions,
  ): Promise<T> {
    if (!this.pool) return fn(this);
    const client = await this.pool.connect();
    const conn = new Database(client as unknown as Queryable, undefined, true);
    let caughtError: unknown;
    let failed = false;
    try {
      return await fn(conn);
    } catch (err) {
      failed = true;
      caughtError = err;
      throw err;
    } finally {
      const destroyArg = failed && options?.destroyOnError
        ? (caughtError instanceof Error ? caughtError : new Error(String(caughtError)))
        : undefined;
      client.release(destroyArg);
    }
  }

  /** Execute multiple statements atomically on a single connection. */
  async transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
    if (this.inTransaction || (!this.pool && !this.singleConnection)) return fn(this);
    if (this.pool) {
      return this.withConnection((conn) => conn.transaction(fn));
    }
    this.inTransaction = true;
    try {
      await this.queryable.query('BEGIN');
      const result = await fn(this);
      await this.queryable.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await this.queryable.query('ROLLBACK');
      } catch {
        // ignore rollback errors and rethrow original failure
      }
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  /** Close all pool connections (call on graceful shutdown or test teardown). */
  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }
}

/** Create a Database from a DATABASE_URL with tuned pool bounds and error handling. */
export function createDatabase(databaseUrl: string, options?: DatabasePoolOptions): Database {
  // pg returns BIGINT (INT8) as string by default to avoid precision loss.
  // Our timestamps are Date.now() values (~13 digits), safely within JS integers,
  // so parse them as numbers for convenience.
  pg.types.setTypeParser(pg.types.builtins.INT8, (val: string) => parseInt(val, 10));

  const pool = new Pool(resolveDatabasePoolConfig(databaseUrl, options));
  pool.on('error', (err) => {
    logger.error({ err }, 'Unexpected PostgreSQL pool error');
  });
  return new Database(pool, pool);
}
