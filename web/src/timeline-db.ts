import { isIncognitoSession } from '@shared/session-incognito-types.js';
/**
 * IndexedDB persistence for timeline events.
 * Database: imcodes-timeline
 * Object store: events (keyPath: [sessionId, eventId])
 * Indexes: [sessionId, epoch, seq], [sessionId, ts]
 *
 * Graceful degradation: falls back to memory-only mode on IndexedDB errors.
 *
 * Open lifecycle — see Round 2 P2P audit "B1":
 *   - All public mutators / readers await `ensureOpen()` internally before
 *     touching IndexedDB. The previous design exposed `open()` as a manual
 *     step and let `putEvents()` short-circuit to the memory fallback when
 *     `this.db === null`, which conflated "open pending" with "permanently
 *     memory-only". Events written during that pending window were never
 *     flushed once IDB became ready, so cold-start WS deliveries effectively
 *     disappeared (same-page lifecycle invisible because `getRecentEvents`
 *     only reads `this.db`, not `memoryFallback`).
 *   - Now: `ensureOpen()` is single-flight via `openPromise`. Once open
 *     succeeds we flush any events that were buffered in `memoryFallback`
 *     into IDB so they are durable across reloads. Flush failures keep the
 *     fallback intact — we never silently drop. Only an `open()` reject
 *     (quota / corruption / private-mode block) sets `_memoryOnly = true`.
 */

import type { TimelineEvent } from './ws-client.js';
import { preferLastValueSignal, preferTimelineEvent } from '../../src/shared/timeline/merge.js';
import { isLastValueTimelineEvent } from '../../src/shared/timeline/types.js';
import { MESSAGE_PIN_EVENT_TYPES } from '../../shared/message-pins.js';
import { IDB_OPEN_TIMEOUT_MS, IDB_TX_TIMEOUT_MS } from '../../shared/scale-limits.js';
import { TIMELINE_HISTORY_MIN_TEXT_FLOOR } from '@shared/timeline-history-limits.js';

export class IdbTimeoutError extends Error {
  constructor(op: string) {
    super(op);
    this.name = 'IdbTimeoutError';
  }
}

export function runIdbTx<T>(
  startTx: (resolve: (v: T) => void, reject: (err: unknown) => void, touch: () => void) => IDBTransaction,
  op = 'idb_tx_timeout',
  timeoutMs = IDB_TX_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let tx: IDBTransaction | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const armTimer = (): void => {
      clearTimer();
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timer = null;
        try { tx?.abort(); } catch { /* ignore */ }
        reject(new IdbTimeoutError(op));
      }, timeoutMs);
      timer.unref?.();
    };
    const touch = (): void => {
      if (settled) return;
      armTimer();
    };
    const settleResolve = (value: T): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve(value);
    };
    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(err);
    };
    armTimer();
    try {
      tx = startTx(settleResolve, settleReject, touch);
    } catch (err) {
      settleReject(err);
    }
  });
}

const DB_NAME = 'imcodes-timeline';
const DB_VERSION = 3;
const STORE_NAME = 'events';
/**
 * Last-value signals live in their own store, keyed by `[sessionId, type]`.
 *
 * That key is the whole point: a session's state line, token counter and agent
 * status only ever display "now", so writing one overwrites the previous row
 * instead of appending. The store cannot grow, so there is nothing to prune and
 * no type index to maintain -- the partition IS the filter. Conversation reads
 * touch only `events`, in their own transaction, so state bookkeeping can never
 * queue in front of a chat opening.
 */
const SIGNAL_STORE_NAME = 'signals';

/**
 * How long to stay in transient memory-only mode after an open failure before
 * the next `ensureOpen()` retries the real IndexedDB open. Local data has no
 * network excuse to fail — a failed open MUST be retryable without a full page
 * reload (run 016f9b5b-c8f).
 */
const OPEN_RETRY_BACKOFF_MS = 3_000;
/** Reject a permanently-`blocked` open after this long so callers can retry. */
const OPEN_BLOCKED_TIMEOUT_MS = 1_500;
/** Rows deleted per drain pass when the caller does not specify a budget. */
const DRAIN_DEFAULT_DELETION_BUDGET = 500;
/**
 * How many rows one drain pass may examine per row it is allowed to delete.
 * Bounds the pass on a store whose newest rows are mostly conversation, where
 * scanning for signals could otherwise walk the entire session.
 */
const DRAIN_SCAN_MULTIPLIER = 4;
/**
 * Reserve part of a bounded first-paint page for actual conversation text.
 * Tool-heavy turns can otherwise fill all 300 newest rows and make a healthy
 * cache look like the screenshot's single tool card + "load earlier" pane.
 */
const RECENT_TEXT_FLOOR = TIMELINE_HISTORY_MIN_TEXT_FLOOR;
/**
 * One foreground read examines at most a bounded scan page. This covers
 * tool-heavy bursts (up to ~600 tool calls) without turning thousands of
 * serial cursor callbacks into a multi-second UI gate on slower WebKit/fake-IDB
 * implementations. A legacy signal backlog larger than this page is handled by
 * the existing chunked background drain, which refreshes the visible window
 * after every productive pass.
 */
const RECENT_TEXT_SCAN_LIMIT = 1200;

function isTimelineTextEvent(event: TimelineEvent): boolean {
  return event.type === MESSAGE_PIN_EVENT_TYPES.USER
    || event.type === MESSAGE_PIN_EVENT_TYPES.ASSISTANT;
}

/**
 * A position inside the `session_ts` index. The primary key is required because
 * that index is NOT unique — many events can share one millisecond.
 */
export interface DrainCursor {
  ts: number;
  eventId: string;
}

const COMPACT_COOLDOWN_KEY = 'imcodes_timeline_compacted_v1';
const COMPACT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const COMPACT_MIN_ESTIMATED_USAGE_BYTES = 200 * 1024 * 1024;
const COMPACT_MAX_TOTAL_ROWS = 15_000;
const COMPACT_MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const COMPACT_STAGING_DB_NAME = `${DB_NAME}-compact-staging`;
const COMPACT_STAGING_DB_VERSION = 2;
const COMPACT_STAGING_META_STORE = 'meta';
const COMPACT_STAGING_META_KEY = 'state';
const COMPACT_LOCK_NAME = 'imcodes-timeline-compact';
const COMPACT_CHUNK_SIZE = 400;

interface CompactStagingMeta {
  key: typeof COMPACT_STAGING_META_KEY;
  status: 'staging' | 'ready';
  sourceDbName: string;
  eventCount: number;
  signalCount: number;
  createdAt: number;
}

function deleteIndexedDb(name: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(name);
      const timer = setTimeout(() => resolve(false), IDB_OPEN_TIMEOUT_MS);
      req.onsuccess = () => { clearTimeout(timer); resolve(true); };
      req.onerror = () => { clearTimeout(timer); resolve(false); };
      req.onblocked = () => { clearTimeout(timer); resolve(false); };
    } catch {
      resolve(false);
    }
  });
}

function upgradeStagingDbSchema(db: IDBDatabase, upgradeTx: IDBTransaction | null): void {
  if (!db.objectStoreNames.contains(STORE_NAME)) {
    db.createObjectStore(STORE_NAME, { keyPath: ['sessionId', 'eventId'] });
  } else if (upgradeTx) {
    const existingStore = upgradeTx.objectStore(STORE_NAME);
    if (!Array.isArray(existingStore.keyPath)) {
      const getAllReq = existingStore.getAll();
      getAllReq.onsuccess = () => {
        const rows = Array.isArray(getAllReq.result) ? getAllReq.result as TimelineEvent[] : [];
        db.deleteObjectStore(STORE_NAME);
        const nextStore = db.createObjectStore(STORE_NAME, { keyPath: ['sessionId', 'eventId'] });
        for (const row of rows) {
          if (row && typeof row.sessionId === 'string' && typeof row.eventId === 'string') {
            nextStore.put(row);
          }
        }
      };
      getAllReq.onerror = () => {
        try { upgradeTx.abort(); } catch { /* ignore */ }
      };
    }
  }
  if (!db.objectStoreNames.contains(SIGNAL_STORE_NAME)) {
    db.createObjectStore(SIGNAL_STORE_NAME, { keyPath: ['sessionId', 'type'] });
  }
  if (!db.objectStoreNames.contains(COMPACT_STAGING_META_STORE)) {
    db.createObjectStore(COMPACT_STAGING_META_STORE, { keyPath: 'key' });
  }
}

function openStagingDbIfPresent(): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve, reject) => {
    let settled = false;
    let created = false;
    const finishResolve = (val: IDBDatabase | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(COMPACT_STAGING_DB_NAME, COMPACT_STAGING_DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => finishReject(new Error('idb_staging_open_timeout')), IDB_OPEN_TIMEOUT_MS);
    req.onupgradeneeded = (ev) => {
      // Only abort when the staging database did not exist (oldVersion === 0).
      // An existing legacy v1 staging DB (oldVersion > 0) must be upgraded in
      // place so an interrupted prior compaction backup is never discarded.
      if (ev.oldVersion === 0) {
        created = true;
        try { req.transaction?.abort(); } catch { /* ignore */ }
        return;
      }
      upgradeStagingDbSchema(req.result, req.transaction);
    };
    req.onsuccess = () => {
      if (created) {
        try { req.result.close(); } catch { /* ignore */ }
        finishResolve(null);
        return;
      }
      finishResolve(req.result);
    };
    req.onerror = () => {
      // Aborting onupgradeneeded fires AbortError — that means staging DB did not exist.
      if (created) {
        finishResolve(null);
        return;
      }
      finishReject(req.error ?? new Error('idb_staging_open_failed'));
    };
    req.onblocked = () => {
      finishReject(new Error('idb_staging_open_blocked'));
    };
  });
}

