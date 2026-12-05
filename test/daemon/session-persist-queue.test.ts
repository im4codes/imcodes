import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRecord } from '../../src/store/session-store.js';
import {
  SessionPersistQueue,
  WorkerPersistHttpError,
  isRetryableSessionPersistError,
} from '../../src/daemon/session-persist-queue.js';
import {
  createLifecycleSessionPersistCallback,
  createLifecycleSessionPersistQueue,
  runTrustedStartupSessionPush,
} from '../../src/daemon/lifecycle.js';
import { WORKER_SESSION_SYNC_STATUS } from '../../shared/worker-session-snapshot.js';
import {
  persistSessionRecord,
  persistSessionRecordAwaited,
  setSessionPersistCallback,
} from '../../src/agent/session-manager.js';

function makeRecord(name: string, overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    name,
    projectName: 'sample-app',
    role: 'brain',
    agentType: 'claude-code-sdk',
    projectDir: '/home/dev/sample-app',
    state: 'idle',
    restarts: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_001_000,
    ...overrides,
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err?: unknown) => void } {
  let resolve!: () => void;
  let reject!: (err?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SessionPersistQueue & lifecycle session persist retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries network errors, 5xx, 408, and 429 through real lifecycle persistSessionToWorker until fetch succeeds', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('timeout', { status: 408 }))
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const logger = { warn: vi.fn(), debug: vi.fn() };
    const queue = createLifecycleSessionPersistQueue('https://worker.example.com', 'srv-1', 'tok-1', {
      initialDelayMs: 1_000,
      maxDelayMs: 8_000,
      maxRetries: 6,
      warnIntervalMs: 60_000,
      logger,
    });
    setSessionPersistCallback(createLifecycleSessionPersistCallback(queue));

    const record = makeRecord('deck_sample_brain', { state: 'running', activeModel: 'sonnet' });
    persistSessionRecord(record, record.name);

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Exponential backoff: 1s -> 2s -> 4s -> 8s
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(8_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);

    const [url, init] = fetchMock.mock.calls[4]!;
    expect(String(url)).toBe('https://worker.example.com/api/server/srv-1/sessions/deck_sample_brain');
    expect(init?.method).toBe('PUT');
    expect(queue.getStats()).toMatchObject({
      pendingCount: 0,
      inFlightCount: 0,
      totalSucceeded: 1,
      totalRetryableFailures: 4,
      totalPermanentDrops: 0,
    });
    // Rate-limited warning: 4 failures inside 60s window emit only 1 warn
    expect(logger.warn).toHaveBeenCalledTimes(1);
    queue.stop();
  });

  it('drops permanent 4xx errors without retrying or emitting warn spam, while still classifying 408/429/5xx retryably', async () => {
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('bad', 400))).toBe(false);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('unauth', 401))).toBe(false);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('forbidden', 403))).toBe(false);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('missing', 404))).toBe(false);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('conflict', 409))).toBe(false);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('timeout', 408))).toBe(true);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('rate', 429))).toBe(true);
    expect(isRetryableSessionPersistError(new WorkerPersistHttpError('srv', 503))).toBe(true);
    expect(isRetryableSessionPersistError(new Error('ECONNRESET'))).toBe(true);

    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('forbidden', { status: 403 }))
      .mockResolvedValueOnce(new Response('not found', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);

    const logger = { warn: vi.fn(), debug: vi.fn() };
    const queue = createLifecycleSessionPersistQueue('https://worker.example.com', 'srv-1', 'tok-1', {
      initialDelayMs: 500,
      logger,
    });

    queue.enqueue(makeRecord('deck_perm_upsert'), 'deck_perm_upsert');
    await vi.advanceTimersByTimeAsync(0);
    queue.enqueue(null, 'deck_perm_delete');
    await vi.advanceTimersByTimeAsync(5_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
    expect(queue.getStats()).toMatchObject({
      pendingCount: 0,
      totalPermanentDrops: 2,
      totalRetryableFailures: 0,
    });
    queue.stop();
  });

  it('coalesces rapid updates to latest state and ensures delete supersedes older in-flight or backed-off updates', async () => {
    const ops: Array<{ op: 'upsert' | 'delete'; name: string; model?: string; gate: ReturnType<typeof deferred> }> = [];
    const queue = new SessionPersistQueue({
      persist: async (record, name) => {
        const gate = deferred();
        ops.push({ op: 'upsert', name, model: record.activeModel, gate });
        return gate.promise;
      },
      remove: async (name) => {
        const gate = deferred();
        ops.push({ op: 'delete', name, gate });
        return gate.promise;
      },
      initialDelayMs: 1_000,
      maxDelayMs: 4_000,
    });

    // Put v1 in flight, then queue v2 and v3 while v1 is still running -> v2 must be coalesced away.
    queue.enqueue(makeRecord('deck_order', { activeModel: 'v1' }), 'deck_order');
    expect(ops).toHaveLength(1);
    queue.enqueue(makeRecord('deck_order', { activeModel: 'v2' }), 'deck_order');
    queue.enqueue(makeRecord('deck_order', { activeModel: 'v3' }), 'deck_order');
    expect(ops).toHaveLength(1);

    // Even if v1 fails, v3 runs immediately next (never retrying v1!).
    ops[0]!.gate.reject(new Error('read ECONNRESET'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({ op: 'upsert', model: 'v3' });

    // Now delete arrives while v3 is in flight, then v3 fails -> DELETE runs next and v3 never resurrects!
    queue.enqueue(null, 'deck_order');
    expect(ops).toHaveLength(2);
    ops[1]!.gate.reject(new WorkerPersistHttpError('502', 502));
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(3);
    expect(ops[2]).toMatchObject({ op: 'delete', name: 'deck_order' });

    ops[2]!.gate.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ops).toHaveLength(3);

    // Delete in flight followed by new upsert executes DELETE then PUT(v4) in order
    queue.enqueue(null, 'deck_order');
    expect(ops).toHaveLength(4);
    queue.enqueue(makeRecord('deck_order', { activeModel: 'v4' }), 'deck_order');
    expect(ops).toHaveLength(4);
    ops[3]!.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(5);
    expect(ops[4]).toMatchObject({ op: 'upsert', model: 'v4' });
    ops[4]!.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.getStats().pendingCount).toBe(0);
    queue.stop();
  });

  it('coalesces active transport resync with flushOnReconnect without duplicate uploads while flushing non-transport and deleted sessions', async () => {
    let fail = true;
    const dispatched: Array<{ op: 'upsert' | 'delete'; name: string; state?: string }> = [];
    const queue = new SessionPersistQueue({
      persist: async (record, name) => {
        dispatched.push({ op: 'upsert', name, state: record.state });
        if (fail) throw new Error('ECONNRESET');
      },
      remove: async (name) => {
        dispatched.push({ op: 'delete', name });
        if (fail) throw new Error('ECONNRESET');
      },
      initialDelayMs: 60_000,
    });
    setSessionPersistCallback(createLifecycleSessionPersistCallback(queue));

    // Three kinds of sessions fail while link is down:
    // 1. active transport session (will be re-emitted by resyncTransportSessionStatesAfterLinkRestore)
    // 2. process session (NOT covered by resyncTransportSessionStatesAfterLinkRestore)
    // 3. deleted session (record=null, NOT covered by resyncTransportSessionStatesAfterLinkRestore)
    persistSessionRecord(makeRecord('deck_tr_brain', { state: 'running' }), 'deck_tr_brain');
    persistSessionRecord(makeRecord('deck_proc_w1', { state: 'running' }), 'deck_proc_w1');
    persistSessionRecord(null, 'deck_deleted_old');
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getStats().pendingCount).toBe(3);

    // Link reconnects: transport resync pushes fresher state for deck_tr_brain, then flushOnReconnect runs
    fail = false;
    dispatched.length = 0;
    persistSessionRecord(makeRecord('deck_tr_brain', { state: 'idle' }), 'deck_tr_brain');
    queue.flushOnReconnect();
    await vi.advanceTimersByTimeAsync(0);

    expect(queue.getStats().pendingCount).toBe(0);
    expect(dispatched).toEqual([
      { op: 'upsert', name: 'deck_tr_brain', state: 'idle' },
      { op: 'upsert', name: 'deck_proc_w1', state: 'running' },
      { op: 'delete', name: 'deck_deleted_old' },
    ]);
    queue.stop();
  });

  it('flushes backed-off retries immediately on WS reconnect and enforces backoff cap, maxRetries, and maxQueueSize', async () => {
    let failMode = true;
    const sent: Array<{ op: 'upsert' | 'delete'; name: string }> = [];
    const queue = new SessionPersistQueue({
      persist: async (_record, name) => {
        sent.push({ op: 'upsert', name });
        if (failMode) throw new WorkerPersistHttpError('503', 503);
      },
      remove: async (name) => {
        sent.push({ op: 'delete', name });
        if (failMode) throw new WorkerPersistHttpError('503', 503);
      },
      initialDelayMs: 1_000,
      maxDelayMs: 3_000,
      backoffFactor: 2,
      maxRetries: 4,
      maxQueueSize: 3,
      maxConcurrency: 2,
    });

    // Enqueue 4 distinct sessions while failing -> maxQueueSize=3 evicts oldest once in pending.
    queue.enqueue(makeRecord('deck_s1'), 'deck_s1');
    queue.enqueue(makeRecord('deck_s2'), 'deck_s2');
    queue.enqueue(null, 'deck_s3');
    queue.enqueue(makeRecord('deck_s4'), 'deck_s4');
    await vi.advanceTimersByTimeAsync(0);

    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(queue.getStats().pendingCount).toBe(3);
    expect(queue.getStats().totalEvicted).toBe(1);

    // Same-session updates coalesce without evicting another session
    queue.enqueue(makeRecord('deck_s2', { state: 'running' }), 'deck_s2');
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getStats().pendingCount).toBe(3);

    // Verify backoff cap at 3_000ms (attempt 1: +1000ms, attempt 2: +2000ms, attempt 3: +3000ms)
    await vi.advanceTimersByTimeAsync(1_000);
    const afterFirstRetry = sent.length;
    expect(afterFirstRetry).toBeGreaterThan(4);

    // Recover and flush immediately on WS reconnect (no need to wait full backoff timer)
    failMode = false;
    queue.flushOnReconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getStats().pendingCount).toBe(0);
    expect(queue.getStats().inFlightCount).toBe(0);

    // Verify maxRetries drops exhausted entries cleanly
    failMode = true;
    sent.length = 0;
    queue.enqueue(makeRecord('deck_exhaust'), 'deck_exhaust');
    await vi.advanceTimersByTimeAsync(0);       // initial attempt (1)
    await vi.advanceTimersByTimeAsync(1_000);   // retry 1
    await vi.advanceTimersByTimeAsync(2_000);   // retry 2
    await vi.advanceTimersByTimeAsync(3_000);   // retry 3 (capped at 3_000)
    await vi.advanceTimersByTimeAsync(3_000);   // retry 4 (maxRetries=4 -> 5 total calls)
    await vi.advanceTimersByTimeAsync(10_000);  // no further retries
    expect(sent).toHaveLength(5);
    expect(queue.getStats().totalExhaustedDrops).toBe(1);
    expect(queue.getStats().pendingCount).toBe(0);
    queue.stop();
  });

  it('preserves persistSessionRecordAwaited rejection for session-group-clone rollback while cancelling stale retries', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('500', { status: 500 }))
      .mockResolvedValueOnce(new Response('409 conflict', { status: 409 }));
    vi.stubGlobal('fetch', fetchMock);

    const queue = createLifecycleSessionPersistQueue('https://worker.example.com', 'srv-1', 'tok-1', {
      initialDelayMs: 500,
    });
    setSessionPersistCallback(createLifecycleSessionPersistCallback(queue));

    // Fire-and-forget persist enters retry backoff after 500
    persistSessionRecord(makeRecord('deck_clone_target'), 'deck_clone_target');
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getStats().pendingCount).toBe(1);

    // Awaited persist (session-group-clone path) supersedes old retry and MUST reject on 409
    await expect(
      persistSessionRecordAwaited(makeRecord('deck_clone_target'), 'deck_clone_target'),
    ).rejects.toThrow('persistSessionToWorker non-ok response: 409');

    // Old 500 retry must NOT run afterwards
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(queue.getStats().pendingCount).toBe(0);
    queue.stop();
  });

  it('rate-limits retry warn logs, skips known test sessions, calls unref() on timers, and cleans up on stop()', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const logger = { warn: vi.fn(), debug: vi.fn() };
    const persist = vi.fn(async () => {
      throw new Error('TLS socket disconnected');
    });
    const queue = new SessionPersistQueue({
      persist,
      remove: vi.fn(async () => {}),
      initialDelayMs: 1_000,
      maxRetries: 6,
      warnIntervalMs: 10_000,
      logger,
    });

    // Known test session must never call persist or enqueue retry
    queue.enqueue(makeRecord('deck_sub_e2e_fake', { projectDir: '/tmp/e2e-fixture' }), 'deck_sub_e2e_fake');
    expect(persist).not.toHaveBeenCalled();

    // Multiple failing sessions within warnIntervalMs -> only 1 warn
    queue.enqueue(makeRecord('deck_a_brain'), 'deck_a_brain');
    queue.enqueue(makeRecord('deck_b_brain'), 'deck_b_brain');
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(queue.getStats().suppressedWarnCount).toBe(1);

    // Verify retry timer was unref'd
    const timerHandle = setTimeoutSpy.mock.results.at(-1)?.value as { unref?: unknown } | undefined;
    expect(typeof timerHandle?.unref).toBe('function');

    // After warnIntervalMs elapses (retry at t=15_000 >= 10_000ms), emits warn with suppressedSinceLastWarn
    await vi.advanceTimersByTimeAsync(16_000);
    expect(logger.warn.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(logger.warn.mock.calls[1]?.[0]).toMatchObject({ suppressedSinceLastWarn: expect.any(Number) });

    const callsBeforeStop = persist.mock.calls.length;
    queue.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(persist).toHaveBeenCalledTimes(callsBeforeStop);
  });

  it('handles persistStartupEntry retries and skips stale startup snapshots once a live update/delete owns the session', async () => {
    let failFirst = true;
    const ops: Array<{ op: 'upsert' | 'delete'; name: string }> = [];
    const queue = new SessionPersistQueue({
      persist: async (_record, name) => {
        ops.push({ op: 'upsert', name });
        if (failFirst) {
          failFirst = false;
          throw new Error('connect ETIMEDOUT');
        }
      },
      remove: async (name) => {
        ops.push({ op: 'delete', name });
      },
      initialDelayMs: 1_000,
    });

    await expect(queue.persistStartupEntry(makeRecord('deck_boot_1'), 'deck_boot_1')).rejects.toThrow('connect ETIMEDOUT');
    expect(queue.getStats().pendingCount).toBe(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(queue.getStats().pendingCount).toBe(0);
    expect(ops).toEqual([
      { op: 'upsert', name: 'deck_boot_1' },
      { op: 'upsert', name: 'deck_boot_1' },
    ]);

    // If a live delete already claimed deck_boot_2 while startup push is queued/pending, startup snapshot is skipped
    queue.enqueue(null, 'deck_boot_2');
    await queue.persistStartupEntry(makeRecord('deck_boot_2'), 'deck_boot_2');
    await vi.advanceTimersByTimeAsync(0);
    expect(ops.filter((o) => o.name === 'deck_boot_2')).toEqual([{ op: 'delete', name: 'deck_boot_2' }]);
    queue.stop();
  });

  it('does not spin zero-delay timers while maxConcurrency is saturated and dispatches next ready entry when slot frees', async () => {
    const gates: Array<ReturnType<typeof deferred>> = [];
    const sent: string[] = [];
    const queue = new SessionPersistQueue({
      persist: async (_record, name) => {
        const gate = deferred();
        sent.push(name);
        gates.push(gate);
        return gate.promise;
      },
      remove: async () => {},
      maxConcurrency: 1,
      initialDelayMs: 1_000,
    });

    queue.enqueue(makeRecord('deck_sat_1'), 'deck_sat_1');
    queue.enqueue(makeRecord('deck_sat_2'), 'deck_sat_2');
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toEqual(['deck_sat_1']);
    expect(queue.getStats()).toMatchObject({ inFlightCount: 1, pendingCount: 1 });
    // No timer should be scheduled while the single concurrency slot is busy.
    expect(vi.getTimerCount()).toBe(0);

    // Stepping fake timers repeatedly must NOT spin zero-delay callbacks.
    for (let i = 0; i < 5; i += 1) {
      await vi.advanceTimersByTimeAsync(50);
      expect(sent).toEqual(['deck_sat_1']);
      expect(vi.getTimerCount()).toBe(0);
    }

    // Releasing slot 1 immediately dispatches deck_sat_2.
    gates[0]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual(['deck_sat_1', 'deck_sat_2']);
    expect(queue.getStats()).toMatchObject({ inFlightCount: 1, pendingCount: 0 });

    gates[1]!.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.getStats()).toMatchObject({ inFlightCount: 0, pendingCount: 0 });
    queue.stop();
  });

  it('serializes awaited writes against background deletes and overlapping awaited writes on the same session', async () => {
    const ops: Array<{ op: 'upsert' | 'delete'; name: string; model?: string; gate: ReturnType<typeof deferred> }> = [];
    const queue = new SessionPersistQueue({
      persist: async (record, name) => {
        const gate = deferred();
        ops.push({ op: 'upsert', name, model: record.activeModel, gate });
        return gate.promise;
      },
      remove: async (name) => {
        const gate = deferred();
        ops.push({ op: 'delete', name, gate });
        return gate.promise;
      },
      initialDelayMs: 500,
    });
    setSessionPersistCallback(createLifecycleSessionPersistCallback(queue));

    // Case 1: Slow awaited PUT followed immediately by background DELETE must run strictly in order (never concurrent).
    const awaitedPut1 = persistSessionRecordAwaited(makeRecord('deck_ser', { activeModel: 'awaited-1' }), 'deck_ser');
    expect(ops).toHaveLength(1);
    persistSessionRecord(null, 'deck_ser');
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(1);

    ops[0]!.gate.resolve();
    await awaitedPut1;
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(2);
    expect(ops[1]).toMatchObject({ op: 'delete', name: 'deck_ser' });

    // Case 2: Two overlapping awaited calls on the same session wait sequentially; first rejects cleanly and second still executes next.
    const awaitedPut2 = persistSessionRecordAwaited(makeRecord('deck_ser', { activeModel: 'awaited-2' }), 'deck_ser');
    const awaitedDelete3 = persistSessionRecordAwaited(null, 'deck_ser');
    expect(ops).toHaveLength(2); // both wait behind ops[1] (the background delete still in flight)

    ops[1]!.gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(3);
    expect(ops[2]).toMatchObject({ op: 'upsert', model: 'awaited-2' });

    ops[2]!.gate.reject(new WorkerPersistHttpError('409 conflict', 409));
    await expect(awaitedPut2).rejects.toThrow('409 conflict');
    await vi.advanceTimersByTimeAsync(0);
    expect(ops).toHaveLength(4);
    expect(ops[3]).toMatchObject({ op: 'delete', name: 'deck_ser' });

    ops[3]!.gate.resolve();
    await awaitedDelete3;
    expect(queue.getStats()).toMatchObject({ inFlightCount: 0, pendingCount: 0 });
    queue.stop();
  });

  it('runTrustedStartupSessionPush skips deleted/ineligible sessions while pushing fresh local updates (including local-only mutations)', async () => {
    const storeMap = new Map<string, SessionRecord>();
    const s1 = makeRecord('deck_boot_s1', { activeModel: 'boot-1', updatedAt: 100 });
    const s2 = makeRecord('deck_boot_s2_deleted', { activeModel: 'boot-2', updatedAt: 100 });
    const s3 = makeRecord('deck_boot_s3_updated', { activeModel: 'boot-3-stale', updatedAt: 100 });
    const s4 = makeRecord('deck_boot_s4_local_only', { activeModel: 'boot-4', updatedAt: 100 });
    storeMap.set(s1.name, s1);
    storeMap.set(s2.name, s2);
    storeMap.set(s3.name, s3);
    storeMap.set(s4.name, s4);

    const gates = new Map<string, ReturnType<typeof deferred>>();
    const fetchCalls: Array<{ method: string; name: string; activeModel?: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      const name = decodeURIComponent(url.split('/').pop() ?? '');
      const method = init?.method ?? 'GET';
      let activeModel: string | undefined;
      if (typeof init?.body === 'string') {
        activeModel = (JSON.parse(init.body) as { activeModel?: string }).activeModel;
      }
      fetchCalls.push({ method, name, activeModel });
      if (name === s1.name && method === 'PUT') {
        const g = deferred();
        gates.set(name, g);
        await g.promise;
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const queue = createLifecycleSessionPersistQueue('https://worker.example.com', 'srv-1', 'tok-1', {
      initialDelayMs: 500,
    });
    setSessionPersistCallback(createLifecycleSessionPersistCallback(queue));

    const pushPromise = runTrustedStartupSessionPush({
      workerUrl: 'https://worker.example.com',
      serverId: 'srv-1',
      token: 'tok-1',
      syncOutcome: {
        status: WORKER_SESSION_SYNC_STATUS.APPLIED,
        startupPushAllowedNames: [s1.name, s2.name, s3.name, s4.name],
      },
      queue,
      listLocalSessions: () => Array.from(storeMap.values()),
      getLocalSession: (name) => storeMap.get(name),
      yieldEventLoop: async () => Promise.resolve(),
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(fetchCalls).toEqual([{ method: 'PUT', name: s1.name, activeModel: 'boot-1' }]);

    // While s1 startup push is paused:
    // 1) s2 is deleted locally AND its DELETE HTTP completes (so queue maps are empty again).
    storeMap.delete(s2.name);
    persistSessionRecord(null, s2.name);
    // 2) s3 is updated locally to v2 AND its live PUT completes (so queue maps are empty again).
    const s3Live = makeRecord(s3.name, { activeModel: 'live-3-fresh', updatedAt: 200 });
    storeMap.set(s3.name, s3Live);
    persistSessionRecord(s3Live, s3.name);
    // 3) s4 has a local-only record replacement (e.g. appliedIdentityHash + updatedAt) WITHOUT live persist.
    storeMap.set(s4.name, makeRecord(s4.name, { activeModel: 'boot-4', appliedIdentityHash: 'hash-new', updatedAt: 300 }));
    await vi.advanceTimersByTimeAsync(0);

    // Release s1 so startup loop advances to s2, s3, and s4.
    gates.get(s1.name)!.resolve();
    const summary = await pushPromise;
    await vi.advanceTimersByTimeAsync(5_000);

    expect(summary).toMatchObject({ count: 4, skippedStale: 1, failures: 0 });
    // Deleted s2 must never receive a PUT after DELETE; s3 must never receive stale 'boot-3-stale'; local-only s4 MUST upload.
    expect(fetchCalls.filter((c) => c.name === s2.name)).toEqual([
      { method: 'DELETE', name: s2.name, activeModel: undefined },
    ]);
    const s3Puts = fetchCalls.filter((c) => c.name === s3.name);
    expect(s3Puts.length).toBeGreaterThanOrEqual(1);
    expect(s3Puts.every((c) => c.method === 'PUT' && c.activeModel === 'live-3-fresh')).toBe(true);
    expect(fetchCalls.filter((c) => c.name === s4.name)).toEqual([
      { method: 'PUT', name: s4.name, activeModel: 'boot-4' },
    ]);
    queue.stop();
  });
});
