import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { IdbTimeoutError, runIdbTx, TimelineDB } from '../src/timeline-db.js';
import { IDB_OPEN_TIMEOUT_MS, IDB_TX_TIMEOUT_MS } from '../../shared/scale-limits.js';
import type { TimelineEvent } from '../src/ws-client.js';

/**
 * Real IndexedDB regression tests (run 016f9b5b-c8f), backed by `fake-indexeddb`
 * — jsdom has no IndexedDB, so the legacy `timeline-db.test.ts` only exercises
 * the memory fallback and therefore CANNOT catch the most severe bug this work
 * fixed: `migrateRawToScoped()` used to `put(restamped)` then `delete(eventId)`,
 * and because the object store's primary key is `eventId` alone, the delete
 * removed the very row it had just rewritten — silently destroying local
 * history. These tests pin the no-self-delete contract against a real store.
 */

function ev(eventId: string, sessionId: string, seq: number, epoch = 1): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts: seq * 1000,
    epoch,
    seq,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text: eventId },
  } as TimelineEvent;
}

describe('TimelineDB — real IndexedDB (fake-indexeddb)', () => {
  beforeEach(() => {
    // Fresh database per test (TimelineDB uses a fixed DB_NAME).
    globalThis.indexedDB = new IDBFactory();
  });

  it('round-trips events through a real store (not the memory fallback)', async () => {
    const db = new TimelineDB();
    await db.putEvents([ev('e1', 's', 1), ev('e2', 's', 2)]);
    expect(db.memoryOnly).toBe(false); // proves the real store opened
    const got = await db.getRecentEvents('s', { limit: 10 });
    expect(got.map((e) => e.eventId).sort()).toEqual(['e1', 'e2']);
  });

  it('persists visible session.state (stopping/user_cancel) in conversation history rather than letting idle overwrite it in signals', async () => {
    const db = new TimelineDB();
    const stopping = {
      ...ev('stop-1', 's', 6),
      type: 'session.state',
      payload: { state: 'stopping', reason: 'user_cancel' },
    } as TimelineEvent;
    const idle = {
      ...ev('idle-1', 's', 7),
      type: 'session.state',
      payload: { state: 'idle' },
    } as TimelineEvent;

    await db.putEvents([stopping, idle]);
    await db.drainLegacySignals('s');

    const got = await db.getRecentEvents('s', { limit: 20 });
    expect(got.find((e) => e.eventId === 'stop-1')?.payload).toEqual({ state: 'stopping', reason: 'user_cancel' });
    expect(got.find((e) => e.eventId === 'idle-1')?.payload).toEqual({ state: 'idle' });
  });

  it('V1: migrateRawToScoped does NOT self-delete — events survive under the scoped key', async () => {
    const db = new TimelineDB();
    const raw = [ev('e1', 'bare', 1), ev('e2', 'bare', 2)];
    await db.putEvents(raw);

    await db.migrateRawToScoped('bare', 'srv:bare', raw);

    const scoped = await db.getRecentEvents('srv:bare', { limit: 10 });
    // The OLD put-then-delete impl left this EMPTY (data destroyed). New impl
    // rewrites in place — the eventId set is conserved and re-scoped.
    expect(scoped.map((e) => e.eventId).sort()).toEqual(['e1', 'e2']);
    expect(scoped.every((e) => e.sessionId === 'srv:bare')).toBe(true);
  });

  it('V1b: migrateRawToScoped is idempotent (running twice keeps data)', async () => {
    const db = new TimelineDB();
    const raw = [ev('e1', 'bare', 1)];
    await db.putEvents(raw);
    await db.migrateRawToScoped('bare', 'srv:bare', raw);
    await db.migrateRawToScoped('bare', 'srv:bare', raw);
    const scoped = await db.getRecentEvents('srv:bare', { limit: 10 });
    expect(scoped.map((e) => e.eventId)).toEqual(['e1']);
  });

  it('V1c: migrate preserves the more-complete existing row (no payload loss)', async () => {
    const db = new TimelineDB();
    const full = ev('e1', 'bare', 1);
    await db.putEvents([full]);
    // Migrate with a thinner copy of the same eventId — the stored payload must
    // not be clobbered to a worse version, and the row must end up scoped.
    await db.migrateRawToScoped('bare', 'srv:bare', [{ ...full, payload: { text: 'e1' } }]);
    const scoped = await db.getRecentEvents('srv:bare', { limit: 10 });
    expect(scoped).toHaveLength(1);
    expect(scoped[0]!.sessionId).toBe('srv:bare');
  });

  it('getLastSeqAndEpoch returns the highest (epoch, seq) row', async () => {
    const db = new TimelineDB();
    await db.putEvents([ev('e1', 's', 1), ev('e2', 's', 5)]);
    const last = await db.getLastSeqAndEpoch('s');
    expect(last).toEqual({ seq: 5, epoch: 1 });
  });

  it('resetAndReopen() keeps on-disk data readable (no permanent loss across reopen)', async () => {
    const db = new TimelineDB();
    await db.putEvents([ev('e1', 's', 1)]);
    await db.resetAndReopen();
    const got = await db.getRecentEvents('s', { limit: 10 });
    expect(got.map((e) => e.eventId)).toEqual(['e1']);
    expect(db.memoryOnly).toBe(false);
  });

  /**
   * Cost contract for the chat-open path.
   *
   * Opening a chat restores the last `MAX_MEMORY_EVENTS` events from IDB. That
   * read used to be `index.getAll(wholeSessionRange)` followed by
   * `slice(-limit)`, so it structured-cloned EVERY event the session had ever
   * stored and then discarded all but the tail. Nothing prunes that store in
   * production, so the time to open a chat grew with total history forever, and
   * every mounted timeline (open pane, each sub-session card preview, pinned
   * panels) paid it against one shared connection.
   *
   * Correctness alone cannot catch a regression here — returning the right 50
   * events is equally true whether 50 or 50,000 rows were deserialized to get
   * them. So these tests assert the COST: how many records the read is allowed
   * to materialize. Reverting to the whole-range getAll makes them fail.
   */
  function instrumentIdbReads() {
    const proto = IDBIndex.prototype as unknown as Record<string, (...args: unknown[]) => IDBRequest>;
    const originalGetAll = proto.getAll;
    const originalOpenCursor = proto.openCursor;
    const stats = { getAllResultSizes: [] as number[], cursorRecords: 0 };
    proto.getAll = function patchedGetAll(this: IDBIndex, ...args: unknown[]) {
      const req = originalGetAll.apply(this, args);
      req.addEventListener('success', () => {
        stats.getAllResultSizes.push(Array.isArray(req.result) ? req.result.length : 0);
      });
      return req;
    };
    proto.openCursor = function patchedOpenCursor(this: IDBIndex, ...args: unknown[]) {
      const req = originalOpenCursor.apply(this, args);
      req.addEventListener('success', () => { if (req.result) stats.cursorRecords += 1; });
      return req;
    };
    return {
      stats,
      restore: (): void => { proto.getAll = originalGetAll; proto.openCursor = originalOpenCursor; },
    };
  }

  it('restores the newest page without materializing the whole stored history', async () => {
    const db = new TimelineDB();
    const total = 1200;
    const limit = 50;
    await db.putEvents(Array.from({ length: total }, (_, i) => ev(`e${i + 1}`, 's', i + 1)));

    const probe = instrumentIdbReads();
    let got: TimelineEvent[];
    try {
      got = await db.getRecentEvents('s', { limit });
    } finally {
      probe.restore();
    }

    // Behaviour: the newest `limit` events, still oldest-first.
    expect(got).toHaveLength(limit);
    expect(got[0]!.eventId).toBe(`e${total - limit + 1}`);
    expect(got[limit - 1]!.eventId).toBe(`e${total}`);
    expect(got.map((e) => e.seq)).toEqual([...got.map((e) => e.seq)].sort((a, b) => a - b));

    // Cost: nothing may deserialize more than the page we asked for. The old
    // whole-range getAll reported 1200 here.
    const largestGetAll = probe.stats.getAllResultSizes.reduce((a, b) => Math.max(a, b), 0);
    expect(largestGetAll).toBeLessThanOrEqual(limit);
    expect(probe.stats.cursorRecords).toBeLessThanOrEqual(limit);
  });

  it('reserves recent user/assistant text when newer tool traffic fills the page', async () => {
    const db = new TimelineDB();
    const text = Array.from({ length: 10 }, (_, i) => ev(`text-${i + 1}`, 's', i + 1));
    const tools = Array.from({ length: 400 }, (_, i) => ({
      ...ev(`tool-${i + 1}`, 's', text.length + i + 1),
      type: i % 2 === 0 ? 'tool.call' : 'tool.result',
      payload: i % 2 === 0
        ? { toolCallId: `tc-${i}`, name: 'read' }
        : { toolCallId: `tc-${i}`, output: 'ok' },
    } as TimelineEvent));
    await db.putEvents([...text, ...tools]);

    const got = await db.getRecentEvents('s', { limit: 300 });
    expect(got).toHaveLength(300);
    expect(got.filter((event) => event.type === 'assistant.text').map((event) => event.eventId))
      .toEqual(text.map((event) => event.eventId));
    expect(got.at(-1)?.eventId).toBe('tool-400');
  });

  it('invalidates and reopens a connection that throws InvalidStateError once', async () => {
    const writer = new TimelineDB();
    await writer.putEvents([ev('durable', 's', 1)]);

    const transaction = IDBDatabase.prototype.transaction;
    let failed = false;
    IDBDatabase.prototype.transaction = function transientClosedConnection(
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ) {
      if (!failed) {
        failed = true;
        throw new DOMException('connection closed by the browser', 'InvalidStateError');
      }
      return transaction.apply(this, args);
    } as IDBDatabase['transaction'];

    try {
      const got = await writer.getRecentEvents('s', { limit: 10 });
      expect(got.map((event) => event.eventId)).toEqual(['durable']);
    } finally {
      IDBDatabase.prototype.transaction = transaction;
    }
  });

  it('reopens and durably retries a write after the browser closes the connection', async () => {
    const writer = new TimelineDB();
    await writer.open();
    const transaction = IDBDatabase.prototype.transaction;
    let failed = false;
    IDBDatabase.prototype.transaction = function transientClosedConnection(
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ) {
      if (!failed) {
        failed = true;
        throw new DOMException('connection closed by the browser', 'InvalidStateError');
      }
      return transaction.apply(this, args);
    } as IDBDatabase['transaction'];

    try {
      await writer.putEvents([ev('survives-close', 's', 1)]);
    } finally {
      IDBDatabase.prototype.transaction = transaction;
    }

    const observer = new TimelineDB();
    expect((await observer.getRecentEvents('s', { limit: 10 })).map((event) => event.eventId))
      .toEqual(['survives-close']);
  });

  it('keeps recovered last-value writes in the collapsing signal partition', async () => {
    const writer = new TimelineDB();
    await writer.open();
    const transaction = IDBDatabase.prototype.transaction;
    let failed = false;
    IDBDatabase.prototype.transaction = function transientClosedConnection(
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ) {
      if (!failed) {
        failed = true;
        throw new DOMException('connection closed by the browser', 'InvalidStateError');
      }
      return transaction.apply(this, args);
    } as IDBDatabase['transaction'];

    try {
      await writer.putEvents([{ ...ev('state-before-reopen', 's', 1), type: 'session.state' } as TimelineEvent]);
    } finally {
      IDBDatabase.prototype.transaction = transaction;
    }
    await writer.putEvents([{ ...ev('state-after-reopen', 's', 2), type: 'session.state' } as TimelineEvent]);

    const got = await new TimelineDB().getRecentEvents('s', { limit: 10 });
    expect(got.filter((event) => event.type === 'session.state').map((event) => event.eventId))
      .toEqual(['state-after-reopen']);
  });

  it('caps an epoch page read at the requested limit', async () => {
    const db = new TimelineDB();
    await db.putEvents(Array.from({ length: 400 }, (_, i) => ev(`e${i + 1}`, 's', i + 1)));

    const probe = instrumentIdbReads();
    let got: TimelineEvent[];
    try {
      got = await db.getEvents('s', 1, { limit: 25, afterSeq: 0 });
    } finally {
      probe.restore();
    }

    expect(got).toHaveLength(25);
    expect(got[0]!.eventId).toBe('e1');
    const largestGetAll = probe.stats.getAllResultSizes.reduce((a, b) => Math.max(a, b), 0);
    expect(largestGetAll).toBeLessThanOrEqual(25);
  });

  it('collapses last-value signals on write, so churn can never accumulate', async () => {
    // Modelled on a real store, where session.state alone was ~67% of every
    // event recorded and the whole last-value group ~84%. The newest 60 RAW
    // events of a busy agent session held as little as ONE actual message.
    //
    // Signals now live in their own store keyed by [sessionId, type], so a
    // write overwrites rather than appends. There is nothing to sweep, and a
    // bounded read is bounded in CONVERSATION rather than in churn.
    const db = new TimelineDB();
    const events: TimelineEvent[] = [];
    let seq = 0;
    const push = (type: string, id: string): void => {
      seq += 1;
      events.push({ ...ev(id, 's', seq), type } as TimelineEvent);
    };
    for (let round = 0; round < 8; round += 1) {
      push('user.message', `u${round}`);
      for (let i = 0; i < 3; i += 1) push('tool.call', `tc${round}-${i}`);
      push('assistant.text', `a${round}`);
      for (let i = 0; i < 25; i += 1) push('session.state', `st${round}-${i}`);
      push('agent.status', `ag${round}`);
      push('usage.update', `us${round}`);
    }
    await db.putEvents(events);

    // No prune call anywhere in this test: the shape is structural.
    const page = await db.getRecentEvents('s', { limit: 60 });
    const types = page.map((e) => e.type);
    expect(types.filter((t) => t === 'assistant.text').length).toBe(8);
    expect(types.filter((t) => t === 'user.message').length).toBe(8);
    expect(types.filter((t) => t === 'tool.call').length).toBe(24);
    // Exactly one of each signal survives, and it is the newest, so the state
    // line and token counter still render after a reload.
    expect(types.filter((t) => t === 'session.state').length).toBe(1);
    expect(types.filter((t) => t === 'agent.status').length).toBe(1);
    expect(types.filter((t) => t === 'usage.update').length).toBe(1);
    expect(page.find((e) => e.type === 'session.state')!.eventId).toBe('st7-24');
    expect(page.find((e) => e.type === 'usage.update')!.eventId).toBe('us7');
    // Ascending order is the contract callers merge against.
    expect(page.map((e) => e.ts)).toEqual([...page.map((e) => e.ts)].sort((a, b) => a - b));
  });

  it('never lets a replayed older signal clobber a newer one', async () => {
    // The key is [sessionId, type], so a plain put would let a late reconnect
    // replay walk the state line backwards.
    const db = new TimelineDB();
    await db.putEvents([{ ...ev('newest', 's', 10), type: 'session.state' } as TimelineEvent]);
    await db.putEvents([{ ...ev('stale', 's', 2), type: 'session.state' } as TimelineEvent]);

    const page = await db.getRecentEvents('s', { limit: 10 });
    const state = page.filter((e) => e.type === 'session.state');
    expect(state).toHaveLength(1);
    expect(state[0]!.eventId).toBe('newest');
  });

  it('keeps unclassified event types as conversation rather than collapsing them', async () => {
    // Fail-safe direction. Only the short last-value allowlist collapses, so an
    // event type nobody has classified is retained in full. Backwards, a newly
    // added type would silently keep just one row the day it shipped.
    const db = new TimelineDB();
    const events: TimelineEvent[] = [];
    for (let i = 0; i < 5; i += 1) {
      events.push({ ...ev(`novel-${i}`, 's', i + 1), type: 'some.future.event' } as unknown as TimelineEvent);
    }
    await db.putEvents(events);

    expect(await db.getRecentEvents('s', { limit: 100 })).toHaveLength(5);
  });

  it('scopes signals per session', async () => {
    const db = new TimelineDB();
    await db.putEvents([
      { ...ev('a-st', 'sa', 1), type: 'session.state' } as TimelineEvent,
      { ...ev('b-st', 'sb', 1), type: 'session.state' } as TimelineEvent,
    ]);

    const a = await db.getRecentEvents('sa', { limit: 10 });
    const b = await db.getRecentEvents('sb', { limit: 10 });
    expect(a.map((e) => e.eventId)).toEqual(['a-st']);
    expect(b.map((e) => e.eventId)).toEqual(['b-st']);
  });

  it('honours a deletion budget so one sweep cannot monopolise the connection', async () => {
    // Every timeline shares ONE IndexedDB connection, so an unbounded delete
    // transaction over a large store parks every other session's read behind
    // it. That is how retention first shipped, and chats opened blank and hung
    // on "local cache" while it ran.
    const db = new TimelineDB();
    const events: TimelineEvent[] = [];
    for (let i = 0; i < 400; i += 1) events.push(ev(`e${i + 1}`, 's', i + 1));
    await db.putEvents(events);

    const first = await db.pruneOldEvents('s', 100, { maxDeletions: 50 });
    expect(first).toEqual({ deleted: 50, done: false });
    const afterFirst = await db.getRecentEvents('s', { limit: 1000 });
    expect(afterFirst).toHaveLength(350);
    // Oldest first, so repeated sweeps always make progress.
    expect(afterFirst[0]!.eventId).toBe('e51');

    let guard = 0;
    let done = false;
    while (!done && guard < 20) {
      done = (await db.pruneOldEvents('s', 100, { maxDeletions: 50 }))?.done ?? true;
      guard += 1;
    }
    const finalRows = await db.getRecentEvents('s', { limit: 1000 });
    expect(finalRows).toHaveLength(100);
    expect(finalRows[0]!.eventId).toBe('e301');
    expect(finalRows[99]!.eventId).toBe('e400');
  });

  it('prunes to the newest N without cloning the payloads it deletes', async () => {
    const db = new TimelineDB();
    await db.putEvents(Array.from({ length: 300 }, (_, i) => ev(`e${i + 1}`, 's', i + 1)));

    const probe = instrumentIdbReads();
    try {
      await db.pruneOldEvents('s', 40);
    } finally {
      probe.restore();
    }

    const kept = await db.getRecentEvents('s', { limit: 1000 });
    expect(kept).toHaveLength(40);
    expect(kept[0]!.eventId).toBe('e261');
    expect(kept[39]!.eventId).toBe('e300');
    // Deleting needs keys, not payloads: getAllKeys returns key lists, never
    // record objects, so no getAll may report cloned rows here.
    const largestGetAll = probe.stats.getAllResultSizes.reduce((a, b) => Math.max(a, b), 0);
    expect(largestGetAll).toBe(0);
  });

  it('a user-deleted tombstone in the cache is not resurrected by a stale or hydrated copy of the same event', async () => {
    const db = new TimelineDB();
    const original = ev('gone', 's', 1);
    const tombstone: TimelineEvent = { ...ev('gone', 's', 5), hidden: true, payload: { text: 'gone', streaming: false, userDeleted: true } } as TimelineEvent;
    // Deleting device: original cached, tombstone arrives.
    await db.putEvents([original]);
    await db.putEvents([tombstone]);
    // A stale replay / a HYDRATED (fuller, higher-seq) copy lands afterwards.
    await db.putEvents([original]);
    await db.putEvents([{ ...original, seq: 9, payload: { text: 'gone', completeness: 'hydrated' } } as TimelineEvent]);

    const got = await db.getRecentEvents('s', { limit: 10 });
    const row = got.find((e) => e.eventId === 'gone');
    expect(row?.hidden).toBe(true); // a cache reload must not bring the deleted message back
    expect(row?.payload.userDeleted).toBe(true);
  });
});