function createStagingDb(): Promise<IDBDatabase | null> {
  return new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(COMPACT_STAGING_DB_NAME, COMPACT_STAGING_DB_VERSION);
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => resolve(null), IDB_OPEN_TIMEOUT_MS);
    req.onupgradeneeded = () => {
      upgradeStagingDbSchema(req.result, req.transaction);
    };
    req.onsuccess = () => {
      clearTimeout(timer);
      resolve(req.result);
    };
    req.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    req.onblocked = () => {
      clearTimeout(timer);
      resolve(null);
    };
  });
}

async function readStoreCounts(db: IDBDatabase): Promise<{ events: number; signals: number }> {
  return runIdbTx<{ events: number; signals: number }>((resolve, reject) => {
    const names = db.objectStoreNames.contains(SIGNAL_STORE_NAME)
      ? [STORE_NAME, SIGNAL_STORE_NAME]
      : [STORE_NAME];
    const tx = db.transaction(names, 'readonly');
    let events = 0;
    let signals = 0;
    const ec = tx.objectStore(STORE_NAME).count();
    ec.onsuccess = () => { events = ec.result; };
    if (names.length > 1) {
      const sc = tx.objectStore(SIGNAL_STORE_NAME).count();
      sc.onsuccess = () => { signals = sc.result; };
    }
    tx.oncomplete = () => resolve({ events, signals });
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    return tx;
  }, 'idb_count_timeout');
}

async function writeRowsInChunks<T>(
  db: IDBDatabase,
  storeName: string,
  rows: readonly T[],
  timeoutOp: string,
): Promise<void> {
  for (let i = 0; i < rows.length; i += COMPACT_CHUNK_SIZE) {
    const slice = rows.slice(i, i + COMPACT_CHUNK_SIZE);
    await runIdbTx<void>((resolve, reject, touch) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      for (const row of slice) store.put(row);
      touch();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
      return tx;
    }, timeoutOp);
  }
}

async function readAllRowsFromStore<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  if (!db.objectStoreNames.contains(storeName)) return [];
  return runIdbTx<T[]>((resolve, reject, touch) => {
    const tx = db.transaction(storeName, 'readonly');
    const out: T[] = [];
    const req = tx.objectStore(storeName).openCursor();
    req.onsuccess = () => {
      touch();
      const c = req.result;
      if (!c) return;
      out.push(c.value as T);
      c.continue();
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    return tx;
  }, 'idb_staging_read_timeout');
}

async function withOptionalCompactLock<T>(
  mode: 'shared' | 'exclusive' | 'exclusive-wait',
  fn: () => Promise<T | null>,
): Promise<T | null> {
  const locks = typeof navigator !== 'undefined'
    ? (navigator as Navigator & {
      locks?: {
        request: <R>(
          name: string,
          opts: { mode?: 'shared' | 'exclusive'; ifAvailable?: boolean },
          cb: (lock: unknown) => Promise<R>,
        ) => Promise<R>;
      };
    }).locks
    : undefined;
  if (!locks?.request) {
    // Compaction and recovery require cross-connection exclusion; fail safe
    // when Web Locks are unavailable so source DB / staging is never modified uncoordinated.
    if (mode !== 'shared') return null;
    return fn();
  }
  const opts = mode === 'exclusive'
    ? { mode: 'exclusive' as const, ifAvailable: true }
    : mode === 'exclusive-wait'
      ? { mode: 'exclusive' as const }
      : { mode: 'shared' as const };
  return locks.request(COMPACT_LOCK_NAME, opts, async (lock) => {
    // Per Web Locks spec, `ifAvailable: true` passes strictly `null` when unavailable.
    if (mode === 'exclusive' && lock === null) return null;
    return fn();
  });
}

export interface TimelineCompactResult {
  compacted: boolean;
  reason?: string;
  usageBefore?: number;
  eventsRestored?: number;
  signalsRestored?: number;
}

export class TimelineDB {
  private db: IDBDatabase | null = null;
  private openPromise: Promise<IDBDatabase | null> | null = null;
  private compactPromise: Promise<TimelineCompactResult> | null = null;
  private cleanupPromise: Promise<void> | null = null;
  private cleanupGen = 0;
  private cleanupFailed = false;
  private memoryFallback = new Map<string, TimelineEvent[]>();
  private _memoryOnly = false;
  private lastOpenFailureAt = 0;
  // Incremented on every resetAndReopen() so a superseded in-flight open chain's
  // .then/.catch side effects (set db / _memoryOnly / openPromise) are discarded
  // instead of clobbering the fresh open (run 016f9b5b-c8f NB1).
  private openGen = 0;
  private pendingMigrations = new Map<string, Promise<void>>();
  private migrationGenerations = new Map<string, number>();

  get memoryOnly(): boolean {
    return this._memoryOnly;
  }

  getMigrationGeneration(scopedKey: string): number {
    return this.migrationGenerations.get(scopedKey) ?? 0;
  }

  async awaitPendingMigration(scopedKey: string): Promise<void> {
    while (true) {
      const pending = this.pendingMigrations.get(scopedKey);
      if (!pending) return;
      await pending;
    }
  }

  /**
   * Backwards-compatible explicit open. New code should rely on the
   * internal `ensureOpen()` that every public method calls — this stays for
   * call-sites that explicitly want to wait for IDB readiness (e.g. test
   * setup, optional prewarm).
   */
  async open(): Promise<void> {
    await this.ensureOpen();
  }

  /**
   * Force a fresh open attempt, clearing any transient memory-only degradation.
   * Used by explicit user recovery (the chat ↻ button → local reload) so a
   * prior open failure never permanently blocks reading on-disk history.
   */
  async resetAndReopen(): Promise<IDBDatabase | null> {
    this.openGen += 1; // invalidate any in-flight open chain's side effects
    try { this.db?.close(); } catch { /* ignore */ }
    this.db = null;
    this.openPromise = null;
    this._memoryOnly = false;
    this.lastOpenFailureAt = 0;
    return this.ensureOpen();
  }

