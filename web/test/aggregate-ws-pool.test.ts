/**
 * @vitest-environment node
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import {
  AGGREGATE_PANE_RESIDENT_MAX_DESKTOP,
  AGGREGATE_PANE_RESIDENT_MAX_MOBILE,
  AGGREGATE_WS_POOL_MAX_DESKTOP,
  AGGREGATE_WS_POOL_MAX_MOBILE,
  AggregateWsPool,
  buildAggregateWsAccountScope,
  buildAggregateWsPoolKey,
  buildPaneSessionKey,
  getAggregatePaneResidentMax,
  getAggregateWsPoolMax,
  prewarmAggregateResidentPanes,
  scheduleIdleTimelineFlush,
  ScopedHandlerRegistry,
  updateAggregateResidentPanes,
  type AggregatePooledWsLike,
} from '../src/aggregate-ws-pool.js';
import { MSG_DAEMON_ONLINE, MSG_DAEMON_OFFLINE } from '@shared/ack-protocol.js';
import {
  ASK_ANSWER_RESOLVED_MSG,
  ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
  type AskAnswerResolvedItem,
} from '@shared/ask-answer.js';
import { DAEMON_MSG } from '@shared/daemon-events.js';
import { SUBSESSION_CREATED_BATCH_MSG } from '@shared/scale-limits.js';
import { mergeLoadedSubSession, type SubSessionData } from '../src/hooks/useSubSessions.js';
import type { ServerMessage } from '../src/ws-client.js';

function createMockWs(serverId: string, initialConnected = true) {
  let connected = initialConnected;
  let latencyHandler: ((ms: number) => void) | null = null;
  const messageHandlers = new Set<(msg: ServerMessage) => void>();
  const ws: AggregatePooledWsLike & {
    serverId: string;
    disconnectCalls: number;
    connectCalls: number;
    requestSessionListCalls: number;
    bgCalls: number;
    fgCalls: number;
    resumeCalls: number[];
    setConnected(next: boolean): void;
    emitMessage(msg: ServerMessage): void;
    emitLatency(ms: number): void;
    listenerCount(): number;
  } = {
    serverId,
    disconnectCalls: 0,
    connectCalls: 0,
    requestSessionListCalls: 0,
    bgCalls: 0,
    fgCalls: 0,
    resumeCalls: [],
    get connected() {
      return connected;
    },
    connect() {
      ws.connectCalls += 1;
      connected = true;
    },
    disconnect() {
      ws.disconnectCalls += 1;
      connected = false;
      messageHandlers.clear();
      latencyHandler = null;
    },
    onMessage(handler) {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    onLatency(fn) {
      latencyHandler = fn;
    },
    requestSessionList() {
      ws.requestSessionListCalls += 1;
    },
    notifyBackgrounded() {
      ws.bgCalls += 1;
    },
    notifyForegrounded() {
      ws.fgCalls += 1;
    },
    resumeConnection(force?: boolean) {
      ws.resumeCalls.push(force ? 1 : 0);
    },
    targetsServer(id: string) {
      return id === serverId;
    },
    setConnected(next: boolean) {
      connected = next;
    },
    emitMessage(msg: ServerMessage) {
      for (const fn of [...messageHandlers]) fn(msg);
    },
    emitLatency(ms: number) {
      latencyHandler?.(ms);
    },
    listenerCount() {
      return messageHandlers.size;
    },
  };
  return ws;
}

describe('AggregateWsPool', () => {
  let pool: AggregateWsPool<ReturnType<typeof createMockWs>>;
  const acct = buildAggregateWsAccountScope('https://im.example', 'u1', null);

  beforeEach(() => {
    let clock = 1000;
    pool = new AggregateWsPool({ now: () => (clock += 10) });
  });

  it('exposes bounded desktop/mobile limits matching contract', () => {
    expect(AGGREGATE_WS_POOL_MAX_DESKTOP).toBe(6);
    expect(AGGREGATE_WS_POOL_MAX_MOBILE).toBe(4);
    expect(AGGREGATE_PANE_RESIDENT_MAX_DESKTOP).toBe(8);
    expect(AGGREGATE_PANE_RESIDENT_MAX_MOBILE).toBe(4);
    expect(getAggregateWsPoolMax(false)).toBe(6);
    expect(getAggregateWsPoolMax(true)).toBe(4);
    expect(getAggregatePaneResidentMax(false)).toBe(8);
    expect(getAggregatePaneResidentMax(true)).toBe(4);
  });

  it('acquires, parks without disconnecting, reuses live socket, and detaches parked listeners on re-acquire', () => {
    const keyA = buildAggregateWsPoolKey(acct, 'srv-a', null);
    const createA = vi.fn(() => createMockWs('srv-a', true));

    const first = pool.acquire({ key: keyA, serverId: 'srv-a', accountScopeKey: acct, maxEntries: 6, create: createA });
    expect(first.reused).toBe(false);
    expect(createA).toHaveBeenCalledTimes(1);
    expect(first.ws.listenerCount()).toBe(0);

    pool.park(keyA, {
      daemonOnline: true,
      sessionsLoaded: true,
      sessions: [{ name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', state: 'idle' }],
    }, 6);
    expect(first.ws.disconnectCalls).toBe(0);
    expect(first.ws.listenerCount()).toBe(1);

    // Background latency & session_list update ONLY the in-memory snapshot
    first.ws.emitLatency(24);
    first.ws.emitMessage({
      type: 'session_list',
      daemonVersion: '1.2.3',
      sessions: [
        { name: 'deck_cd_brain', project: 'cd', role: 'brain', agentType: 'codex-sdk', state: 'running' },
      ],
    } as unknown as ServerMessage);
    expect(pool.getSnapshot(keyA)?.lastLatencyMs).toBe(24);
    expect(pool.getSnapshot(keyA)?.sessions[0]?.state).toBe('running');

    // Re-acquire reuses the exact same socket and detaches the parked listener
    const second = pool.acquire({ key: keyA, serverId: 'srv-a', accountScopeKey: acct, maxEntries: 6, create: createA });
    expect(second.reused).toBe(true);
    expect(second.ws).toBe(first.ws);
    expect(createA).toHaveBeenCalledTimes(1);
    expect(second.ws.listenerCount()).toBe(0);
    expect(second.entry.snapshot.sessions[0]?.state).toBe('running');
  });

  it('evicts oldest parked socket on LRU overflow while never evicting the active socket', () => {
    const created = new Map<string, ReturnType<typeof createMockWs>>();
    const touchServer = (id: string, maxEntries: number) => {
      const key = buildAggregateWsPoolKey(acct, id, null);
      const res = pool.acquire({
        key,
        serverId: id,
        accountScopeKey: acct,
        maxEntries,
        create: () => {
          const ws = createMockWs(id, true);
          created.set(id, ws);
          return ws;
        },
      });
      pool.park(key, { sessionsLoaded: true, daemonOnline: true }, maxEntries);
      return res;
    };

    for (const id of ['s1', 's2', 's3', 's4']) {
      touchServer(id, AGGREGATE_WS_POOL_MAX_MOBILE);
    }
    expect(pool.size).toBe(4);

    // Promote s1 to MRU so s2 becomes LRU
    const k1 = buildAggregateWsPoolKey(acct, 's1', null);
    pool.acquire({ key: k1, serverId: 's1', accountScopeKey: acct, maxEntries: 4, create: () => createMockWs('s1') });
    pool.park(k1, undefined, 4);

    // Adding s5 must evict s2 (oldest parked), NOT s1
    const k5 = buildAggregateWsPoolKey(acct, 's5', null);
    pool.acquire({ key: k5, serverId: 's5', accountScopeKey: acct, maxEntries: 4, create: () => createMockWs('s5') });
    expect(pool.size).toBe(4);
    expect(pool.has(buildAggregateWsPoolKey(acct, 's2', null))).toBe(false);
    expect(created.get('s2')?.disconnectCalls).toBe(1);
    expect(pool.has(k1)).toBe(true);
    expect(pool.has(k5)).toBe(true);
  });

  it('strictly isolates accounts and shareTargets even for identical serverId', () => {
    const acctA = buildAggregateWsAccountScope('https://im.example', 'u1', null);
    const acctB = buildAggregateWsAccountScope('https://im.example', 'u2', null);
    const companionA = buildAggregateWsAccountScope('https://im.example', 'u1', 'c1');

    const sharedTarget = { kind: 'main' as const, serverId: 'srv-1', sessionName: 'deck_cd_brain' };
    const kOwned = buildAggregateWsPoolKey(acctA, 'srv-1', null);
    const kShared = buildAggregateWsPoolKey(acctA, 'srv-1', sharedTarget);
    const kOtherAcct = buildAggregateWsPoolKey(acctB, 'srv-1', null);
    const kCompanion = buildAggregateWsPoolKey(companionA, 'srv-1', null);

    expect(new Set([kOwned, kShared, kOtherAcct, kCompanion]).size).toBe(4);

    const wsOwned = pool.acquire({ key: kOwned, serverId: 'srv-1', accountScopeKey: acctA, maxEntries: 6, create: () => createMockWs('srv-1') }).ws;
    pool.park(kOwned, { sessionsLoaded: true });
    const wsShared = pool.acquire({ key: kShared, serverId: 'srv-1', accountScopeKey: acctA, shareTarget: sharedTarget, maxEntries: 6, create: () => createMockWs('srv-1') }).ws;
    pool.park(kShared, { sessionsLoaded: true });
    const wsOther = pool.acquire({ key: kOtherAcct, serverId: 'srv-1', accountScopeKey: acctB, maxEntries: 6, create: () => createMockWs('srv-1') }).ws;
    pool.park(kOtherAcct, { sessionsLoaded: true });
    const wsCompanion = pool.acquire({ key: kCompanion, serverId: 'srv-1', accountScopeKey: companionA, maxEntries: 6, create: () => createMockWs('srv-1') }).ws;
    pool.park(kCompanion, { sessionsLoaded: true });

    expect(new Set([wsOwned, wsShared, wsOther, wsCompanion]).size).toBe(4);

    // evictOutsideAuthPrefix keeps u1's owned, shared, and companion sockets while evicting u2
    expect(pool.evictOutsideAuthPrefix('https://im.example#u1#')).toBe(1);
    expect(wsOther.disconnectCalls).toBe(1);
    expect(wsOwned.disconnectCalls).toBe(0);
    expect(wsShared.disconnectCalls).toBe(0);
    expect(wsCompanion.disconnectCalls).toBe(0);

    // evictByAccount removes only companion c1
    expect(pool.evictByAccount(companionA)).toBe(1);
    expect(wsCompanion.disconnectCalls).toBe(1);
    expect(wsOwned.disconnectCalls).toBe(0);

    // evictUnlistedOwnedServers removes parked owned server when unlisted without touching active or shared
    expect(pool.evictUnlistedOwnedServers('https://im.example#u1#', new Set())).toBe(1);
    expect(wsOwned.disconnectCalls).toBe(1);
  });

  it('evicts parked socket immediately on ws_auth_401 / ws_auth_403', () => {
    const k1 = buildAggregateWsPoolKey(acct, 'srv-auth-1', null);
    const k2 = buildAggregateWsPoolKey(acct, 'srv-auth-2', null);
    const ws1 = pool.acquire({ key: k1, serverId: 'srv-auth-1', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-auth-1') }).ws;
    pool.park(k1);
    const ws2 = pool.acquire({ key: k2, serverId: 'srv-auth-2', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-auth-2') }).ws;
    pool.park(k2);

    ws1.emitMessage({ type: 'session.event', event: 'connect_error', session: '', state: 'error', reason: 'ws_auth_401' } as ServerMessage);
    ws2.emitMessage({ type: 'session.event', event: 'connect_error', session: '', state: 'error', reason: 'ws_auth_403' } as ServerMessage);

    expect(pool.size).toBe(0);
    expect(ws1.disconnectCalls).toBe(1);
    expect(ws2.disconnectCalls).toBe(1);
  });

  it('prewarms only when below capacity and places prewarmed sockets at LRU back', () => {
    const kActive = buildAggregateWsPoolKey(acct, 's-active', null);
    pool.acquire({ key: kActive, serverId: 's-active', accountScopeKey: acct, maxEntries: 2, create: () => createMockWs('s-active') });

    const kWarm = buildAggregateWsPoolKey(acct, 's-warm', null);
    const warm = pool.prewarm({ key: kWarm, serverId: 's-warm', accountScopeKey: acct, maxEntries: 2, create: () => createMockWs('s-warm', false) });
    expect(warm).not.toBeNull();
    expect(warm?.ws.connectCalls).toBe(1);
    expect(pool.getKeys()).toEqual([kWarm, kActive]);

    // At capacity: prewarm refuses to evict existing sockets
    const kOverflow = buildAggregateWsPoolKey(acct, 's-overflow', null);
    const createOverflow = vi.fn(() => createMockWs('s-overflow'));
    expect(pool.prewarm({ key: kOverflow, serverId: 's-overflow', accountScopeKey: acct, maxEntries: 2, create: createOverflow })).toBeNull();
    expect(createOverflow).not.toHaveBeenCalled();
  });

  it('coordinates background/foreground resume strictly for parked sockets', () => {
    const kActive = buildAggregateWsPoolKey(acct, 's-active', null);
    const kParked = buildAggregateWsPoolKey(acct, 's-parked', null);
    const activeWs = pool.acquire({ key: kActive, serverId: 's-active', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('s-active') }).ws;
    pool.park(kActive);
    const parkedWs = pool.acquire({ key: kParked, serverId: 's-parked', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('s-parked') }).ws;
    pool.park(kParked);
    // Make kActive active again
    pool.acquire({ key: kActive, serverId: 's-active', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('s-active') });

    pool.notifyBackgrounded();
    expect(activeWs.bgCalls).toBe(0);
    expect(parkedWs.bgCalls).toBe(1);

    pool.notifyForegrounded(true);
    expect(activeWs.fgCalls).toBe(0);
    expect(parkedWs.fgCalls).toBe(1);
    expect(parkedWs.resumeCalls).toEqual([1]);
  });

  it('updateAggregateResidentPanes enforces LRU order, max bounds, validKeys filtering, and referential stability', () => {
    const k = (s: string, n: string) => buildPaneSessionKey(s, n);
    const valid = new Set([k('m', 'deck_cd_brain'), k('s', 'deck_cd_brain'), k('k1', 'deck_cd_brain'), k('x', 'a'), k('y', 'b')]);

    let list = updateAggregateResidentPanes([], { serverId: 'm', sessionName: 'deck_cd_brain' }, valid, 4);
    expect(list.map((i) => i.key)).toEqual([k('m', 'deck_cd_brain')]);

    // Calling again with same active tab returns exact same array reference
    expect(updateAggregateResidentPanes(list, { serverId: 'm', sessionName: 'deck_cd_brain' }, valid, 4)).toBe(list);

    list = updateAggregateResidentPanes(list, { serverId: 's', sessionName: 'deck_cd_brain' }, valid, 4);
    list = updateAggregateResidentPanes(list, { serverId: 'k1', sessionName: 'deck_cd_brain' }, valid, 4);
    list = updateAggregateResidentPanes(list, { serverId: 'x', sessionName: 'a' }, valid, 4);
    list = updateAggregateResidentPanes(list, { serverId: 'y', sessionName: 'b' }, valid, 4);
    // Oldest (m:deck_cd_brain) evicted beyond mobile cap 4
    expect(list.map((i) => i.key)).toEqual([k('s', 'deck_cd_brain'), k('k1', 'deck_cd_brain'), k('x', 'a'), k('y', 'b')]);

    // Removing a tab from validKeys immediately drops it
    const narrowed = new Set([k('k1', 'deck_cd_brain'), k('y', 'b')]);
    const pruned = updateAggregateResidentPanes(list, null, narrowed, 4);
    expect(pruned.map((i) => i.key)).toEqual([k('k1', 'deck_cd_brain'), k('y', 'b')]);
  });

  it('distinguishes daemonOnline null (unknown), false (explicit offline), and true (online), and tracks subSessionsLoaded', () => {
    const key = buildAggregateWsPoolKey(acct, 'srv-daemon', null);
    const entry = pool.acquire({ key, serverId: 'srv-daemon', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-daemon', true) });
    expect(entry.entry.snapshot.daemonOnline).toBeNull();
    expect(entry.entry.snapshot.subSessionsLoaded).toBe(false);

    pool.park(key, undefined, 6);
    entry.ws.emitMessage({ type: MSG_DAEMON_OFFLINE } as unknown as ServerMessage);
    expect(pool.getSnapshot(key)?.daemonOnline).toBe(false);
    expect(pool.getSnapshot(key)?.sessionsLoaded).toBe(true);
    expect(pool.getSnapshot(key)?.connected).toBe(true);

    entry.ws.emitMessage({ type: MSG_DAEMON_ONLINE } as unknown as ServerMessage);
    expect(pool.getSnapshot(key)?.daemonOnline).toBe(true);

    entry.ws.emitMessage({ type: 'session.event', event: 'disconnected', session: '', state: 'error' } as ServerMessage);
    expect(pool.getSnapshot(key)?.daemonOnline).toBe(false);
    expect(pool.getSnapshot(key)?.connected).toBe(false);
  });

  it('ScopedHandlerRegistry uses owner tokens so stale disposers never remove newer handlers and clears on dispose', () => {
    const registry = new ScopedHandlerRegistry<() => string>();
    const gen1 = () => 'gen1';
    const gen2 = () => 'gen2';

    const dispose1 = registry.set('srv-1\0deck_cd_brain', gen1);
    expect(registry.size).toBe(1);
    expect(registry.get('srv-1\0deck_cd_brain')?.()).toBe('gen1');

    // Re-mounting same key overwrites with gen2 token
    const dispose2 = registry.set('srv-1\0deck_cd_brain', gen2);
    expect(registry.size).toBe(1);
    expect(registry.get('srv-1\0deck_cd_brain')?.()).toBe('gen2');

    // Old gen1 unmount disposer must NOT delete gen2
    dispose1();
    expect(registry.size).toBe(1);
    expect(registry.get('srv-1\0deck_cd_brain')?.()).toBe('gen2');

    // Matching gen2 disposer deletes cleanly
    dispose2();
    expect(registry.size).toBe(0);
    expect(registry.get('srv-1\0deck_cd_brain')).toBeUndefined();
  });

  it('scheduleIdleTimelineFlush defers execution past synchronous/microtask work and supports cancellation', async () => {
    const ran: string[] = [];
    const cancel = scheduleIdleTimelineFlush(() => ran.push('cancelled'));
    scheduleIdleTimelineFlush(() => ran.push('flushed'));
    cancel();
    ran.push('sync');
    await Promise.resolve();
    ran.push('microtask');
    expect(ran).toEqual(['sync', 'microtask']);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ran).toEqual(['sync', 'microtask', 'flushed']);
  });

  it('keeps parked subSessions live across created/batch/sync/removed events, rejects stale activityGeneration, and invokes background refresher on reconnect', () => {
    const key = buildAggregateWsPoolKey(acct, 'srv-subs', null);
    const refresher = vi.fn();
    const { ws } = pool.acquire({ key, serverId: 'srv-subs', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-subs', true) });
    pool.setBackgroundSubSessionRefresher(key, refresher);
    pool.park(key, {
      daemonOnline: true,
      sessionsLoaded: true,
      subSessionsLoaded: true,
      subSessions: [{
        id: 'sub-existing',
        serverId: 'srv-subs',
        type: 'codex-sdk',
        sessionName: 'deck_sub_sub-existing',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        providerSessionId: null,
        shellBin: null,
        cwd: '/a',
        label: 'Existing',
        closedAt: null,
        ccSessionId: null,
        geminiSessionId: null,
        ccPresetId: null,
        parentSession: 'deck_cd_brain',
        description: null,
        createdAt: 1,
        updatedAt: 1,
        state: 'running',
        activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-existing', generation: 10 },
      }],
    }, 6);

    // Created + batch create
    ws.emitMessage({
      type: 'subsession.created',
      id: 'sub-new-1',
      sessionName: 'deck_sub_sub-new-1',
      sessionType: 'codex-sdk',
      parentSession: 'deck_cd_brain',
      label: 'New 1',
      state: 'idle',
      activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-new-1', generation: 1 },
    } as unknown as ServerMessage);
    ws.emitMessage({
      type: SUBSESSION_CREATED_BATCH_MSG,
      items: [
        {
          id: 'sub-batch-1',
          sessionName: 'deck_sub_sub-batch-1',
          sessionType: 'shell',
          parentSession: 'deck_cd_brain',
          label: 'Batch 1',
          state: 'running',
        },
        {
          // Stale update for sub-existing MUST be rejected
          id: 'sub-existing',
          state: 'idle',
          label: 'Stale Label',
          activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-existing', generation: 9 },
        },
      ],
    } as unknown as ServerMessage);

    let subs = pool.getSnapshot(key)?.subSessions ?? [];
    expect(subs.map((s) => s.id)).toEqual(['sub-existing', 'sub-new-1', 'sub-batch-1']);
    expect(subs.find((s) => s.id === 'sub-existing')?.state).toBe('running');
    expect(subs.find((s) => s.id === 'sub-existing')?.label).toBe('Existing');

    // Sync: stale rejected, newer accepted
    ws.emitMessage({
      type: 'subsession.sync',
      id: 'sub-existing',
      state: 'error',
      label: 'Should Ignore',
      activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-existing', generation: 8 },
    } as unknown as ServerMessage);
    expect(pool.getSnapshot(key)?.subSessions.find((s) => s.id === 'sub-existing')?.state).toBe('running');

    ws.emitMessage({
      type: 'subsession.sync',
      id: 'sub-existing',
      state: 'idle',
      label: 'Updated Label',
      activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-existing', generation: 11 },
    } as unknown as ServerMessage);
    expect(pool.getSnapshot(key)?.subSessions.find((s) => s.id === 'sub-existing')?.state).toBe('idle');
    expect(pool.getSnapshot(key)?.subSessions.find((s) => s.id === 'sub-existing')?.label).toBe('Updated Label');

    // Removed by sessionName or id
    ws.emitMessage({ type: 'subsession.removed', sessionName: 'deck_sub_sub-new-1' } as unknown as ServerMessage);
    ws.emitMessage({ type: 'subsession.removed', id: 'sub-batch-1' } as unknown as ServerMessage);
    expect(pool.getSnapshot(key)?.subSessions.map((s) => s.id)).toEqual(['sub-existing']);

    // Reconnect triggers background refresher without touching App state
    ws.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle' } as ServerMessage);
    ws.emitMessage({ type: DAEMON_MSG.RECONNECTED } as unknown as ServerMessage);
    expect(refresher).toHaveBeenCalledTimes(2);
  });

  it('refreshParkedSubSessions preserves live state and incognito rows, replays in-flight WS mutations, and discards stale/evicted/superseded responses', async () => {
    const key = buildAggregateWsPoolKey(acct, 'srv-reconcile', null);
    const { ws } = pool.acquire({ key, serverId: 'srv-reconcile', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-reconcile', true) });
    pool.park(key, {
      daemonOnline: true,
      sessionsLoaded: true,
      subSessionsLoaded: true,
      subSessions: [
        {
          id: 'sub-keep',
          serverId: 'srv-reconcile',
          type: 'codex-sdk',
          sessionName: 'deck_sub_sub-keep',
          runtimeType: 'transport',
          providerId: 'codex-sdk',
          providerSessionId: null,
          shellBin: null,
          cwd: '/a',
          label: 'Keep',
          closedAt: null,
          ccSessionId: null,
          geminiSessionId: null,
          ccPresetId: null,
          parentSession: 'deck_cd_brain',
          description: null,
          createdAt: 1,
          updatedAt: 1,
          state: 'running',
        },
        {
          id: 'sub-del',
          serverId: 'srv-reconcile',
          type: 'codex-sdk',
          sessionName: 'deck_sub_sub-del',
          runtimeType: 'transport',
          providerId: 'codex-sdk',
          providerSessionId: null,
          shellBin: null,
          cwd: '/a',
          label: 'Will Delete',
          closedAt: null,
          ccSessionId: null,
          geminiSessionId: null,
          ccPresetId: null,
          parentSession: 'deck_cd_brain',
          description: null,
          createdAt: 1,
          updatedAt: 1,
          state: 'idle',
        },
        {
          id: 'sub-incog',
          serverId: 'srv-reconcile',
          type: 'shell',
          sessionName: 'deck_sub_sub-incog',
          runtimeType: 'process',
          providerId: null,
          providerSessionId: null,
          shellBin: null,
          cwd: '/a',
          label: 'Secret',
          closedAt: null,
          ccSessionId: null,
          geminiSessionId: null,
          ccPresetId: null,
          parentSession: 'deck_cd_brain',
          description: null,
          createdAt: 1,
          updatedAt: 1,
          state: 'running',
          incognito: true,
        },
      ],
    }, 6);

    let resolveStale!: (rows: Array<{ id: string; label: string }>) => void;
    const stalePromise = pool.refreshParkedSubSessions(key, {
      load: () => new Promise((resolve) => { resolveStale = resolve; }),
      mergeItem: (item, existing) => ({
        ...(existing ?? {
          id: item.id,
          serverId: 'srv-reconcile',
          type: 'codex-sdk',
          sessionName: `deck_sub_${item.id}`,
          runtimeType: 'transport' as const,
          providerId: 'codex-sdk',
          providerSessionId: null,
          shellBin: null,
          cwd: '/a',
          closedAt: null,
          ccSessionId: null,
          geminiSessionId: null,
          ccPresetId: null,
          parentSession: 'deck_cd_brain',
          description: null,
          createdAt: 1,
          updatedAt: 1,
        }),
        id: item.id,
        label: item.label,
        state: existing && existing.state !== 'unknown' ? existing.state : 'unknown',
      }),
    });

    // While HTTP GET is in flight, WS removes sub-del and creates sub-new
    ws.emitMessage({ type: 'subsession.removed', id: 'sub-del', sessionName: 'deck_sub_sub-del' } as unknown as ServerMessage);
    ws.emitMessage({
      type: 'subsession.created',
      id: 'sub-new',
      sessionName: 'deck_sub_sub-new',
      sessionType: 'codex-sdk',
      parentSession: 'deck_cd_brain',
      label: 'Live New',
      state: 'running',
    } as unknown as ServerMessage);

    // Resolve stale HTTP GET that still includes sub-del and lacks sub-new and sub-incog
    resolveStale([
      { id: 'sub-keep', label: 'Keep' },
      { id: 'sub-del', label: 'Stale Resurrect' },
    ]);
    await expect(stalePromise).resolves.toBe(true);

    const subs = pool.getSnapshot(key)?.subSessions ?? [];
    expect(subs.map((s) => s.id).sort()).toEqual(['sub-incog', 'sub-keep', 'sub-new']);
    expect(subs.find((s) => s.id === 'sub-keep')?.state).toBe('running');
    expect(subs.find((s) => s.id === 'sub-incog')?.incognito).toBe(true);
    expect(subs.find((s) => s.id === 'sub-new')?.state).toBe('running');

    // Superseding refresh discards the older response completely
    let resolveOld!: (rows: Array<{ id: string }>) => void;
    let resolveNew!: (rows: Array<{ id: string }>) => void;
    const pOld = pool.refreshParkedSubSessions(key, {
      load: () => new Promise((r) => { resolveOld = r; }),
      mergeItem: (item, existing) => existing ?? ({ ...subs[0]!, id: item.id, sessionName: `deck_sub_${item.id}` }),
    });
    const pNew = pool.refreshParkedSubSessions(key, {
      load: () => new Promise((r) => { resolveNew = r; }),
      mergeItem: (item, existing) => existing ?? ({ ...subs[0]!, id: item.id, sessionName: `deck_sub_${item.id}` }),
    });
    resolveNew([{ id: 'sub-keep' }]);
    await expect(pNew).resolves.toBe(true);
    resolveOld([{ id: 'sub-old-ghost' }]);
    await expect(pOld).resolves.toBe(false);
    expect((pool.getSnapshot(key)?.subSessions ?? []).some((s) => s.id === 'sub-old-ghost')).toBe(false);

    // Evicted entry discards in-flight refresh
    let resolveEvicted!: (rows: Array<{ id: string }>) => void;
    const pEvicted = pool.refreshParkedSubSessions(key, {
      load: () => new Promise((r) => { resolveEvicted = r; }),
      mergeItem: (item, existing) => existing ?? ({ ...subs[0]!, id: item.id, sessionName: `deck_sub_${item.id}` }),
    });
    pool.evict(key);
    resolveEvicted([{ id: 'sub-keep' }]);
    await expect(pEvicted).resolves.toBe(false);
  });

  it('prewarmAggregateResidentPanes inserts at LRU back within maxCount and keeps referential stability', () => {
    const k = (s: string, n: string) => buildPaneSessionKey(s, n);
    const valid = new Set([k('s1', 'a'), k('s2', 'a'), k('s3', 'a'), k('s4', 'a')]);
    const activeOnly = updateAggregateResidentPanes([], { serverId: 's1', sessionName: 'a' }, valid, 3);
    const warmed = prewarmAggregateResidentPanes(
      activeOnly,
      [{ serverId: 's2', sessionName: 'a' }, { serverId: 's3', sessionName: 'a' }, { serverId: 's4', sessionName: 'a' }],
      valid,
      3,
    );
    // MRU (s1:a) stays at end; prewarmed entries fill remaining 2 slots at LRU back
    expect(warmed.map((i) => i.key)).toEqual([k('s2', 'a'), k('s3', 'a'), k('s1', 'a')]);
    // At capacity: returns exact same reference
    expect(prewarmAggregateResidentPanes(warmed, [{ serverId: 's4', sessionName: 'a' }], valid, 3)).toBe(warmed);
  });

  it('refreshParkedSubSessions preserves existing activityGeneration with real mergeLoadedSubSession so replayed stale WS events stay rejected (Round 5 P0 #3)', async () => {
    const key = buildAggregateWsPoolKey(acct, 'srv-gen', null);
    const { ws } = pool.acquire({ key, serverId: 'srv-gen', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-gen', true) });
    pool.park(key, {
      daemonOnline: true,
      sessionsLoaded: true,
      subSessionsLoaded: true,
      subSessions: [{
        id: 'sub-gen',
        serverId: 'srv-gen',
        type: 'codex-sdk',
        sessionName: 'deck_sub_sub-gen',
        runtimeType: 'transport',
        providerId: 'codex-sdk',
        providerSessionId: null,
        shellBin: null,
        cwd: '/a',
        label: 'Gen Test',
        closedAt: null,
        ccSessionId: null,
        geminiSessionId: null,
        ccPresetId: null,
        parentSession: 'deck_cd_brain',
        description: null,
        createdAt: 1,
        updatedAt: 1,
        state: 'running',
        activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-gen', generation: 2 },
      }],
    }, 6);

    let resolveHttp!: (rows: SubSessionData[]) => void;
    const refreshPromise = pool.refreshParkedSubSessions(key, {
      load: () => new Promise((r) => { resolveHttp = r; }),
      mergeItem: mergeLoadedSubSession,
    });

    // Lower generation (gen 1) idle arrives while HTTP GET is in flight -> rejected live AND MUST stay rejected on replay
    ws.emitMessage({
      type: 'subsession.sync',
      id: 'sub-gen',
      state: 'idle',
      activityGeneration: { scope: 'session', sessionName: 'deck_sub_sub-gen', generation: 1 },
    } as unknown as ServerMessage);

    // REST row carries no activityGeneration and no state
    resolveHttp([{
      id: 'sub-gen',
      serverId: 'srv-gen',
      type: 'codex-sdk',
      runtimeType: 'transport',
      providerId: 'codex-sdk',
      providerSessionId: null,
      shellBin: null,
      cwd: '/a',
      label: 'Gen Test',
      closedAt: null,
      ccSessionId: null,
      geminiSessionId: null,
      ccPresetId: null,
      parentSession: 'deck_cd_brain',
      description: null,
      createdAt: 1,
      updatedAt: 2,
    }]);
    await expect(refreshPromise).resolves.toBe(true);

    const after = pool.getSnapshot(key)?.subSessions.find((s) => s.id === 'sub-gen');
    expect(after?.state).toBe('running');
    expect(after?.activityGeneration).toEqual({ scope: 'session', sessionName: 'deck_sub_sub-gen', generation: 2 });
  });

  it('fires onBackgroundReady on parked connected/session_list and clears it on acquire/evict', () => {
    const key = buildAggregateWsPoolKey(acct, 'srv-ready', null);
    const onReady = vi.fn();
    const { ws } = pool.acquire({ key, serverId: 'srv-ready', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-ready', false) });
    pool.park(key, undefined, 6);
    pool.setBackgroundReadyListener(key, onReady);

    ws.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle' } as ServerMessage);
    ws.emitMessage({ type: 'session_list', daemonVersion: '1.0.0', sessions: [] } as unknown as ServerMessage);
    expect(onReady).toHaveBeenCalledTimes(2);

    // Re-acquiring clears the ready listener cleanly
    pool.acquire({ key, serverId: 'srv-ready', accountScopeKey: acct, maxEntries: 6, create: () => createMockWs('srv-ready', true) });
    ws.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'idle' } as ServerMessage);
    expect(onReady).toHaveBeenCalledTimes(2);
  });

  it('evicts outside allowed auth prefixes and unlisted owned servers per scope without colliding same serverId across relays', () => {
    const scopeA = buildAggregateWsAccountScope('https://relay-a.example', 'u1', 'u1');
    const scopeB = buildAggregateWsAccountScope('https://relay-b.example', 'u2', 'u2');
    const scopeC = buildAggregateWsAccountScope('https://relay-c.example', 'u3', 'u3');

    const keyA1 = buildAggregateWsPoolKey(scopeA, 'srv-same', null);
    const keyA2 = buildAggregateWsPoolKey(scopeA, 'srv-stale-a', null);
    const keyB1 = buildAggregateWsPoolKey(scopeB, 'srv-same', null);
    const keyB2 = buildAggregateWsPoolKey(scopeB, 'srv-stale-b', null);
    const keyC1 = buildAggregateWsPoolKey(scopeC, 'srv-same', null);

    for (const [key, sid, scope] of [
      [keyA1, 'srv-same', scopeA],
      [keyA2, 'srv-stale-a', scopeA],
      [keyB1, 'srv-same', scopeB],
      [keyB2, 'srv-stale-b', scopeB],
      [keyC1, 'srv-same', scopeC],
    ] as const) {
      pool.acquire({ key, serverId: sid, accountScopeKey: scope, maxEntries: 10, create: () => createMockWs(sid, true) });
      pool.park(key, undefined, 10);
    }

    // Evict scope C only; keep A and B
    expect(pool.evictOutsideAllowedAuthPrefixes(new Set([
      'https://relay-a.example#u1#',
      'https://relay-b.example#u2#',
    ]))).toBe(1);
    expect(pool.getSnapshot(keyC1)).toBeNull();
    expect(pool.getSnapshot(keyA1)).not.toBeNull();
    expect(pool.getSnapshot(keyB1)).not.toBeNull();

    // Multi-scope unlisted owned server eviction removes only unlisted servers within each scope
    expect(pool.evictUnlistedOwnedServersMultiScope(new Map([
      ['https://relay-a.example#u1#', new Set(['srv-same'])],
      ['https://relay-b.example#u2#', new Set(['srv-same'])],
    ]))).toBe(2);
    expect(pool.getSnapshot(keyA1)).not.toBeNull();
    expect(pool.getSnapshot(keyB1)).not.toBeNull();
    expect(pool.getSnapshot(keyA2)).toBeNull();
    expect(pool.getSnapshot(keyB2)).toBeNull();
  });

  it('scopes buildPaneSessionKey and evictByServer by externalRelayOrigin and accountScopeKey (P1-10)', () => {
    // Legacy 2-arg form stays backwards compatible
    expect(buildPaneSessionKey('srv-same', 'deck_cd_brain')).toBe('srv-same\0deck_cd_brain');

    // Colliding serverId across primary and external relays produce distinct keys
    const primaryKey = buildPaneSessionKey('srv-same', 'deck_cd_brain', null);
    const relayAKey = buildPaneSessionKey('srv-same', 'deck_cd_brain', 'https://relay-a.example/');
    const relayBKey = buildPaneSessionKey('srv-same', 'deck_cd_brain', 'https://relay-b.example');
    expect(relayAKey).not.toBe(primaryKey);
    expect(relayBKey).not.toBe(primaryKey);
    expect(relayAKey).not.toBe(relayBKey);
    expect(buildPaneSessionKey('srv-same', 'deck_cd_brain', 'HTTPS://RELAY-A.EXAMPLE')).toBe(relayAKey);

    // Scoped evictByServer removes only the matching relay/account entry when serverIds collide
    const scopePrimary = buildAggregateWsAccountScope('https://primary.example', 'u1', 'u1');
    const scopeRelayA = buildAggregateWsAccountScope('https://relay-a.example', 'u1', 'u1');
    const poolKeyPrimary = buildAggregateWsPoolKey(scopePrimary, 'srv-same', null);
    const poolKeyRelayA = buildAggregateWsPoolKey(scopeRelayA, 'srv-same', null);

    pool.acquire({ key: poolKeyPrimary, serverId: 'srv-same', accountScopeKey: scopePrimary, maxEntries: 6, create: () => createMockWs('srv-same', true) });
    pool.acquire({ key: poolKeyRelayA, serverId: 'srv-same', accountScopeKey: scopeRelayA, maxEntries: 6, create: () => createMockWs('srv-same', true) });
    pool.park(poolKeyPrimary, undefined, 6);
    pool.park(poolKeyRelayA, undefined, 6);

    expect(pool.evictByServer('srv-same', { externalRelayOrigin: 'https://relay-a.example' })).toBe(1);
    expect(pool.getSnapshot(poolKeyRelayA)).toBeNull();
    expect(pool.getSnapshot(poolKeyPrimary)).not.toBeNull();

    // Bidirectional check: explicit externalRelayOrigin: null evicts ONLY primary relay entries,
    // leaving colliding external-relay entries intact (P0 #4).
    const poolKeyRelayB = buildAggregateWsPoolKey(scopeRelayA, 'srv-same', null);
    pool.acquire({
      key: poolKeyPrimary,
      serverId: 'srv-same',
      accountScopeKey: scopePrimary,
      externalRelayOrigin: null,
      maxEntries: 6,
      create: () => createMockWs('srv-same', true),
    });
    pool.acquire({
      key: poolKeyRelayB,
      serverId: 'srv-same',
      accountScopeKey: scopeRelayA,
      externalRelayOrigin: 'https://relay-a.example',
      maxEntries: 6,
      create: () => createMockWs('srv-same', true),
    });
    expect(pool.evictByServer('srv-same', { externalRelayOrigin: null })).toBe(1);
    expect(pool.getSnapshot(poolKeyPrimary)).toBeNull();
    expect(pool.getSnapshot(poolKeyRelayB)).not.toBeNull();
  });

  it('forwards ask.answer.resolved, snapshots, and accepted command.ack from parked sockets and requests snapshot on connect/foreground', () => {
    const pool = new AggregateWsPool();
    const received: Array<{ serverId: string; item: AskAnswerResolvedItem; accountUserId: string | null }> = [];
    pool.setAskResolvedListener((serverId, item, explicitAccountUserId) => {
      received.push({ serverId, item, accountUserId: explicitAccountUserId });
    });

    const scope = buildAggregateWsAccountScope('https://primary.example', 'u1', 'comp-1');
    const key = buildAggregateWsPoolKey(scope, 'srv-b', null);
    let snapshotCalls = 0;
    const ws = createMockWs('srv-b', true);
    ws.requestAskResolvedSnapshot = () => {
      snapshotCalls += 1;
    };
    ws.getExplicitAccountUserId = () => 'comp-1';

    pool.acquire({ key, serverId: 'srv-b', accountScopeKey: scope, maxEntries: 4, create: () => ws });
    pool.park(key, undefined, 4);

    // Connected event requests fresh ask resolved snapshot
    ws.emitMessage({ type: 'session.event', event: 'connected', session: '', state: 'connected', reason: 'socket_open' } as ServerMessage);
    expect(snapshotCalls).toBe(1);

    // Foreground return requests fresh snapshot for connected parked sockets
    pool.notifyForegrounded(false);
    expect(snapshotCalls).toBe(2);

    // Live resolved frame
    ws.emitMessage({
      type: ASK_ANSWER_RESOLVED_MSG,
      sessionName: 'deck_b_brain',
      toolUseId: 'tu-b1',
      answer: 'Opt B',
      disposition: 'answered',
      resolvedAt: 1_700_000_000_000,
    } as ServerMessage);

    // Snapshot frame
    ws.emitMessage({
      type: ASK_ANSWER_RESOLVED_SNAPSHOT_MSG,
      serverId: 'srv-b',
      items: [
        {
          sessionName: 'deck_b_brain',
          eventId: 'evt-b2',
          disposition: 'dismissed',
          resolvedAt: 1_700_000_001_000,
        },
      ],
    } as ServerMessage);

    // Accepted command.ack with askToolUseId
    ws.emitMessage({
      type: 'command.ack',
      commandId: 'cmd-b3',
      session: 'deck_b_brain',
      status: 'accepted',
      askToolUseId: 'tu-b3',
      askQuestionEventId: 'evt-b3',
    } as ServerMessage);

    expect(received).toEqual([
      {
        serverId: 'srv-b',
        accountUserId: 'comp-1',
        item: expect.objectContaining({ sessionName: 'deck_b_brain', toolUseId: 'tu-b1', answer: 'Opt B', disposition: 'answered' }),
      },
      {
        serverId: 'srv-b',
        accountUserId: 'comp-1',
        item: expect.objectContaining({ sessionName: 'deck_b_brain', eventId: 'evt-b2', disposition: 'dismissed' }),
      },
      {
        serverId: 'srv-b',
        accountUserId: 'comp-1',
        item: expect.objectContaining({ sessionName: 'deck_b_brain', toolUseId: 'tu-b3', eventId: 'evt-b3', disposition: 'answered' }),
      },
    ]);
  });
});
