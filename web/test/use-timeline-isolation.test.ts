/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import 'fake-indexeddb/auto';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import type { ServerMessage, TimelineEvent, WsClient } from '../src/ws-client.js';
import { TimelineDB } from '../src/timeline-db.js';
import { runTimelineAccountCleanup } from '../src/timeline-account-cleanup.js';

const fetchHistorySpy = vi.hoisted(() => vi.fn());
const fetchTextTailSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchHistorySpy,
  fetchTimelineTextTailHttp: fetchTextTailSpy,
}));

import {
  __clearPersistedTimelineSnapshotsForTests,
  __getTimelineCacheForTests,
  __resetTimelineCacheForTests,
  __setTimelineCacheForTests,
  ensureTimelineSeededBeforeSwitch,
  forgetIncognitoTimelineSessions,
  hasSynchronousTimelineSeed,
  prewarmTimelineSeedsFromHttp,
  shouldPrehydrateBeforeServerSwitch,
  syncIncognitoTimelineSessions,
  useTimeline,
} from '../src/hooks/useTimeline.js';

function makeEvent(sessionId: string, eventId: string, text: string, ts = 1000, seq = 1): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts,
    epoch: 1,
    seq,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text },
  };
}

describe('useTimeline cross-server / external-relay / account isolation', () => {
  beforeEach(async () => {
    fetchHistorySpy.mockReset().mockResolvedValue(null);
    fetchTextTailSpy.mockReset().mockResolvedValue(null);
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('imcodes-timeline');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('P0-03: reloadLocalTimeline under externalRelayOrigin never reads, merges, or migrates bare snapshots or IDB rows', async () => {
    const sessionName = 'deck_cd_brain';
    const serverId = 'srv-ext-1';
    const externalRelayOrigin = 'https://relay-b.example';
    const bareSnap = [makeEvent(sessionName, 'bare-snap-1', 'primary bare snapshot', 100, 1)];
    const bareIdb = [makeEvent(sessionName, 'bare-idb-1', 'primary bare idb', 200, 2)];

    localStorage.setItem(`rcc_timeline_snapshot:${sessionName}`, JSON.stringify(bareSnap));
    const db = new TimelineDB();
    await db.open();
    await db.putEvents(bareIdb);
    db.close();

    const migrateSpy = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped');
    let seen: TimelineEvent[] = [];
    let refresh = () => {};
    function Probe() {
      const t = useTimeline(sessionName, null, serverId, { externalRelayOrigin, isActiveSession: true });
      seen = t.events;
      refresh = t.forceRefresh;
      return null;
    }

    render(h(Probe));
    await act(async () => {
      refresh();
      await new Promise((r) => setTimeout(r, 40));
    });

    expect(seen).toEqual([]);
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`rcc_timeline_snapshot:${sessionName}`)).toBeTruthy();
    const checkDb = new TimelineDB();
    await checkDb.open();
    expect((await checkDb.getRecentEvents(sessionName, { limit: 10 })).map((e) => e.eventId)).toEqual(['bare-idb-1']);
    checkDb.close();
  });

  it('P0-04: neither fresh mount nor null->serverB transition steals bare deck_cd_brain history, while self-produced bare WS events promote cleanly', async () => {
    const sessionName = 'deck_cd_brain';
    const bareSnap = [makeEvent(sessionName, 'bare-s1', 'bare snapshot history', 100, 1)];
    const bareIdb = [makeEvent(sessionName, 'bare-i1', 'bare idb history', 200, 2)];
    localStorage.setItem(`rcc_timeline_snapshot:${sessionName}`, JSON.stringify(bareSnap));

    const seedDb = new TimelineDB();
    await seedDb.open();
    await seedDb.putEvents(bareIdb);
    seedDb.close();

    const migrateSpy = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped');

    // 1. Fresh mount for Server B.
    let seenB: TimelineEvent[] = [];
    function ProbeB({ sid }: { sid: string | null }) {
      seenB = useTimeline(sessionName, null, sid, { isActiveSession: true }).events;
      return null;
    }
    const viewB = render(h(ProbeB, { sid: 'server-B' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(seenB).toEqual([]);
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`rcc_timeline_snapshot:${sessionName}`)).toBeTruthy();
    viewB.unmount();

    // 2. Round2 P0-3 counterexample: Server B mounts with serverId=null first, then resolves null -> server-B.
    const viewBTransition = render(h(ProbeB, { sid: null }));
    viewBTransition.rerender(h(ProbeB, { sid: 'server-B' }));
    await new Promise((r) => setTimeout(r, 40));
    expect(seenB).toEqual([]);
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`rcc_timeline_snapshot:${sessionName}`)).toBeTruthy();
    const verifyDb = new TimelineDB();
    await verifyDb.open();
    expect((await verifyDb.getRecentEvents(sessionName, { limit: 10 })).map((e) => e.eventId)).toEqual(['bare-i1']);
    verifyDb.close();
    viewBTransition.unmount();

    // 3. Self-produced live WS event received on THIS hook while serverId=null DOES promote on null -> server-A,
    // without touching the unrelated pre-existing bare rows on disk.
    let handler: ((msg: ServerMessage) => void) | undefined;
    const ws = {
      connected: true,
      onMessage: (fn: typeof handler) => { handler = fn; return () => { handler = undefined; }; },
      sendTimelineHistoryRequest: vi.fn(),
    } as unknown as WsClient;
    let seenA: TimelineEvent[] = [];
    function ProbeA({ sid }: { sid: string | null }) {
      seenA = useTimeline(sessionName, ws, sid, { isActiveSession: true }).events;
      return null;
    }
    const viewA = render(h(ProbeA, { sid: null }));
    act(() => {
      handler?.({
        type: TIMELINE_MESSAGES.EVENT,
        event: makeEvent(sessionName, 'own-bare-ws-1', 'self-produced live event', 300, 3),
      } as ServerMessage);
    });
    await waitFor(() => expect(seenA.some((e) => e.eventId === 'own-bare-ws-1')).toBe(true));

    viewA.rerender(h(ProbeA, { sid: 'server-A' }));
    await waitFor(() => expect(seenA.map((e) => e.eventId)).toEqual(['own-bare-ws-1']));
    expect(migrateSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(`rcc_timeline_snapshot:${sessionName}`)).toBeTruthy();
    viewA.unmount();
  });

  it('P0-05: runTimelineAccountCleanup wipes persisted IDB rows through registered cleanup', async () => {
    const db = new TimelineDB();
    await db.open();
    await db.putEvents([makeEvent('srv-1:deck_cd_brain', 'acct-ev-1', 'secret from account A', 100, 1)]);
    db.close();

    // Seed via hook so sharedDb handle is open, then run account cleanup.
    let seen: TimelineEvent[] = [];
    function Probe() {
      seen = useTimeline('deck_cd_brain', null, 'srv-1', { isActiveSession: true }).events;
      return null;
    }
    const view = render(h(Probe));
    await waitFor(() => expect(seen.some((e) => e.eventId === 'acct-ev-1')).toBe(true));
    view.unmount();

    runTimelineAccountCleanup();
    await new Promise((r) => setTimeout(r, 50));

    const verifyDb = new TimelineDB();
    await verifyDb.open();
    expect(await verifyDb.getRecentEvents('srv-1:deck_cd_brain', { limit: 10 })).toEqual([]);
    verifyDb.close();
  });

  it('P1-15: invalid externalRelayOrigin does not collide with primary serverId and helpers isolate by externalRelayOrigin', async () => {
    const serverId = 'srv-iso';
    const sessionName = 'deck_iso';
    const primaryEvent = makeEvent(sessionName, 'prim-1', 'primary seed', 100, 1);
    __setTimelineCacheForTests(`${serverId}:${sessionName}`, [primaryEvent]);

    // Primary sees its seed; valid external relay and invalid external relay must NOT collide with primary.
    expect(hasSynchronousTimelineSeed(serverId, sessionName)).toBe(true);
    expect(hasSynchronousTimelineSeed(serverId, sessionName, 'https://relay-b.example')).toBe(false);
    expect(hasSynchronousTimelineSeed(serverId, sessionName, 'http://invalid.example')).toBe(false);

    expect(shouldPrehydrateBeforeServerSwitch(serverId, sessionName, 'https://relay-b.example')).toBe(true);
    expect(shouldPrehydrateBeforeServerSwitch(serverId, sessionName, 'http://invalid.example')).toBe(true);

    // Incognito registration on external relay must NOT mark primary session incognito.
    syncIncognitoTimelineSessions(serverId, [{ name: sessionName, incognito: true }], 'https://relay-b.example');
    expect(__getTimelineCacheForTests(`${serverId}:${sessionName}`)).toHaveLength(1);
    forgetIncognitoTimelineSessions(serverId, sessionName, 'https://relay-b.example');
    expect(__getTimelineCacheForTests(`${serverId}:${sessionName}`)).toHaveLength(1);

    // ensureTimelineSeededBeforeSwitch forwards externalRelayOrigin (never hits primary seed).
    const seeded = await ensureTimelineSeededBeforeSwitch(serverId, sessionName, {
      externalRelayOrigin: 'https://relay-b.example',
      timeoutMs: 80,
    });
    expect(seeded).toBe(false);
  });

  it('P2-06: loadMessageContext aborts without committing when timelineCacheEpoch changes mid-flight', async () => {
    let resolveBefore!: (value: unknown) => void;
    fetchHistorySpy.mockImplementationOnce(() => new Promise((resolve) => { resolveBefore = resolve; }));

    let seen: TimelineEvent[] = [];
    let loadCtx!: (target: { eventId: string; ts: number }) => Promise<boolean>;
    function Probe() {
      const t = useTimeline('deck_ctx', null, 'srv-ctx', { isActiveSession: true });
      seen = t.events;
      loadCtx = t.loadMessageContext;
      return null;
    }
    render(h(Probe));

    let ctxPromise!: Promise<boolean>;
    act(() => {
      ctxPromise = loadCtx({ eventId: 'anchor-1', ts: 500 });
    });
    await waitFor(() => expect(fetchHistorySpy).toHaveBeenCalledTimes(1));

    // Bump timelineCacheEpoch (simulates account cleanup / cache reset mid-flight).
    __resetTimelineCacheForTests();
    resolveBefore({ events: [makeEvent('deck_ctx', 'anchor-1', 'stale context', 500, 1)], hasMore: false, epoch: 1 });
    const committed = await ctxPromise;
    expect(committed).toBe(false);
    expect(seen).toEqual([]);
  });

  it('P2-06: empty-history retry timer aborts when timelineCacheEpoch changes before firing', async () => {
    vi.useFakeTimers();
    let handler: ((msg: ServerMessage) => void) | undefined;
    const sendForward = vi.fn(() => 'req-h1');
    const ws = {
      connected: true,
      onMessage: (fn: typeof handler) => { handler = fn; return () => { handler = undefined; }; },
      sendTimelineHistoryRequest: sendForward,
    } as unknown as WsClient;

    function Probe() {
      useTimeline('deck_retry_fence', ws, 'srv-retry', { isActiveSession: true });
      return null;
    }
    render(h(Probe));
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    const callsBefore = sendForward.mock.calls.length;

    // Trigger empty history response which schedules a 1s retry timer.
    act(() => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName: 'deck_retry_fence',
        epoch: 1,
        events: [],
        hasMore: false,
      } as ServerMessage);
    });

    // Bump timelineCacheEpoch before the 1s retry fires.
    __resetTimelineCacheForTests();
    await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
    expect(sendForward.mock.calls.length).toBe(callsBefore);
  });

  it('P2-07: __resetTimelineCacheForTests clears seedPrewarmInFlightByKey so subsequent prewarm runs fresh', async () => {
    let resolveFirst!: (val: unknown) => void;
    fetchHistorySpy
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ events: [makeEvent('deck_pw', 'pw-2', 'fresh', 200, 2)], epoch: 1, hasMore: false });

    const first = prewarmTimelineSeedsFromHttp([{ serverId: 'srv-pw', sessionId: 'deck_pw' }]);
    expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

    __resetTimelineCacheForTests();
    const second = prewarmTimelineSeedsFromHttp([{ serverId: 'srv-pw', sessionId: 'deck_pw' }]);
    await waitFor(() => expect(fetchHistorySpy).toHaveBeenCalledTimes(2));

    resolveFirst({ events: [makeEvent('deck_pw', 'pw-1', 'stale', 100, 1)], epoch: 1, hasMore: false });
    await Promise.all([first, second]);
  });
});