  /**
   * Single-flight open. Resolves with the live `IDBDatabase` on success or
   * `null` when open() rejected (quota / private mode / corruption / blocked).
   * On the first successful open we also drain `memoryFallback` into IDB so
   * cold-start writes are durable.
   *
   * Failure is TRANSIENT, not a permanent latch: after an open failure we stay
   * memory-only only for `OPEN_RETRY_BACKOFF_MS`, then the next call retries the
   * real open. This satisfies "local load must be retryable" — a transient
   * quota/lock/private-mode blip must not strand on-disk history until a full
   * page reload.
   */
  private async withSourceDbSharedLock<T>(
    fn: (db: IDBDatabase | null) => Promise<T>,
    opts?: { cleanupGen?: number; onSuperseded?: () => T },
  ): Promise<T> {
    const expectedCleanupGen = opts?.cleanupGen ?? this.cleanupGen;
    const isSuperseded = () => this.cleanupGen !== expectedCleanupGen;
    const supersededValue = (): T => (opts?.onSuperseded ? opts.onSuperseded() : (undefined as T));
    // Open & recover BEFORE taking the shared mutation lock: recovery of a
    // ready staging DB requires the EXCLUSIVE lock, so holding 'shared' first
    // would deadlock under FIFO Web Locks.
    if (this.compactPromise || this.cleanupPromise || !this.db) {
      await this.ensureOpen();
    }
    if (isSuperseded()) return supersededValue();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await withOptionalCompactLock('shared', async () => {
        if (isSuperseded()) {
          return { retryOpen: false as const, value: supersededValue() };
        }
        const canRetry = !this.cleanupFailed
          && (!this._memoryOnly || (Date.now() - this.lastOpenFailureAt >= OPEN_RETRY_BACKOFF_MS));
        if (!this.db && canRetry && attempt < 2) {
          return { retryOpen: true as const };
        }
        if (isSuperseded()) {
          return { retryOpen: false as const, value: supersededValue() };
        }
        return { retryOpen: false as const, value: await fn(this.db) };
      });
      if (isSuperseded()) return supersededValue();
      if (!res || !res.retryOpen) {
        return res ? res.value : fn(this.db);
      }
      await this.ensureOpen();
      if (isSuperseded()) return supersededValue();
    }
    if (isSuperseded()) return supersededValue();
    return fn(this.db);
  }

  private async waitForPendingCleanup(): Promise<void> {
    while (this.cleanupPromise) {
      await this.cleanupPromise.catch(() => {});
    }
  }

  private async ensureOpen(): Promise<IDBDatabase | null> {
    await this.waitForPendingCleanup();
    if (this.cleanupFailed) return null;
    if (!this.compactPromise && this.db) return this.db;
    if (this.compactPromise) {
      await this.compactPromise.catch(() => {});
    }
    await this.waitForPendingCleanup();
    if (this.cleanupFailed) return null;
    if (this.db) return this.db;
    if (this._memoryOnly) {
      if (Date.now() - this.lastOpenFailureAt < OPEN_RETRY_BACKOFF_MS) return null;
      // Backoff elapsed → drop the transient degradation and retry below.
      this._memoryOnly = false;
    }
    if (!this.openPromise) {
      const gen = this.openGen;
      const startCleanupGen = this.cleanupGen;
      const isSuperseded = () => gen !== this.openGen || this.cleanupGen !== startCleanupGen || this.cleanupFailed;
      this.openPromise = (async (): Promise<IDBDatabase | null> => {
        // Hold 'shared' while opening, probing staging, flushing memoryFallback,
        // and publishing `this.db`, so compaction's 'exclusive' lock can never
        // export stale rows across a concurrent cold-open / resetAndReopen flush.
        // If staging exists (or cannot be ruled out), close the temp handle,
        // EXIT the 'shared' callback cleanly (no shared->exclusive upgrade), and
        // only then wait for 'exclusive-wait'.
        const sharedAttempt = await withOptionalCompactLock('shared', async () => {
          if (isSuperseded()) {
            return { needsExclusive: false as const, db: null as IDBDatabase | null };
          }
          const db = await this.openInternal();
          if (isSuperseded()) {
            // A resetAndReopen() or account cleanup superseded this attempt — discard its side
            // effects and close the now-orphaned connection (don't leak it).
            if (db) { try { db.close(); } catch { /* ignore */ } }
            return { needsExclusive: false as const, db: null as IDBDatabase | null };
          }
          if (!db) return { needsExclusive: false as const, db: null as IDBDatabase | null };

          let needsExclusive = false;
          try {
            const probe = await openStagingDbIfPresent();
            if (probe) {
              try { probe.close(); } catch { /* ignore */ }
              needsExclusive = true;
            }
          } catch {
            needsExclusive = true;
          }

          if (isSuperseded()) {
            try { db.close(); } catch { /* ignore */ }
            return { needsExclusive: false as const, db: null as IDBDatabase | null };
          }
          if (needsExclusive) {
            try { db.close(); } catch { /* ignore */ }
            return { needsExclusive: true as const, db: null as IDBDatabase | null };
          }

          this.db = db;
          await this.flushMemoryFallbackToDb(db, startCleanupGen);
          return { needsExclusive: false as const, db };
        });

        if (!sharedAttempt || !sharedAttempt.needsExclusive) {
          return sharedAttempt ? sharedAttempt.db : null;
        }

        // 'shared' has already been released: wait for 'exclusive-wait' (zero
        // FIFO upgrade deadlock), recover + verify + retire staging, publish
        // `this.db`, and flush memoryFallback under exclusive protection.
        const recoveredDb = await withOptionalCompactLock('exclusive-wait', async () => {
          if (isSuperseded()) return null;
          const fresh = await this.openInternal();
          if (isSuperseded()) {
            if (fresh) { try { fresh.close(); } catch { /* ignore */ } }
            return null;
          }
          if (!fresh) return null;
          try {
            await this.recoverPendingCompactionIfNeeded(fresh);
          } catch (err) {
            try { fresh.close(); } catch { /* ignore */ }
            throw err;
          }
          if (isSuperseded()) {
            try { fresh.close(); } catch { /* ignore */ }
            return null;
          }
          this.db = fresh;
          await this.flushMemoryFallbackToDb(fresh, startCleanupGen);
          return fresh;
        });
        if (recoveredDb === null && !isSuperseded()) {
          throw new Error('idb_compact_recovery_lock_unavailable');
        }
        return recoveredDb;
      })()
        .catch(() => {
          // Superseded by a reset → don't clobber the fresh open's state.
          if (gen !== this.openGen) return null;
          this._memoryOnly = true;
          this.lastOpenFailureAt = Date.now();
          // Drop the cached rejected promise so a later call can retry a fresh
          // open once the backoff window elapses (no permanent latch).
          this.openPromise = null;
          return null;
        });
    }
    return this.openPromise;
  }

  private openInternal(): Promise<IDBDatabase | null> {
    return new Promise<IDBDatabase | null>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (err) {
        // Some browsers throw synchronously when storage is unavailable
        // (e.g. iOS private mode in older versions).
        reject(err);
        return;
      }

      let touchOpenTimer: (() => void) | null = null;
      req.onupgradeneeded = () => {
        touchOpenTimer?.();
        const db = req.result;
        const upgradeTx = req.transaction;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: ['sessionId', 'eventId'] });
          store.createIndex('session_epoch_seq', ['sessionId', 'epoch', 'seq'], { unique: false });
          store.createIndex('session_ts', ['sessionId', 'ts'], { unique: false });
        } else if (upgradeTx) {
          // v3: migrate legacy single-column keyPath `'eventId'` to composite
          // `['sessionId', 'eventId']` so distinct scopes can never overwrite or
          // move each other's rows on eventId collision.
          const existingStore = upgradeTx.objectStore(STORE_NAME);
          if (!Array.isArray(existingStore.keyPath)) {
            const getAllReq = existingStore.getAll();
            getAllReq.onsuccess = () => {
              touchOpenTimer?.();
              const rows = Array.isArray(getAllReq.result) ? getAllReq.result as TimelineEvent[] : [];
              db.deleteObjectStore(STORE_NAME);
              const nextStore = db.createObjectStore(STORE_NAME, { keyPath: ['sessionId', 'eventId'] });
              nextStore.createIndex('session_epoch_seq', ['sessionId', 'epoch', 'seq'], { unique: false });
              nextStore.createIndex('session_ts', ['sessionId', 'ts'], { unique: false });
              for (const row of rows) {
                if (row && typeof row.sessionId === 'string' && typeof row.eventId === 'string') {
                  nextStore.put(row);
                }
              }
            };
          }
        }
        // v2. Additive only: no existing row is read, rewritten or deleted, so
        // the upgrade is O(1) rather than a full-store migration on a phone.
        // Signals already sitting in `events` are drained later, in the
        // background, by drainLegacySignals().
        if (!db.objectStoreNames.contains(SIGNAL_STORE_NAME)) {
          db.createObjectStore(SIGNAL_STORE_NAME, { keyPath: ['sessionId', 'type'] });
        }
      };

      // Single settle point so a late onsuccess after a blocked-timeout reject
      // closes the orphan connection instead of leaking it (run 016f9b5b-c8f
      // #2/B5), and the blocked timer is always cleared on success/error.
      let settled = false;
      let blockedTimer: ReturnType<typeof setTimeout> | null = null;
      let openTimer: ReturnType<typeof setTimeout> | null = null;
      const clearTimers = (): void => {
        if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = null; }
        if (openTimer) { clearTimeout(openTimer); openTimer = null; }
      };
      const finishSuccess = (db: IDBDatabase): void => {
        if (settled) {
          // Holder released after we already timed out → close the orphan so it
          // doesn't linger and block future version upgrades.
          try { db.close(); } catch { /* ignore */ }
          return;
        }
        settled = true;
        clearTimers();
        resolve(db);
      };
      const finishError = (err: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(err);
      };
      // Bound silent open stalls (e.g. WebKit suspend interrupting IDB without
      // firing onsuccess/onerror/onblocked).
      const armOpenTimer = (): void => {
        if (settled) return;
        if (openTimer) clearTimeout(openTimer);
        openTimer = setTimeout(() => finishError(new IdbTimeoutError('idb_open_timeout')), IDB_OPEN_TIMEOUT_MS);
        openTimer.unref?.();
      };
      touchOpenTimer = armOpenTimer;
      armOpenTimer();

      req.onsuccess = () => {
        const db = req.result;
        // If another tab upgrades the schema later we want to drop our
        // connection so the upgrade isn't blocked indefinitely. Going back
        // to memory until the next ensureOpen() is the safest fallback.
        //
        // `openPromise` MUST be cleared alongside `db`: ensureOpen() returns the
        // cached promise when `db` is null, so leaving it set handed every later
        // caller the CLOSED connection. Each transaction then threw
        // InvalidStateError, every read silently fell back to an empty
        // in-memory store, and because `_memoryOnly` was never set the
        // resetAndReopen() recovery hook stayed disabled — a permanently blank
        // pane until a full page reload.
        db.onversionchange = () => {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) {
            this.db = null;
            this.openPromise = null;
          }
        };
        // Safari may close an IndexedDB connection under storage pressure
        // without a schema versionchange. Do not retain that dead connection:
        // the next read must reopen instead of returning an empty memory map
        // forever. `close` is supported by WebKit; addEventListener keeps this
        // harmless on implementations that never emit it.
        db.addEventListener?.('close', () => {
          if (this.db === db) {
            this.db = null;
            this.openPromise = null;
          }
        });
        finishSuccess(db);
      };
      req.onerror = () => finishError(req.error);
      req.onblocked = () => {
        // Another tab still holds a connection to the old version. Don't hang
        // forever — if the holder doesn't release within the timeout, reject so
        // the caller falls back to memory + a backoff retry instead of a
        // permanently-pending promise. A late `onsuccess` closes the orphan.
        blockedTimer = setTimeout(() => finishError(new Error('idb_open_blocked')), OPEN_BLOCKED_TIMEOUT_MS);
      };
    });
  }

  private async flushMemoryFallbackToDb(db: IDBDatabase, expectedCleanupGen = this.cleanupGen): Promise<void> {
    if (this.memoryFallback.size === 0) return;
    if (this.cleanupGen !== expectedCleanupGen || this.cleanupFailed) return;
    const all: TimelineEvent[] = [];
    for (const events of this.memoryFallback.values()) {
      for (const event of events) all.push(event);
    }
    if (all.length === 0) return;
    try {
      // Preserve the same partitioning contract as putEvents(). Flushing every
      // fallback row into `events` resurrected the exact legacy shape that can
      // crowd conversation out: a recovered session.state row became
      // append-only instead of being overwritten in the bounded signal store.
      const conversation = all.filter((event) => !isLastValueTimelineEvent(event));
      const signals = all.filter((event) => isLastValueTimelineEvent(event));
      if (this.cleanupGen !== expectedCleanupGen || this.cleanupFailed) return;
      if (conversation.length > 0) await txPutEventsPreservingCompleteness(db, conversation);
      if (this.cleanupGen !== expectedCleanupGen || this.cleanupFailed) return;
      if (signals.length > 0) await txPutSignals(db, signals);
      if (this.cleanupGen !== expectedCleanupGen || this.cleanupFailed) return;
      // Successful flush — drop the in-memory mirror. If a later write
      // fails it will repopulate the fallback for the next open cycle.
      this.memoryFallback.clear();
    } catch {
      // Keep the fallback; another open()/flush will retry. Never silently
      // drop the data.
    }
  }

  async putEvent(event: TimelineEvent): Promise<void> {
    await this.putEvents([event]);
  }

  async putEvents(events: TimelineEvent[]): Promise<void> {
    // Live private events stay in useTimeline's in-memory cache, not IndexedDB
    // or its retry fallback (which may flush to disk after a reconnect).
    events = events.filter(event => !isIncognitoSession(event.payload));
    if (events.length === 0) return;

    const expectedCleanupGen = this.cleanupGen;
    const isSuperseded = () => this.cleanupGen !== expectedCleanupGen;
    let needReopen = false;
    await this.withSourceDbSharedLock(async (db) => {
      if (isSuperseded()) return;
      if (!db) {
        if (!this.cleanupFailed) {
          for (const e of events) this.memPut(e);
        }
        return;
      }

      // Route by kind. Conversation is append-only history; signals collapse onto
      // one row per (session, type) so their store never grows and never needs a
      // sweep. Anything unclassified is treated as conversation and kept.
      const conversation = events.filter((event) => !isLastValueTimelineEvent(event));
      const signals = events.filter((event) => isLastValueTimelineEvent(event));
      try {
        // Separate transactions on separate stores: a signal write must never be
        // able to hold up a conversation write, or a read of the other store.
        if (conversation.length > 0) await txPutEventsPreservingCompleteness(db, conversation);
        if (isSuperseded()) return;
        if (signals.length > 0) await txPutSignals(db, signals);
      } catch (error) {
        if (isSuperseded()) return;
        if (!this.cleanupFailed) {
          for (const e of events) this.memPut(e);
        }
        if (this.handleDbFailure(db, error) === 'reopen') {
          needReopen = true;
        }
      }
    }, { cleanupGen: expectedCleanupGen });
    if (needReopen && !isSuperseded() && !this.cleanupFailed) {
      // Reopen OUTSIDE the shared lock: recovery requires exclusive exclusion.
      // ensureOpen() flushes the fallback before it resolves so live events
      // arriving during a connection transition are never lost.
      await this.ensureOpen();
    }
  }

  async getEvents(
    sessionId: string,
    epoch: number,
    opts?: { limit?: number; afterSeq?: number },
  ): Promise<TimelineEvent[]> {
    const db = await this.ensureOpen();
    if (!db) {
      return this.memGet(sessionId, epoch, opts);
    }

    try {
      const afterSeq = opts?.afterSeq ?? -1;
      const limit = opts?.limit ?? Infinity;

      return await runIdbTx<TimelineEvent[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const index = store.index('session_epoch_seq');

        // Range: [sessionId, epoch, afterSeq+1] to [sessionId, epoch, Infinity]
        const lower = [sessionId, epoch, afterSeq + 1];
        const upper = [sessionId, epoch, Infinity];
        const range = IDBKeyRange.bound(lower, upper);

        // `getAll(range, count)` stops the clone at `count` records. Passing
        // the limit to IDB rather than slicing afterwards matters because
        // getAll structured-clones every record it returns: slicing after the
        // fact still paid the full deserialization cost for rows we discard.
        const req = Number.isFinite(limit) ? index.getAll(range, limit) : index.getAll(range);
        req.onsuccess = () => resolve(req.result as TimelineEvent[]);
        req.onerror = () => reject(req.error);
        return tx;
      }, 'idb_get_events_timeout');
    } catch (error) {
      this.handleDbFailure(db, error);
      return this.memGet(sessionId, epoch, opts);
    }
  }

  /**
   * Get recent events for a session across ALL epochs, ordered by timestamp.
   * Used for initial cache restore on page load — no epoch filtering so all
   * stored events (across daemon restarts) are included.
   */
  async getRecentEvents(
    sessionId: string,
    opts?: { limit?: number },
  ): Promise<TimelineEvent[]> {
    const db = await this.ensureOpen();
    if (!db) {
      return this.memGetByTime(sessionId, opts);
    }
    try {
      return await this.readRecentEventsFromDb(db, sessionId, opts);
    } catch (error) {
      const action = this.handleDbFailure(db, error);
      if (action !== 'reopen') return this.memGetByTime(sessionId, opts);
      const reopened = await this.ensureOpen();
      if (!reopened) return this.memGetByTime(sessionId, opts);
      try {
        return await this.readRecentEventsFromDb(reopened, sessionId, opts);
      } catch (retryError) {
        this.handleDbFailure(reopened, retryError);
        return this.memGetByTime(sessionId, opts);
      }
    }
  }

  private async readRecentEventsFromDb(
    db: IDBDatabase,
    sessionId: string,
    opts?: { limit?: number },
  ): Promise<TimelineEvent[]> {
    // Conversation first, on its own transaction: this is the read the first
    // paint is waiting on, and the whole reason signals were moved out is so
    // nothing else shares its budget.
    const conversation = await this.getRecentEventsTx(db, sessionId, opts);
    // Then the signals, which are at most one row per type. A failure here
    // must not cost the caller the conversation it already has.
    const signals = await txReadSignals(db, sessionId).catch(() => [] as TimelineEvent[]);
    if (signals.length === 0) return conversation;
    return mergeStoredByTimestamp(conversation, signals);
  }

  private isClosedConnectionError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'InvalidStateError';
  }

  private handleDbFailure(db: IDBDatabase, error: unknown): 'reopen' | 'memory' | 'none' {
    if (error instanceof IdbTimeoutError) {
      this.invalidateConnection(db);
      this._memoryOnly = true;
      this.lastOpenFailureAt = Date.now();
      return 'memory';
    }
    if (this.isClosedConnectionError(error)) {
      this.invalidateConnection(db);
      return 'reopen';
    }
    return 'none';
  }

  private invalidateConnection(db: IDBDatabase): void {
    if (this.db !== db) return;
    try { db.close(); } catch { /* ignore */ }
    this.db = null;
    this.openPromise = null;
  }

  private getRecentEventsTx(
    db: IDBDatabase,
    sessionId: string,
    opts?: { limit?: number },
  ): Promise<TimelineEvent[]> {
    const limit = opts?.limit ?? Infinity;
    return runIdbTx<TimelineEvent[]>((resolve, reject, touch) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const index = store.index('session_ts');

      const lower = [sessionId, 0];
      const upper = [sessionId, Infinity];
      const range = IDBKeyRange.bound(lower, upper);

      // An unbounded read still wants the single-round-trip getAll.
      if (!Number.isFinite(limit)) {
        const req = index.getAll(range);
        req.onsuccess = () => resolve(req.result as TimelineEvent[]);
        req.onerror = () => reject(req.error);
        return tx;
      }

      // Bounded read: walk newest-first and stop at `limit`.
      //
      // This used to be `getAll(range)` followed by `slice(-limit)`. getAll
      // structured-clones EVERY record in the range, so restoring the last 300
      // events deserialized the session's entire stored history — and nothing
      // ever prunes that store, so opening a chat got monotonically slower the
      // longer the session had been used. Every mounted useTimeline (the open
      // pane, every SubSessionCard preview, pinned panels) paid it against one
      // shared connection. A 'prev' cursor clones only the records we keep, so
      // the cost is O(limit) instead of O(total stored events).
      //
      // `getAll(range, count)` is not usable here: count takes from the START
      // of the range and we need the END.
      const out: TimelineEvent[] = [];
      const requestedLimit = Math.max(1, Math.floor(limit));
      const textTarget = Math.min(RECENT_TEXT_FLOOR, requestedLimit);
      const scanLimit = Math.max(requestedLimit, RECENT_TEXT_SCAN_LIMIT);
      let textCount = 0;
      const finish = (): void => {
        // `out` is newest-first. Text gets a reserved floor; the rest of the
        // page is then filled with the newest remaining rows. Filtering the
        // original cursor order and reversing preserves the index's stable
        // ascending order (including same-millisecond primary-key order).
        const selectedIds = new Set<string>();
        for (const event of out) {
          if (selectedIds.size >= textTarget) break;
          if (isTimelineTextEvent(event)) selectedIds.add(event.eventId);
        }
        for (const event of out) {
          if (selectedIds.size >= requestedLimit) break;
          selectedIds.add(event.eventId);
        }
        resolve(out.filter((event) => selectedIds.has(event.eventId)).reverse());
      };
      const req = index.openCursor(range, 'prev');
      req.onsuccess = () => {
        touch();
        const cursor = req.result;
        if (!cursor) { finish(); return; }
        const event = cursor.value as TimelineEvent;
        out.push(event);
        if (isTimelineTextEvent(event)) textCount += 1;
        // The common case still materialises exactly `limit` rows. Only a
        // tool-dominated newest page scans farther, and never past the retained
        // local window bound.
        if ((out.length >= requestedLimit && textCount >= textTarget)
          || out.length >= scanLimit) {
          finish();
          return;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      return tx;
    }, 'idb_get_recent_timeout');
  }

  /**
   * Rewrite the given events' storage scope from a bare/raw `sessionId` key to
   * the serverId-scoped key, in a single readwrite transaction.
   *
   * With the v3 composite keyPath `['sessionId', 'eventId']`, the raw row and
   * the scoped row are distinct physical rows. For each event we read any
   * current scoped and raw rows, merge to pick the most-complete copy, `put`
   * the result under `scopedKey` (forced explicitly), and delete the raw row
   * inside `putReq.onsuccess` in the same readwrite transaction so no data can
   * be lost on abort or failure.
   */
  async migrateRawToScoped(
    rawSessionId: string,
    scopedKey: string,
    rawEvents: TimelineEvent[],
  ): Promise<void> {
    if (rawSessionId === scopedKey || rawEvents.length === 0) return;
    const expectedCleanupGen = this.cleanupGen;
    const isSuperseded = () => this.cleanupGen !== expectedCleanupGen;
    const prior = this.pendingMigrations.get(scopedKey) ?? Promise.resolve();
    const run = prior
      .catch(() => {})
      .then(async () => {
        if (isSuperseded() || this.cleanupFailed) return;
        try {
          await this.withSourceDbSharedLock(async (db) => {
            if (isSuperseded()) return;
            if (!db) {
              if (this.cleanupFailed) return;
              // Memory-only: move the in-memory copies under the scoped key.
              const rawList = this.memoryFallback.get(rawSessionId);
              const migratedIds = new Set<string>();
              for (const event of rawEvents) {
                const liveRaw = rawList?.find((e) => e.eventId === event.eventId);
                const candidate = liveRaw ? preferTimelineEvent(event, liveRaw) : event;
                this.memPut({ ...candidate, sessionId: scopedKey });
                migratedIds.add(event.eventId);
              }
              if (rawList) {
                const remaining = rawList.filter((e) => !migratedIds.has(e.eventId));
                if (remaining.length > 0) this.memoryFallback.set(rawSessionId, remaining);
                else this.memoryFallback.delete(rawSessionId);
              }
              return;
            }
            try {
              await runIdbTx<void>((resolve, reject, touch) => {
                const tx = db.transaction(STORE_NAME, 'readwrite');
                const store = tx.objectStore(STORE_NAME);
                for (const event of rawEvents) {
                  const getScopedReq = store.get([scopedKey, event.eventId]);
                  getScopedReq.onsuccess = () => {
                    touch();
                    const existingScoped = getScopedReq.result as TimelineEvent | undefined;
                    const getRawReq = store.get([rawSessionId, event.eventId]);
                    getRawReq.onsuccess = () => {
                      touch();
                      const existingRaw = getRawReq.result as TimelineEvent | undefined;
                      const candidate = existingRaw ? preferTimelineEvent(event, existingRaw) : event;
                      const preferred = existingScoped ? preferTimelineEvent(existingScoped, candidate) : candidate;
                      const putReq = store.put({ ...preferred, sessionId: scopedKey });
                      putReq.onsuccess = () => {
                        touch();
                        const delReq = store.delete([rawSessionId, event.eventId]);
                        delReq.onsuccess = () => touch();
                        delReq.onerror = () => reject(delReq.error);
                      };
                      putReq.onerror = () => reject(putReq.error);
                    };
                    getRawReq.onerror = () => reject(getRawReq.error);
                  };
                  getScopedReq.onerror = () => reject(getScopedReq.error);
                }
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
                return tx;
              }, 'idb_migrate_timeout');
            } catch (error) {
              if (isSuperseded()) return;
              this.handleDbFailure(db, error);
              if (!this.cleanupFailed) {
                for (const event of rawEvents) this.memPut({ ...event, sessionId: scopedKey });
              }
            }
          }, { cleanupGen: expectedCleanupGen });
        } finally {
          if (!isSuperseded()) {
            this.migrationGenerations.set(scopedKey, (this.migrationGenerations.get(scopedKey) ?? 0) + 1);
          }
        }
      });
    const tracked = run.finally(() => {
      if (this.pendingMigrations.get(scopedKey) === tracked) {
        this.pendingMigrations.delete(scopedKey);
      }
    });
    this.pendingMigrations.set(scopedKey, tracked);
    return tracked;
  }

  async getLastSeqAndEpoch(sessionId: string): Promise<{ seq: number; epoch: number } | null> {
    const db = await this.ensureOpen();
    if (!db) {
      return this.memLastSeqEpoch(sessionId);
    }

    try {
      return await runIdbTx<{ seq: number; epoch: number } | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const index = store.index('session_epoch_seq');

        // Open cursor in reverse on session prefix to find the last event
        const lower = [sessionId, 0, 0];
        const upper = [sessionId, Infinity, Infinity];
        const range = IDBKeyRange.bound(lower, upper);
        const req = index.openCursor(range, 'prev');

        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const ev = cursor.value as TimelineEvent;
            resolve({ seq: ev.seq, epoch: ev.epoch });
          } else {
            resolve(null);
          }
        };
        req.onerror = () => reject(req.error);
        return tx;
      }, 'idb_last_seq_timeout');
    } catch (error) {
      this.handleDbFailure(db, error);
      return this.memLastSeqEpoch(sessionId);
    }
  }

  async clearSessionEpoch(sessionId: string, epoch: number): Promise<void> {
    await this.withSourceDbSharedLock(async (db) => {
      if (!db) {
        const key = sessionId;
        const events = this.memoryFallback.get(key);
        if (events) {
          this.memoryFallback.set(key, events.filter((e) => e.epoch !== epoch));
        }
        return;
      }

      try {
        await runIdbTx<void>((resolve, reject, touch) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const index = store.index('session_epoch_seq');
          const range = IDBKeyRange.bound([sessionId, epoch, 0], [sessionId, epoch, Infinity]);
          const req = index.getAllKeys(range);
          req.onsuccess = () => {
            touch();
            deleteWithHeartbeat(store, req.result as IDBValidKey[], touch);
          };
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
          return tx;
        }, 'idb_clear_epoch_timeout');
      } catch {
        // best-effort
      }
    });
  }

  /**
   * Drain last-value signals that v1 wrote into the conversation store.
   *
   * The v2 upgrade is deliberately additive — it creates the `signals` store and
   * touches no existing row — so every signal an install recorded before the
   * upgrade stays in `events` forever. That matters because the first paint
   * reads a BOUNDED newest-first window out of `events`, and by this repo's own
   * measurement `session.state` alone is ~67% of recorded events and the whole
   * last-value group ~84%. On a busy session those rows fill the entire window
   * and the pane renders with no messages in it.
   *
   * Nothing is lost: the newest value of each type is copied into `signals`
   * first (newest-wins), which is exactly where `getRecentEvents` now reads it
   * back from, and only then are the `events` copies deleted.
   *
   * Bounded per call for the same reason as `pruneOldEvents`: every timeline
   * shares one connection, so an unbounded delete parks every other session's
   * read behind it.
   */
  async drainLegacySignals(
    sessionId: string,
    opts?: { maxDeletions?: number; maxScan?: number; before?: DrainCursor },
  ): Promise<{ deleted: number; done: boolean; nextBefore?: DrainCursor; deletedIds?: string[] } | null> {
    return this.withSourceDbSharedLock(async (db) => {
      if (!db) return null;

      const budget = Math.max(1, opts?.maxDeletions ?? DRAIN_DEFAULT_DELETION_BUDGET);
      const scanBudget = Math.max(budget, opts?.maxScan ?? budget * DRAIN_SCAN_MULTIPLIER);

      try {
        const { batch, scannedToEnd, resumeFrom } = await runIdbTx<{
          batch: TimelineEvent[];
          scannedToEnd: boolean;
          resumeFrom: DrainCursor | undefined;
        }>((resolve, reject, touch) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const index = store.index('session_ts');
          const resume = opts?.before;
          const range = resume === undefined
            ? IDBKeyRange.bound([sessionId, 0], [sessionId, Infinity])
            : IDBKeyRange.bound([sessionId, 0], [sessionId, resume.ts]);
          const req = index.openCursor(range, 'prev');
          const collected: TimelineEvent[] = [];
          let scanned = 0;
          let last: DrainCursor | undefined;
          req.onsuccess = () => {
            touch();
            const cursor = req.result;
            if (!cursor) { resolve({ batch: collected, scannedToEnd: true, resumeFrom: last }); return; }
            const pending = cursor.value as TimelineEvent;
            if (resume !== undefined && pending.ts === resume.ts && pending.eventId >= resume.eventId) {
              cursor.continue();
              return;
            }
            scanned += 1;
            const event = pending;
            last = { ts: event.ts, eventId: event.eventId };
            if (isLastValueTimelineEvent(event)) collected.push(event);
            if (collected.length >= budget || scanned >= scanBudget) {
              resolve({ batch: collected, scannedToEnd: false, resumeFrom: last });
              return;
            }
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
          return tx;
        }, 'idb_drain_scan_timeout');

        if (batch.length === 0) {
          return {
            deleted: 0,
            done: scannedToEnd,
            deletedIds: [],
            ...(resumeFrom !== undefined ? { nextBefore: resumeFrom } : {}),
          };
        }

        const newestByType = new Map<string, TimelineEvent>();
        for (const event of batch) {
          const existing = newestByType.get(event.type);
          newestByType.set(event.type, existing ? preferLastValueSignal(existing, event) : event);
        }
        await txPutSignals(db, [...newestByType.values()]);

        await txWrite(db, STORE_NAME, (store, touch) => {
          deleteWithHeartbeat(store, batch.map((event) => [event.sessionId, event.eventId]), touch);
        });

        return {
          deleted: batch.length,
          done: scannedToEnd,
          deletedIds: batch.map((event) => event.eventId),
          ...(resumeFrom !== undefined ? { nextBefore: resumeFrom } : {}),
        };
      } catch (error) {
        this.handleDbFailure(db, error);
        return null;
      }
    }, { onSuperseded: () => null });
  }

  /**
   * Enumerate distinct session IDs currently stored in `events`, along with
   * each session's newest `ts`, using `session_ts` key cursors only (zero
   * structured-clone of event payloads). Used by the delayed global cleanup
   * sweep to locate stale/inactive sessions and legacy signal backlogs across
   * the entire database without ever reading conversation bodies.
   */
  async listStoredSessions(): Promise<Array<{ sessionId: string; newestTs: number }>> {
    const db = await this.ensureOpen();
    if (!db) return [];
    const results: Array<{ sessionId: string; newestTs: number }> = [];
    const MAX_DISTINCT_SESSIONS = 2_000;
    try {
      let nextLower: IDBKeyRange | undefined = undefined;
      for (let i = 0; i < MAX_DISTINCT_SESSIONS; i += 1) {
        const entry = await runIdbTx<{ sessionId: string; newestTs: number } | null>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const index = tx.objectStore(STORE_NAME).index('session_ts');
          const req = index.openKeyCursor(nextLower, 'next');
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              resolve(null);
              return;
            }
            const key = cursor.key as [string, number];
            const sid = typeof key?.[0] === 'string' ? key[0] : '';
            if (!sid) {
              resolve(null);
              return;
            }
            // Jump to the newest key for this exact sessionId in O(1).
            const newestReq = index.openKeyCursor(IDBKeyRange.bound([sid, 0], [sid, Infinity]), 'prev');
            newestReq.onsuccess = () => {
              const newestCursor = newestReq.result;
              const newestKey = newestCursor?.key as [string, number] | undefined;
              const newestTs = typeof newestKey?.[1] === 'number' && Number.isFinite(newestKey[1])
                ? newestKey[1]
                : (typeof key[1] === 'number' && Number.isFinite(key[1]) ? key[1] : 0);
              resolve({ sessionId: sid, newestTs });
            };
            newestReq.onerror = () => reject(newestReq.error);
          };
          req.onerror = () => reject(req.error);
          return tx;
        }, 'idb_list_sessions_timeout');
        if (!entry) break;
        results.push(entry);
        // Strictly past [entry.sessionId, Infinity] so we skip all remaining
        // rows of this session without scanning them.
        nextLower = IDBKeyRange.lowerBound([entry.sessionId, Infinity], true);
      }
      return results;
    } catch (error) {
      this.handleDbFailure(db, error);
      return results;
    }
  }

  /**
   * Delete all signal rows for an evicted inactive session. Never touches
   * other sessions or conversation history.
   */
  async clearSessionSignals(
    sessionId: string,
    opts?: { shouldAbort?: () => boolean },
  ): Promise<boolean> {
    if (opts?.shouldAbort?.()) return false;
    const out = await this.withSourceDbSharedLock(async (db) => {
      if (!db || opts?.shouldAbort?.()) return false;
      try {
        const deleted = await runIdbTx<boolean>((resolve, reject, touch) => {
          const tx = db.transaction(SIGNAL_STORE_NAME, 'readwrite');
          const store = tx.objectStore(SIGNAL_STORE_NAME);
          if (opts?.shouldAbort?.()) {
            tx.oncomplete = () => resolve(false);
            tx.onabort = () => resolve(false);
            return tx;
          }
          const range = IDBKeyRange.bound([sessionId, ''], [sessionId, '\uffff']);
          const req = store.delete(range);
          req.onsuccess = () => touch();
          tx.oncomplete = () => resolve(true);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
          return tx;
        }, 'idb_clear_signals_timeout');
        return deleted;
      } catch (error) {
        this.handleDbFailure(db, error);
        return false;
      }
    });
    return out === true;
  }

  async pruneOldEvents(
    sessionId: string,
    keepCount: number,
    opts?: { maxDeletions?: number; shouldAbort?: () => boolean },
  ): Promise<{ deleted: number; done: boolean } | null> {
    if (opts?.shouldAbort?.()) return { deleted: 0, done: false };
    return this.withSourceDbSharedLock(async (db) => {
      if (!db) {
        if (opts?.shouldAbort?.()) return { deleted: 0, done: false };
        const events = this.memoryFallback.get(sessionId);
        if (events && events.length > keepCount) {
          this.memoryFallback.set(sessionId, events.slice(-keepCount));
        }
        return null;
      }

      try {
        // Read primary keys AND execute the bounded delete inside ONE readwrite
        // transaction so a session opened mid-prune cannot suffer a TOCTOU race
        // between a separate readonly key scan and a later delete tx.
        return await runIdbTx<{ deleted: number; done: boolean }>((resolve, reject, touch) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const index = store.index('session_ts');
          const lower = [sessionId, 0];
          const upper = [sessionId, Infinity];
          const range = IDBKeyRange.bound(lower, upper);
          let result: { deleted: number; done: boolean } = { deleted: 0, done: true };
          const req = index.getAllKeys(range);
          req.onsuccess = () => {
            touch();
            if (opts?.shouldAbort?.()) {
              result = { deleted: 0, done: false };
              return;
            }
            const keys = req.result as IDBValidKey[];
            if (keys.length <= keepCount) {
              result = { deleted: 0, done: true };
              return;
            }
            const overflow = keys.slice(0, keys.length - keepCount);
            const budget = Math.max(1, opts?.maxDeletions ?? overflow.length);
            const toDelete = overflow.slice(0, budget);
            deleteWithHeartbeat(store, toDelete, touch);
            result = { deleted: toDelete.length, done: toDelete.length === overflow.length };
          };
          req.onerror = () => reject(req.error);
          tx.oncomplete = () => resolve(result);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
          return tx;
        }, 'idb_prune_keys_timeout');
      } catch (error) {
        this.handleDbFailure(db, error);
        return null;
      }
    }, { onSuperseded: () => null });
  }

  /**
   * Idempotently recover retained events & signals from a durable compaction
   * staging database left behind by a crash, quota failure, or interrupted
   * restore. Staging is removed ONLY after all staged rows are committed and
   * verified in `targetDb`.
   */
  private async recoverPendingCompactionIfNeeded(targetDb: IDBDatabase): Promise<{ recovered: boolean; events: number; signals: number }> {
    const stagingDb = await openStagingDbIfPresent();
    if (!stagingDb) return { recovered: false, events: 0, signals: 0 };
    try {
      const hasMetaStore = stagingDb.objectStoreNames.contains(COMPACT_STAGING_META_STORE);
      if (!hasMetaStore) {
        // Staging DB never reached meta store creation / ready commit.
        try { stagingDb.close(); } catch { /* ignore */ }
        await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
        return { recovered: false, events: 0, signals: 0 };
      }

      // NEVER swallow read/abort/timeout errors here: treating a transient
      // meta read failure as "no ready meta" would delete the sole surviving copy.
      const meta = await runIdbTx<CompactStagingMeta | undefined>((resolve, reject) => {
        const tx = stagingDb.transaction(COMPACT_STAGING_META_STORE, 'readonly');
        let result: CompactStagingMeta | undefined;
        const req = tx.objectStore(COMPACT_STAGING_META_STORE).get(COMPACT_STAGING_META_KEY);
        req.onsuccess = () => { result = req.result as CompactStagingMeta | undefined; };
        req.onerror = () => reject(req.error);
        tx.oncomplete = () => resolve(result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('idb_staging_meta_aborted'));
        return tx;
      }, 'idb_staging_meta_timeout');

      // Confirmed non-ready staging (crash BEFORE source DB delete) — source DB was never touched.
      if (!meta || meta.status !== 'ready' || meta.sourceDbName !== DB_NAME) {
        try { stagingDb.close(); } catch { /* ignore */ }
        await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
        return { recovered: false, events: 0, signals: 0 };
      }

      const events = await readAllRowsFromStore<TimelineEvent>(stagingDb, STORE_NAME);
      const signals = await readAllRowsFromStore<unknown>(stagingDb, SIGNAL_STORE_NAME);
      if (events.length !== meta.eventCount || signals.length !== meta.signalCount) {
        // A ready staging DB already passed count verification before source delete;
        // preserve it and fail retryably instead of discarding the only surviving copy.
        throw new Error('idb_compact_staging_count_mismatch');
      }

      if (events.length > 0) {
        await writeRowsInChunks(targetDb, STORE_NAME, events, 'idb_compact_restore_events_timeout');
      }
      if (signals.length > 0 && targetDb.objectStoreNames.contains(SIGNAL_STORE_NAME)) {
        await writeRowsInChunks(targetDb, SIGNAL_STORE_NAME, signals, 'idb_compact_restore_signals_timeout');
      }

      const verified = await readStoreCounts(targetDb);
      if (verified.events < meta.eventCount || (targetDb.objectStoreNames.contains(SIGNAL_STORE_NAME) && verified.signals < meta.signalCount)) {
        throw new Error('idb_compact_verify_failed');
      }

      try { stagingDb.close(); } catch { /* ignore */ }
      const retired = await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
      if (!retired) {
        // Do NOT publish a writable source handle until staging is retired,
        // otherwise a later window could replay stale staging rows over new writes.
        throw new Error('idb_compact_staging_retire_failed');
      }
      return { recovered: true, events: events.length, signals: signals.length };
    } catch (err) {
      // Preserve staging DB so a subsequent open()/retry can finish recovery.
      try { stagingDb.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  /**
   * Reclaim multi-GB SQLite freelist pages left behind by WebKit IDB after
   * bulk row deletion. Writes and verifies a durable staging database BEFORE
   * deleting the source DB so crashes, restarts, or QuotaExceededError during
   * restore never lose protected events or signals.
   */
  async compactIfBloated(opts?: {
    force?: boolean;
    minEstimatedUsageBytes?: number;
    maxTotalRows?: number;
  }): Promise<TimelineCompactResult> {
    if (this.compactPromise) return this.compactPromise;
    if (this.cleanupFailed) return { compacted: false, reason: 'cleanup_failed' };
    if (this.cleanupPromise) return { compacted: false, reason: 'account_cleanup' };
    const startCleanupGen = this.cleanupGen;
    const isCleanupSuperseded = () => this.cleanupGen !== startCleanupGen || this.cleanupFailed || Boolean(this.cleanupPromise);
    const supersededReason = () => (this.cleanupFailed ? 'cleanup_failed' : 'account_cleanup');
    const minUsage = opts?.minEstimatedUsageBytes ?? COMPACT_MIN_ESTIMATED_USAGE_BYTES;
    const maxRows = opts?.maxTotalRows ?? COMPACT_MAX_TOTAL_ROWS;
    if (!opts?.force) {
      try {
        const last = Number(localStorage.getItem(COMPACT_COOLDOWN_KEY) || '0');
        if (Number.isFinite(last) && last > 0 && Date.now() - last < COMPACT_COOLDOWN_MS) {
          return { compacted: false, reason: 'cooldown' };
        }
      } catch { /* ignore */ }
    }

    const work = (async (): Promise<TimelineCompactResult> => {
      const hasLockApi = typeof navigator !== 'undefined'
        && typeof (navigator as Navigator & { locks?: { request?: unknown } }).locks?.request === 'function';
      if (!hasLockApi) {
        return { compacted: false, reason: 'no_lock_api' };
      }
      const lockedResult = await withOptionalCompactLock('exclusive', async (): Promise<TimelineCompactResult> => {
        if (isCleanupSuperseded()) {
          return { compacted: false, reason: supersededReason() };
        }
        let usageBefore = 0;
        try {
          if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
            const est = await navigator.storage.estimate();
            usageBefore = Number(est.usage || 0);
          }
        } catch { /* ignore */ }
        if (isCleanupSuperseded()) {
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }
        if (!opts?.force && usageBefore < minUsage) {
          return { compacted: false, reason: 'below_usage_threshold', usageBefore };
        }

        const db = this.db ?? await this.openInternal().catch(() => null);
        if (!db) return { compacted: false, reason: 'no_db', usageBefore };
        if (isCleanupSuperseded()) {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) { this.db = null; this.openPromise = null; }
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }

        // Finish any interrupted prior compaction BEFORE publishing `this.db`
        // so ordinary readers can never observe an unrecovered empty handle.
        try {
          await this.recoverPendingCompactionIfNeeded(db);
        } catch {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) {
            this.db = null;
            this.openPromise = null;
          }
          this._memoryOnly = true;
          this.lastOpenFailureAt = 0;
          return { compacted: false, reason: 'recovery_failed', usageBefore };
        }
        if (isCleanupSuperseded()) {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) { this.db = null; this.openPromise = null; }
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }
        this.db = db;

        const counts = await readStoreCounts(db).catch(() => null);
        if (!counts) return { compacted: false, reason: 'count_failed', usageBefore };
        if (!opts?.force && counts.events + counts.signals > maxRows) {
          return { compacted: false, reason: 'too_many_rows', usageBefore };
        }

        const exported = await runIdbTx<{ events: TimelineEvent[]; signals: unknown[]; bytes: number }>(
          (resolve, reject, touch) => {
            const names = db.objectStoreNames.contains(SIGNAL_STORE_NAME)
              ? [STORE_NAME, SIGNAL_STORE_NAME]
              : [STORE_NAME];
            const tx = db.transaction(names, 'readonly');
            const events: TimelineEvent[] = [];
            const signals: unknown[] = [];
            let bytes = 0;
            let abortedForSize = false;

            const er = tx.objectStore(STORE_NAME).openCursor();
            er.onsuccess = () => {
              touch();
              const c = er.result;
              if (!c) return;
              const val = c.value as TimelineEvent;
              try { bytes += JSON.stringify(val).length; } catch { bytes += 1024; }
              if (bytes > COMPACT_MAX_SNAPSHOT_BYTES) {
                abortedForSize = true;
                try { tx.abort(); } catch { /* ignore */ }
                return;
              }
              events.push(val);
              c.continue();
            };
            if (names.length > 1) {
              const sr = tx.objectStore(SIGNAL_STORE_NAME).openCursor();
              sr.onsuccess = () => {
                touch();
                const c = sr.result;
                if (!c) return;
                const val = c.value as unknown;
                try { bytes += JSON.stringify(val).length; } catch { bytes += 256; }
                if (bytes > COMPACT_MAX_SNAPSHOT_BYTES) {
                  abortedForSize = true;
                  try { tx.abort(); } catch { /* ignore */ }
                  return;
                }
                signals.push(val);
                c.continue();
              };
            }
            tx.oncomplete = () => resolve({ events, signals, bytes });
            tx.onerror = () => reject(abortedForSize ? new Error('compact_too_large') : tx.error);
            tx.onabort = () => reject(abortedForSize ? new Error('compact_too_large') : tx.error);
            return tx;
          },
          'idb_compact_export_timeout',
        ).catch((err) => err instanceof Error && err.message === 'compact_too_large' ? 'too_large' as const : null);

        if (isCleanupSuperseded()) {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) { this.db = null; this.openPromise = null; }
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }
        if (!exported || exported === 'too_large') {
          return { compacted: false, reason: exported === 'too_large' ? 'snapshot_too_large' : 'export_failed', usageBefore };
        }

        // Persist and verify durable staging backup BEFORE closing or deleting source DB.
        await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
        if (isCleanupSuperseded()) {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) { this.db = null; this.openPromise = null; }
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }
        const stagingDb = await createStagingDb();
        if (!stagingDb) {
          return { compacted: false, reason: 'staging_open_failed', usageBefore };
        }
        try {
          if (isCleanupSuperseded()) {
            try { stagingDb.close(); } catch { /* ignore */ }
            await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
            return { compacted: false, reason: 'account_cleanup', usageBefore };
          }
          const initialMeta: CompactStagingMeta = {
            key: COMPACT_STAGING_META_KEY,
            status: 'staging',
            sourceDbName: DB_NAME,
            eventCount: exported.events.length,
            signalCount: exported.signals.length,
            createdAt: Date.now(),
          };
          await runIdbTx<void>((resolve, reject) => {
            const tx = stagingDb.transaction(COMPACT_STAGING_META_STORE, 'readwrite');
            tx.objectStore(COMPACT_STAGING_META_STORE).put(initialMeta);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
            return tx;
          }, 'idb_staging_meta_timeout');
          if (exported.events.length > 0) {
            await writeRowsInChunks(stagingDb, STORE_NAME, exported.events, 'idb_staging_events_timeout');
          }
          if (exported.signals.length > 0) {
            await writeRowsInChunks(stagingDb, SIGNAL_STORE_NAME, exported.signals, 'idb_staging_signals_timeout');
          }
          const stagedCounts = await readStoreCounts(stagingDb);
          if (stagedCounts.events !== exported.events.length || stagedCounts.signals !== exported.signals.length) {
            throw new Error('idb_staging_count_mismatch');
          }
          if (isCleanupSuperseded()) {
            try { stagingDb.close(); } catch { /* ignore */ }
            await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
            return { compacted: false, reason: 'account_cleanup', usageBefore };
          }
          // Re-check source counts just before marking ready so concurrent writes aren't dropped.
          const liveCountsBeforeDelete = await readStoreCounts(db);
          if (liveCountsBeforeDelete.events !== counts.events || liveCountsBeforeDelete.signals !== counts.signals) {
            try { stagingDb.close(); } catch { /* ignore */ }
            await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
            return { compacted: false, reason: 'concurrent_write_detected', usageBefore };
          }
          const readyMeta: CompactStagingMeta = { ...initialMeta, status: 'ready' };
          await runIdbTx<void>((resolve, reject) => {
            const tx = stagingDb.transaction(COMPACT_STAGING_META_STORE, 'readwrite');
            tx.objectStore(COMPACT_STAGING_META_STORE).put(readyMeta);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
            return tx;
          }, 'idb_staging_meta_timeout');
          try { stagingDb.close(); } catch { /* ignore */ }
        } catch {
          try { stagingDb.close(); } catch { /* ignore */ }
          await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
          return { compacted: false, reason: 'staging_failed', usageBefore };
        }

        if (isCleanupSuperseded()) {
          try { db.close(); } catch { /* ignore */ }
          if (this.db === db) { this.db = null; this.openPromise = null; }
          await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }

        // Close current handle and physically unlink the bloated SQLite file.
        this.openGen += 1;
        try { db.close(); } catch { /* ignore */ }
        this.db = null;
        this.openPromise = null;

        const deletedOk = await deleteIndexedDb(DB_NAME);

        if (isCleanupSuperseded()) {
          await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }

        if (!deletedOk) {
          // NEVER delete the ready staging DB when deleteDatabase was blocked or
          // timed out: the browser still keeps that delete queued and WILL execute
          // it once the other connection closes. Drop our handle so the next open
          // or read runs recoverPendingCompactionIfNeeded() and restores 100% of
          // retained events/signals (or cleanly removes staging if intact).
          this.db = null;
          this.openPromise = null;
          this._memoryOnly = true;
          this.lastOpenFailureAt = 0;
          return { compacted: false, reason: 'delete_blocked', usageBefore };
        }

        const reopened = await this.openInternal().catch(() => null);
        if (!reopened) {
          // Staging DB remains intact on disk for automatic recovery on next open().
          this.db = null;
          this.openPromise = null;
          this._memoryOnly = true;
          this.lastOpenFailureAt = 0;
          return { compacted: false, reason: 'reopen_failed', usageBefore };
        }
        if (isCleanupSuperseded()) {
          try { reopened.close(); } catch { /* ignore */ }
          await deleteIndexedDb(COMPACT_STAGING_DB_NAME);
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }

        // Restore idempotently from the durable staging database BEFORE publishing
        // `this.db`. On any failure (e.g. QuotaExceededError), close the partial
        // handle, clear backoff so the very next read on THIS instance retries
        // recovery immediately, keep staging intact, and propagate the error.
        try {
          await this.recoverPendingCompactionIfNeeded(reopened);
        } catch (err) {
          try { reopened.close(); } catch { /* ignore */ }
          this.db = null;
          this.openPromise = null;
          this._memoryOnly = true;
          this.lastOpenFailureAt = 0;
          throw err;
        }
        if (isCleanupSuperseded()) {
          try { reopened.close(); } catch { /* ignore */ }
          this.db = null;
          this.openPromise = null;
          return { compacted: false, reason: 'account_cleanup', usageBefore };
        }
        this.db = reopened;
        this._memoryOnly = false;
        this.lastOpenFailureAt = 0;

        try { localStorage.setItem(COMPACT_COOLDOWN_KEY, String(Date.now())); } catch { /* ignore */ }
        return {
          compacted: true,
          usageBefore,
          eventsRestored: exported.events.length,
          signalsRestored: exported.signals.length,
        };
      });
      return lockedResult ?? { compacted: false, reason: 'locked' };
    })();

    this.compactPromise = work;
    try {
      return await work;
    } finally {
      if (this.compactPromise === work) this.compactPromise = null;
    }
  }

  /**
   * Purge all in-memory and IndexedDB timeline data across account switch or
   * full sign-out. Synchronously bumps `cleanupGen` to abort any in-flight
   * compaction, serializes with the compaction exclusive lock, clears live
   * stores, deletes both main and staging databases, and fails closed
   * (`cleanupFailed`) if deletion does not complete so a new account can never
   * read the prior account's database.
   */
  async clearAllForAccountCleanup(): Promise<void> {
    this.cleanupGen += 1;
    this.openGen += 1;
    this.memoryFallback.clear();
    this.pendingMigrations.clear();
    this.migrationGenerations.clear();
    const prev = this.cleanupPromise ?? Promise.resolve();
    const capturedDb = this.db;
    this.db = null;
    this.openPromise = null;
    this._memoryOnly = false;
    this.lastOpenFailureAt = 0;

    const run = prev
      .catch(() => {})
      .then(async () => {
        const performCleanup = async (): Promise<void> => {
          this.memoryFallback.clear();
          this.pendingMigrations.clear();
          this.migrationGenerations.clear();
          const existingDb = this.db ?? capturedDb;
          this.db = null;
          this.openPromise = null;

          if (typeof indexedDB === 'undefined') {
            this.cleanupFailed = false;
            return;
          }
          if (existingDb) {
            const storeNames = [STORE_NAME, SIGNAL_STORE_NAME].filter((name) => {
              try {
                return existingDb.objectStoreNames.contains(name);
              } catch {
                return false;
              }
            });
            if (storeNames.length > 0) {
              await runIdbTx<void>((resolve, reject, touch) => {
                const tx = existingDb.transaction(storeNames, 'readwrite');
                for (const name of storeNames) {
                  tx.objectStore(name).clear();
                }
                touch();
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error);
                return tx;
              }, 'idb_account_clear_timeout').catch(() => {});
            }
            try { existingDb.close(); } catch { /* ignore */ }
          }
          const deletedStaging = await deleteIndexedDb(COMPACT_STAGING_DB_NAME).catch(() => false);
          const deletedMain = await deleteIndexedDb(DB_NAME).catch(() => false);
          if (!deletedStaging || !deletedMain) {
            // Fail closed so the next account cannot open and read an undeleted DB.
            this.cleanupFailed = true;
            this._memoryOnly = true;
            this.lastOpenFailureAt = 0;
          } else {
            this.cleanupFailed = false;
            this._memoryOnly = false;
            this.lastOpenFailureAt = 0;
          }
        };

        const hasLockApi = typeof navigator !== 'undefined'
          && typeof (navigator as Navigator & { locks?: { request?: unknown } }).locks?.request === 'function';
        if (hasLockApi) {
          await withOptionalCompactLock('exclusive-wait', performCleanup);
        } else {
          await performCleanup();
        }
      });
    this.cleanupPromise = run;
    try {
      await run;
    } finally {
      if (this.cleanupPromise === run) this.cleanupPromise = null;
    }
  }

  close(): void {
    this.db?.close();
    this.db = null;
    this.openPromise = null;
  }

  // ── Memory fallback helpers ──────────────────────────────────────────────

  private memPut(event: TimelineEvent): void {
    const key = event.sessionId;
    let events = this.memoryFallback.get(key);
    if (!events) {
      events = [];
      this.memoryFallback.set(key, events);
    }
    if (isLastValueTimelineEvent(event)) {
      const signalIndex = events.findIndex((candidate) => candidate.type === event.type);
      if (signalIndex >= 0) {
        events[signalIndex] = preferLastValueSignal(events[signalIndex]!, event);
        return;
      }
    }
    // Idempotent overwrite by eventId (matches IndexedDB put semantics)
    const idx = events.findIndex((e) => e.eventId === event.eventId);
    if (idx >= 0) {
      events[idx] = preferTimelineEvent(events[idx]!, event);
    } else {
      events.push(event);
    }
  }

  private memGet(
    sessionId: string,
    epoch: number,
    opts?: { limit?: number; afterSeq?: number },
  ): TimelineEvent[] {
    const events = this.memoryFallback.get(sessionId) ?? [];
    const afterSeq = opts?.afterSeq ?? -1;
    const limit = opts?.limit ?? Infinity;
    return events
      .filter((e) => e.epoch === epoch && e.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit);
  }

  private memGetByTime(
    sessionId: string,
    opts?: { limit?: number },
  ): TimelineEvent[] {
    const events = this.memoryFallback.get(sessionId) ?? [];
    const limit = opts?.limit ?? Infinity;
    return [...events].sort((a, b) => a.ts - b.ts).slice(-limit);
  }

  private memLastSeqEpoch(sessionId: string): { seq: number; epoch: number } | null {
    const events = this.memoryFallback.get(sessionId);
    if (!events || events.length === 0) return null;
    const last = events.reduce((a, b) => (a.seq > b.seq ? a : b));
    return { seq: last.seq, epoch: last.epoch };
  }
}

