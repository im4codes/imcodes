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

export class DatabaseExecuteTimeoutError extends Error {
  readonly serverConfirmedCanceled: boolean;
  readonly retryNotBeforeMs?: number;

  constructor(
    message: string,
    options: { serverConfirmedCanceled: boolean; retryNotBeforeMs?: number; cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DatabaseExecuteTimeoutError';
    this.serverConfirmedCanceled = options.serverConfirmedCanceled;
    if (options.retryNotBeforeMs !== undefined) {
      this.retryNotBeforeMs = options.retryNotBeforeMs;
    }
  }
}

function isConfirmedPostgresSqlError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return false;
  // Connection exceptions (08*) and server shutdown/crash (57P0*) do not confirm
  // that the backend stopped executing the in-flight statement.
  if (code.startsWith('08') || code === '57P01' || code === '57P02' || code === '57P03') {
    return false;
  }
  return true;
}

export interface DatabaseExecuteTimeoutOptions {
  /** Server-side PostgreSQL `statement_timeout` (defaults to `Math.floor(timeoutMs * 0.6)`). */
  statementTimeoutMs?: number;
}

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

export interface DatabaseTransactionOptions {
  /** Apply `SET LOCAL lock_timeout` immediately after `BEGIN` on the transaction connection. */
  lockTimeoutMs?: number;
  /** Apply `SET LOCAL statement_timeout` immediately after `BEGIN` on the transaction connection. */
  statementTimeoutMs?: number;
}

/**
 * Lightweight database wrapper backed by pg.Pool.
 * All SQL uses native PostgreSQL $1,$2,... placeholders.
 */
export class Database {
  private inTransaction = false;
  private unconfirmedWriteDeadlineMs = 0;

  constructor(
    private queryable: Queryable,
    private pool?: pg.Pool,
    private singleConnection = false,
  ) {}

  /** True when this wrapper owns a pg.Pool capable of lending dedicated physical clients. */
  hasPool(): boolean {
    return Boolean(this.pool);
  }