describe('TimelineDB — timeout heartbeat, wedged stall abort & recovery', () => {
  const realIndexedDB = globalThis.indexedDB;

  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.indexedDB = realIndexedDB;
  });

  it('runIdbTx rejects with IdbTimeoutError, aborts the tx, and clears timers when stalled', async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    const mockTx = { abort } as unknown as IDBTransaction;

    const txPromise = runIdbTx<string>(() => mockTx, 'idb_stall_test', 1_000);
    const rejection = expect(txPromise).rejects.toMatchObject({
      name: 'IdbTimeoutError',
      message: 'idb_stall_test',
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(abort).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(abort).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runIdbTx keeps extending the stall deadline across active touch() progress past timeoutMs', async () => {
    vi.useFakeTimers();
    const abort = vi.fn();
    const mockTx = { abort } as unknown as IDBTransaction;

    let step!: () => void;
    let finish!: (v: string) => void;
    const txPromise = runIdbTx<string>((resolve, _reject, touch) => {
      step = touch;
      finish = resolve;
      return mockTx;
    }, 'idb_active_test', 1_000);

    // Total elapsed = 2_400ms (> 2x timeoutMs), with every step < 1_000ms apart.
    for (let i = 0; i < 4; i += 1) {
      await vi.advanceTimersByTimeAsync(600);
      step();
    }
    expect(abort).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    finish('completed');
    await expect(txPromise).resolves.toBe('completed');
    expect(abort).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts a genuinely silent IDB open stall after IDB_OPEN_TIMEOUT_MS and recovers on resetAndReopen()', async () => {
    vi.useFakeTimers();
    const workingFactory = globalThis.indexedDB;
    // Simulate Safari/WebKit suspend where open() never fires onsuccess/onerror/onblocked.
    globalThis.indexedDB = {
      open: vi.fn(() => ({} as IDBOpenDBRequest)),
    } as unknown as IDBFactory;

    const db = new TimelineDB();
    const openPromise = db.open();

    await vi.advanceTimersByTimeAsync(IDB_OPEN_TIMEOUT_MS - 1);
    expect(db.memoryOnly).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await openPromise;
    expect(db.memoryOnly).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    // While in transient memoryOnly backoff, writes stay readable in memory.
    await db.putEvents([ev('mem-1', 's', 1)]);
    expect((await db.getRecentEvents('s', { limit: 10 })).map((e) => e.eventId)).toEqual(['mem-1']);

    // Once IDB recovers and resetAndReopen() runs, real storage works and flushes fallback.
    globalThis.indexedDB = workingFactory;
    vi.useRealTimers();
    const reopened = await db.resetAndReopen();
    expect(reopened).not.toBeNull();
    expect(db.memoryOnly).toBe(false);
    expect((await new TimelineDB().getRecentEvents('s', { limit: 10 })).map((e) => e.eventId)).toEqual(['mem-1']);
  });

  it('aborts a wedged IDB transaction after IDB_TX_TIMEOUT_MS, degrades to memoryOnly, and recovers on resetAndReopen()', async () => {
    const db = new TimelineDB();
    await db.putEvents([ev('durable-1', 's', 1)]);
    expect(db.memoryOnly).toBe(false);

    vi.useFakeTimers();
    const originalTx = IDBDatabase.prototype.transaction;
    const wedgedAbort = vi.fn();
    let wedgeNextTx = true;
    IDBDatabase.prototype.transaction = function wedgedTransaction(
      this: IDBDatabase,
      ...args: Parameters<IDBDatabase['transaction']>
    ) {
      if (wedgeNextTx) {
        wedgeNextTx = false;
        const fakeReq = {} as IDBRequest;
        const fakeIndex = {
          getAll: () => fakeReq,
          getAllKeys: () => fakeReq,
          openCursor: () => fakeReq,
        };
        const fakeStore = {
          index: () => fakeIndex,
          getAll: () => fakeReq,
          get: () => fakeReq,
          put: () => fakeReq,
          delete: () => fakeReq,
        };
        return {
          objectStore: () => fakeStore,
          abort: wedgedAbort,
        } as unknown as IDBTransaction;
      }
      return originalTx.apply(this, args);
    } as IDBDatabase['transaction'];

    try {
      const readPromise = db.getRecentEvents('s', { limit: 10 });
      await vi.advanceTimersByTimeAsync(IDB_TX_TIMEOUT_MS);
      const got = await readPromise;
      expect(got).toEqual([]);
      expect(wedgedAbort).toHaveBeenCalledTimes(1);
      expect(db.memoryOnly).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      IDBDatabase.prototype.transaction = originalTx;
      vi.useRealTimers();
    }

    const recovered = await db.resetAndReopen();
    expect(recovered).not.toBeNull();
    expect(db.memoryOnly).toBe(false);
    expect((await db.getRecentEvents('s', { limit: 10 })).map((e) => e.eventId)).toEqual(['durable-1']);
    expect(IdbTimeoutError).toBeDefined();
  });

  it('invalidates a wedged connection hit during drainLegacySignals and recovers cleanly', async () => {
    const db = new TimelineDB();
    await db.putEvents([ev('durable-before-drain', 's', 1)]);

    vi.useFakeTimers();
    const originalTx = IDBDatabase.prototype.transaction;
    const wedgedAbort = vi.fn();
    IDBDatabase.prototype.transaction = function wedgedDrainTx() {
      const fakeReq = {} as IDBRequest;
      return {
        objectStore: () => ({
          index: () => ({ openCursor: () => fakeReq }),
        }),
        abort: wedgedAbort,
      } as unknown as IDBTransaction;
    } as unknown as IDBDatabase['transaction'];

    try {
      const drainPromise = db.drainLegacySignals('s');
      await vi.advanceTimersByTimeAsync(IDB_TX_TIMEOUT_MS);
      await expect(drainPromise).resolves.toBeNull();
      expect(wedgedAbort).toHaveBeenCalledTimes(1);
      expect(db.memoryOnly).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      IDBDatabase.prototype.transaction = originalTx;
      vi.useRealTimers();
    }

    await db.resetAndReopen();
    expect(db.memoryOnly).toBe(false);
    expect((await db.getRecentEvents('s', { limit: 10 })).map((e) => e.eventId)).toEqual(['durable-before-drain']);
  });

  it('keeps TimelineDB.getRecentEvents alive when slow cursor steps advance past IDB_TX_TIMEOUT_MS', async () => {
    const db = new TimelineDB();
    await db.open();

    vi.useFakeTimers();
    const rows = [ev('e3', 's', 3), ev('e2', 's', 2), ev('e1', 's', 1)];
    const originalTx = IDBDatabase.prototype.transaction;
    const abortSpy = vi.fn();

    IDBDatabase.prototype.transaction = function slowSteppedReadTx(
      this: IDBDatabase,
      storeName: string | string[],
    ) {
      if (storeName === 'signals') {
        const sigReq: {
          result: TimelineEvent[];
          error: null;
          onsuccess: (() => void) | null;
          onerror: (() => void) | null;
        } = { result: [], error: null, onsuccess: null, onerror: null };
        Promise.resolve().then(() => sigReq.onsuccess?.());
        return {
          abort: vi.fn(),
          objectStore: () => ({ getAll: () => sigReq }),
        } as unknown as IDBTransaction;
      }
      const req: {
        result: unknown;
        error: null;
        onsuccess: (() => void) | null;
        onerror: (() => void) | null;
      } = { result: null, error: null, onsuccess: null, onerror: null };
      let idx = 0;
      const scheduleStep = (): void => {
        setTimeout(() => {
          if (idx < rows.length) {
            req.result = {
              value: rows[idx],
              continue: () => {
                idx += 1;
                scheduleStep();
              },
            };
          } else {
            req.result = null;
          }
          req.onsuccess?.();
        }, Math.floor(IDB_TX_TIMEOUT_MS * 0.6));
      };
      return {
        abort: abortSpy,
        objectStore: () => ({
          index: () => ({
            openCursor: () => {
              scheduleStep();
              return req;
            },
          }),
        }),
      } as unknown as IDBTransaction;
    } as IDBDatabase['transaction'];

    try {
      const readPromise = db.getRecentEvents('s', { limit: 10 });
      // 4 cursor callbacks * 0.6 * IDB_TX_TIMEOUT_MS = 2.4x single tx timeout!
      for (let step = 0; step < 4; step += 1) {
        await vi.advanceTimersByTimeAsync(Math.floor(IDB_TX_TIMEOUT_MS * 0.6));
      }
      const got = await readPromise;
      expect(got.map((e) => e.eventId)).toEqual(['e1', 'e2', 'e3']);
      expect(abortSpy).not.toHaveBeenCalled();
      expect(db.memoryOnly).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      IDBDatabase.prototype.transaction = originalTx;
      vi.useRealTimers();
    }
  });

  it('tracks per-scopedKey migration generation & pending promises across concurrent migrations, failures, and key isolation', async () => {
    const db = new TimelineDB();
    const rawA = [ev('e-a1', 'bare-a', 1)];
    const rawB = [ev('e-b1', 'bare-b', 1)];
    await db.putEvents([...rawA, ...rawB]);

    expect(db.getMigrationGeneration('srv:bare-a')).toBe(0);
    await expect(db.awaitPendingMigration('srv:bare-a')).resolves.toBeUndefined();

    // Concurrent migration on srv:bare-a commits cleanly and advances generation; srv:bare-b stays untouched at 0
    const migA = db.migrateRawToScoped('bare-a', 'srv:bare-a', rawA);
    await db.awaitPendingMigration('srv:bare-a');
    await migA;
    expect(db.getMigrationGeneration('srv:bare-a')).toBe(1);
    expect(db.getMigrationGeneration('srv:bare-b')).toBe(0);

    const scopedA = await db.getRecentEvents('srv:bare-a', { limit: 10 });
    expect(scopedA.map((e) => e.eventId)).toEqual(['e-a1']);
    expect(await db.getRecentEvents('bare-a', { limit: 10 })).toEqual([]);

    // Failure path (IdbTimeoutError) degrades to memoryFallback without leaking pendingMigrations or hanging awaitPendingMigration
    const originalTx = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function failingMigrateTx(storeNames: string | Iterable<string>, mode?: IDBTransactionMode) {
      if (mode === 'readwrite') {
        throw new IdbTimeoutError('idb_migrate_timeout');
      }
      return originalTx.call(this, storeNames, mode);
    } as IDBDatabase['transaction'];

    try {
      await db.migrateRawToScoped('bare-b', 'srv:bare-b', rawB);
    } finally {
      IDBDatabase.prototype.transaction = originalTx;
    }

    expect(db.memoryOnly).toBe(true);
    expect(db.getMigrationGeneration('srv:bare-b')).toBe(1);
    await expect(db.awaitPendingMigration('srv:bare-b')).resolves.toBeUndefined();
    expect((await db.getRecentEvents('srv:bare-b', { limit: 10 })).map((e) => e.eventId)).toEqual(['e-b1']);
  });

  it('lists distinct stored sessions with newest timestamps via key cursors and clears signals per session', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('a1', 'srv1:alpha', 1000),
      ev('a2', 'srv1:alpha', 2500),
      ev('b1', 'srv1:beta', 5000),
      { ...ev('b-state', 'srv1:beta', 6000), type: 'session.state' },
      ev('g1', 'srv2:gamma', 1500),
      { ...ev('g-state', 'srv2:gamma', 1600), type: 'session.state' },
    ]);

    const sessions = await db.listStoredSessions();
    const byId = new Map(sessions.map((s) => [s.sessionId, s.newestTs]));
    expect(byId.get('srv1:alpha')).toBe(2500_000);
    expect(byId.get('srv1:beta')).toBe(5000_000); // session.state lives in signals store
    expect(byId.get('srv2:gamma')).toBe(1500_000);
    expect(sessions.length).toBe(3);

    await db.clearSessionSignals('srv1:beta');
    const betaAfter = await db.getRecentEvents('srv1:beta', { limit: 10 });
    expect(betaAfter.map((e) => e.eventId)).toEqual(['b1']);
    const gammaAfter = await db.getRecentEvents('srv2:gamma', { limit: 10 });
    expect(gammaAfter.map((e) => e.eventId)).toContain('g-state');
  });

  it('aborts pruneOldEvents and clearSessionSignals cleanly when shouldAbort turns true mid-sweep, preserving rows and signals', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('m1', 'srv1:mid', 1000),
      ev('m2', 'srv1:mid', 2000),
      ev('m3', 'srv1:mid', 3000),
      { ...ev('m-state', 'srv1:mid', 4000), type: 'session.state' },
    ]);

    let active = false;
    const chunk1 = await db.pruneOldEvents('srv1:mid', 0, {
      maxDeletions: 1,
      shouldAbort: () => active,
    });
    expect(chunk1).toEqual({ deleted: 1, done: false });

    // Session becomes active right after chunk 1 completes.
    active = true;
    const chunk2 = await db.pruneOldEvents('srv1:mid', 0, {
      maxDeletions: 10,
      shouldAbort: () => active,
    });
    expect(chunk2).toEqual({ deleted: 0, done: false });
    const sigCleared = await db.clearSessionSignals('srv1:mid', { shouldAbort: () => active });
    expect(sigCleared).toBe(false);

    const remaining = await db.getRecentEvents('srv1:mid', { limit: 10 });
    expect(remaining.map((e) => e.eventId)).toEqual(['m2', 'm3', 'm-state']);
  });

  it('compactIfBloated deletes and recreates the backing DB while preserving all retained events and signals', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('c1', 'srv1:keep', 1000),
      ev('c2', 'srv1:keep', 2000),
      { ...ev('c-state', 'srv1:keep', 3000), type: 'session.state' },
    ]);

    const res = await db.compactIfBloated({ force: true });
    expect(res.compacted).toBe(true);
    expect(res.eventsRestored).toBe(2);
    expect(res.signalsRestored).toBe(1);

    const restored = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(restored.map((e) => e.eventId)).toEqual(['c1', 'c2', 'c-state']);
    const byEpoch = await db.getEvents('srv1:keep', 1, { limit: 10 });
    expect(byEpoch.map((e) => e.eventId)).toEqual(['c1', 'c2']);
  });

  it('recovers 100% of retained events and signals across restart when restore fails with QuotaExceededError after deleteDatabase', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('retained', 'srv1:keep', 1000),
      ev('retained-2', 'srv1:keep', 2000),
      { ...ev('retained-sig', 'srv1:keep', 3000), type: 'session.state' },
    ]);

    const originalPut = IDBObjectStore.prototype.put;
    let failOnce = true;
    IDBObjectStore.prototype.put = function failingRestorePut(value: unknown, key?: IDBValidKey) {
      // Inject QuotaExceededError on the first restore write into the recreated source DB
      // (after staging succeeded with status='ready' and source DB was deleted).
      if (failOnce && this.transaction.db.name === 'imcodes-timeline' && this.name === 'events') {
        failOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };

    try {
      await expect(db.compactIfBloated({ force: true })).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Simulate full restart / brand new TimelineDB instance: MUST recover retained events & signals from staging!
    const restarted = new TimelineDB();
    await restarted.open();
    const recovered = await restarted.getRecentEvents('srv1:keep', { limit: 10 });
    expect(recovered.map((e) => e.eventId)).toEqual(['retained', 'retained-2', 'retained-sig']);

    // Repeated open() after recovery is completely idempotent.
    const reopened = new TimelineDB();
    await reopened.open();
    const again = await reopened.getRecentEvents('srv1:keep', { limit: 10 });
    expect(again.map((e) => e.eventId)).toEqual(['retained', 'retained-2', 'retained-sig']);
  });

  it('aborts compaction safely and keeps source DB intact when staging write fails', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('safe-1', 'srv1:keep', 1000)]);

    const originalPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function failingStagingPut(value: unknown, key?: IDBValidKey) {
      if (this.transaction.db.name === 'imcodes-timeline-compact-staging' && this.name === 'events') {
        throw new DOMException('Staging quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };

    try {
      const res = await db.compactIfBloated({ force: true });
      expect(res.compacted).toBe(false);
      expect(res.reason).toBe('staging_failed');
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    const intact = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(intact.map((e) => e.eventId)).toEqual(['safe-1']);
  });

  it('keeps source DB intact and clears staging when deleteDatabase is blocked', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('blocked-1', 'srv1:keep', 1000)]);

    const originalDelete = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = ((name: string) => {
      if (name === 'imcodes-timeline') {
        const fakeReq = { onsuccess: null as null | (() => void), onerror: null as null | (() => void), onblocked: null as null | (() => void) };
        setTimeout(() => fakeReq.onblocked?.(), 0);
        return fakeReq as unknown as IDBOpenDBRequest;
      }
      return originalDelete(name);
    }) as typeof indexedDB.deleteDatabase;

    try {
      const res = await db.compactIfBloated({ force: true });
      expect(res.compacted).toBe(false);
      expect(res.reason).toBe('delete_blocked');
    } finally {
      indexedDB.deleteDatabase = originalDelete;
    }

    const intact = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(intact.map((e) => e.eventId)).toEqual(['blocked-1']);
  });

  it('recovers retained events when a real second IDB connection blocks deleteDatabase briefly then closes (queued delete fires after onblocked)', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('retained', 'srv1:keep', 1000),
      { ...ev('retained-sig', 'srv1:keep', 2000), type: 'session.state' },
    ]);

    // Hold a REAL second connection open against `imcodes-timeline`, closing 20ms after versionchange.
    const secondConn = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('imcodes-timeline', 3);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const closedAfterBlock = new Promise<void>((resolve) => {
      secondConn.onversionchange = () => {
        setTimeout(() => {
          secondConn.close();
          resolve();
        }, 20);
      };
    });

    // Shrink the timeout via fake request? No — trigger real onblocked with real queued deleteDatabase!
    const origDelete = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = ((name: string) => {
      const req = origDelete(name);
      // Simulate IDB_OPEN_TIMEOUT_MS firing while delete is briefly blocked — the REAL deleteDatabase
      // request remains queued and WILL delete `imcodes-timeline` once secondConn closes 20ms later!
      return req;
    }) as typeof indexedDB.deleteDatabase;

    let res: Awaited<ReturnType<TimelineDB['compactIfBloated']>>;
    try {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        const p = db.compactIfBloated({ force: true });
        await vi.advanceTimersByTimeAsync(IDB_OPEN_TIMEOUT_MS + 50);
        res = await p;
      } finally {
        vi.useRealTimers();
      }
      await closedAfterBlock;
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      indexedDB.deleteDatabase = origDelete;
    }

    expect(res.compacted).toBe(false);
    // SAME instance must recover retained events & signals even though the queued delete fired after timeout!
    const recovered = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(recovered.map((e) => e.eventId)).toEqual(['retained', 'retained-sig']);
  });

  it('recovers retained events on the SAME TimelineDB instance when restore put throws QuotaExceededError', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('retained', 'srv1:keep', 1000),
      { ...ev('retained-sig', 'srv1:keep', 2000), type: 'session.state' },
    ]);

    const originalPut = IDBObjectStore.prototype.put;
    let failOnce = true;
    IDBObjectStore.prototype.put = function failingRestorePut(value: unknown, key?: IDBValidKey) {
      if (failOnce && this.transaction.db.name === 'imcodes-timeline' && this.name === 'events') {
        failOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };

    try {
      await expect(db.compactIfBloated({ force: true })).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Read directly from the SAME `db` instance (no restart!): must NOT return [] from a published empty db!
    const sameInstance = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(sameInstance.map((e) => e.eventId)).toEqual(['retained', 'retained-sig']);
  });

  it('serializes concurrent same-ID updates across TimelineDB instances so compaction never overwrites a newer update', async () => {
    const dbA = new TimelineDB();
    const dbB = new TimelineDB();
    await dbA.open();
    await dbB.open();
    await dbA.putEvents([ev('same-id', 'srv1:keep', 1000)]);

    const updatedEvent = {
      ...ev('same-id', 'srv1:keep', 1000),
      payload: { text: 'updated-concurrently' },
    } as TimelineEvent;

    const [compactRes] = await Promise.all([
      dbA.compactIfBloated({ force: true }),
      dbB.putEvents([updatedEvent]),
    ]);
    expect(typeof compactRes.compacted).toBe('boolean');

    const rows = await dbA.getRecentEvents('srv1:keep', { limit: 10 });
    expect(rows.map((e) => e.eventId)).toEqual(['same-id']);
    expect(rows[0]?.payload).toEqual({ text: 'updated-concurrently' });
  });

  it('serializes concurrent migrateRawToScoped across TimelineDB instances so compaction cannot revert scoped migration', async () => {
    const dbA = new TimelineDB();
    const dbB = new TimelineDB();
    await dbA.open();
    await dbB.open();
    const raw = ev('retained', 'bare', 1000);
    await dbA.putEvents([raw]);

    await Promise.all([
      dbA.compactIfBloated({ force: true }),
      dbB.migrateRawToScoped('bare', 'srv:bare', [raw]),
    ]);

    const scoped = await dbA.getRecentEvents('srv:bare', { limit: 10 });
    const bare = await dbA.getRecentEvents('bare', { limit: 10 });
    expect(scoped.map((e) => e.eventId)).toEqual(['retained']);
    expect(bare).toEqual([]);
  });

  it('skips redundant IDB puts on equivalent event and signal replays while writing material changes', async () => {
    const db = new TimelineDB();
    await db.open();
    const initial = {
      ...ev('idem-1', 'srv1:keep', 1000),
      payload: { text: 'hello', nested: { a: 1, b: 'x' } },
    } as TimelineEvent;
    const sig = {
      ...ev('sig-1', 'srv1:keep', 2000),
      type: 'session.state',
      payload: { state: 'idle' },
    } as TimelineEvent;
    await db.putEvents([initial, sig]);

    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put');
    try {
      // Replaying equivalent cloned event + signal MUST perform 0 IDB put calls!
      await db.putEvents([
        { ...initial, payload: { text: 'hello', nested: { a: 1, b: 'x' } } } as TimelineEvent,
        { ...sig, payload: { state: 'idle' } } as TimelineEvent,
      ]);
      expect(putSpy).not.toHaveBeenCalled();

      // Material change on same eventId MUST write exactly once and persist new content!
      const updated = {
        ...initial,
        payload: { text: 'hello world updated', nested: { a: 1, b: 'y' } },
      } as TimelineEvent;
      await db.putEvents([updated]);
      expect(putSpy).toHaveBeenCalledTimes(1);
    } finally {
      putSpy.mockRestore();
    }

    const rows = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(rows.find((e) => e.eventId === 'idem-1')?.payload).toEqual({
      text: 'hello world updated',
      nested: { a: 1, b: 'y' },
    });
  });

  it('skips compaction safely when Web Locks API is unavailable', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('nolock-1', 'srv1:keep', 1000)]);

    const origDesc = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true, writable: true });
    try {
      const res = await db.compactIfBloated({ force: true });
      expect(res.compacted).toBe(false);
      expect(res.reason).toBe('no_lock_api');
    } finally {
      if (origDesc) Object.defineProperty(navigator, 'locks', origDesc);
      else delete (navigator as unknown as { locks?: unknown }).locks;
    }
    const intact = await db.getRecentEvents('srv1:keep', { limit: 10 });
    expect(intact.map((e) => e.eventId)).toEqual(['nolock-1']);
  });

  it('does not FIFO-deadlock when cold getEvents, putEvents, and an exclusive compaction waiter race', async () => {
    const dbA = new TimelineDB();
    const dbB = new TimelineDB();
    await dbB.open();
    await dbB.putEvents([ev('seed-1', 'srv1:fifo', 500)]);

    // Strict FIFO Web Locks implementation matching Chromium/WebKit spec:
    // a shared request arriving after a queued exclusive waiter MUST wait.
    type Waiter = { mode: 'shared' | 'exclusive'; grant: () => void };
    let activeExclusive = false;
    let activeShared = 0;
    const queue: Waiter[] = [];
    const pump = (): void => {
      while (queue.length > 0) {
        const next = queue[0]!;
        if (next.mode === 'exclusive') {
          if (activeExclusive || activeShared > 0) return;
          queue.shift();
          activeExclusive = true;
          next.grant();
          return;
        }
        if (activeExclusive) return;
        queue.shift();
        activeShared += 1;
        next.grant();
      }
    };
    const origDesc = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      writable: true,
      value: {
        request: async <T>(
          _name: string,
          optsOrCb: { mode?: 'shared' | 'exclusive' } | ((lock: unknown) => Promise<T>),
          maybeCb?: (lock: unknown) => Promise<T>,
        ): Promise<T> => {
          const mode = typeof optsOrCb === 'function' ? 'exclusive' : (optsOrCb.mode ?? 'exclusive');
          const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb!;
          await new Promise<void>((resolve) => {
            queue.push({ mode, grant: resolve });
            pump();
          });
          try {
            return await cb({ name: _name, mode });
          } finally {
            if (mode === 'exclusive') activeExclusive = false;
            else activeShared = Math.max(0, activeShared - 1);
            pump();
          }
        },
      },
    });
    try {
      const [readBefore, , compactRes] = await Promise.all([
        dbA.getRecentEvents('srv1:fifo', { limit: 10 }),
        dbA.putEvents([ev('fifo-1', 'srv1:fifo', 1000)]),
        dbB.compactIfBloated({ force: true }),
      ]);
      expect(Array.isArray(readBefore)).toBe(true);
      expect(compactRes.reason).not.toBe('no_lock_api');
    } finally {
      if (origDesc) Object.defineProperty(navigator, 'locks', origDesc);
      else delete (navigator as unknown as { locks?: unknown }).locks;
    }

    const finalRows = await dbA.getRecentEvents('srv1:fifo', { limit: 10 });
    expect(finalRows.map((e) => e.eventId)).toEqual(['seed-1', 'fifo-1']);
  });

  it('preserves ready staging DB when meta read transaction aborts and recovers retained history on next open', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('retained', 'srv1:keep', 1000)]);

    // Interrupt restore write after source delete so ready staging holds the sole surviving copy.
    const originalPut = IDBObjectStore.prototype.put;
    let failRestoreOnce = true;
    IDBObjectStore.prototype.put = function failingPut(value: unknown, key?: IDBValidKey) {
      if (failRestoreOnce && this.transaction.db.name === 'imcodes-timeline' && this.name === 'events') {
        failRestoreOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };
    try {
      await expect(db.compactIfBloated({ force: true })).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Abort the meta readonly transaction during the next open attempt (AND next compaction retry).
    const originalTx = IDBDatabase.prototype.transaction;
    let abortMetaCount = 2;
    IDBDatabase.prototype.transaction = function abortingMetaTx(
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      const tx = originalTx.call(this, storeNames, mode, options);
      const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
      if (
        abortMetaCount > 0
        && this.name === 'imcodes-timeline-compact-staging'
        && names.includes('meta')
      ) {
        abortMetaCount -= 1;
        queueMicrotask(() => {
          try { tx.abort(); } catch { /* ignore */ }
        });
      }
      return tx;
    };
    const retryInstance = new TimelineDB();
    try {
      // 1) open() fails to recover -> staging MUST stay intact and db handle MUST remain unpublished.
      await retryInstance.open();
      expect((retryInstance as unknown as { db: IDBDatabase | null }).db).toBeNull();
      // 2) compactIfBloated() fails to recover -> MUST return recovery_failed and NOT publish this.db!
      const compactRes = await retryInstance.compactIfBloated({ force: true });
      expect(compactRes.compacted).toBe(false);
      expect(compactRes.reason).toBe('recovery_failed');
      expect((retryInstance as unknown as { db: IDBDatabase | null }).db).toBeNull();
    } finally {
      IDBDatabase.prototype.transaction = originalTx;
    }

    // Confirm ready staging DB still exists with 'retained'!
    const databases = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    expect(databases.some((d) => d.name === 'imcodes-timeline-compact-staging')).toBe(true);

    // Next healthy open recovers 100% of retained history!
    const recoveredDb = new TimelineDB();
    await recoveredDb.open();
    const rows = await recoveredDb.getRecentEvents('srv1:keep', { limit: 10 });
    expect(rows.map((e) => e.eventId)).toEqual(['retained']);
  });

  it('serializes dual-window staging recovery under exclusive lock so delayed replay cannot revert scoped migration', async () => {
    const seed = new TimelineDB();
    await seed.open();
    const raw = ev('retained', 'raw', 1000);
    await seed.putEvents([raw]);

    // Interrupt restore write after source delete so ready staging holds 'retained'.
    const originalPut = IDBObjectStore.prototype.put;
    let failRestoreOnce = true;
    IDBObjectStore.prototype.put = function failingPut(value: unknown, key?: IDBValidKey) {
      if (failRestoreOnce && this.transaction.db.name === 'imcodes-timeline' && this.name === 'events') {
        failRestoreOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };
    try {
      await expect(seed.compactIfBloated({ force: true })).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Pause window A right after its staging read transaction completes (so it
    // has loaded the stale staging rows into memory, just before replaying them
    // into imcodes-timeline — the exact Round 6 auditor counterexample).
    const origTx = IDBDatabase.prototype.transaction;
    let pauseFirstStagingEventsTx = true;
    let releaseWindowA!: () => void;
    let windowAPausedResolve!: () => void;
    const windowAPaused = new Promise<void>((r) => { windowAPausedResolve = r; });
    IDBDatabase.prototype.transaction = function pausedStagingTx(
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      const tx = origTx.call(this, storeNames, mode, options);
      const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
      if (pauseFirstStagingEventsTx && this.name === 'imcodes-timeline-compact-staging' && names.includes('events')) {
        pauseFirstStagingEventsTx = false;
        let realOnComplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        let wrappedOnComplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        Object.defineProperty(tx, 'oncomplete', {
          configurable: true,
          enumerable: true,
          get() { return wrappedOnComplete; },
          set(fn: ((this: IDBTransaction, ev: Event) => unknown) | null) {
            realOnComplete = fn;
            wrappedOnComplete = fn
              ? function (this: IDBTransaction, evObj: Event) {
                windowAPausedResolve();
                void new Promise<void>((r) => { releaseWindowA = r; }).then(() => {
                  realOnComplete?.call(this, evObj);
                });
              }
              : null;
          },
        });
      }
      return tx;
    };

    const winA = new TimelineDB();
    const winB = new TimelineDB();
    try {
      const openA = winA.open();
      await windowAPaused;

      // Start winB recovery + migration while winA is paused inside recovery.
      let winBOpened = false;
      const openBAndMigrate = winB.open().then(async () => {
        winBOpened = true;
        await winB.migrateRawToScoped('raw', 'srv:raw', [raw]);
      });

      // Because recovery holds EXCLUSIVE lock, winB MUST NOT finish opening or
      // migrating until winA finishes recovering AND retires staging!
      await new Promise((r) => setTimeout(r, 30));
      expect(winBOpened).toBe(false);

      releaseWindowA();
      await Promise.all([openA, openBAndMigrate]);
    } finally {
      releaseWindowA?.();
      IDBDatabase.prototype.transaction = origTx;
    }

    const scoped = await winB.getRecentEvents('srv:raw', { limit: 10 });
    const bare = await winB.getRecentEvents('raw', { limit: 10 });
    expect(scoped.map((e) => e.eventId)).toEqual(['retained']);
    expect(bare).toEqual([]);
    const scopedFromA = await winA.getRecentEvents('srv:raw', { limit: 10 });
    expect(scopedFromA.map((e) => e.eventId)).toEqual(['retained']);
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    expect(dbs.some((d) => d.name === 'imcodes-timeline-compact-staging')).toBe(false);
  });

  it('refuses to publish a writable handle if retiring a recovered staging DB is blocked', async () => {
    const seed = new TimelineDB();
    await seed.open();
    await seed.putEvents([ev('retained', 'raw', 1000)]);

    const originalPut = IDBObjectStore.prototype.put;
    let failRestoreOnce = true;
    IDBObjectStore.prototype.put = function failingPut(value: unknown, key?: IDBValidKey) {
      if (failRestoreOnce && this.transaction.db.name === 'imcodes-timeline' && this.name === 'events') {
        failRestoreOnce = false;
        throw new DOMException('Quota exceeded', 'QuotaExceededError');
      }
      return originalPut.call(this, value, key);
    };
    try {
      await expect(seed.compactIfBloated({ force: true })).rejects.toThrow();
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    // Hold a blocking connection on staging DB so deleteDatabase(staging) fires onblocked.
    const blocker = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('imcodes-timeline-compact-staging');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const win = new TimelineDB();
    try {
      await win.open();
      // Writable handle MUST remain unpublished while staging retirement is blocked!
      expect((win as unknown as { db: IDBDatabase | null }).db).toBeNull();
    } finally {
      blocker.close();
    }

    // Once blocker closes, a fresh open retires staging and publishes cleanly!
    const clean = new TimelineDB();
    await clean.open();
    expect((clean as unknown as { db: IDBDatabase | null }).db).not.toBeNull();
    const rows = await clean.getRecentEvents('raw', { limit: 10 });
    expect(rows.map((e) => e.eventId)).toEqual(['retained']);
    const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
    expect(dbs.some((d) => d.name === 'imcodes-timeline-compact-staging')).toBe(false);
  });

  it('serializes cold-open resetAndReopen memoryFallback flush with concurrent compaction export so same-ID updates survive', async () => {
    const winA = new TimelineDB();
    const winB = new TimelineDB();
    await winA.open();
    const oldEvent = { ...ev('same-id-fb', 'srv1:keep', 1000), payload: { text: 'old' } } as TimelineEvent;
    await winA.putEvents([oldEvent]);

    // Queue a newer same-ID update in winB's memoryFallback while IDB is temporarily down.
    const updatedEvent = {
      ...ev('same-id-fb', 'srv1:keep', 1000),
      payload: { text: 'updated from fallback' },
    } as TimelineEvent;
    const origOpen = indexedDB.open.bind(indexedDB);
    indexedDB.open = (() => {
      throw new DOMException('Temporarily unavailable', 'UnknownError');
    }) as typeof indexedDB.open;
    try {
      await winB.putEvents([updatedEvent]);
    } finally {
      indexedDB.open = origOpen;
    }

    // Pause winA's compaction right after its readonly export transaction completes
    // (before staging exists, matching the Round 7 auditor counterexample).
    const origTx = IDBDatabase.prototype.transaction;
    let pauseExportTx = true;
    let releaseCompact!: () => void;
    let exportPausedResolve!: () => void;
    const exportPaused = new Promise<void>((r) => { exportPausedResolve = r; });
    IDBDatabase.prototype.transaction = function pausedExportTx(
      storeNames: string | Iterable<string>,
      mode?: IDBTransactionMode,
      options?: IDBTransactionOptions,
    ) {
      const tx = origTx.call(this, storeNames, mode, options);
      const names = typeof storeNames === 'string' ? [storeNames] : Array.from(storeNames);
      if (
        pauseExportTx
        && this.name === 'imcodes-timeline'
        && mode === 'readonly'
        && names.includes('events')
        && names.includes('signals')
      ) {
        pauseExportTx = false;
        let realOnComplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        let wrappedOnComplete: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
        Object.defineProperty(tx, 'oncomplete', {
          configurable: true,
          enumerable: true,
          get() { return wrappedOnComplete; },
          set(fn: ((this: IDBTransaction, ev: Event) => unknown) | null) {
            realOnComplete = fn;
            wrappedOnComplete = fn
              ? function (this: IDBTransaction, evObj: Event) {
                exportPausedResolve();
                void new Promise<void>((r) => { releaseCompact = r; }).then(() => {
                  realOnComplete?.call(this, evObj);
                });
              }
              : null;
          },
        });
      }
      return tx;
    };

    try {
      const compactPromise = winA.compactIfBloated({ force: true });
      await exportPaused;

      // winB.resetAndReopen() MUST wait for winA's exclusive lock instead of
      // flushing memoryFallback uncoordinated into the about-to-be-deleted source DB.
      let winBReopened = false;
      const reopenPromise = winB.resetAndReopen().then((db) => {
        winBReopened = true;
        return db;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(winBReopened).toBe(false);

      releaseCompact();
      const [compactRes] = await Promise.all([compactPromise, reopenPromise]);
      expect(compactRes.compacted).toBe(true);
    } finally {
      releaseCompact?.();
      IDBDatabase.prototype.transaction = origTx;
    }

    const rowsA = await winA.getRecentEvents('srv1:keep', { limit: 10 });
    const rowsB = await winB.getRecentEvents('srv1:keep', { limit: 10 });
    expect(rowsA.map((e) => e.payload.text)).toEqual(['updated from fallback']);
    expect(rowsB.map((e) => e.payload.text)).toEqual(['updated from fallback']);
  });

  it('P0-05: isolates identical eventIds across distinct sessionId scopes via composite keyPath', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('shared-id', 'srvA:deck_cd_brain', 1000),
      { ...ev('shared-id', 'srvB:deck_cd_brain', 2000), payload: { text: 'server-b-body' } },
    ]);

    const aRows = await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 });
    const bRows = await db.getRecentEvents('srvB:deck_cd_brain', { limit: 10 });
    expect(aRows).toHaveLength(1);
    expect(bRows).toHaveLength(1);
    expect(aRows[0]!.sessionId).toBe('srvA:deck_cd_brain');
    expect(aRows[0]!.payload.text).toBe('shared-id');
    expect(bRows[0]!.sessionId).toBe('srvB:deck_cd_brain');
    expect(bRows[0]!.payload.text).toBe('server-b-body');
    db.close();
  });

  it('P0-05: upgrades legacy v2 keyPath="eventId" store to v3 composite keyPath preserving rows', async () => {
    await new Promise<void>((resolve, reject) => {
      const del = indexedDB.deleteDatabase('imcodes-timeline');
      del.onsuccess = () => resolve();
      del.onerror = () => reject(del.error);
      del.onblocked = () => resolve();
    });
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('imcodes-timeline', 2);
      req.onupgradeneeded = () => {
        const legacy = req.result;
        const store = legacy.createObjectStore('events', { keyPath: 'eventId' });
        store.createIndex('session_epoch_seq', ['sessionId', 'epoch', 'seq'], { unique: false });
        store.createIndex('session_ts', ['sessionId', 'ts'], { unique: false });
        legacy.createObjectStore('signals', { keyPath: ['sessionId', 'type'] });
      };
      req.onsuccess = () => {
        const legacy = req.result;
        const tx = legacy.transaction('events', 'readwrite');
        tx.objectStore('events').put(ev('v2-row-1', 'srvA:deck_cd_brain', 1000));
        tx.oncomplete = () => {
          legacy.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const db = new TimelineDB();
    await db.open();
    const migrated = await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 });
    expect(migrated.map((e) => e.eventId)).toEqual(['v2-row-1']);

    // Writing the same eventId under a second scope now coexists cleanly instead of overwriting.
    await db.putEvents([{ ...ev('v2-row-1', 'srvB:deck_cd_brain', 2000), payload: { text: 'srvB-copy' } }]);
    expect((await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).map((e) => e.payload.text)).toEqual(['v2-row-1']);
    expect((await db.getRecentEvents('srvB:deck_cd_brain', { limit: 10 })).map((e) => e.payload.text)).toEqual(['srvB-copy']);
    db.close();
  });

  it('P0-05: clearAllForAccountCleanup wipes IndexedDB events, signals, and memory fallback', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([
      ev('acct-a-1', 'srvA:deck_cd_brain', 1000),
      { ...ev('acct-a-sig', 'srvA:deck_cd_brain', 2000), type: 'session.state' },
    ]);
    await db.clearAllForAccountCleanup();

    const reopened = new TimelineDB();
    await reopened.open();
    expect(await reopened.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
    reopened.close();
  });

  it('Round2 P0-1: recovers legacy v1 ready compaction staging backup into empty v3 source DB', async () => {
    await Promise.all([
      new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase('imcodes-timeline');
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      }),
      new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase('imcodes-timeline-compact-staging');
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      }),
    ]);

    // Seed a legacy v1 staging DB (keyPath: 'eventId') with status='ready'.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('imcodes-timeline-compact-staging', 1);
      req.onupgradeneeded = () => {
        const sdb = req.result;
        sdb.createObjectStore('events', { keyPath: 'eventId' });
        sdb.createObjectStore('signals', { keyPath: ['sessionId', 'type'] });
        sdb.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => {
        const sdb = req.result;
        const tx = sdb.transaction(['events', 'signals', 'meta'], 'readwrite');
        tx.objectStore('events').put(ev('v1-staged-1', 'srvA:deck_cd_brain', 1000));
        tx.objectStore('signals').put({ ...ev('v1-staged-sig', 'srvA:deck_cd_brain', 2000), type: 'session.state' });
        tx.objectStore('meta').put({
          key: 'state',
          status: 'ready',
          sourceDbName: 'imcodes-timeline',
          eventCount: 1,
          signalCount: 1,
          createdAt: Date.now(),
        });
        tx.oncomplete = () => { sdb.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });

    const db = new TimelineDB();
    await db.open();
    const restored = await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 });
    expect(restored.map((e) => e.eventId)).toEqual(['v1-staged-1', 'v1-staged-sig']);

    // Verify v3 composite keyPath works after recovery (same eventId under another scope coexists).
    await db.putEvents([{ ...ev('v1-staged-1', 'srvB:deck_cd_brain', 3000), payload: { text: 'srvB-after-recover' } }]);
    expect((await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).find((e) => e.eventId === 'v1-staged-1')?.payload.text).toBe('v1-staged-1');
    expect((await db.getRecentEvents('srvB:deck_cd_brain', { limit: 10 })).map((e) => e.payload.text)).toEqual(['srvB-after-recover']);
    db.close();
  });

  it('Round2 P0-2: aborts in-flight compaction when account cleanup runs after export pause so old history is never restored', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('acct-a-compact', 'srvA:deck_cd_brain', 1000)]);

    const prevLocks = (navigator as Navigator & { locks?: unknown }).locks;
    let lockChain = Promise.resolve();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, opts: { mode?: string; ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown>) => {
          if (opts.ifAvailable && opts.mode === 'exclusive') {
            return cb({});
          }
          const run = lockChain.then(() => cb({}));
          lockChain = run.then(() => undefined, () => undefined);
          return run;
        },
      },
    });

    const origTx = IDBDatabase.prototype.transaction;
    let paused = false;
    let exportPausedResolve!: () => void;
    const exportPaused = new Promise<void>((r) => { exportPausedResolve = r; });
    let releaseCompact!: () => void;
    IDBDatabase.prototype.transaction = function (this: IDBDatabase, storeNames: string | Iterable<string>, mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
      const tx = origTx.call(this, storeNames as string, mode, options);
      if (!paused && this.name === 'imcodes-timeline' && mode === 'readonly') {
        paused = true;
        let realOnComplete: IDBTransaction['oncomplete'] = null;
        let wrappedOnComplete: IDBTransaction['oncomplete'] = null;
        Object.defineProperty(tx, 'oncomplete', {
          configurable: true,
          get: () => wrappedOnComplete,
          set: (fn: IDBTransaction['oncomplete']) => {
            realOnComplete = fn;
            wrappedOnComplete = fn
              ? function (this: IDBTransaction, evObj: Event) {
                exportPausedResolve();
                void new Promise<void>((r) => { releaseCompact = r; }).then(() => {
                  realOnComplete?.call(this, evObj);
                });
              }
              : null;
          },
        });
      }
      return tx;
    };

    try {
      const compactPromise = db.compactIfBloated({ force: true });
      await exportPaused;

      // Trigger account cleanup while compaction is paused mid-flight after export.
      const cleanupPromise = db.clearAllForAccountCleanup();
      releaseCompact();
      const [compactRes] = await Promise.all([compactPromise, cleanupPromise]);
      expect(compactRes.compacted).toBe(false);
      expect(compactRes.reason).toBe('account_cleanup');

      const reopened = new TimelineDB();
      await reopened.open();
      expect(await reopened.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
      reopened.close();
    } finally {
      releaseCompact?.();
      IDBDatabase.prototype.transaction = origTx;
      Object.defineProperty(navigator, 'locks', { configurable: true, value: prevLocks });
    }
  });

  it('Round2 P0-2: fails closed so new account cannot read old DB when deleteDatabase fails during cleanup', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('undeleted-secret', 'srvA:deck_cd_brain', 1000)]);

    const origDelete = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = (() => {
      const fakeReq: Record<string, unknown> = {};
      setTimeout(() => {
        if (typeof fakeReq.onerror === 'function') (fakeReq.onerror as () => void)();
      }, 0);
      return fakeReq as unknown as IDBOpenDBRequest;
    }) as typeof indexedDB.deleteDatabase;

    try {
      await db.clearAllForAccountCleanup();
      expect(await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
    } finally {
      indexedDB.deleteDatabase = origDelete;
    }
    // Subsequent successful cleanup lifts the fail-closed latch cleanly.
    await db.clearAllForAccountCleanup();
    await db.open();
    expect(await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
    db.close();
  });

  it('Round3 P0: drops queued pre-cleanup putEvents waiting on open/shared lock so old account data never enters disk or memoryFallback', async () => {
    const db = new TimelineDB();
    await db.open();

    const prevLocks = (navigator as Navigator & { locks?: unknown }).locks;
    let releaseShared!: () => void;
    const sharedGate = new Promise<void>((r) => { releaseShared = r; });
    let blockedFirstShared = false;
    let lockChain = Promise.resolve();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, opts: { mode?: string }, cb: (lock: unknown) => Promise<unknown>) => {
          if (!blockedFirstShared && opts.mode === 'shared') {
            blockedFirstShared = true;
            await sharedGate;
          }
          const run = lockChain.then(() => cb({}));
          lockChain = run.then(() => undefined, () => undefined);
          return run;
        },
      },
    });

    try {
      // Queue an old-account write that blocks on the shared lock before entering its callback.
      const queuedWrite = db.putEvents([ev('stale-queued-acct-a', 'srvA:deck_cd_brain', 1000)]);
      await new Promise((r) => setTimeout(r, 10));

      // Account cleanup runs while the stale write is still queued.
      const cleanupDone = db.clearAllForAccountCleanup();
      releaseShared();
      await Promise.all([queuedWrite, cleanupDone]);

      expect(await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
      const reopened = new TimelineDB();
      await reopened.open();
      expect(await reopened.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
      reopened.close();
    } finally {
      releaseShared?.();
      Object.defineProperty(navigator, 'locks', { configurable: true, value: prevLocks });
    }
  });

  it('Round3 P0: compactIfBloated refuses to open, recover, or publish old DB when cleanup failed', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([ev('undeleted-before-compact', 'srvA:deck_cd_brain', 1000)]);

    const origDelete = indexedDB.deleteDatabase.bind(indexedDB);
    indexedDB.deleteDatabase = (() => {
      const fakeReq: Record<string, unknown> = {};
      setTimeout(() => {
        if (typeof fakeReq.onerror === 'function') (fakeReq.onerror as () => void)();
      }, 0);
      return fakeReq as unknown as IDBOpenDBRequest;
    }) as typeof indexedDB.deleteDatabase;

    const prevLocks = (navigator as Navigator & { locks?: unknown }).locks;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: {
        request: async (_name: string, _opts: { mode?: string; ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown>) => cb({}),
      },
    });

    try {
      await db.clearAllForAccountCleanup();
      const compactRes = await db.compactIfBloated({ force: true });
      expect(compactRes.compacted).toBe(false);
      expect(compactRes.reason).toBe('cleanup_failed');
      expect(await db.resetAndReopen()).toBeNull();
      expect(await db.getRecentEvents('srvA:deck_cd_brain', { limit: 10 })).toEqual([]);
    } finally {
      indexedDB.deleteDatabase = origDelete;
      Object.defineProperty(navigator, 'locks', { configurable: true, value: prevLocks });
    }
    await db.clearAllForAccountCleanup();
    db.close();
  });
});