function isTimelineValueEqual(a: unknown, b: unknown, depth: number, seen: Set<object>): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (depth >= 32 || seen.has(a as object)) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  seen.add(a as object);
  try {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!isTimelineValueEqual(a[i], b[i], depth + 1, seen)) return false;
      }
      return true;
    }
    const ra = a as Record<string, unknown>;
    const rb = b as Record<string, unknown>;
    const ka = Object.keys(ra);
    const kb = Object.keys(rb);
    let ca = 0;
    for (let i = 0; i < ka.length; i += 1) {
      const k = ka[i]!;
      if (ra[k] === undefined) continue;
      ca += 1;
      if (!isTimelineValueEqual(ra[k], rb[k], depth + 1, seen)) return false;
    }
    let cb = 0;
    for (let i = 0; i < kb.length; i += 1) {
      if (rb[kb[i]!] !== undefined) cb += 1;
    }
    return ca === cb;
  } finally {
    seen.delete(a as object);
  }
}

function isTimelineEventRowEqual(existing: TimelineEvent, winner: TimelineEvent): boolean {
  if (winner === existing) return true;
  if (
    existing.eventId !== winner.eventId
    || existing.sessionId !== winner.sessionId
    || existing.type !== winner.type
    || existing.ts !== winner.ts
    || existing.seq !== winner.seq
    || existing.epoch !== winner.epoch
    || existing.source !== winner.source
    || existing.confidence !== winner.confidence
  ) {
    return false;
  }
  return isTimelineValueEqual(existing.payload, winner.payload, 0, new Set<object>());
}