  /** True when this wrapper is currently inside an open transaction on a dedicated connection. */
  isInTransaction(): boolean {
    return this.inTransaction;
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
   * server-side `statement_timeout` (shorter than the client deadline) plus a
   * wall-clock client deadline covering connection acquisition, setup, and query.
   *
   * - When PostgreSQL cancels the statement with `57014`, the backend is confirmed
   *   idle and the pooled client is reset and returned cleanly.
   * - When the client deadline fires before `57014` arrives (e.g. wedged TCP socket),
   *   the physical socket is destroyed immediately and a cooldown deadline covering the
   *   remaining server-side `statement_timeout` window is enforced before the next
   *   call on this `Database` so retries cannot overlap still-running SQL on PostgreSQL.
   */
  async executeWithTimeout(
    sql: string,
    params: unknown[] = [],
    timeoutMs: number,
    options?: DatabaseExecuteTimeoutOptions,
  ): Promise<{ changes: number }> {
    if (!this.pool) {
      return this.execute(sql, params);
    }
    const effectiveTimeoutMs = Math.max(1, Math.trunc(timeoutMs));
    const nowStart = Date.now();
    if (nowStart < this.unconfirmedWriteDeadlineMs) {
      throw new DatabaseExecuteTimeoutError(
        `db_execute_cooldown_${this.unconfirmedWriteDeadlineMs - nowStart}ms`,
        {
          serverConfirmedCanceled: false,
          retryNotBeforeMs: this.unconfirmedWriteDeadlineMs,
        },
      );
    }
    const serverStatementTimeoutMs = Math.max(
      1,
      Math.trunc(options?.statementTimeoutMs ?? Math.max(1, Math.floor(effectiveTimeoutMs * 0.6))),
    );
    const deadline = nowStart + effectiveTimeoutMs;
    const connectTimeoutErr = new DatabaseExecuteTimeoutError(
      `db_connect_timeout_${effectiveTimeoutMs}ms`,
      { serverConfirmedCanceled: true },
    );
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
    let statementTimeoutApplied = false;
    let unconfirmedTimeout = false;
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

    const runBounded = async <T>(queryPromise: Promise<T>, label: string, markUnconfirmedOnTimeout: boolean): Promise<T> => {
      queryPromise.catch(() => {});
      const remainingMs = Math.max(1, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          queryPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              timer = null;
              // Compute cooldown at disconnect-detection time (NOT query-start time)
              // so even when serverStatementTimeoutMs < client timeout, retries wait
              // for a fresh conservative server window before borrowing another client.
              const retryNotBeforeMs = markUnconfirmedOnTimeout
                ? Date.now() + serverStatementTimeoutMs + 50
                : undefined;
              const timeoutErr = new DatabaseExecuteTimeoutError(
                `${label}_${effectiveTimeoutMs}ms`,
                {
                  serverConfirmedCanceled: !markUnconfirmedOnTimeout,
                  ...(retryNotBeforeMs !== undefined ? { retryNotBeforeMs } : {}),
                },
              );
              if (markUnconfirmedOnTimeout) {
                unconfirmedTimeout = true;
                this.unconfirmedWriteDeadlineMs = Math.max(
                  this.unconfirmedWriteDeadlineMs,
                  retryNotBeforeMs!,
                );
              }
              destroyClient(timeoutErr);
              reject(timeoutErr);
            }, remainingMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };

    let activeQueryPromise: Promise<unknown> | null = null;
    let querySent = false;
    try {
      // Configure server-side statement_timeout on the dedicated physical client so
      // PostgreSQL itself cancels the query before the client socket deadline fires.
      const setPromise = client.query(`SET statement_timeout = ${serverStatementTimeoutMs}`);
      activeQueryPromise = setPromise;
      await runBounded(setPromise, 'db_set_timeout', false);
      statementTimeoutApplied = true;

      const queryPromise = client.query(sql, params);
      querySent = true;
      activeQueryPromise = queryPromise;
      const result = await runBounded(queryPromise, 'db_execute_timeout', true);
      return { changes: result.rowCount ?? 0 };
    } catch (err) {
      if (err instanceof DatabaseExecuteTimeoutError) {
        throw err;
      }
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === '57014') {
        throw new DatabaseExecuteTimeoutError(`db_execute_timeout_${effectiveTimeoutMs}ms`, {
          serverConfirmedCanceled: true,
          cause: err,
        });
      }
      if (querySent && !isConfirmedPostgresSqlError(err)) {
        const retryNotBeforeMs = Date.now() + serverStatementTimeoutMs + 50;
        this.unconfirmedWriteDeadlineMs = Math.max(
          this.unconfirmedWriteDeadlineMs,
          retryNotBeforeMs,
        );
        const wrappedErr = new DatabaseExecuteTimeoutError(
          err instanceof Error ? err.message : String(err),
          {
            serverConfirmedCanceled: false,
            retryNotBeforeMs,
            cause: err,
          },
        );
        destroyClient(wrappedErr);
        throw wrappedErr;
      }
      throw err;
    } finally {
      if (!released) {
        if (statementTimeoutApplied) {
          let resetFailed: Error | undefined;
          try {
            const resetPromise = client.query('RESET statement_timeout');
            resetPromise.catch(() => {});
            const resetRemainingMs = Math.max(50, Math.min(250, deadline - Date.now() + 100));
            let resetTimer: ReturnType<typeof setTimeout> | null = null;
            try {
              await Promise.race([
                resetPromise,
                new Promise<never>((_resolve, reject) => {
                  resetTimer = setTimeout(() => {
                    resetTimer = null;
                    reject(new Error('db_reset_statement_timeout_expired'));
                  }, resetRemainingMs);
                  resetTimer.unref?.();
                }),
              ]);
            } finally {
              if (resetTimer !== null) clearTimeout(resetTimer);
            }
          } catch (resetErr) {
            resetFailed = resetErr instanceof Error ? resetErr : new Error(String(resetErr));
          }
          released = true;
          client.release(resetFailed);
        } else {
          released = true;
          client.release();
        }
      }
      if (unconfirmedTimeout && activeQueryPromise) {
        await Promise.race([
          activeQueryPromise.catch(() => {}),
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
  async transaction<T>(fn: (tx: Database) => Promise<T>, options?: DatabaseTransactionOptions): Promise<T> {
    if (this.inTransaction || (!this.pool && !this.singleConnection)) return fn(this);
    if (this.pool) {
      return this.withConnection((conn) => conn.transaction(fn, options));
    }
    this.inTransaction = true;
    try {
      await this.queryable.query('BEGIN');
      if (typeof options?.lockTimeoutMs === 'number' && Number.isFinite(options.lockTimeoutMs) && options.lockTimeoutMs > 0) {
        await this.queryable.query(`SET LOCAL lock_timeout = '${Math.trunc(options.lockTimeoutMs)}ms'`);
      }
      if (typeof options?.statementTimeoutMs === 'number' && Number.isFinite(options.statementTimeoutMs) && options.statementTimeoutMs > 0) {
        await this.queryable.query(`SET LOCAL statement_timeout = '${Math.trunc(options.statementTimeoutMs)}ms'`);
      }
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