function txPutEventsPreservingCompleteness(
  db: IDBDatabase,
  events: TimelineEvent[],
): Promise<void> {
  return runIdbTx((resolve, reject, touch) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const event of events) {
      const getReq = store.get([event.sessionId, event.eventId]);
      getReq.onsuccess = () => {
        touch();
        const existing = getReq.result as TimelineEvent | undefined;
        const winner = existing ? preferTimelineEvent(existing, event) : event;
        if (!existing || !isTimelineEventRowEqual(existing, winner)) {
          const putReq = store.put(winner);
          putReq.onsuccess = () => touch();
        }
      };
      getReq.onerror = () => reject(getReq.error);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    return tx;
  }, 'idb_put_events_timeout');
}

/**
 * Upsert last-value signals, newest wins.
 *
 * The key is `[sessionId, type]`, so a plain put would let a late or replayed
 * older event clobber a newer state.
 *
 * Ordering is the shared `preferTimelineEvent`, NOT a bare `ts` comparison.
 * Signals recorded in the same millisecond are distinguished only by
 * epoch/seq, and `ts`-only with a `>=` tiebreak accepted the incoming row on
 * every tie — so replaying a stale legacy row overwrote the live value. The
 * drain deletes the row it just replayed, which made that loss permanent.
 */
function txPutSignals(db: IDBDatabase, events: TimelineEvent[]): Promise<void> {
  return runIdbTx((resolve, reject, touch) => {
    const tx = db.transaction(SIGNAL_STORE_NAME, 'readwrite');
    const store = tx.objectStore(SIGNAL_STORE_NAME);
    for (const event of events) {
      const getReq = store.get([event.sessionId, event.type]);
      getReq.onsuccess = () => {
        touch();
        const existing = getReq.result as TimelineEvent | undefined;
        const winner = existing ? preferLastValueSignal(existing, event) : event;
        if (!existing || !isTimelineEventRowEqual(existing, winner)) {
          const putReq = store.put(winner);
          putReq.onsuccess = () => touch();
        }
      };
      getReq.onerror = () => reject(getReq.error);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    return tx;
  }, 'idb_put_signals_timeout');
}

/** Every stored signal for one session. Bounded by the number of signal types. */
function txReadSignals(db: IDBDatabase, sessionId: string): Promise<TimelineEvent[]> {
  return runIdbTx((resolve, reject) => {
    const tx = db.transaction(SIGNAL_STORE_NAME, 'readonly');
    const store = tx.objectStore(SIGNAL_STORE_NAME);
    // Primary-key range over `[sessionId, type]`; no index needed because the
    // key itself is already scoped by session.
    const req = store.getAll(IDBKeyRange.bound([sessionId, ''], [sessionId, '\uffff']));
    req.onsuccess = () => resolve((req.result as TimelineEvent[]) ?? []);
    req.onerror = () => reject(req.error);
    return tx;
  }, 'idb_read_signals_timeout');
}

/**
 * Interleave the two stores back into one ascending stream.
 *
 * Deduplicates by `eventId` because a legacy signal can still exist in `events`
 * while its successor already lives in `signals`; the drain removes the old copy
 * later, and until then the newer row must win rather than render twice.
 */
function mergeStoredByTimestamp(
  conversation: TimelineEvent[],
  signals: TimelineEvent[],
): TimelineEvent[] {
  const byId = new Map<string, TimelineEvent>();
  for (const event of conversation) byId.set(event.eventId, event);
  for (const event of signals) {
    const existing = byId.get(event.eventId);
    if (!existing || (event.ts ?? 0) >= (existing.ts ?? 0)) byId.set(event.eventId, event);
  }
  return [...byId.values()].sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
}

// ── IDB transaction helper ─────────────────────────────────────────────────

function deleteWithHeartbeat(
  store: IDBObjectStore,
  keys: Iterable<IDBValidKey>,
  touch: () => void,
): void {
  for (const key of keys) {
    const req = store.delete(key);
    req.onsuccess = () => touch();
  }
}

function txWrite(
  db: IDBDatabase,
  storeName: string,
  fn: (store: IDBObjectStore, touch: () => void) => void,
): Promise<void> {
  return runIdbTx((resolve, reject, touch) => {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    fn(store, touch);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
    return tx;
  }, 'idb_write_timeout');
}
