/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/preact';
import { h, render as preactRender, options as preactOptions } from 'preact';
import type { ServerMessage, TimelineEvent, WsClient } from '../src/ws-client.js';
import { TIMELINE_CURSOR_DIRECTIONS, TIMELINE_MESSAGES, TIMELINE_RESPONSE_STATUS } from '../../shared/timeline-protocol.js';
import { TIMELINE_DETAIL_ERROR_REASONS, TIMELINE_HISTORY_ERROR_REASONS } from '../../shared/timeline-history-errors.js';
import { TimelineDB } from '../src/timeline-db.js';
import { mergeTimelineEvents } from '../../src/shared/timeline/merge.js';
import { spyOnStorageMethods } from './storage-spy.js';
const fetchHistorySpy = vi.hoisted(() => vi.fn());
const fetchTextTailSpy = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchHistorySpy,
  fetchTimelineTextTailHttp: fetchTextTailSpy,
}));
import {
  __clearPersistedTimelineSnapshotsForTests,
  __computeTimelineSnapshotFingerprintForTests,
  __flushTimelineSnapshotsBeforeFreezeForTests,
  __isSameSnapshotEventForTests,
  __getTimelineCacheForTests,
  __getVerifiedTimelineCursorForTests,
  __getUnverifiedLiveEventIdsForTests,
  __getTimelineCacheKeysForTests,
  __getTimelineSnapshotBookkeepingKeysForTests,
  __mergeTimelineEventsForTests,
  __getSharedTimelineBaseForTests,
  __resetLocalHistoryPruneStateForTests,
  __resetTimelineCacheForTests,
  __setStaleWindowPeekMinAgeMsForTests,
  __setTimelineCacheForTests,
  __shouldRequestNewerTimelineCursorForTests,
  getCachedTimelineEvents,
  ingestTimelineEventForCache,
  pruneIdleTimelineCaches,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import {
  getTimelineStore,
  getTimelineStoreKeys,
  hasTimelineStoreSubscribers,
  peekTimelineStore,
} from '../src/stores/timeline-store.js';
import { isTimelineHistoryCanonicalOrdered } from '../src/timeline/timeline-history-meta.js';

function makeEvents(sessionId: string, count: number): TimelineEvent[] {
  return Array.from({ length: count }, (_, idx) => ({
    eventId: `${sessionId}-${idx}`,
    sessionId,
    ts: idx,
    epoch: 1,
    seq: idx,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text: `${sessionId}-${idx}` },
  }));
}

async function flushMicrotasks(count = 6): Promise<void> {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

async function flushPrePaintUpdates(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

async function drainQueuedPassiveFrames(queuedPassiveFrames: Array<(timestamp: number) => void>): Promise<void> {
  while (queuedPassiveFrames.length > 0) {
    const pending = queuedPassiveFrames.splice(0);
    for (const callback of pending) callback(performance.now());
    await flushPrePaintUpdates();
  }
}

type RawPreactHarness = {
  container: HTMLDivElement;
  queuedPassiveFrames: Array<(timestamp: number) => void>;
  cleanup: () => void;
};

function createRawPreactHarness(): RawPreactHarness {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const queuedPassiveFrames: Array<(timestamp: number) => void> = [];
  const previousRequestAnimationFrame = preactOptions.requestAnimationFrame;
  preactOptions.requestAnimationFrame = ((callback: (timestamp: number) => void) => {
    queuedPassiveFrames.push(callback);
    return queuedPassiveFrames.length;
  }) as typeof preactOptions.requestAnimationFrame;
  return {
    container,
    queuedPassiveFrames,
    cleanup: () => {
      preactRender(null, container);
      container.remove();
      preactOptions.requestAnimationFrame = previousRequestAnimationFrame;
    },
  };
}

describe('useTimeline window-isolated cache bounds', () => {
  beforeEach(() => {
    // These fixtures seed ancient cache rows and count history requests; the stale-window tail peek has its own tests.
    __setStaleWindowPeekMinAgeMsForTests(Infinity);
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    cleanup();
    fetchHistorySpy.mockReset();
    fetchTextTailSpy.mockReset();
    fetchHistorySpy.mockResolvedValue(null);
    fetchTextTailSpy.mockResolvedValue(null);
  });

  afterEach(() => {
    __setStaleWindowPeekMinAgeMsForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('never evicts one chat window when many peer windows become active', () => {
    for (let i = 0; i < 13; i++) {
      __setTimelineCacheForTests(`server:s${i}`, makeEvents(`s${i}`, 100));
    }

    const keys = __getTimelineCacheKeysForTests();
    expect(keys).toHaveLength(13);
    expect(keys).toContain('server:s0');
    expect(keys).toContain('server:s12');
  });

  it('never spends one chat window cache budget on another window', () => {
    __setTimelineCacheForTests('server:a', makeEvents('a', 4000));
    __setTimelineCacheForTests('server:b', makeEvents('b', 4000));
    __setTimelineCacheForTests('server:c', makeEvents('c', 4000));
    __setTimelineCacheForTests('server:d', makeEvents('d', 4000));

    const keys = __getTimelineCacheKeysForTests();
    expect(keys).toHaveLength(4);
    expect(keys).toContain('server:a');
    expect(keys).toContain('server:b');
    expect(keys).toContain('server:c');
    expect(keys).toContain('server:d');
    // Text and detail rows have independent bounded tails.  The cache keeps
    // the 2,000-event detail window plus the 300-event text window and pin
    // context, so tool bursts cannot evict conversation text.
    expect(__getTimelineCacheForTests('server:a')?.length).toBeLessThanOrEqual(2_361);
    expect(__getTimelineCacheForTests('server:d')?.length).toBeLessThanOrEqual(2_361);
  });

  it('keeps text visible when a 288-event tool burst shares the history window', () => {
    const text: TimelineEvent = {
      eventId: 'text-before-tools',
      sessionId: 'mixed',
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'conversation text' },
    };
    const tools = Array.from({ length: 288 }, (_, index) => ({
      eventId: `tool-${index}`,
      sessionId: 'mixed',
      ts: index + 2,
      epoch: 1,
      seq: index + 2,
      source: 'daemon' as const,
      confidence: 'high' as const,
      type: (index === 287 ? 'tool.call' : 'tool.result') as TimelineEvent['type'],
      payload: {
        toolCallId: `call-${index}`,
        status: index === 287 ? 'running' : 'complete',
        output: 'x'.repeat(1024),
      },
    } satisfies TimelineEvent));

    const merged = __mergeTimelineEventsForTests(tools, [text], 300);
    expect(merged.some((event) => event.eventId === text.eventId)).toBe(true);
    expect(merged.filter((event) => event.type === 'tool.call' || event.type === 'tool.result')).toHaveLength(288);
    expect(merged.find((event) => event.eventId === text.eventId)?.payload.text).toBe('conversation text');
  });

  it('keeps snapshot bookkeeping independent when peer-window count exceeds the old cap', () => {
    for (let i = 0; i < 13; i++) {
      __setTimelineCacheForTests(`server:s${i}`, makeEvents(`s${i}`, 100));
    }

    expect(__getTimelineCacheKeysForTests()).toContain('server:s0');
    expect(__getTimelineSnapshotBookkeepingKeysForTests()).toContain('server:s0');
    expect(__getTimelineSnapshotBookkeepingKeysForTests()).toContain('server:s12');
  });

  it('uses this tab/webview session cache before a conflicting durable snapshot', () => {
    const sessionName = `deck_window_local_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    const durable = makeEvents(sessionName, 1).map((event) => ({
      ...event,
      payload: { text: 'other tab durable snapshot' },
    }));
    const thisWindow = makeEvents(sessionName, 1).map((event) => ({
      ...event,
      payload: { text: 'this window snapshot' },
    }));
    localStorage.setItem(`rcc_timeline_snapshot:${cacheKey}`, JSON.stringify(durable));
    sessionStorage.setItem(`rcc_timeline_snapshot:${cacheKey}`, JSON.stringify(thisWindow));

    function Probe() {
      const timeline = useTimeline(sessionName, null, 'srv');
      return h('div', { 'data-testid': 'window-local-seed' },
        timeline.events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));
    expect(screen.getByTestId('window-local-seed').textContent).toBe('this window snapshot');
  });

  it.each(['session', 'local'])('heals stable send duplicates on the first offline %s snapshot paint, without collapsing intentional repeats', (tier) => {
    const sessionName = `deck_cached_identity_${tier}`;
    const cacheKey = `srv:${sessionName}`;
    const rows = makeEvents(sessionName, 4).map((event, index) => ({
      ...event, type: 'user.message' as const,
      payload: { text: 'Intentional same body', allowDuplicate: true, commandId: index < 3 ? 'one-send' : 'another-send' },
    }));
    (tier === 'session' ? sessionStorage : localStorage).setItem(`rcc_timeline_snapshot:${cacheKey}`, JSON.stringify(rows));
    function Probe() {
      const timeline = useTimeline(sessionName, null, 'srv');
      return h('div', { 'data-testid': 'cold-identity' }, String(timeline.events.length));
    }
    render(h(Probe));
    // No socket, awaited request or effect flush may be needed to heal first paint.
    expect(screen.getByTestId('cold-identity').textContent).toBe('2');
  });

  it('prefers this window raw-key seed over another window durable scoped seed', () => {
    const sessionName = `deck_window_scope_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    const peerScoped = makeEvents(sessionName, 1).map((event) => ({
      ...event,
      payload: { text: 'peer scoped cache' },
    }));
    const ownRaw = makeEvents(sessionName, 1).map((event) => ({
      ...event,
      payload: { text: 'own raw cache' },
    }));
    localStorage.setItem(`rcc_timeline_snapshot:${cacheKey}`, JSON.stringify(peerScoped));
    sessionStorage.setItem(`rcc_timeline_snapshot:${sessionName}`, JSON.stringify(ownRaw));

    function Probe({ serverId }: { serverId: string | null }) {
      const timeline = useTimeline(sessionName, null, serverId);
      return h('div', { 'data-testid': 'window-local-raw-seed' },
        timeline.events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    const view = render(h(Probe, { serverId: null }));
    view.rerender(h(Probe, { serverId: 'srv' }));
    expect(screen.getByTestId('window-local-raw-seed').textContent).toBe('own raw cache');
  });

  it('does not collapse paged history back to the initial window on a realtime event', () => {
    const sessionName = `deck_paged_realtime_${Date.now()}`;
    const history = makeEvents(sessionName, 600);
    __setTimelineCacheForTests(sessionName, history);

    ingestTimelineEventForCache({
      eventId: `${sessionName}-live`,
      sessionId: sessionName,
      ts: 601,
      epoch: 1,
      seq: 601,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'new live turn' },
    });

    const retained = __getTimelineCacheForTests(sessionName);
    expect(retained).toHaveLength(601);
    expect(retained?.[0]?.eventId).toBe(`${sessionName}-0`);
    expect(retained?.at(-1)?.eventId).toBe(`${sessionName}-live`);
  });

  it('keeps every expanded text row when the realtime merge uses the wide detail window', () => {
    const sessionName = `deck_expanded_text_realtime_${Date.now()}`;
    const history = makeEvents(sessionName, 600);
    const live = {
      eventId: `${sessionName}-live`,
      sessionId: sessionName,
      ts: 601,
      epoch: 1,
      seq: 601,
      source: 'daemon' as const,
      confidence: 'high' as const,
      type: 'assistant.text' as const,
      payload: { text: 'new live turn' },
    } satisfies TimelineEvent;

    // This is the direct counterexample for the P0 regression: a paged
    // 600-row text window must not be reduced to MAX_TEXT_MEMORY_EVENTS (300)
    // merely because one realtime row arrives.
    const merged = __mergeTimelineEventsForTests(history, [live], 2000);
    expect(merged).toHaveLength(601);
    expect(merged[0]?.eventId).toBe(`${sessionName}-0`);
    expect(merged.at(-1)?.eventId).toBe(`${sessionName}-live`);
  });

  it('keeps the text tail when expanded text and tool detail exceed one window budget', () => {
    const sessionName = `deck_budgeted_text_priority_${Date.now()}`;
    const text = makeEvents(sessionName, 2000);
    const tools = Array.from({ length: 2000 }, (_, index) => ({
      eventId: `${sessionName}-tool-${index}`,
      sessionId: sessionName,
      ts: 3000 + index,
      epoch: 1,
      seq: 3000 + index,
      source: 'daemon' as const,
      confidence: 'high' as const,
      type: 'tool.result' as const,
      payload: { output: `tool-${index}` },
    } satisfies TimelineEvent));

    const merged = __mergeTimelineEventsForTests(text, tools, 2000);
    expect(merged).toHaveLength(2361);
    expect(merged.filter((event) => event.type === 'assistant.text')).toHaveLength(2000);
    expect(merged.filter((event) => event.type === 'tool.result')).toHaveLength(361);
    expect(merged[0]?.eventId).toBe(`${sessionName}-0`);
    expect(merged.at(-1)?.eventId).toBe(`${sessionName}-tool-1999`);
  });

  it('pushes cache updates to already-mounted hooks for the same session', async () => {
    function Probe({ name }: { name: string }) {
      const { events } = useTimeline('deck_sub_codex', null, 'srv');
      return h('div', { 'data-testid': name }, String(events.length));
    }

    render(
      h('div', null,
        h(Probe, { name: 'card' }),
        h(Probe, { name: 'window' }),
      ),
    );

    expect(screen.getByTestId('card').textContent).toBe('0');
    expect(screen.getByTestId('window').textContent).toBe('0');

    await act(async () => {
      __setTimelineCacheForTests('srv:deck_sub_codex', makeEvents('deck_sub_codex', 3));
    });

    expect(screen.getByTestId('card').textContent).toBe('3');
    expect(screen.getByTestId('window').textContent).toBe('3');
  });

  it('seeds events synchronously from the memory cache on first paint (no blank flash)', () => {
    // Regression test for "本地缓存还是没有立即显示" — useTimeline used to
    // initialise `events` to `[]` and only fill it from cache in a useEffect
    // that runs AFTER the first paint, so a fresh mount painted a blank pane
    // before flashing the cached messages in. Seeding from memCache in the
    // useState initialiser closes that gap.
    __setTimelineCacheForTests('srv:deck_sub_seeded', makeEvents('deck_sub_seeded', 7));

    function Probe() {
      const { events, loading } = useTimeline('deck_sub_seeded', null, 'srv');
      return h(
        'div',
        {
          'data-testid': 'probe',
          'data-loading': String(loading),
        },
        String(events.length),
      );
    }

    render(h(Probe));

    // FIRST PAINT must already show the cached events, NOT 0.
    const probe = screen.getByTestId('probe');
    expect(probe.textContent).toBe('7');
    // Loading flag must start false when the seed had data (so consumers
    // that gate on `loading` don't show a spinner over the just-painted
    // content).
    expect(probe.getAttribute('data-loading')).toBe('false');
  });

  it('seeds events synchronously from the localStorage tail snapshot on first paint', () => {
    // Sibling of the memCache seed test, covering the cold-process case:
    // after a full page refresh memCache is empty (module-scope) so the
    // synchronous seed has to fall back to the localStorage tail. Without
    // this path the user sees a blank pane between paint #1 and the
    // bootstrap effect's first setEvents.
    const events = makeEvents('deck_sub_persisted', 4);
    localStorage.setItem(
      'rcc_timeline_snapshot:srv:deck_sub_persisted',
      JSON.stringify(events),
    );

    function Probe() {
      const { events: seen, loading } = useTimeline('deck_sub_persisted', null, 'srv');
      return h(
        'div',
        {
          'data-testid': 'probe',
          'data-loading': String(loading),
        },
        String(seen.length),
      );
    }

    render(h(Probe));

    const probe = screen.getByTestId('probe');
    expect(probe.textContent).toBe('4');
    expect(probe.getAttribute('data-loading')).toBe('false');
  });

  it('restores in-flight streaming text from the localStorage tail snapshot on first paint', () => {
    const sessionName = `deck_sub_streaming_refresh_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    localStorage.setItem(
      `rcc_timeline_snapshot:${serverId}:${sessionName}`,
      JSON.stringify([{
        eventId: `${sessionName}-assistant`,
        sessionId: sessionName,
        ts: 1,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'partial answer before refresh', streaming: true },
      } satisfies TimelineEvent]),
    );

    function Probe() {
      const { events: seen, loading } = useTimeline(sessionName, null, serverId);
      return h(
        'div',
        {
          'data-testid': 'probe',
          'data-loading': String(loading),
        },
        seen.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    render(h(Probe));

    const probe = screen.getByTestId('probe');
    expect(probe.textContent).toBe('partial answer before refresh');
    expect(probe.getAttribute('data-loading')).toBe('false');
  });

  it('force refresh re-reads the localStorage tail snapshot when IndexedDB has no events', async () => {
    const sessionName = `deck_force_snapshot_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;

    function Probe() {
      const timeline = useTimeline(sessionName, null, serverId);
      return h(
        'button',
        {
          type: 'button',
          'data-testid': 'probe',
          onClick: timeline.forceRefresh,
        },
        timeline.events.map((event) => String(event.payload.text ?? '')).join('|') || 'empty',
      );
    }

    render(h(Probe));
    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('empty');
    });

    localStorage.setItem(
      `rcc_timeline_snapshot:${serverId}:${sessionName}`,
      JSON.stringify([{
        eventId: `${sessionName}-recovered`,
        sessionId: sessionName,
        ts: 2,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'local snapshot recovered by force sync', streaming: true },
      } satisfies TimelineEvent]),
    );

    await act(async () => {
      screen.getByTestId('probe').click();
      await flushMicrotasks();
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('local snapshot recovered by force sync');
    });
  });

  it('self-heals an unmatched running tool when the authoritative session is already idle', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_stale_tool_${Date.now()}`;
    const serverId = `srv-stale-${Date.now()}`;
    __setTimelineCacheForTests(`${serverId}:${sessionName}`, [{
      eventId: `${sessionName}-tool-call`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.call',
      payload: { toolCallId: 'delegation-reply-stuck', name: 'delegation_reply' },
    }]);
    fetchHistorySpy.mockResolvedValue({
      events: [],
      epoch: 1,
      hasMore: false,
      nextCursor: null,
    });
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest: vi.fn(() => 'history-stale-tool'),
    } as unknown as WsClient;

    function Probe({ state }: { state: string }) {
      const timeline = useTimeline(sessionName, ws, serverId, {
        authoritativeSessionState: state,
      });
      return h('div', { 'data-testid': 'stale-tool-probe' }, String(timeline.events.length));
    }

    const view = render(h(Probe, { state: 'running' }));
    await act(async () => { await flushMicrotasks(); });
    expect(fetchHistorySpy).not.toHaveBeenCalled();

    view.rerender(h(Probe, { state: 'idle' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
    });

    expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
    expect(fetchHistorySpy).toHaveBeenCalledWith(
      serverId,
      sessionName,
      expect.objectContaining({ afterTs: undefined, limit: 200 }),
    );
  });

  it('does not self-heal an idle timeline after the matching tool result arrived', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_settled_tool_${Date.now()}`;
    const serverId = `srv-settled-${Date.now()}`;
    __setTimelineCacheForTests(`${serverId}:${sessionName}`, [
      {
        eventId: `${sessionName}-tool-call`,
        sessionId: sessionName,
        ts: 1,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { toolCallId: 'delegation-reply-done', name: 'delegation_reply' },
      },
      {
        eventId: `${sessionName}-tool-result`,
        sessionId: sessionName,
        ts: 2,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.result',
        payload: { toolCallId: 'delegation-reply-done', status: 'succeeded' },
      },
    ]);
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest: vi.fn(() => 'history-settled-tool'),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws, serverId, {
        authoritativeSessionState: 'idle',
      });
      return h('div', { 'data-testid': 'settled-tool-probe' }, String(timeline.events.length));
    }

    render(h(Probe));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();
    });

    expect(fetchHistorySpy).not.toHaveBeenCalled();
  });

  it('inactive sessions still load IDB history after a short stagger (not just visible ones)', async () => {
    // Regression: SubSessionCard previews and hidden tabs went empty
    // after commit 90cd30ec gated path-3 behind isActiveSession.
    // Commit 90cd30ec gated path-3 IDB load behind `isActiveSession` and
    // deferred inactive instances to `requestIdleCallback` with a 500ms
    // fallback — and cancelled the pending handle on every effect cleanup.
    // Under real-world dep churn (ws (re)connect, callback identity flips)
    // the cancel-then-reschedule loop never resolved, so non-active
    // chat windows showed empty history forever.
    //
    // This test mounts a useTimeline instance with isActiveSession=false,
    // advances fake timers past the 80ms stagger, and asserts the IDB
    // history actually surfaces.
    vi.useFakeTimers();
    const sessionName = `deck_inactive_load_${Date.now()}`;
    const serverId = `srv-inactive-${Date.now()}`;
    const stored: TimelineEvent[] = [{
      eventId: `${sessionName}-stored-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'inactive history is loaded too' },
    }];

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(stored);

    function Probe() {
      const { events } = useTimeline(sessionName, null, serverId, {
        // Crucial: inactive, like a SubSessionCard / hidden tab.
        isActiveSession: false,
      });
      return h(
        'div',
        { 'data-testid': 'inactive-probe' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    render(h(Probe));
    // Sanity: synchronous render is empty (no memCache or localStorage seed
    // for this session) — proves the IDB path is what loads the history.
    expect(screen.getByTestId('inactive-probe').textContent).toBe('');

    // Advance past the 80ms stagger. After this the load() should run,
    // open IDB, getLastSeqAndEpoch, getRecentEvents, and setEvents.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
    });

    expect(screen.getByTestId('inactive-probe').textContent).toBe('inactive history is loaded too');
  });

  function makeStoredEvent(sessionName: string, text: string): TimelineEvent {
    return {
      eventId: `${sessionName}-stored-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text },
    };
  }

  async function renderRestoredProbe(sessionName: string, serverId: string, testId: string) {
    function Probe() {
      const { events } = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return h('div', { 'data-testid': testId }, String(events.length));
    }
    render(h(Probe));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await flushMicrotasks();
    });
  }

  it('trims the local store to the retention bound once a restore proves it readable', async () => {
    // Nothing pruned this store before — pruneOldEvents existed but only tests
    // called it — so IndexedDB grew for the life of the install and every open
    // paid for the whole thing. Older history stays available from the daemon.
    vi.useFakeTimers();
    __resetLocalHistoryPruneStateForTests();
    const sessionName = `deck_prune_${Date.now()}`;
    const serverId = `srv-prune-${Date.now()}`;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents')
      .mockResolvedValue([makeStoredEvent(sessionName, 'restored')]);
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    const pruneSpy = vi.spyOn(TimelineDB.prototype, 'pruneOldEvents')
      .mockResolvedValue({ deleted: 0, done: true });

    await renderRestoredProbe(sessionName, serverId, 'prune-probe');

    // Nothing may be deleted while the app is still painting. The first version
    // swept immediately after each restore, so a dozen sessions mounting
    // together queued a dozen large readwrite transactions ahead of everyone's
    // reads on the shared connection, and chats opened blank and hung on
    // "local cache". Reclaiming space has no deadline; a paint does.
    expect(pruneSpy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();
    });

    expect(pruneSpy).toHaveBeenCalledWith(
      `${serverId}:${sessionName}`,
      1000,
      expect.objectContaining({ maxDeletions: expect.any(Number) }),
    );
    // The retention must stay above the page the first paint reads, or every
    // restore would come back truncated.
    const [, keepCount, opts] = pruneSpy.mock.calls[0]!;
    expect(keepCount).toBeGreaterThan(300);
    // And each sweep must be bounded, so one transaction can never monopolise
    // the connection the way the unbounded version did.
    expect((opts as { maxDeletions: number }).maxDeletions).toBeLessThanOrEqual(2_000);
  });

  it('drains legacy last-value signals out of the conversation store, before trimming it', async () => {
    // The v2 split routes NEW signals to their own store but rewrites no
    // existing row, so everything recorded before the upgrade stays in
    // `events`. `session.state` alone is ~67% of recorded events and the
    // last-value group ~84%, which is enough to fill the bounded window the
    // first paint reads and open the pane with no messages in it.
    //
    // Retention cannot fix that on its own: `pruneOldEvents` keeps the newest
    // N by timestamp with no idea what a row IS, so it will happily retain
    // 1000 unrenderable signals. The drain has to run, and has to run first.
    vi.useFakeTimers();
    __resetLocalHistoryPruneStateForTests();
    const sessionName = `deck_drain_${Date.now()}`;
    const serverId = `srv-drain-${Date.now()}`;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents')
      .mockResolvedValue([makeStoredEvent(sessionName, 'restored')]);
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(false);
    const drainSpy = vi.spyOn(TimelineDB.prototype, 'drainLegacySignals')
      .mockResolvedValue({ deleted: 0, done: true });
    const pruneSpy = vi.spyOn(TimelineDB.prototype, 'pruneOldEvents')
      .mockResolvedValue({ deleted: 0, done: true });

    await renderRestoredProbe(sessionName, serverId, 'drain-probe');

    // Same deadline rule as the trim: reclaiming space must never precede a paint.
    expect(drainSpy).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();
    });

    expect(drainSpy).toHaveBeenCalledWith(
      `${serverId}:${sessionName}`,
      expect.objectContaining({ maxDeletions: expect.any(Number) }),
    );
    // Bounded, for the same reason the trim is: one shared connection.
    const [, drainOpts] = drainSpy.mock.calls[0]!;
    expect((drainOpts as { maxDeletions: number }).maxDeletions).toBeLessThanOrEqual(2_000);
    // Order matters — trimming a window that is still 84% signals just retains
    // the signals and leaves the pane blank.
    expect(drainSpy.mock.invocationCallOrder[0]!)
      .toBeLessThan(pruneSpy.mock.invocationCallOrder[0]!);
  });

  it('never deletes local history while the store is degraded to memory-only', async () => {
    // A memory-only DB cannot report what is actually on disk, so a delete
    // issued against it is a delete issued blind. This file has destroyed local
    // history once already by deleting on an assumption (migrateRawToScoped).
    vi.useFakeTimers();
    __resetLocalHistoryPruneStateForTests();
    const sessionName = `deck_prune_degraded_${Date.now()}`;
    const serverId = `srv-prune-degraded-${Date.now()}`;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents')
      .mockResolvedValue([makeStoredEvent(sessionName, 'restored')]);
    vi.spyOn(TimelineDB.prototype, 'memoryOnly', 'get').mockReturnValue(true);
    const pruneSpy = vi.spyOn(TimelineDB.prototype, 'pruneOldEvents')
      .mockResolvedValue({ deleted: 0, done: true });

    await renderRestoredProbe(sessionName, serverId, 'prune-degraded-probe');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      await flushMicrotasks();
    });

    expect(pruneSpy).not.toHaveBeenCalled();
  });

  it('inactive load survives effect-cleanup dep churn', async () => {
    // Hardening regression. Even if React re-runs the bootstrap effect
    // (which would have cancelled the pending requestIdleCallback in the
    // old code), the new staggered setTimeout must NOT be cancelled and
    // the IDB load must still surface for the now-current closure.
    vi.useFakeTimers();
    const sessionName = `deck_inactive_dep_churn_${Date.now()}`;
    const serverId = `srv-churn-${Date.now()}`;
    const stored: TimelineEvent[] = [{
      eventId: `${sessionName}-stored-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'survived dep churn' },
    }];

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(stored);

    // Stub WsClient whose `connected` we'll flip between renders. The
    // bootstrap effect deps include `wsConnected`, so each flip re-runs
    // the effect and the old code would cancel the pending idle handle.
    let connectedState = false;
    const ws: WsClient = {
      get connected() { return connectedState; },
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest: () => 'history-churn',
    } as unknown as WsClient;

    function Probe({ rev }: { rev: number }) {
      const { events } = useTimeline(sessionName, ws, serverId, {
        isActiveSession: false,
      });
      return h(
        'div',
        { 'data-testid': 'churn-probe', 'data-rev': String(rev) },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    const { rerender } = render(h(Probe, { rev: 0 }));

    // Churn the deps before the stagger expires — flip wsConnected so the
    // effect re-runs and the old cleanup would have cancelled the pending
    // load. The new code does NOT cancel, so the load still fires.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    connectedState = true;
    rerender(h(Probe, { rev: 1 }));
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20);
    });
    connectedState = false;
    rerender(h(Probe, { rev: 2 }));
    await act(async () => {
      await flushMicrotasks();
    });

    // Let the latest effect's 80ms inactive stagger and async IDB read settle.
    // Coverage instrumentation can delay effect scheduling enough that a
    // single fixed advance races the assertion.
    for (let attempt = 0; attempt < 6 && screen.getByTestId('churn-probe').textContent !== 'survived dep churn'; attempt += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
        await flushMicrotasks();
      });
    }

    expect(screen.getByTestId('churn-probe').textContent).toBe('survived dep churn');
  });

  it('cold-cache inactive sessions do not fan out daemon or HTTP history requests', async () => {
    // SubSessionCard previews and hidden tabs can mount dozens of inactive
    // timelines immediately after /sub-sessions returns. If cold-cache
    // inactive hooks force daemon + HTTP history, first paint and browser
    // tab resume both turn into an N-session network fan-out. Cold inactive
    // hooks should read local caches only; the network path runs when that
    // session actually becomes active.
    vi.useFakeTimers();
    const sessionName = `deck_cold_inactive_${Date.now()}`;
    const serverId = `srv-cold-${Date.now()}`;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-cold-inactive');
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    // Cold IDB: open succeeds, getLastSeqAndEpoch returns null (no rows).
    // This drives the bootstrap effect into the `else` branch of path 3.
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);

    function Probe({ active }: { active: boolean }) {
      const { events, loading } = useTimeline(sessionName, ws, serverId, {
        isActiveSession: active,
      });
      return h(
        'div',
        { 'data-testid': 'cold-probe', 'data-loading': String(loading) },
        String(events.length),
      );
    }

    const { rerender } = render(h(Probe, { active: false }));

    // Wait out the inactive 80ms stagger so the cold-IDB branch runs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
      await flushMicrotasks();
    });

    expect(screen.getByTestId('cold-probe').getAttribute('data-loading')).toBe('false');
    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(fetchHistorySpy).not.toHaveBeenCalled();

    rerender(h(Probe, { active: true }));
    await act(async () => {
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });

    expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200);
    expect(fetchHistorySpy).toHaveBeenCalled();
  });

  it('bootstraps a cold visible chat window while it is not the focused window', async () => {
    // Regression: after a browser reload, a visible floating chat could be
    // unfocused. It was treated like a passive preview card, so both daemon and
    // HTTP history were skipped. Sending a new message supplied the first live
    // row, after which Load more finally became usable. Real chat surfaces must
    // independently fetch their newest window; preview cards retain the
    // no-fan-out behavior covered above.
    vi.useFakeTimers();
    const sessionName = `deck_visible_inactive_${Date.now()}`;
    const serverId = `srv-visible-${Date.now()}`;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-visible-inactive');
    let handler: ((message: ServerMessage) => void) | null = null;
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (message: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    fetchHistorySpy.mockResolvedValue({ events: [], epoch: 1, hasMore: false, nextCursor: null });

    function Probe() {
      const timeline = useTimeline(sessionName, ws, serverId, {
        isActiveSession: false,
        isVisible: true,
        bootstrapWhenVisible: true,
      });
      return h('div', { 'data-testid': 'visible-inactive-probe' },
        timeline.events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
    });

    expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200);
    expect(fetchHistorySpy).toHaveBeenCalled();

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: 'history-visible-inactive',
        epoch: 1,
        events: makeEvents(sessionName, 1).map((event) => ({
          ...event,
          payload: { text: 'restored without sending a message' },
        })),
      } as ServerMessage);
      await flushMicrotasks();
    });

    expect(screen.getByTestId('visible-inactive-probe').textContent)
      .toContain('restored without sending a message');
  });

  it('does not walk older pages before first paint when the visible pane is cold', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_visible_cold_bound_${Date.now()}`;
    const serverId = `srv-visible-cold-bound-${Date.now()}`;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-visible-cold-bound');
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    fetchHistorySpy.mockResolvedValue({
      events: makeEvents(sessionName, 200),
      epoch: 1,
      hasMore: true,
      nextCursor: { epoch: 1, beforeTs: 0, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
    });

    function Probe() {
      const timeline = useTimeline(sessionName, ws, serverId, {
        isActiveSession: false,
        isVisible: true,
        bootstrapWhenVisible: true,
      });
      return h('div', { 'data-testid': 'visible-cold-bound-probe' }, String(timeline.events.length));
    }

    render(h(Probe));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
      await flushMicrotasks();
      // A capped cold bootstrap must not chain historical pages in the
      // background; one bounded tail is enough for first paint.
      await vi.advanceTimersByTimeAsync(2_000);
      await flushMicrotasks();
    });

    expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('visible-cold-bound-probe').textContent).toBe('200');
  });

  it.each(['scoped', 'raw-fallback', 'split'].flatMap((segment) =>
    ['cache-first', 'live-first'].map((order) => ({ segment, order })),
  ))('restores $segment IDB send identity in $order order without changing disk scope', async ({ segment, order }) => {
    const sessionName = `deck_restore_identity_${segment}_${order}`;
    const cacheKey = `srv:${sessionName}`;
    const old: TimelineEvent = {
      eventId: 'transport-history:old-projection', sessionId: segment === 'scoped' ? cacheKey : sessionName,
      ts: 100, epoch: 0, seq: 1, type: 'user.message', source: 'daemon', confidence: 'high',
      payload: { text: 'Synthetic restored send', commandId: 'one-command', allowDuplicate: true,
        attachments: [{ name: 'synthetic.png' }] },
    };
    const primary: TimelineEvent = { ...old, eventId: 'primary-live', sessionId: sessionName, epoch: 1, seq: 2,
      payload: { text: 'Synthetic restored send', commandId: 'one-command', allowDuplicate: true } };
    const header = makeEvents(cacheKey, 1);
    let release!: (events: TimelineEvent[]) => void;
    const held = new Promise<TimelineEvent[]>((resolve) => { release = resolve; });
    const heldKey = segment === 'scoped' ? cacheKey : sessionName;
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ epoch: 0, seq: 1 });
    const reads = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key) => {
      if (key === heldKey) return held;
      return key === cacheKey && segment === 'split' ? header : [];
    });
    const migrate = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockResolvedValue();
    let handler: ((msg: ServerMessage) => void) | undefined;
    const ws = { connected: true, onMessage: (fn: typeof handler) => { handler = fn; return () => { handler = undefined; }; },
      sendTimelineHistoryRequest: () => 'identity-history' } as unknown as WsClient;
    let seen: TimelineEvent[] = [];
    function Probe({ serverId }: { serverId: string | null }) { seen = useTimeline(sessionName, ws, serverId).events; return null; }
    if (segment === 'scoped') {
      render(h(Probe, { serverId: 'srv' }));
    } else {
      const view = render(h(Probe, { serverId: null }));
      view.rerender(h(Probe, { serverId: 'srv' }));
    }
    await waitFor(() => expect(reads).toHaveBeenCalledWith(heldKey, { limit: 300 }));
    if (order === 'live-first') act(() => handler?.({ type: TIMELINE_MESSAGES.EVENT, event: primary } as ServerMessage));
    await act(async () => { release([old]); await flushMicrotasks(); });
    await waitFor(() => expect(seen.some((event) => event.payload.attachments)).toBe(true));
    act(() => handler?.({ type: TIMELINE_MESSAGES.EVENT, event: primary } as ServerMessage));
    expect(seen.filter((event) => event.type === 'user.message')).toHaveLength(1);
    expect(seen.every((event) => event.sessionId === sessionName)).toBe(true);
    expect(old.sessionId).toBe(segment === 'scoped' ? cacheKey : sessionName);
    if (segment !== 'scoped') expect(migrate).toHaveBeenCalledWith(sessionName, cacheKey, [old]);
  });

  it.each(['session', 'local'] as const)('merges scoped %s snapshot with actual HTTP catchup and manual local reload', async (tier) => {
    const sessionName = `deck_snapshot_http_${tier}`;
    const cacheKey = `srv:${sessionName}`;
    const old: TimelineEvent = { ...makeEvents(cacheKey, 1)[0], type: 'user.message',
      eventId: 'transport-history:old-http', payload: { text: 'Synthetic HTTP send', commandId: 'http-command', allowDuplicate: true } };
    (tier === 'session' ? sessionStorage : localStorage).setItem(`rcc_timeline_snapshot:${cacheKey}`, JSON.stringify([old]));
    const primary = { ...old, sessionId: sessionName, eventId: 'http-primary', epoch: 2, seq: 2 };
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([old]);
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    fetchHistorySpy.mockResolvedValue({ events: [primary], epoch: 2, hasMore: false });
    let seen: TimelineEvent[] = [];
    let refresh = () => {};
    function Probe() { const t = useTimeline(sessionName, null, 'srv'); seen = t.events; refresh = t.forceRefresh; return null; }
    render(h(Probe));
    act(() => refresh());
    await waitFor(() => expect(fetchHistorySpy).toHaveBeenCalled());
    await waitFor(() => expect(seen.some((event) => event.eventId === 'http-primary')).toBe(true));
    expect(seen).toHaveLength(1);
    expect(seen[0].sessionId).toBe(sessionName);
  });

  it('ignores a late old-owner IDB restore after switching server with the same raw session and command', async () => {
    const sessionName = 'deck_restore_old_owner';
    const row = (server: string): TimelineEvent => ({ ...makeEvents(`${server}:${sessionName}`, 1)[0],
      type: 'user.message', payload: { text: server, commandId: 'same-command', allowDuplicate: true } });
    let release!: (rows: TimelineEvent[]) => void;
    const held = new Promise<TimelineEvent[]>((resolve) => { release = resolve; });
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    const reads = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key) => {
      if (key === `server-A:${sessionName}`) return held;
      return key === `server-B:${sessionName}` ? [row('server-B')] : [];
    });
    let seen: TimelineEvent[] = [];
    function Probe({ server }: { server: string }) { seen = useTimeline(sessionName, null, server).events; return null; }
    const view = render(h(Probe, { server: 'server-A' }));
    await waitFor(() => expect(reads).toHaveBeenCalledWith(`server-A:${sessionName}`, { limit: 300 }));
    view.rerender(h(Probe, { server: 'server-B' }));
    await waitFor(() => expect(seen[0]?.payload.text).toBe('server-B'));
    await act(async () => { release([row('server-A')]); await flushMicrotasks(); });
    expect(seen).toHaveLength(1);
    expect(seen[0].payload.text).toBe('server-B');
    expect(seen[0].sessionId).toBe(sessionName);
    expect(__getTimelineCacheForTests(`server-A:${sessionName}`)).toBeUndefined();
  });

  it.each(['deck_owner_identity', 'deck_owner:variant'])('restores only exact known owners and never joins command across servers (%s)', (sessionName) => {
    for (const server of ['server-A', 'server-B']) {
      const key = `${server}:${sessionName}`;
      const own: TimelineEvent = { ...makeEvents(key, 1)[0], type: 'user.message',
        payload: { text: server, commandId: 'same-command', allowDuplicate: true } };
      const foreign = { ...own, eventId: `${server}-foreign`, sessionId: `other-server:${sessionName}` };
      sessionStorage.setItem(`rcc_timeline_snapshot:${key}`, JSON.stringify([own, foreign]));
    }
    const seen = new Map<string, TimelineEvent[]>();
    function Probe({ server }: { server: string }) { seen.set(server, useTimeline(sessionName, null, server).events); return null; }
    render(h('div', null, h(Probe, { server: 'server-A' }), h(Probe, { server: 'server-B' })));
    expect(seen.get('server-A')).toHaveLength(1);
    expect(seen.get('server-B')).toHaveLength(1);
    expect(seen.get('server-A')![0].payload.text).toBe('server-A');
    expect(seen.get('server-B')![0].payload.text).toBe('server-B');
  });

  it('falls back to raw sessionId IDB key when the scoped read is empty (cacheKey scope drift)', async () => {
    // Regression for the scope-drift bug — PR-4 in
    // .imc/discussions/e9dbc48c-dda.md. When the app mounts before
    // `selectedServerId` resolves, WS events get persisted under the
    // bare sessionId. Once serverId resolves, useTimeline reads with
    // the scoped key (`${serverId}:${sessionId}`) and the bare-key
    // events become orphans — invisible to every later read. The
    // fallback re-reads under the raw sessionId and stamps the events
    // back under the scoped key so the user sees their history.
    const sessionName = `deck_scope_drift_${Date.now()}`;
    const serverId = `srv-drift-${Date.now()}`;
    const stored: TimelineEvent[] = [{
      eventId: `${sessionName}-raw-1`,
      sessionId: sessionName, // ← bare sessionId, NOT scoped
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'orphaned history from bare-key write' },
    }];

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    // Scoped key: nothing. Raw key: has the orphaned events.
    const getLastSeqAndEpochSpy = vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch')
      .mockImplementation(async (key: string) => {
        if (key === sessionName) return { seq: 1, epoch: 1 };
        return null;
      });
    const getRecentEventsSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents')
      .mockImplementation(async (key: string) => {
        if (key === sessionName) return stored;
        return [];
      });
    const migrateSpy = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockResolvedValue();

    function Probe({ sid }: { sid: string | null }) {
      const { events } = useTimeline(sessionName, null, sid);
      return h(
        'div',
        { 'data-testid': 'probe-drift' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));

    await waitFor(() => {
      expect(screen.getByTestId('probe-drift').textContent).toBe('orphaned history from bare-key write');
    });

    // Both reads (scoped first, then raw fallback) and migration must
    // have been invoked exactly as designed.
    expect(getLastSeqAndEpochSpy).toHaveBeenCalledWith(`${serverId}:${sessionName}`);
    expect(getLastSeqAndEpochSpy).toHaveBeenCalledWith(sessionName);
    expect(getRecentEventsSpy).toHaveBeenCalledWith(`${serverId}:${sessionName}`, { limit: 300 });
    expect(getRecentEventsSpy).toHaveBeenCalledWith(sessionName, { limit: 300 });
    expect(migrateSpy).toHaveBeenCalledWith(sessionName, `${serverId}:${sessionName}`, stored);
  });

  it('heals a SPLIT-key session: shows scoped + bare segments together (dual-read phase 2)', async () => {
    // run 016f9b5b-c8f M1/V3: when serverId resolves mid-session, some events
    // land under the scoped key and some under the bare sessionId. The cycle-1
    // "raw only if scoped empty" read showed only the scoped segment ("不全").
    // The phase-2 raw merge must surface BOTH and consolidate the bare rows.
    const sessionName = `deck_split_${Date.now()}`;
    const serverId = `srv-split-${Date.now()}`;
    const scopedKey = `${serverId}:${sessionName}`;
    const scopedEvent: TimelineEvent = {
      eventId: `${sessionName}-scoped`, sessionId: scopedKey, ts: 2, epoch: 1, seq: 2,
      source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'scoped segment' },
    };
    const bareEvent: TimelineEvent = {
      eventId: `${sessionName}-bare`, sessionId: sessionName, ts: 1, epoch: 1, seq: 1,
      source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'bare segment' },
    };

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 2, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === scopedKey) return [scopedEvent]; // scoped is NON-empty (the cycle-1 gap)
      if (key === sessionName) return [bareEvent];
      return [];
    });
    const migrateSpy = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockResolvedValue();

    function Probe({ sid }: { sid: string | null }) {
      const { events } = useTimeline(sessionName, null, sid);
      return h(
        'div',
        { 'data-testid': 'probe-split' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));

    // ts-sorted: bare(ts1) then scoped(ts2). The phase-2 merge is async.
    await waitFor(() => {
      expect(screen.getByTestId('probe-split').textContent).toBe('bare segment|scoped segment');
    });
    // The bare segment must be consolidated into the scoped key (no delete).
    expect(migrateSpy).toHaveBeenCalledWith(sessionName, scopedKey, [bareEvent]);
  });

  it('does not migrate from a cancelled bootstrap load on wsConnected flip (CI raw-idb phantom-miss counterexample)', async () => {
    const sessionName = `deck_ws_flip_race_${Date.now()}`;
    const serverId = `srv-ws-flip-${Date.now()}`;
    const scopedKey = `${serverId}:${sessionName}`;
    const rawUserMsg: TimelineEvent = {
      eventId: 'transport-history:old-raw-idb',
      sessionId: sessionName,
      ts: 100,
      epoch: 0,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'raw user message before ws connect' },
    };

    // Simulate real in-place migration semantics: calling migrateRawToScoped removes from raw and puts into scoped.
    let migratedInPlace = false;
    let releaseFirstCursor!: (v: { seq: number; epoch: number } | null) => void;
    const firstCursorHeld = new Promise<{ seq: number; epoch: number } | null>((resolve) => {
      releaseFirstCursor = resolve;
    });
    let scopedCursorCalls = 0;
    let scopedReadCalls = 0;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    const migrateSpy = vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockImplementation(async () => {
      migratedInPlace = true;
    });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => {
      if (key === scopedKey) {
        scopedReadCalls += 1;
        return migratedInPlace ? [{ ...rawUserMsg, sessionId: scopedKey }] : [];
      }
      if (key === sessionName) {
        return migratedInPlace ? [] : [rawUserMsg];
      }
      return [];
    });
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockImplementation(async (key: string) => {
      if (key === scopedKey) {
        scopedCursorCalls += 1;
        // Suspend load() #1 mid-read so wsConnected flips false -> true before load() #1 finishes.
        if (scopedCursorCalls === 1) return firstCursorHeld;
        return migratedInPlace ? { epoch: 0, seq: 1 } : null;
      }
      return migratedInPlace ? null : { epoch: 0, seq: 1 };
    });

    const disconnectedWs = { connected: false, onMessage: () => () => {}, sendTimelineHistoryRequest: vi.fn() } as unknown as WsClient;
    const connectedWs = { connected: true, onMessage: () => () => {}, sendTimelineHistoryRequest: vi.fn() } as unknown as WsClient;

    let seen: TimelineEvent[] = [];
    function Probe({ ws, sid }: { ws: WsClient; sid: string | null }) {
      seen = useTimeline(sessionName, ws, sid, { isActiveSession: true }).events;
      return h('div', { 'data-testid': 'probe-ws-flip' }, seen.map((e) => e.type).join(','));
    }

    const { rerender } = render(h(Probe, { ws: disconnectedWs, sid: null }));
    rerender(h(Probe, { ws: disconnectedWs, sid: serverId }));
    // Wait until load() #1 has read rawKey and is suspended on getLastSeqAndEpoch(scopedKey)
    await waitFor(() => expect(scopedCursorCalls).toBe(1));
    // Cancelled read #1 MUST NOT have fired migrateRawToScoped inside readLocalTimelineMerged!
    expect(migrateSpy).not.toHaveBeenCalled();

    // Flip wsConnected false -> true: cleanup marks load() #1 cancelled and kicks off load() #2
    rerender(h(Probe, { ws: connectedWs, sid: serverId }));
    await waitFor(() => expect(screen.getByTestId('probe-ws-flip').textContent).toBe('user.message'));

    // Release load() #1's suspended promise -> remains a no-op because load() #1 was cancelled
    await act(async () => {
      releaseFirstCursor(null);
      await flushMicrotasks();
    });
    expect(seen.some((e) => e.type === 'user.message')).toBe(true);
    expect(scopedReadCalls).toBeGreaterThanOrEqual(2);
    expect(migrateSpy).toHaveBeenCalledTimes(1);
    expect(migrateSpy).toHaveBeenCalledWith(sessionName, scopedKey, [rawUserMsg]);
  });

  it('recovers via migrationGeneration re-read when concurrent migration moves raw rows to scoped mid-read', async () => {
    const sessionName = `deck_concurrent_mig_read_${Date.now()}`;
    const serverId = `srv-concurrent-mig-${Date.now()}`;
    const scopedKey = `${serverId}:${sessionName}`;
    const rawUserMsg: TimelineEvent = {
      eventId: 'concurrent-mig-user-1',
      sessionId: sessionName,
      ts: 50,
      epoch: 0,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'migrated concurrently during read' },
    };

    // Model IDB's single-row primary-key (eventId) semantics in-memory so migrateRawToScoped
    // removes rows from rawSessionId when moving them into scopedKey.
    const byEventId = new Map<string, TimelineEvent>([[rawUserMsg.eventId, rawUserMsg]]);
    const origMigrate = TimelineDB.prototype.migrateRawToScoped;
    let triggeredConcurrentMigration = false;
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockImplementation(async function (this: TimelineDB, rawId, targetKey, events) {
      await origMigrate.call(this, rawId, targetKey, events);
      for (const e of events) {
        const cur = byEventId.get(e.eventId);
        if (cur) byEventId.set(e.eventId, { ...cur, sessionId: targetKey });
      }
    });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async function (this: TimelineDB, key: string) {
      const rows = [...byEventId.values()].filter((e) => e.sessionId === key).sort((a, b) => a.ts - b.ts);
      if (key === sessionName && !triggeredConcurrentMigration) {
        triggeredConcurrentMigration = true;
        // Concurrent in-place migration commits right before the fallback rawKey read sees its data!
        await this.migrateRawToScoped(sessionName, scopedKey, [rawUserMsg]);
        return [...byEventId.values()].filter((e) => e.sessionId === key);
      }
      return rows;
    });

    const seenCacheSteps: string[] = [];
    function Probe({ sid }: { sid: string | null }) {
      const { events, historyStatus } = useTimeline(sessionName, null, sid, { isActiveSession: true });
      const cacheStep = historyStatus?.steps.cache ?? '';
      if (cacheStep && seenCacheSteps.at(-1) !== cacheStep) seenCacheSteps.push(cacheStep);
      return h('div', { 'data-testid': 'probe-concurrent-mig' }, events.map((e) => String(e.payload.text ?? '')).join('|'));
    }

    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));
    await waitFor(() => {
      expect(screen.getByTestId('probe-concurrent-mig').textContent).toBe('migrated concurrently during read');
    });
    expect(seenCacheSteps).toContain('done');
    expect(seenCacheSteps).not.toContain('empty');
  });

  it('recovers bare split-key segment via mergeRawSegmentLater when concurrent migration moves bare row into scopedKey', async () => {
    const sessionName = `deck_split_concurrent_${Date.now()}`;
    const serverId = `srv-split-concurrent-${Date.now()}`;
    const scopedKey = `${serverId}:${sessionName}`;
    const scopedEvent: TimelineEvent = {
      eventId: `${sessionName}-scoped`, sessionId: scopedKey, ts: 2, epoch: 1, seq: 2,
      source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'scoped segment' },
    };
    const bareEvent: TimelineEvent = {
      eventId: `${sessionName}-bare`, sessionId: sessionName, ts: 1, epoch: 1, seq: 1,
      source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'bare segment' },
    };

    const byEventId = new Map<string, TimelineEvent>([
      [scopedEvent.eventId, scopedEvent],
      [bareEvent.eventId, bareEvent],
    ]);
    const origMigrate = TimelineDB.prototype.migrateRawToScoped;
    let migratedBareDuringSplitRead = false;
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 2, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'migrateRawToScoped').mockImplementation(async function (this: TimelineDB, rawId, targetKey, events) {
      await origMigrate.call(this, rawId, targetKey, events);
      for (const e of events) {
        const cur = byEventId.get(e.eventId);
        if (cur) byEventId.set(e.eventId, { ...cur, sessionId: targetKey });
      }
    });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async function (this: TimelineDB, key: string) {
      if (key === sessionName && !migratedBareDuringSplitRead) {
        migratedBareDuringSplitRead = true;
        // Concurrent migrator moves bareEvent into scopedKey BEFORE Phase-2 raw read observes it!
        await this.migrateRawToScoped(sessionName, scopedKey, [bareEvent]);
      }
      return [...byEventId.values()].filter((e) => e.sessionId === key).sort((a, b) => a.ts - b.ts);
    });

    function Probe({ sid }: { sid: string | null }) {
      const { events } = useTimeline(sessionName, null, sid);
      return h(
        'div',
        { 'data-testid': 'probe-split-concurrent' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));
    await waitFor(() => {
      expect(screen.getByTestId('probe-split-concurrent').textContent).toBe('bare segment|scoped segment');
    });
  });

  it('falls back to raw localStorage snapshot when scoped key is empty', () => {
    // Sibling regression. Snapshot was written under bare sessionId
    // because `selectedServerId` was null at the time. The synchronous
    // useState seed must surface that data using the fallback variant.
    const sessionName = `deck_ls_drift_${Date.now()}`;
    const serverId = `srv-ls-drift-${Date.now()}`;
    const events = makeEvents(sessionName, 3);
    // Write under the BARE sessionId (the "before serverId resolved" shape).
    localStorage.setItem(
      `rcc_timeline_snapshot:${sessionName}`,
      JSON.stringify(events),
    );
    // Scoped key has nothing.
    localStorage.removeItem(`rcc_timeline_snapshot:${serverId}:${sessionName}`);

    function Probe({ sid }: { sid: string | null }) {
      const { events: seen } = useTimeline(sessionName, null, sid);
      return h('div', { 'data-testid': 'ls-drift-probe' }, String(seen.length));
    }

    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));

    expect(screen.getByTestId('ls-drift-probe').textContent).toBe('3');
    // The fallback also migrates the snapshot to the scoped key.
    expect(localStorage.getItem(`rcc_timeline_snapshot:${serverId}:${sessionName}`)).toBeTruthy();
    expect(localStorage.getItem(`rcc_timeline_snapshot:${sessionName}`)).toBeNull();
  });

  it('keeps the raw snapshot when the scoped rewrite cannot be stored', () => {
    // Data-loss guard for the raw->scoped snapshot migration. It used to depend
    // on setItem THROWING in order to skip the follow-up remove. Porting it to
    // the quota-aware writer, which reports failure by RETURNING FALSE, would
    // delete the only surviving copy of this session's local history.
    //
    // The failure injected here is a SecurityError, not QuotaExceededError, and
    // that distinction is the whole reason this test is deterministic: only a
    // quota failure triggers safeLocalStorageSetItem's eviction sweep, which
    // clears every other volatile key -- this session's bare-key snapshot
    // included -- and would mask what the migration itself did. A blocked or
    // private-mode store fails without evicting, so the migration's own
    // behaviour is the only thing that can remove the key.
    // Fake timers are load-bearing here, not hygiene. This probe is inactive, so
    // its IndexedDB load is staggered by setTimeout(80) and -- by design -- is
    // NOT cancelled on cleanup. With real timers a slow machine fires that load
    // after the injection below is restored, the migration then runs for real,
    // and it legitimately deletes the raw key. That is what made this test pass
    // locally and fail on CI: the assertion was observing an unstubbed run.
    vi.useFakeTimers();
    const sessionName = `deck_ls_denied_${Date.now()}`;
    const serverId = `srv-ls-denied-${Date.now()}`;
    const events = makeEvents(sessionName, 3);
    const rawKey = `rcc_timeline_snapshot:${sessionName}`;
    localStorage.setItem(rawKey, JSON.stringify(events));
    localStorage.removeItem(`rcc_timeline_snapshot:${serverId}:${sessionName}`);

    // Intercept BOTH shapes. Depending on the jsdom/vitest combination
    // `localStorage` is either the memory shim installed by the setup file (an
    // own-property object) or a real Storage whose methods live on the
    // prototype, and stubbing only one of them silently does nothing.
    const deny = (): never => { throw new DOMException('storage is blocked', 'SecurityError'); };
    // Always stub the prototype when one exists, unconditionally: jsdom's real
    // Storage is proxy-backed and an instance-level spy on it can be silently
    // ignored, and once that happens `window.localStorage.setItem` still equals
    // the prototype's function — so any check that compares the two to decide
    // whether the prototype also needs stubbing concludes "no" exactly when the
    // answer is "yes".
    const spies = [vi.spyOn(window.localStorage, 'setItem').mockImplementation(deny)];
    if (typeof Storage !== 'undefined' && typeof Storage.prototype?.setItem === 'function') {
      spies.push(vi.spyOn(Storage.prototype, 'setItem').mockImplementation(deny));
    }
    // State the precondition instead of assuming it. An ineffective stub would
    // otherwise make this test quietly assert nothing and fail later with a
    // confusing "expected null to be truthy" somewhere else entirely.
    expect(() => localStorage.setItem('rcc_timeline_snapshot:__probe__', 'x')).toThrow();
    expect(spies.length).toBeGreaterThan(0);

    function Probe({ sid }: { sid: string | null }) {
      const { events: seen } = useTimeline(sessionName, null, sid, { isActiveSession: false });
      return h('div', { 'data-testid': 'ls-denied-probe' }, String(seen.length));
    }
    const view = render(h(Probe, { sid: null }));
    view.rerender(h(Probe, { sid: serverId }));

    // The user still sees their history on this open...
    expect(screen.getByTestId('ls-denied-probe').textContent).toBe('3');
    // ...and the only copy of it is still there for the next one.
    expect(localStorage.getItem(rawKey)).toBeTruthy();

    // Note there is deliberately no restore here. The suite's afterEach already
    // calls vi.restoreAllMocks(), so the injection stays in force for the whole
    // test. An earlier version restored in a finally block and asserted after
    // it, which left a window where a write could succeed -- and then the test
    // was reporting on a migration that had never been stubbed at all. Whether
    // the migration runs synchronously in the seed or later is then irrelevant:
    // every attempt inside this test is denied.
  });

  it('stays idle for shell/script sessions with history disabled', async () => {
    const sessionName = `deck_shell_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-shell');
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { events, loading, refreshing, hasOlderHistory, historyStatus } = useTimeline(sessionName, ws, serverId, {
        disableHistory: true,
      });
      return h(
        'div',
        {
          'data-testid': 'probe',
          'data-loading': String(loading),
          'data-refreshing': String(refreshing),
          'data-older': String(hasOlderHistory),
          'data-phase': historyStatus.phase,
        },
        String(events.length),
      );
    }

    render(h(Probe));

    await waitFor(() => {
      const probe = screen.getByTestId('probe');
      expect(probe.textContent).toBe('0');
      expect(probe.getAttribute('data-loading')).toBe('false');
      expect(probe.getAttribute('data-refreshing')).toBe('false');
      expect(probe.getAttribute('data-older')).toBe('false');
      expect(probe.getAttribute('data-phase')).toBe('idle');
    });

    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(fetchTextTailSpy).not.toHaveBeenCalled();
    expect(fetchHistorySpy).not.toHaveBeenCalled();
  });

  it('keeps active session cache resident so a late stale instance cannot wipe history on the next event', async () => {
    const sessionName = `deck_transport_live_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    let handlerA: ((msg: ServerMessage) => void) | null = null;
    let handlerB: ((msg: ServerMessage) => void) | null = null;

    const wsA: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handlerA = next;
        return () => { handlerA = null; };
      },
      sendTimelineHistoryRequest: () => 'history-a',
    } as unknown as WsClient;

    const wsB: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handlerB = next;
        return () => { handlerB = null; };
      },
      sendTimelineHistoryRequest: () => 'history-b',
    } as unknown as WsClient;

    function Probe({ name, ws }: { name: string; ws: WsClient }) {
      const { events } = useTimeline(sessionName, ws, 'srv');
      return h(
        'div',
        { 'data-testid': name },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    const view = render(h(Probe, { name: 'primary', ws: wsA }));

    await act(async () => {
      handlerA?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-a',
        epoch: 1,
        events: [
          {
            eventId: `${sessionName}-1`,
            sessionId: sessionName,
            ts: 1,
            epoch: 1,
            seq: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'user.message',
            payload: { text: 'first' },
          },
          {
            eventId: `${sessionName}-2`,
            sessionId: sessionName,
            ts: 2,
            epoch: 1,
            seq: 2,
            source: 'daemon',
            confidence: 'high',
            type: 'assistant.text',
            payload: { text: 'second' },
          },
        ],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('primary').textContent).toBe('first|second');
    });

    for (let i = 0; i < 13; i++) {
      __setTimelineCacheForTests(`srv:other-${i}`, makeEvents(`other-${i}`, 100));
    }

    expect(__getTimelineCacheKeysForTests()).toContain(cacheKey);

    vi.spyOn(TimelineDB.prototype, 'open').mockImplementation(() => new Promise(() => {}));

    view.rerender(
      h('div', null,
        h(Probe, { name: 'primary', ws: wsA }),
        h(Probe, { name: 'secondary', ws: wsB }),
      ),
    );

    await act(async () => {
      handlerB?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-3`,
          sessionId: sessionName,
          ts: 3,
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'third' },
        },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('primary').textContent).toBe('first|second|third');
      expect(screen.getByTestId('secondary').textContent).toBe('first|second|third');
    });
  });

  it('uses the shared cache as the merge base when a late instance is locally stale', () => {
    const sessionName = `deck_transport_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    const history = [
      {
        eventId: `${sessionName}-1`,
        sessionId: sessionName,
        ts: 1,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'first' },
      },
      {
        eventId: `${sessionName}-2`,
        sessionId: sessionName,
        ts: 2,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'second' },
      },
    ] satisfies TimelineEvent[];

    __setTimelineCacheForTests(cacheKey, history);

    const base = __getSharedTimelineBaseForTests(cacheKey, []);
    const next = mergeTimelineEvents(base, [{
      eventId: `${sessionName}-3`,
      sessionId: sessionName,
      ts: 3,
      epoch: 1,
      seq: 3,
      source: 'daemon',
      confidence: 'high',
      type: 'user.message',
      payload: { text: 'third' },
    }], 300);

    expect(base).toEqual(history);
    expect(next.map((event) => String(event.payload.text ?? ''))).toEqual(['first', 'second', 'third']);
  });

  it('restores history from IndexedDB using the server-scoped cache key after remount', async () => {
    const sessionName = `deck_sub_transport_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestId = 'history-1';

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => requestId,
    } as unknown as WsClient;

    function Probe({ name }: { name: string }) {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': name }, String(events.length));
    }

    const first = render(h(Probe, { name: 'probe' }));

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId,
        epoch: 100,
        events: [{
          eventId: `${sessionName}-e1`,
          sessionId: sessionName,
          ts: 1,
          epoch: 100,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'hello' },
        }],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('1');
    });

    first.unmount();
    __resetTimelineCacheForTests();
    requestId = 'history-2';

    render(h(Probe, { name: 'probe-2' }));

    await waitFor(() => {
      expect(screen.getByTestId('probe-2').textContent).toBe('1');
    });
  });

  it('renders immediately from the persisted local snapshot before IndexedDB resolves', async () => {
    const sessionName = `deck_local_snapshot_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;

    ingestTimelineEventForCache({
      eventId: `${sessionName}-snap-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'snapshot history' },
    }, serverId);

    __resetTimelineCacheForTests();
    vi.spyOn(TimelineDB.prototype, 'open').mockImplementation(() => new Promise(() => {}));

    function Probe() {
      const { events, loading } = useTimeline(sessionName, null, serverId);
      return h('div', { 'data-testid': 'probe', 'data-loading': String(loading) }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('snapshot history');
      expect(screen.getByTestId('probe').getAttribute('data-loading')).toBe('false');
    });
  });

  it('debounces localStorage snapshot writes during rapid cache updates', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_debounce_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const snapshotKey = `rcc_timeline_snapshot:${serverId}:${sessionName}`;

    for (let i = 0; i < 6; i += 1) {
      ingestTimelineEventForCache({
        eventId: `${sessionName}-${i}`,
        sessionId: sessionName,
        ts: i,
        epoch: 1,
        seq: i,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: `chunk ${i}` },
      }, serverId);
    }

    expect(localStorage.getItem(snapshotKey)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(749);
    });
    expect(localStorage.getItem(snapshotKey)).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    const snapshot = JSON.parse(localStorage.getItem(snapshotKey) ?? '[]') as TimelineEvent[];
    expect(snapshot.map((event) => event.eventId)).toEqual([
      `${sessionName}-0`,
      `${sessionName}-1`,
      `${sessionName}-2`,
      `${sessionName}-3`,
      `${sessionName}-4`,
      `${sessionName}-5`,
    ]);
  });

  it('keeps renderable conversation in the synchronous snapshot despite a signal-heavy cache', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_visible_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const cacheKey = `${serverId}:${sessionName}`;
    const snapshotKey = `rcc_timeline_snapshot:${cacheKey}`;
    const conversation = makeEvents(sessionName, 4);
    const signals: TimelineEvent[] = Array.from({ length: 300 }, (_, index) => ({
      eventId: `${sessionName}-signal-${index}`,
      sessionId: sessionName,
      ts: 100 + index,
      epoch: 1,
      seq: 100 + index,
      source: 'daemon',
      confidence: 'high',
      type: 'session.state',
      payload: { status: 'idle' },
    }));

    __setTimelineCacheForTests(cacheKey, [...conversation, ...signals]);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });

    const snapshot = JSON.parse(localStorage.getItem(snapshotKey) ?? '[]') as TimelineEvent[];
    expect(snapshot.map((event) => event.eventId)).toEqual(conversation.map((event) => event.eventId));
  });

  it('gives recent text priority over newer tool details within the synchronous snapshot budget', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_text_priority_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const cacheKey = `${serverId}:${sessionName}`;
    const snapshotKey = `rcc_timeline_snapshot:${cacheKey}`;
    const textEvents = makeEvents(sessionName, 8).map((event, index) => ({
      ...event,
      payload: { text: `${index}:${'t'.repeat(40_000)}` },
    }));
    const toolEvents: TimelineEvent[] = Array.from({ length: 8 }, (_, index) => ({
      eventId: `${sessionName}-tool-${index}`,
      sessionId: sessionName,
      ts: 100 + index,
      epoch: 1,
      seq: 100 + index,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { output: `${index}:${'x'.repeat(40_000)}` },
    }));

    __setTimelineCacheForTests(cacheKey, [...textEvents, ...toolEvents]);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });

    const stored = localStorage.getItem(snapshotKey);
    expect(stored).toBeTruthy();
    const storedBytes = new TextEncoder().encode(stored!).byteLength;
    expect(storedBytes).toBeGreaterThan(64 * 1024);
    expect(storedBytes).toBeLessThanOrEqual(256 * 1024);
    const snapshot = JSON.parse(stored!) as TimelineEvent[];
    const retainedText = snapshot.filter((event) => event.type === 'assistant.text');
    expect(retainedText.length).toBeGreaterThan(0);
    expect(retainedText.at(-1)?.eventId).toBe(textEvents.at(-1)?.eventId);
    expect(snapshot.filter((event) => event.type === 'tool.result')).toHaveLength(0);
  });

  it('keeps a renderable preview when one recent text row exceeds the whole snapshot budget', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_large_text_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    const hugeText = makeEvents(sessionName, 1).map((event) => ({
      ...event,
      payload: { text: `answer:${'中'.repeat(300_000)}` },
    }));
    const tool: TimelineEvent = {
      eventId: `${sessionName}-tool`,
      sessionId: sessionName,
      ts: 2,
      epoch: 1,
      seq: 2,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { output: 'small tool row' },
    };

    __setTimelineCacheForTests(cacheKey, [...hugeText, tool]);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });

    const snapshot = JSON.parse(sessionStorage.getItem(`rcc_timeline_snapshot:${cacheKey}`) ?? '[]') as TimelineEvent[];
    const text = snapshot.find((event) => event.type === 'assistant.text');
    expect(text, 'oversized conversation text was replaced by a tool-only first paint').toBeTruthy();
    expect(String(text?.payload.text ?? '')).toContain('answer:');
    expect(text?.payload.historyPayloadTruncated).toBe(true);
  });

  it('reads only the Unicode preview prefix of an oversized answer during snapshot persistence', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_prefix_cost_${Date.now()}`;
    const cacheKey = `srv:${sessionName}`;
    const rawText = '😀'.repeat(1_024) + '中'.repeat(300_000);
    const [event] = makeEvents(sessionName, 1);
    const original = String.prototype[Symbol.iterator];
    let consumed = 0;
    const spy = vi.spyOn(String.prototype, Symbol.iterator).mockImplementation(function* (this: string) {
      for (const char of original.call(this)) {
        if (String(this) === rawText) consumed++;
        yield char;
      }
    });
    try {
      __setTimelineCacheForTests(cacheKey, [{ ...event!, payload: { text: rawText } }]);
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    } finally {
      spy.mockRestore();
    }
    expect(consumed).toBe(1_025);
    const snapshot = JSON.parse(sessionStorage.getItem(`rcc_timeline_snapshot:${cacheKey}`) ?? '[]') as TimelineEvent[];
    expect(snapshot[0]?.payload.text).toBe('😀'.repeat(1_024) + '…');
    expect(snapshot[0]?.payload.historyPayloadTruncated).toBe(true);
  });

  it('never stringifies an already oversized text body just to discard it for a preview', async () => {
    vi.useFakeTimers();
    const sessionName = 'deck_snapshot_oversized_work_brain';
    const cacheKey = `srv:${sessionName}`;
    const [event] = makeEvents(sessionName, 1);
    const oversized = { ...event!, payload: { text: '中'.repeat(300_000) } };
    const stringify = JSON.stringify;
    let fullCopies = 0;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (value === oversized) fullCopies++;
      return stringify(value, ...args);
    });
    try {
      __setTimelineCacheForTests(cacheKey, [oversized]);
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    } finally { spy.mockRestore(); }
    expect(fullCopies).toBe(0);
    const stored = JSON.parse(sessionStorage.getItem(`rcc_timeline_snapshot:${cacheKey}`) ?? '[]');
    expect(stored[0].payload.text).toBe('中'.repeat(1_024) + '…');
  });

  it('serializes each source only once while shrinking its own quota budget', async () => {
    vi.useFakeTimers();
    const sessionName = 'deck_snapshot_retry_work_brain';
    const cacheKey = `srv:${sessionName}`;
    const events = makeEvents(sessionName, 2);
    const stringify = JSON.stringify;
    const setItem = Storage.prototype.setItem;
    let fullCopies = 0;
    const jsonSpy = vi.spyOn(JSON, 'stringify').mockImplementation((value, ...args) => {
      if (events.includes(value as TimelineEvent)) fullCopies++;
      return stringify(value, ...args);
    });
    const storageSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (this === localStorage && key === `rcc_timeline_snapshot:${cacheKey}`) throw new DOMException('synthetic full store', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    try {
      __setTimelineCacheForTests(cacheKey, events);
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    } finally { jsonSpy.mockRestore(); storageSpy.mockRestore(); }
    expect(fullCopies).toBe(events.length);
    expect(JSON.parse(sessionStorage.getItem(`rcc_timeline_snapshot:${cacheKey}`) ?? '[]')).toEqual(events);
  });

  it('bounds each independent synchronous snapshot to 256 KiB without borrowing from peer windows', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_budget_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const cacheKey = `${serverId}:${sessionName}`;
    const snapshotKey = `rcc_timeline_snapshot:${cacheKey}`;
    const events = makeEvents(sessionName, 40).map((event, index) => ({
      ...event,
      payload: { text: `${index}:${'x'.repeat(20_000)}` },
    }));

    __setTimelineCacheForTests(cacheKey, events);
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });

    const stored = localStorage.getItem(snapshotKey);
    expect(stored).toBeTruthy();
    expect(new TextEncoder().encode(stored!).byteLength).toBeLessThanOrEqual(256 * 1024);
    const snapshot = JSON.parse(stored!) as TimelineEvent[];
    expect(snapshot.length).toBeGreaterThan(0);
    expect(snapshot.at(-1)?.eventId).toBe(events.at(-1)?.eventId);
  });

  it('preserves latest streaming text in the local pagehide snapshot without writing it to IDB', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_streaming_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const snapshotKey = `rcc_timeline_snapshot:${serverId}:${sessionName}`;
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();

    ingestTimelineEventForCache({
      eventId: `${sessionName}-stable`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'stable history' },
    }, serverId);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(750);
    });
    const initialSnapshot = localStorage.getItem(snapshotKey);
    expect(initialSnapshot).toBeTruthy();
    putEventsSpy.mockClear();

    for (let i = 0; i < 30; i += 1) {
      ingestTimelineEventForCache({
        eventId: `${sessionName}-streaming`,
        sessionId: sessionName,
        ts: 2,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: `streaming ${i}`, streaming: true },
      }, serverId);
    }

    expect(putEventsSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem(snapshotKey)).toBe(initialSnapshot);

    window.dispatchEvent(new Event('pagehide'));

    const snapshot = JSON.parse(localStorage.getItem(snapshotKey) ?? '[]') as TimelineEvent[];
    expect(snapshot.map((event) => event.eventId)).toEqual([
      `${sessionName}-stable`,
      `${sessionName}-streaming`,
    ]);
    expect(snapshot[1]?.payload).toMatchObject({ text: 'streaming 29', streaming: true });
    expect(putEventsSpy).not.toHaveBeenCalled();
  });

  it('pagehide only reserializes caches with in-flight streaming text', async () => {
    vi.useFakeTimers();
    const serverId = `srv-freeze-${Date.now()}`;
    const stableSession = `deck_freeze_stable_${Date.now()}`;
    const streamingSession = `deck_freeze_streaming_${Date.now()}`;
    const stableKey = `rcc_timeline_snapshot:${serverId}:${stableSession}`;
    const streamingKey = `rcc_timeline_snapshot:${serverId}:${streamingSession}`;

    for (const sessionName of [stableSession, streamingSession]) {
      ingestTimelineEventForCache({
        eventId: `${sessionName}-stable`,
        sessionId: sessionName,
        ts: 1,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'stable' },
      }, serverId);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(750); });
    expect(localStorage.getItem(stableKey)).toBeTruthy();
    expect(localStorage.getItem(streamingKey)).toBeTruthy();

    const streamingCacheKey = `${serverId}:${streamingSession}`;
    const streamingEvent: TimelineEvent = {
      eventId: `${streamingSession}-streaming`,
      sessionId: streamingSession,
      ts: 2,
      epoch: 1,
      seq: 2,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'partial', streaming: true },
    };
    __setTimelineCacheForTests(streamingCacheKey, [
      ...(__getTimelineCacheForTests(streamingCacheKey) ?? []),
      streamingEvent,
    ]);

    const stableSnapshotBeforeFreeze = localStorage.getItem(stableKey);
    const streamingSnapshotBeforeFreeze = localStorage.getItem(streamingKey);
    // Exercise the exact callback registered for pagehide/visibility freeze.
    // Calling it directly keeps this scope assertion independent from jsdom's
    // process-global event-listener lifecycle when the full suite reuses forks;
    // the preceding test separately proves that pagehide invokes this callback.
    expect(__flushTimelineSnapshotsBeforeFreezeForTests()).toBe(1);

    expect(localStorage.getItem(stableKey)).toBe(stableSnapshotBeforeFreeze);
    expect(localStorage.getItem(streamingKey)).not.toBe(streamingSnapshotBeforeFreeze);
    expect(localStorage.getItem(streamingKey)).toContain('partial');
  });

  it('does not persist streaming-only global ingests to IndexedDB', async () => {
    const sessionName = `deck_streaming_idb_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();

    ingestTimelineEventForCache({
      eventId: `${sessionName}-streaming`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'partial', streaming: true },
    }, serverId);

    expect(putEventsSpy).not.toHaveBeenCalled();

    ingestTimelineEventForCache({
      eventId: `${sessionName}-final`,
      sessionId: sessionName,
      ts: 2,
      epoch: 1,
      seq: 2,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'final', streaming: false },
    }, serverId);

    expect(putEventsSpy).toHaveBeenCalledTimes(1);
    expect(putEventsSpy.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({
        eventId: `${sessionName}-final`,
        sessionId: `${serverId}:${sessionName}`,
      }),
    ]);
  });

  it('flushes pending localStorage snapshots before a hidden tab is frozen', () => {
    vi.useFakeTimers();
    const sessionName = `deck_snapshot_hidden_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const snapshotKey = `rcc_timeline_snapshot:${serverId}:${sessionName}`;

    ingestTimelineEventForCache({
      eventId: `${sessionName}-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'flush before freeze' },
    }, serverId);

    expect(localStorage.getItem(snapshotKey)).toBeNull();

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    const flushedSnapshot = localStorage.getItem(snapshotKey);
    expect(flushedSnapshot).toContain('flush before freeze');

    act(() => {
      vi.advanceTimersByTime(750);
    });
    expect(localStorage.getItem(snapshotKey)).toBe(flushedSnapshot);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  it('does not use the PostgreSQL text-tail bootstrap path', async () => {
    const sessionName = `deck_no_text_tail_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-no-text-tail');
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { historyStatus } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe', 'data-text-tail': historyStatus.steps.textTail }, 'probe');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200);
      expect(fetchTextTailSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('probe').getAttribute('data-text-tail')).toBe('skipped');
    });
  });

  it('requests timeline history when the socket connects after the first mount', async () => {
    const sessionName = `deck_late_connect_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let connected = false;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-late-connect');

    const ws: WsClient = {
      get connected() {
        return connected;
      },
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe({ tick }: { tick: number }) {
      const { loading } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe', 'data-tick': String(tick) }, String(loading));
    }

    const view = render(h(Probe, { tick: 0 }));

    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();

    connected = true;
    view.rerender(h(Probe, { tick: 1 }));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200);
    });
  });

  it('marks refreshing during a cold WS history bootstrap with no local cache', async () => {
    const sessionName = `deck_cold_history_refreshing_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-cold-refreshing'),
    } as unknown as WsClient;

    function Probe() {
      const { refreshing } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe', 'data-refreshing': String(refreshing) }, 'probe');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').getAttribute('data-refreshing')).toBe('true');
    });

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-cold-refreshing',
        epoch: 1,
        events: [],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').getAttribute('data-refreshing')).toBe('false');
    });
  });

  it('does not retry explicit queue-full timeline history errors during bootstrap', async () => {
    const sessionName = `deck_queue_full_history_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-queue-full');
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { loading, refreshing, historyStatus } = useTimeline(sessionName, ws);
      return h('div', {
        'data-testid': 'probe',
        'data-loading': String(loading),
        'data-refreshing': String(refreshing),
        'data-response': historyStatus.response?.state ?? '',
        'data-key': historyStatus.response?.i18nKey ?? '',
      }, 'probe');
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-queue-full',
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_HISTORY_ERROR_REASONS.QUEUE_FULL,
        recoverable: false,
      } as ServerMessage);
      await vi.advanceTimersByTimeAsync(2_500);
    });

    expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('probe').getAttribute('data-loading')).toBe('false');
    expect(screen.getByTestId('probe').getAttribute('data-refreshing')).toBe('false');
    expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('error');
    expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.queueFull');
  });

  it('retries timeline history when server marks the queue-full error recoverable: true', async () => {
    // Section-10 (post-deploy audit fix for reduce-daemon-main-thread-latency
    // commit f25f72e7): when the bridge stamps a transient backpressure
    // error with `recoverable: true`, useTimeline MUST auto-retry instead
    // of stopping at the error UI. This is the positive counterpart to
    // the "recoverable: false" negative-retry test above.
    const sessionName = `deck_recoverable_history_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => `history-recoverable-${Math.random()}`);
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { loading } = useTimeline(sessionName, ws);
      return h('div', { 'data-testid': 'probe', 'data-loading': String(loading) }, 'probe');
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    });
    const firstRequestId = sendTimelineHistoryRequest.mock.results[0]!.value as string;

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: firstRequestId,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_HISTORY_ERROR_REASONS.QUEUE_FULL,
        recoverable: true,
      } as ServerMessage);
      await vi.advanceTimersByTimeAsync(2_500);
    });

    // recoverable: true → retry fired → at least one additional request
    expect(sendTimelineHistoryRequest.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('retries timeline history on allow-listed errorReason when recoverable is omitted (rollout fallback)', async () => {
    // Defense-in-depth: during rollout, an older bridge may emit an error
    // frame with `errorReason: 'deadline_exceeded'` but no `recoverable`
    // flag. useTimeline.shouldRetryTimelineHistoryResponse MUST still
    // retry by consulting the shared allow-list. recoverable === false
    // (explicit) is respected as terminal; recoverable === undefined
    // (silent) falls back to allow-list — that distinction is exactly
    // what this test pins down.
    const sessionName = `deck_recoverable_fallback_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => `history-fallback-${Math.random()}`);
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { loading } = useTimeline(sessionName, ws);
      return h('div', { 'data-testid': 'probe', 'data-loading': String(loading) }, 'probe');
    }

    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    });
    const firstRequestId = sendTimelineHistoryRequest.mock.results[0]!.value as string;

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: firstRequestId,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_HISTORY_ERROR_REASONS.DEADLINE_EXCEEDED,
        // recoverable intentionally omitted — simulates an old bridge
        // that hasn't picked up the commit-f25f72e7 server-side fix.
      } as ServerMessage);
      await vi.advanceTimersByTimeAsync(2_500);
    });

    expect(sendTimelineHistoryRequest.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('does not blindly retry non-recoverable worker timeout or unavailable history errors', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const cases = [
      {
        reason: TIMELINE_HISTORY_ERROR_REASONS.TIMEOUT,
        expectedKey: 'chat.timelineStatus.timeout',
      },
      {
        reason: TIMELINE_HISTORY_ERROR_REASONS.UNAVAILABLE,
        expectedKey: 'chat.timelineStatus.unavailable',
      },
    ] as const;

    for (const { reason, expectedKey } of cases) {
      cleanup();
      __resetTimelineCacheForTests();
      __clearPersistedTimelineSnapshotsForTests();

      const sessionName = `deck_worker_error_${reason}_${Date.now()}`;
      const requestId = `history-${reason}`;
      let handler: ((msg: ServerMessage) => void) | null = null;
      const sendTimelineHistoryRequest = vi.fn(() => requestId);
      const ws: WsClient = {
        connected: true,
        onMessage: (next: (msg: ServerMessage) => void) => {
          handler = next;
          return () => { handler = null; };
        },
        sendTimelineHistoryRequest,
      } as unknown as WsClient;

      function Probe() {
        const { loading, refreshing, historyStatus } = useTimeline(sessionName, ws);
        return h('div', {
          'data-testid': 'probe',
          'data-loading': String(loading),
          'data-refreshing': String(refreshing),
          'data-response': historyStatus.response?.state ?? '',
          'data-key': historyStatus.response?.i18nKey ?? '',
        }, 'probe');
      }

      render(h(Probe));

      await waitFor(() => {
        expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
      });

      await act(async () => {
        handler?.({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName,
          requestId,
          epoch: 1,
          events: [],
          status: TIMELINE_RESPONSE_STATUS.ERROR,
          errorReason: reason,
          recoverable: false,
        } as ServerMessage);
        await vi.advanceTimersByTimeAsync(2_500);
      });

      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('probe').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('probe').getAttribute('data-refreshing')).toBe('false');
      expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('error');
      expect(screen.getByTestId('probe').getAttribute('data-key')).toBe(expectedKey);
    }
  });

  it('keeps legacy replay-gap truncated separate from payload truncation', async () => {
    const sessionName = `deck_replay_truncation_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendSnapshotRequest = vi.fn();
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-replay-truncation'),
      sendSnapshotRequest,
    } as unknown as WsClient;

    function Probe() {
      const { historyStatus } = useTimeline(sessionName, ws);
      return h('div', {
        'data-testid': 'probe',
        'data-key': historyStatus.response?.i18nKey ?? '',
      }, 'probe');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(ws.sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200);
    });

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.REPLAY,
        sessionName,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
      } as ServerMessage);
    });

    expect(sendSnapshotRequest).not.toHaveBeenCalled();
    expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.payloadTruncated');

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.REPLAY,
        sessionName,
        epoch: 1,
        events: [],
        truncated: true,
      } as ServerMessage);
    });

    expect(sendSnapshotRequest).toHaveBeenCalledTimes(1);
    expect(sendSnapshotRequest).toHaveBeenCalledWith(sessionName);
  });

  it('keeps older pagination driven by hasMore plus structured nextCursor', async () => {
    const sessionName = `deck_partial_older_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestSeq = 0;
    let lastRequestId = '';
    const sendTimelineHistoryRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `history-${requestSeq}`;
      return lastRequestId;
    });
    const sendTimelinePageRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `page-${requestSeq}`;
      return lastRequestId;
    });

    __setTimelineCacheForTests(sessionName, [{
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws);
      return h('button', {
        type: 'button',
        'data-testid': 'older',
        'data-older': String(timeline.hasOlderHistory),
        'data-loading': String(timeline.loadingOlder),
        'data-events': String(timeline.events.length),
        'data-text': timeline.events.map((event) => String(event.payload.text ?? '')).join('|'),
        onClick: timeline.loadOlderEvents,
      }, 'older');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('older').getAttribute('data-events')).toBe('1');
      expect(sendTimelineHistoryRequest).toHaveBeenCalled();
    });
    const initialRequestId = lastRequestId;
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: initialRequestId,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
        hasMore: true,
        nextCursor: { epoch: 1, beforeTs: 1000, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      } as ServerMessage);
    });
    sendTimelineHistoryRequest.mockClear();

    await act(async () => {
      screen.getByTestId('older').click();
    });
    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionName,
      { epoch: 1, beforeTs: 1000, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      300,
    );
    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
    const olderRequestId = lastRequestId;

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.PAGE,
        sessionName,
        requestId: olderRequestId,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
        hasMore: true,
        nextCursor: { epoch: 1, beforeTs: 500, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('older').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('older').getAttribute('data-older')).toBe('true');
    });

    sendTimelineHistoryRequest.mockClear();
    sendTimelinePageRequest.mockClear();
    await act(async () => {
      screen.getByTestId('older').click();
    });

    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionName,
      { epoch: 1, beforeTs: 500, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      300,
    );
    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();

    const pageRequestId = lastRequestId;
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.PAGE,
        sessionName,
        requestId: pageRequestId,
        epoch: 1,
        events: [{
          eventId: `${sessionName}-older-page`,
          sessionId: sessionName,
          ts: 400,
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'older-page' },
        }],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
        hasMore: false,
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('older').getAttribute('data-events')).toBe('2');
      expect(screen.getByTestId('older').getAttribute('data-text')).toBe('older-page|seed');
      expect(screen.getByTestId('older').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('older').getAttribute('data-older')).toBe('false');
    });
  });

  it('bounds repeated newer cursors after a filtered summary page', async () => {
    const sessionName = `deck_summary_cursor_guard_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestCount = 0;
    const requestIds: string[] = [];
    const sendTimelineHistoryRequest = vi.fn(() => {
      const requestId = `history-${++requestCount}`;
      requestIds.push(requestId);
      return requestId;
    });
    const cachedEvent: TimelineEvent = {
      eventId: `${sessionName}-cached`,
      sessionId: sessionName,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.final',
      payload: { text: 'cached final' },
    };
    __setTimelineCacheForTests(sessionName, [cachedEvent]);
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { if (handler === next) handler = null; };
      },
      sendTimelineHistoryRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, undefined, {
        isActiveSession: true,
        isVisible: false,
        subscriptionMode: 'summary',
      });
      return h('div', { 'data-testid': 'summary-cursor-events' }, String(events.length));
    }

    render(h(Probe));
    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
        sessionName,
        200,
        undefined,
        undefined,
        expect.objectContaining({ epoch: 1, afterSeq: 10, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER }),
        1024 * 1024,
      );
    });
    const initialRequestCount = requestCount;

    const repeatedCursor = { epoch: 1, afterSeq: 10, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER } as const;
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: requestIds[0],
        epoch: 1,
        events: [],
        hasMore: true,
        nextCursor: repeatedCursor,
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
      } as ServerMessage);
    });
    await flushMicrotasks();

    // A filtered page can be empty, but the same cursor must not cause a
    // second request (the old behavior produced hundreds of thousands).
    expect(requestCount).toBe(initialRequestCount);
    expect(__shouldRequestNewerTimelineCursorForTests(null, repeatedCursor)).toBe(true);
    expect(__shouldRequestNewerTimelineCursorForTests(
      JSON.stringify(['newer', 1, 10, null, null]),
      repeatedCursor,
    )).toBe(false);
  });

  it('resets the newer cursor guard when switching sessions with an identical cursor', async () => {
    const sessionA = `deck_cursor_switch_a_${Date.now()}`;
    const sessionB = `deck_cursor_switch_b_${Date.now()}`;
    const eventFor = (sessionId: string): TimelineEvent => ({
      eventId: `${sessionId}-cached`,
      sessionId,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.final',
      payload: { text: `${sessionId} cached final` },
    });
    __setTimelineCacheForTests(sessionA, [eventFor(sessionA)]);
    __setTimelineCacheForTests(sessionB, [eventFor(sessionB)]);

    const sendTimelineHistoryRequest = vi.fn(() => `history-${sendTimelineHistoryRequest.mock.calls.length + 1}`);
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe({ session }: { session: string }) {
      useTimeline(session, ws, undefined, {
        isActiveSession: true,
        isVisible: false,
        subscriptionMode: 'summary',
      });
      return h('div', { 'data-testid': 'cursor-switch' }, session);
    }

    const view = render(h(Probe, { session: sessionA }));
    await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1));
    expect(sendTimelineHistoryRequest.mock.calls[0]?.[4]).toMatchObject({
      epoch: 1,
      afterSeq: 10,
      direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
    });

    sendTimelineHistoryRequest.mockClear();
    view.rerender(h(Probe, { session: sessionB }));
    await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1));
    expect(sendTimelineHistoryRequest.mock.calls[0]?.[0]).toBe(sessionB);
    expect(sendTimelineHistoryRequest.mock.calls[0]?.[4]).toMatchObject({
      epoch: 1,
      afterSeq: 10,
      direction: TIMELINE_CURSOR_DIRECTIONS.NEWER,
    });
  });

  it('never lets a late load-earlier response rewrite the window switched in afterward', async () => {
    const serverId = `srv-window-switch-${Date.now()}`;
    const sessionA = `deck_window_a_${Date.now()}`;
    const sessionB = `deck_window_b_${Date.now()}`;
    __setTimelineCacheForTests(`${serverId}:${sessionA}`, makeEvents(sessionA, 2));
    __setTimelineCacheForTests(`${serverId}:${sessionB}`, makeEvents(sessionB, 2));

    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelinePageRequest = vi.fn(() => 'older-window-a');
    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { if (handler === next) handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-window'),
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe({ sessionName }: { sessionName: string }) {
      const timeline = useTimeline(sessionName, ws, serverId);
      return h('button', {
        type: 'button',
        'data-testid': 'window-switch-older',
        'data-text': timeline.events.map((event) => String(event.payload.text ?? '')).join('|'),
        onClick: timeline.loadOlderEvents,
      }, sessionName);
    }

    const view = render(h(Probe, { sessionName: sessionA }));
    await act(async () => { screen.getByTestId('window-switch-older').click(); });
    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionA,
      expect.objectContaining({ direction: TIMELINE_CURSOR_DIRECTIONS.OLDER }),
      300,
    );

    view.rerender(h(Probe, { sessionName: sessionB }));
    await act(async () => { await flushMicrotasks(); });
    const before = screen.getByTestId('window-switch-older').getAttribute('data-text');
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.PAGE,
        sessionName: sessionA,
        requestId: 'older-window-a',
        epoch: 1,
        events: [{
          ...makeEvents(sessionA, 1)[0]!,
          eventId: `${sessionA}-late-older`,
          ts: -1,
          seq: -1,
          payload: { text: 'must stay in window A' },
        }],
        status: TIMELINE_RESPONSE_STATUS.OK,
        hasMore: false,
      } as ServerMessage);
      await flushMicrotasks();
    });

    expect(screen.getByTestId('window-switch-older').textContent).toBe(sessionB);
    expect(screen.getByTestId('window-switch-older').getAttribute('data-text')).toBe(before);
    expect(__getTimelineCacheForTests(`${serverId}:${sessionB}`)?.some(
      (event) => event.eventId === `${sessionA}-late-older`,
    )).toBe(false);
  });

  it('bootstrap self-heals a memory-only IndexedDB on open (no manual force-refresh needed)', async () => {
    // Regression: on window open the pane showed EMPTY chat and only a manual
    // ↻ (强制刷新) brought local history back. Root cause: a transient
    // IndexedDB open failure strands `sharedDb` in memory-only mode; the ↻
    // path (reloadLocalTimeline) calls resetAndReopen() to recover, but the
    // bootstrap read did not — so it read empty and painted blank. In jsdom
    // there is no IndexedDB, so sharedDb is memory-only: the exact degraded
    // state. The bootstrap must now perform the same resetAndReopen() recovery.
    const resetSpy = vi.spyOn(TimelineDB.prototype, 'resetAndReopen');
    try {
      const sessionName = `deck_membanky_${Date.now()}`;
      const ws: WsClient = {
        connected: true,
        onMessage: () => () => {},
        sendTimelineHistoryRequest: vi.fn(() => 'h-1'),
        sendTimelinePageRequest: vi.fn(() => 'p-1'),
        supportsTimelineProtocolRevision: vi.fn(() => true),
      } as unknown as WsClient;

      function Probe() {
        // Cold session: no module cache, no localStorage snapshot → bootstrap
        // falls through to the IndexedDB read path (path 3).
        useTimeline(sessionName, ws, 'srv');
        return h('div', { 'data-testid': 'p' });
      }
      render(h(Probe));

      await waitFor(() => {
        expect(resetSpy).toHaveBeenCalled();
      });
    } finally {
      resetSpy.mockRestore();
    }
  });

  it('keeps scroll-top older loading enabled after forward history reports hasMore false', async () => {
    const sessionName = `deck_forward_hasmore_false_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestSeq = 0;
    let lastRequestId = '';
    const sendTimelineHistoryRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `history-${requestSeq}`;
      return lastRequestId;
    });
    const sendTimelinePageRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `page-${requestSeq}`;
      return lastRequestId;
    });

    __setTimelineCacheForTests(sessionName, [{
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws);
      return h('button', {
        type: 'button',
        'data-testid': 'older-forward-false',
        'data-older': String(timeline.hasOlderHistory),
        onClick: timeline.loadOlderEvents,
      }, 'older');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalled();
      expect(screen.getByTestId('older-forward-false').getAttribute('data-older')).toBe('true');
    });
    const initialRequestId = lastRequestId;
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: initialRequestId,
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.OK,
        hasMore: false,
        nextCursor: null,
      } as ServerMessage);
    });

    expect(screen.getByTestId('older-forward-false').getAttribute('data-older')).toBe('true');

    await act(async () => {
      screen.getByTestId('older-forward-false').click();
    });

    expect(sendTimelinePageRequest).toHaveBeenCalledTimes(1);
    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionName,
      expect.objectContaining({ direction: TIMELINE_CURSOR_DIRECTIONS.OLDER, beforeTs: 1000 }),
      300,
    );
  });

  it('loadOlder derives its cursor from on-screen events when the module cache is empty (localStorage seed + scroll-top)', async () => {
    // Regression for the reported bug "刷新/打开对话时只有几行、下翻到顶加载旧记录失效":
    // the localStorage first-paint seed path (rcc_timeline_snapshot) intentionally
    // does NOT write the global module cache (avoids a path-1 short-circuit that
    // would skip the fuller IDB read). loadOlderEvents used to hard-depend on that
    // module cache and silently return when it was empty — so a pane showing seed
    // events could never paginate older history. The fix falls back to the
    // on-screen `eventsRef.current`. This test proves: seed on screen + empty
    // module cache + loadOlder → a PAGE request IS issued with a cursor derived
    // from the seed's earliest ts.
    const sessionName = `deck_sub_seed_only_${Date.now()}`;
    const serverId = 'srv';
    // Seed ONLY localStorage (first-paint). Do NOT call __setTimelineCacheForTests —
    // the module cache stays empty, reproducing the cold-refresh window.
    localStorage.setItem(
      `rcc_timeline_snapshot:${serverId}:${sessionName}`,
      JSON.stringify(makeEvents(sessionName, 4)), // ts 0..3, epoch 1
    );

    let requestSeq = 0;
    let lastRequestId = '';
    const sendTimelineHistoryRequest = vi.fn(() => { requestSeq += 1; lastRequestId = `history-${requestSeq}`; return lastRequestId; });
    const sendTimelinePageRequest = vi.fn(() => { requestSeq += 1; lastRequestId = `page-${requestSeq}`; return lastRequestId; });
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => {},
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    let loadOlder: () => void = () => {};
    function Probe() {
      const timeline = useTimeline(sessionName, ws, serverId);
      loadOlder = timeline.loadOlderEvents;
      return h('div', { 'data-testid': 'p', 'data-events': String(timeline.events.length) });
    }

    render(h(Probe));
    // Seed is painted synchronously from localStorage on first paint.
    await waitFor(() => {
      expect(screen.getByTestId('p').getAttribute('data-events')).toBe('4');
    });

    // Trigger scroll-to-top load-older directly (bypasses ChatView's
    // hasOlderHistory gate to isolate loadOlderEvents itself).
    await act(async () => { loadOlder(); });

    // BEFORE the fix this asserted nothing was sent (silent return on empty
    // cache). AFTER the fix a PAGE request is issued with the seed-derived
    // OLDER cursor (beforeTs = earliest seed ts = 0).
    expect(sendTimelinePageRequest).toHaveBeenCalledTimes(1);
    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionName,
      expect.objectContaining({ direction: TIMELINE_CURSOR_DIRECTIONS.OLDER, beforeTs: 0 }),
      expect.anything(),
    );
  });

  it('does not close older pagination on terminal or deferred page outcomes', async () => {
    const sessionName = `deck_older_errors_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestSeq = 0;
    const sendTimelinePageRequest = vi.fn(() => `page-${++requestSeq}`);

    __setTimelineCacheForTests(sessionName, [{
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-older-errors'),
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws);
      return h('button', {
        type: 'button',
        'data-testid': 'older-errors',
        'data-older': String(timeline.hasOlderHistory),
        'data-loading': String(timeline.loadingOlder),
        onClick: timeline.loadOlderEvents,
      }, 'older');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('older-errors').getAttribute('data-older')).toBe('true');
    });

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: 'history-older-errors',
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.OK,
        hasMore: true,
        nextCursor: { epoch: 1, beforeTs: 1000, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      } as ServerMessage);
    });

    const outcomes = [
      { status: TIMELINE_RESPONSE_STATUS.ERROR, errorReason: TIMELINE_HISTORY_ERROR_REASONS.QUEUE_FULL },
      { status: TIMELINE_RESPONSE_STATUS.ERROR, errorReason: TIMELINE_HISTORY_ERROR_REASONS.TIMEOUT },
      { status: TIMELINE_RESPONSE_STATUS.CANCELED, errorReason: TIMELINE_HISTORY_ERROR_REASONS.REQUEST_CANCELED },
      { status: TIMELINE_RESPONSE_STATUS.DEFERRED },
    ] as const;

    for (const outcome of outcomes) {
      await act(async () => {
        screen.getByTestId('older-errors').click();
      });
      const requestId = `page-${requestSeq}`;
      await act(async () => {
        handler?.({
          type: TIMELINE_MESSAGES.PAGE,
          sessionName,
          requestId,
          epoch: 1,
          events: [],
          hasMore: false,
          ...outcome,
        } as ServerMessage);
      });

      expect(screen.getByTestId('older-errors').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('older-errors').getAttribute('data-older')).toBe('true');
    }
  });

  it('does not issue legacy older requests when structured cursor capability is missing', async () => {
    const sessionName = `deck_legacy_older_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-legacy-older');
    const sendTimelinePageRequest = vi.fn(() => 'page-legacy-older');

    __setTimelineCacheForTests(sessionName, [{
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => false),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws);
      return h('button', {
        type: 'button',
        'data-testid': 'legacy-older',
        onClick: timeline.loadOlderEvents,
      }, 'older');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: 'history-legacy-older',
        epoch: 1,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.OK,
        hasMore: true,
        nextCursor: { epoch: 1, beforeTs: 1000, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      } as ServerMessage);
    });
    sendTimelineHistoryRequest.mockClear();

    await act(async () => {
      screen.getByTestId('legacy-older').click();
    });

    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
    expect(sendTimelinePageRequest).not.toHaveBeenCalled();
  });

  it('synthesizes an older page cursor from cached events when the history response lacks nextCursor', async () => {
    const sessionName = `deck_fallback_older_cursor_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    let requestSeq = 0;
    let lastRequestId = '';
    const sendTimelineHistoryRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `history-${requestSeq}`;
      return lastRequestId;
    });
    const sendTimelinePageRequest = vi.fn(() => {
      requestSeq += 1;
      lastRequestId = `page-${requestSeq}`;
      return lastRequestId;
    });

    __setTimelineCacheForTests(sessionName, [{
      eventId: `${sessionName}-seed`,
      sessionId: sessionName,
      ts: 1000,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'seed' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
      supportsTimelineProtocolRevision: vi.fn(() => true),
    } as unknown as WsClient;

    function Probe() {
      const timeline = useTimeline(sessionName, ws);
      return h('button', {
        type: 'button',
        'data-testid': 'fallback-older',
        onClick: timeline.loadOlderEvents,
      }, 'older');
    }

    render(h(Probe));

    await waitFor(() => {
      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    });
    const initialRequestId = lastRequestId;
    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: initialRequestId,
        epoch: 7,
        events: [],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        hasMore: true,
      } as ServerMessage);
    });
    sendTimelineHistoryRequest.mockClear();

    await act(async () => {
      screen.getByTestId('fallback-older').click();
    });

    expect(sendTimelinePageRequest).toHaveBeenCalledWith(
      sessionName,
      { epoch: 7, beforeTs: 1000, direction: TIMELINE_CURSOR_DIRECTIONS.OLDER },
      300,
    );
    expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
  });

  it('does not let bounded preview history overwrite a full cached event', async () => {
    const sessionName = `deck_full_cache_preview_${Date.now()}`;
    const eventId = `${sessionName}-tool-result`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-preview');

    __setTimelineCacheForTests(sessionName, [{
      eventId,
      sessionId: sessionName,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: { text: 'complete cached output', completeness: 'full' },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws);
      return h('div', {
        'data-testid': 'probe',
        'data-events': String(events.length),
      }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('complete cached output');
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
        sessionName, 200, undefined, undefined,
        expect.objectContaining({ afterSeq: 10, epoch: 1, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER }),
        1024 * 1024,
      );
    });

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: 'history-preview',
        epoch: 1,
        events: [{
          eventId,
          sessionId: sessionName,
          ts: 11,
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'tool.result',
          payload: {
            text: 'preview output',
            completeness: 'preview',
            detailRefs: [{ detailId: 'td_preview', eventId, fieldPath: 'payload.text' }],
          },
        }],
        status: TIMELINE_RESPONSE_STATUS.PARTIAL,
        payloadTruncated: true,
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').getAttribute('data-events')).toBe('1');
      expect(screen.getByTestId('probe').textContent).toBe('complete cached output');
    });
  });

  it('keeps rendered preview usable after missing or expired detail errors and recovers with a full page', async () => {
    const sessionName = `deck_detail_recovery_${Date.now()}`;
    const eventId = `${sessionName}-large-detail`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-detail-recovery');

    __setTimelineCacheForTests(sessionName, [{
      eventId,
      sessionId: sessionName,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: {
        text: 'preview stays visible',
        completeness: 'preview',
        detailRefs: [{ detailId: 'td_old', eventId, fieldPath: 'payload.text' }],
      },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { events, historyStatus } = useTimeline(sessionName, ws);
      return h('div', {
        'data-testid': 'probe',
        'data-key': historyStatus.response?.i18nKey ?? '',
        'data-response': historyStatus.response?.state ?? '',
      }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('preview stays visible');
    });

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.DETAIL,
        sessionName,
        requestId: 'detail-expired',
        detailId: 'td_old',
        eventId,
        fieldPath: 'payload.text',
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_DETAIL_ERROR_REASONS.EXPIRED,
        recoverable: false,
      } as ServerMessage);
    });

    expect(screen.getByTestId('probe').textContent).toBe('preview stays visible');
    expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('error');
    expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.detailExpired');

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.DETAIL,
        sessionName,
        requestId: 'detail-missing',
        detailId: 'td_old',
        eventId,
        fieldPath: 'payload.text',
        status: TIMELINE_RESPONSE_STATUS.ERROR,
        errorReason: TIMELINE_DETAIL_ERROR_REASONS.MISSING,
        recoverable: false,
      } as ServerMessage);
    });

    expect(screen.getByTestId('probe').textContent).toBe('preview stays visible');
    expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('error');
    expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.detailMissing');

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.HISTORY,
        sessionName,
        requestId: 'history-detail-recovery',
        epoch: 1,
        events: [{
          eventId,
          sessionId: sessionName,
          ts: 11,
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'tool.result',
          payload: { text: 'full output recovered', completeness: 'full' },
        }],
        status: TIMELINE_RESPONSE_STATUS.OK,
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('full output recovered');
      expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('ok');
      expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.ok');
    });
  });

  it('hydrates detail success without reporting empty history and maps terminal detail errors', async () => {
    const sessionName = `deck_detail_status_${Date.now()}`;
    const eventId = `${sessionName}-preview`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-detail-status');

    __setTimelineCacheForTests(sessionName, [{
      eventId,
      sessionId: sessionName,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: {
        text: 'preview survives detail status',
        completeness: 'preview',
        detailRefs: [{ detailId: 'td_status', eventId, fieldPath: 'payload.text' }],
      },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { events, historyStatus } = useTimeline(sessionName, ws);
      return h('div', {
        'data-testid': 'probe',
        'data-key': historyStatus.response?.i18nKey ?? '',
        'data-response': historyStatus.response?.state ?? '',
      }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('preview survives detail status');
    });

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.DETAIL,
        sessionName,
        requestId: 'detail-ok',
        detailId: 'td_status',
        eventId,
        fieldPath: 'payload.text',
        status: TIMELINE_RESPONSE_STATUS.OK,
        value: 'full detail payload',
        payloadBytes: 512,
        payloadTruncated: false,
      } as ServerMessage);
    });

    expect(screen.getByTestId('probe').textContent).toBe('full detail payload');
    expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('detail');
    expect(screen.getByTestId('probe').getAttribute('data-key')).toBe('chat.timelineStatus.detailHydrated');

    const cases = [
      [TIMELINE_DETAIL_ERROR_REASONS.UNAUTHORIZED, 'chat.timelineStatus.detailUnauthorized'],
      [TIMELINE_DETAIL_ERROR_REASONS.OVERSIZED, 'chat.timelineStatus.detailOversized'],
      [TIMELINE_DETAIL_ERROR_REASONS.MALFORMED, 'chat.timelineStatus.detailMalformed'],
    ] as const;

    for (const [errorReason, key] of cases) {
      await act(async () => {
        handler?.({
          type: TIMELINE_MESSAGES.DETAIL,
          sessionName,
          requestId: `detail-${errorReason}`,
          detailId: 'td_status',
          eventId,
          fieldPath: 'payload.text',
          status: TIMELINE_RESPONSE_STATUS.ERROR,
          errorReason,
          recoverable: false,
        } as ServerMessage);
      });

      expect(screen.getByTestId('probe').textContent).toBe('full detail payload');
      expect(screen.getByTestId('probe').getAttribute('data-response')).toBe('error');
      expect(screen.getByTestId('probe').getAttribute('data-key')).toBe(key);
    }
  });

  it('rejects unsafe, unknown, and cross-event detail field paths', async () => {
    const sessionName = `deck_detail_safety_${Date.now()}`;
    const eventId = `${sessionName}-preview`;
    const otherEventId = `${sessionName}-other`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    __setTimelineCacheForTests(sessionName, [{
      eventId,
      sessionId: sessionName,
      ts: 10,
      epoch: 1,
      seq: 10,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: {
        text: 'safe preview',
        completeness: 'preview',
        detailRefs: [{ detailId: 'td_safe', eventId, fieldPath: 'payload.text' }],
      },
    }, {
      eventId: otherEventId,
      sessionId: sessionName,
      ts: 11,
      epoch: 1,
      seq: 11,
      source: 'daemon',
      confidence: 'high',
      type: 'tool.result',
      payload: {
        text: 'other preview',
        completeness: 'preview',
        detailRefs: [{ detailId: 'td_other', eventId: otherEventId, fieldPath: 'payload.text' }],
      },
    }]);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: vi.fn(() => 'history-detail-safety'),
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws);
      return h('div', { 'data-testid': 'probe' }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('safe preview|other preview');
    });

    const rejected = [
      { detailId: 'td_safe', eventId, fieldPath: 'payload.__proto__' },
      { detailId: 'td_safe', eventId, fieldPath: 'payload.constructor' },
      { detailId: 'td_safe', eventId, fieldPath: 'payload.detail.raw' },
      { detailId: 'td_other', eventId, fieldPath: 'payload.text' },
    ];

    for (const detail of rejected) {
      await act(async () => {
        handler?.({
          type: TIMELINE_MESSAGES.DETAIL,
          sessionName,
          requestId: `detail-${detail.fieldPath}`,
          status: TIMELINE_RESPONSE_STATUS.OK,
          value: 'polluted',
          ...detail,
        } as ServerMessage);
      });
      expect(screen.getByTestId('probe').textContent).toBe('safe preview|other preview');
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }

    await act(async () => {
      handler?.({
        type: TIMELINE_MESSAGES.DETAIL,
        sessionName,
        requestId: 'detail-safe',
        detailId: 'td_safe',
        eventId,
        fieldPath: 'payload.text',
        status: TIMELINE_RESPONSE_STATUS.OK,
        value: 'hydrated safely',
      } as ServerMessage);
    });

    expect(screen.getByTestId('probe').textContent).toBe('hydrated safely|other preview');
  });

  it('renders immediately from globally ingested timeline events before the first history request returns', async () => {
    const sessionName = `deck_sub_codex_sdk_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-live');

    ingestTimelineEventForCache({
      eventId: `${sessionName}-live-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 7,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'live cached text' },
    }, serverId);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineReplayRequest: vi.fn(() => 'replay-after-ts'),
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe' }, events[0]?.payload.text as string ?? '');
    }

    render(h(Probe, {}));

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('live cached text');
    });
    expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
      sessionName, 200, undefined, undefined,
      expect.objectContaining({ afterSeq: 1, epoch: 7, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER }),
      1024 * 1024,
    );

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-live',
        epoch: 7,
        events: [],
      } as ServerMessage);
    });

    expect(screen.getByTestId('probe').textContent).toBe('live cached text');
  });

  it('does not let a late IndexedDB restore overwrite newer live timeline events', async () => {
    const sessionName = `deck_transport_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    const stored = [{
      eventId: `${sessionName}-stored-1`,
      sessionId: sessionName,
      ts: 1,
      epoch: 5,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'stored history' },
    }] satisfies TimelineEvent[];
    let resolveRecentEvents: ((events: TimelineEvent[]) => void) | null = null;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 1, epoch: 5 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(
      () => new Promise<TimelineEvent[]>((resolve) => {
        resolveRecentEvents = resolve;
      }),
    );

    function Probe() {
      const { events } = useTimeline(sessionName, null, serverId);
      return h(
        'div',
        { 'data-testid': 'probe' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    render(h(Probe, {}));

    await act(async () => {
      ingestTimelineEventForCache({
        eventId: `${sessionName}-live-1`,
        sessionId: sessionName,
        ts: 2,
        epoch: 5,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'live transport send' },
      }, serverId);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('live transport send');
    });

    await act(async () => {
      resolveRecentEvents?.(stored);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('stored history|live transport send');
    });
  });

  it('renders streaming timeline events without persisting each typewriter tick', async () => {
    const sessionName = `deck_transport_stream_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-stream',
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h(
        'div',
        { 'data-testid': 'probe-stream' },
        events.map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    render(h(Probe, {}));

    await act(async () => {
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-assistant`,
          sessionId: sessionName,
          ts: 1,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'partial', streaming: true },
        },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-stream').textContent).toBe('partial');
    });
    expect(putEventsSpy).not.toHaveBeenCalled();

    await act(async () => {
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-assistant`,
          sessionId: sessionName,
          ts: 2,
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'final', streaming: false },
        },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-stream').textContent).toBe('final');
    });
    expect(putEventsSpy).toHaveBeenCalledTimes(1);
    const persisted = putEventsSpy.mock.calls[0]?.[0] as TimelineEvent[];
    expect(persisted[0]?.payload).toMatchObject({ text: 'final', streaming: false });
  });

  it('keeps a late cancelled old turn before the newer user message', async () => {
    const sessionName = `deck_transport_late_cancel_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-late-cancel',
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h(
        'div',
        { 'data-testid': 'probe-late-cancel' },
        events
          .filter((event) => event.type === 'assistant.text' || event.type === 'user.message')
          .map((event) => String(event.payload.text ?? ''))
          .join('|'),
      );
    }

    render(h(Probe, {}));

    const oldAssistantEventId = `${sessionName}-old-assistant`;
    await act(async () => {
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: oldAssistantEventId,
          sessionId: sessionName,
          ts: 100,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'old partial', streaming: true },
        },
      } as ServerMessage);
    });
    await waitFor(() => {
      expect(screen.getByTestId('probe-late-cancel').textContent).toBe('old partial');
    });

    // More than ten intervening events reproduces the production Stop path:
    // queue state, synthetic tool terminals, delivery, running, and memory
    // context all arrive before the provider's delayed CANCELLED settlement.
    await act(async () => {
      for (let seq = 2; seq <= 13; seq += 1) {
        handler?.({
          type: 'timeline.event',
          event: {
            eventId: `${sessionName}-tool-${seq}`,
            sessionId: sessionName,
            ts: 100 + seq,
            epoch: 1,
            seq,
            source: 'daemon',
            confidence: 'high',
            type: 'tool.result',
            payload: { toolCallId: `tool-${seq}` },
          },
        } as ServerMessage);
      }
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-new-user`,
          sessionId: sessionName,
          ts: 200,
          epoch: 1,
          seq: 14,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'new message after stop', allowDuplicate: true },
        },
      } as ServerMessage);
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: oldAssistantEventId,
          sessionId: sessionName,
          ts: 100,
          epoch: 1,
          seq: 15,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'old partial\n\n⚠️ Turn cancelled', streaming: false, memoryExcluded: true },
        },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-late-cancel').textContent)
        .toBe('old partial\n\n⚠️ Turn cancelled|new message after stop');
    });
  });

  it('does not dedup confirmed user messages marked allowDuplicate', async () => {
    const sessionName = `deck_transport_dup_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-dup',
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h(
        'div',
        { 'data-testid': 'probe-dup' },
        events.filter((event) => event.type === 'user.message').map((event) => String(event.payload.text ?? '')).join('|'),
      );
    }

    render(h(Probe, {}));

    await act(async () => {
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-u1`,
          sessionId: sessionName,
          ts: 1,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'retry', allowDuplicate: true },
        },
      } as ServerMessage);
      handler?.({
        type: 'timeline.event',
        event: {
          eventId: `${sessionName}-u2`,
          sessionId: sessionName,
          ts: 2,
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'retry', allowDuplicate: true },
        },
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-dup').textContent).toBe('retry|retry');
    });
  });

  it('keeps timeline history isolated across servers for the same session name', async () => {
    const sessionName = `deck_shared_${Date.now()}`;
    let handlerA: ((msg: ServerMessage) => void) | null = null;
    let handlerB: ((msg: ServerMessage) => void) | null = null;

    const wsA: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handlerA = next;
        return () => { handlerA = null; };
      },
      sendTimelineHistoryRequest: () => 'history-a',
    } as unknown as WsClient;

    const wsB: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handlerB = next;
        return () => { handlerB = null; };
      },
      sendTimelineHistoryRequest: () => 'history-b',
    } as unknown as WsClient;

    function Probe({ name, ws, serverId }: { name: string; ws: WsClient; serverId: string }) {
      const { events } = useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': name }, String(events.length));
    }

    const first = render(h(Probe, { name: 'server-a', ws: wsA, serverId: 'srv-a' }));

    await act(async () => {
      handlerA?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-a',
        epoch: 100,
        events: [{
          eventId: `${sessionName}-a1`,
          sessionId: sessionName,
          ts: 1,
          epoch: 100,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'from-a' },
        }],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('server-a').textContent).toBe('1');
    });

    first.unmount();
    __resetTimelineCacheForTests();

    render(
      h('div', null,
        h(Probe, { name: 'server-b', ws: wsB, serverId: 'srv-b' }),
        h(Probe, { name: 'server-a-remount', ws: wsA, serverId: 'srv-a' }),
      ),
    );

    await waitFor(() => {
      expect(screen.getByTestId('server-b').textContent).toBe('0');
      expect(screen.getByTestId('server-a-remount').textContent).toBe('1');
    });
  });

  it('hydrates an empty transport timeline from chat.history before authoritative history arrives', async () => {
    const sessionName = `deck_transport_history_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-transport',
    } as unknown as WsClient;

    function Probe() {
      const { events, loading } = useTimeline(sessionName, ws, 'srv');
      return h(
        'div',
        {
          'data-testid': 'probe',
          'data-loading': String(loading),
        },
        events.map((event) => `${event.type}:${String(event.payload.text ?? event.payload.output ?? '')}`).join('|'),
      );
    }

    render(h(Probe));

    await act(async () => {
      handler?.({
        type: 'chat.history',
        sessionId: sessionName,
        events: [
          { type: 'user.message', sessionId: sessionName, text: 'hello', _ts: 10 },
          { type: 'assistant.text', sessionId: sessionName, text: 'world', _ts: 11 },
        ],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('probe').textContent).toBe('user.message:hello|assistant.text:world');
    });
  });

  it('retains queue identity from transport history so a delivered row cannot reappear below the timeline', async () => {
    const sessionName = `deck_transport_queue_history_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-transport-queue-identity',
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, 'srv');
      const event = events.find((candidate) => candidate.type === 'user.message');
      return h('div', {
        'data-testid': 'probe',
        'data-command-id': String(event?.payload.commandId ?? ''),
        'data-client-message-id': String(event?.payload.clientMessageId ?? ''),
        'data-queue-appended': String(event?.payload.queueAppended ?? false),
        'data-pending-version': String(event?.payload.pendingMessageVersion ?? ''),
      }, String(event?.payload.text ?? ''));
    }

    render(h(Probe));

    await act(async () => {
      handler?.({
        type: 'chat.history',
        sessionId: sessionName,
        events: [{
          type: 'user.message',
          sessionId: sessionName,
          text: 'already appended',
          commandId: 'append-id-1',
          clientMessageId: 'append-id-1',
          queueAppended: true,
          pendingMessageVersion: 12,
          _ts: 10,
        }],
      } as ServerMessage);
    });

    await waitFor(() => {
      const probe = screen.getByTestId('probe');
      expect(probe.textContent).toBe('already appended');
      expect(probe.getAttribute('data-command-id')).toBe('append-id-1');
      expect(probe.getAttribute('data-client-message-id')).toBe('append-id-1');
      expect(probe.getAttribute('data-queue-appended')).toBe('true');
      expect(probe.getAttribute('data-pending-version')).toBe('12');
    });
  });

  it('replaces provisional transport history with authoritative timeline.history instead of duplicating it', async () => {
    const sessionName = `deck_transport_history_replace_${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineHistoryRequest: () => 'history-transport-replace',
    } as unknown as WsClient;

    function Probe() {
      const { events } = useTimeline(sessionName, ws, 'srv');
      return h('div', { 'data-testid': 'probe' }, events.map((event) => String(event.payload.text ?? '')).join('|'));
    }

    render(h(Probe));

    await act(async () => {
      handler?.({
        type: 'chat.history',
        sessionId: sessionName,
        events: [
          { type: 'assistant.text', sessionId: sessionName, text: 'provisional', _ts: 10 },
        ],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('provisional');
    });

    await act(async () => {
      handler?.({
        type: 'timeline.history',
        sessionName,
        requestId: 'history-transport-replace',
        epoch: 1,
        events: [
          {
            eventId: `${sessionName}-1`,
            sessionId: sessionName,
            ts: 20,
            epoch: 1,
            seq: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'assistant.text',
            payload: { text: 'authoritative', streaming: false },
          },
        ],
      } as ServerMessage);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('authoritative');
    });
  });

  it('passes afterTs on browser-reconnect history request so the server gap-fills only missed events', async () => {
    // Regression: when the browser WS reconnected after a mobile background
    // the client fired a blank full-history request, which dumped at most
    // MAX_MEMORY_EVENTS (300) of recent events. Gaps longer than that window
    // silently dropped events. Now we compute the max ts of events already
    // rendered and pass it as afterTs so the server replays only the delta.
    const sessionName = `deck_reconnect_after_ts_${Date.now()}`;
    const serverId = `srv-${Date.now()}`;
    let handler: ((msg: ServerMessage) => void) | null = null;
    const sendTimelineHistoryRequest = vi.fn(() => 'history-reconnect');

    // Seed the shared cache so the hook mounts with known events — the
    // most recent has ts=5000, so reconnect should request from 4999 to keep
    // a 1ms overlap and avoid dropping an event on the boundary.
    ingestTimelineEventForCache({
      eventId: `${sessionName}-ingest-1`,
      sessionId: sessionName,
      ts: 3000,
      epoch: 1,
      seq: 1,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'older' },
    }, serverId);
    ingestTimelineEventForCache({
      eventId: `${sessionName}-ingest-2`,
      sessionId: sessionName,
      ts: 5000,
      epoch: 1,
      seq: 2,
      source: 'daemon',
      confidence: 'high',
      type: 'assistant.text',
      payload: { text: 'newest' },
    }, serverId);

    const ws: WsClient = {
      connected: true,
      onMessage: (next: (msg: ServerMessage) => void) => {
        handler = next;
        return () => { handler = null; };
      },
      sendTimelineReplayRequest: vi.fn(() => 'replay-after-ts'),
      sendTimelineHistoryRequest,
    } as unknown as WsClient;

    function Probe() {
      useTimeline(sessionName, ws, serverId);
      return h('div', { 'data-testid': 'probe' }, 'mounted');
    }

    render(h(Probe));
    await waitFor(() => {
      expect(screen.getByTestId('probe').textContent).toBe('mounted');
    });

    // Initial mount already has cached cursor state, so it asks only for the
    // missed tail instead of re-downloading a full recent-history snapshot.
    expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
      sessionName, 200, undefined, undefined,
      expect.objectContaining({ afterSeq: 2, epoch: 1, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER }),
      1024 * 1024,
    );
    sendTimelineHistoryRequest.mockClear();

    // Simulate browser WS reconnect. useTimeline should now gap-fill using
    // afterTs = max ts of currently-rendered events minus the 1ms overlap.
    await act(async () => {
      handler?.({ type: 'session.event', event: 'connected', session: '', state: 'connected' } as ServerMessage);
    });

    expect(ws.sendTimelineReplayRequest).toHaveBeenCalledWith(sessionName, 2, 1);
    expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
    expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
      sessionName, 200, undefined, undefined,
      expect.objectContaining({ afterSeq: 2, epoch: 1, direction: TIMELINE_CURSOR_DIRECTIONS.NEWER }),
      1024 * 1024,
    );
  });
  it('reports the cache step as empty, not done, when this device has no copy', async () => {
    // A bare "done" rendered a ✓ next to a blank chat, which reads as "your
    // history is cached but we refuse to show it" rather than "this device has
    // no copy yet". `empty` is terminal but distinguishable.
    const sessionName = `deck_cold_${Date.now()}`;
    const serverId = `srv-cold-${Date.now()}`;

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    let seenCacheStep: string | undefined;
    let seenCount = -1;
    let seenCacheCount: number | undefined;
    function Probe() {
      const { historyStatus, events } = useTimeline(sessionName, null, serverId);
      seenCacheStep = historyStatus?.steps.cache;
      seenCount = events.length;
      seenCacheCount = historyStatus?.counts.cache;
      return h('div', { 'data-testid': 'probe-cold' }, String(historyStatus?.steps.cache ?? ''));
    }
    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe-cold').textContent).toBe('empty');
    });
    // Nothing was restored, which is exactly why it must not claim success.
    expect(seenCount).toBe(0);
    expect(seenCacheStep).not.toBe('done');
    // The count is what makes "nothing stored" distinguishable from "stored but
    // not shown" without attaching a debugger.
    expect(seenCacheCount).toBe(0);
  });

  it('reports how many events the local read actually produced', async () => {
    const sessionName = `deck_counted_${Date.now()}`;
    const serverId = `srv-counted-${Date.now()}`;
    const stored: TimelineEvent[] = [1, 2, 3].map((n) => ({
      eventId: `${sessionName}-${n}`,
      sessionId: `${serverId}:${sessionName}`,
      ts: n, epoch: 1, seq: n,
      source: 'daemon', confidence: 'high',
      type: 'assistant.text',
      payload: { text: `local ${n}` },
    }));

    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue({ seq: 3, epoch: 1 });
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(async (key: string) => (
      key === `${serverId}:${sessionName}` ? stored : []
    ));

    let cacheCount: number | undefined;
    function Probe() {
      const { historyStatus } = useTimeline(sessionName, null, serverId);
      cacheCount = historyStatus?.counts.cache;
      return h('div', { 'data-testid': 'probe-count' }, String(historyStatus?.counts.cache ?? ''));
    }
    render(h(Probe));

    await waitFor(() => {
      expect(screen.getByTestId('probe-count').textContent).toBe('3');
    });
    expect(cacheCount).toBe(3);
  });
  // Both regressions below come from deriving the local-cache verdict from the
  // rendered timeline instead of from what the local sources actually returned.
  it('keeps the localStorage count when IndexedDB then returns nothing', async () => {
    // Previously the IDB completion overwrote the step with `stored.length`,
    // rendering "✓ 本地缓存 0" while four locally restored messages were on
    // screen — the number contradicting the view it was meant to explain.
    const events = makeEvents('deck_sub_seed_then_empty', 4);
    localStorage.setItem(
      'rcc_timeline_snapshot:srv:deck_sub_seed_then_empty',
      JSON.stringify(events),
    );
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe() {
      const { historyStatus } = useTimeline('deck_sub_seed_then_empty', null, 'srv');
      return h(
        'div',
        { 'data-testid': 'probe-seed', 'data-state': historyStatus?.steps.cache ?? '' },
        String(historyStatus?.counts.cache ?? ''),
      );
    }
    render(h(Probe));

    // The IDB read settles asynchronously; the point is what it must NOT do to
    // the already-restored local count when it comes back empty.
    await waitFor(() => {
      expect(screen.getByTestId('probe-seed').getAttribute('data-state')).toBe('done');
    });
    const probe = screen.getByTestId('probe-seed');
    expect(probe.textContent).toBe('4');
    expect(probe.textContent).not.toBe('0');
  });

  it('does not let a live event promote an empty local store to a hit', async () => {
    // The failure this number exists to expose is "nothing is stored on this
    // device". A realtime event landing WHILE the IDB read is still in flight
    // used to make that report as `done`, hiding the write-side bug.
    const sessionName = `deck_live_${Date.now()}`;
    const serverId = 'srv-live';
    const cacheKey = `${serverId}:${sessionName}`;

    // Hold the IDB read open so the live event provably lands first.
    // The read is issued once per key (scoped + bare fallback), so every
    // pending resolver has to be released, not just the first.
    const pendingReads: Array<(value: TimelineEvent[]) => void> = [];
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(
      () => new Promise<TimelineEvent[]>((resolve) => { pendingReads.push(resolve); }),
    );

    function Probe() {
      const { historyStatus, events: seen } = useTimeline(sessionName, null, serverId);
      return h('div', {
        'data-testid': 'probe-live',
        'data-state': historyStatus?.steps.cache ?? '',
        'data-count': String(historyStatus?.counts.cache ?? ''),
      }, String(seen.length));
    }
    render(h(Probe));
    await waitFor(() => expect(pendingReads.length).toBeGreaterThan(0));

    // A live event reaches the SAME `events` state the broken check inspected,
    // via the module cache subscription — not through any local-restore path.
    act(() => {
      __setTimelineCacheForTests(cacheKey, [{
        eventId: `${sessionName}-live-1`,
        sessionId: cacheKey,
        ts: 1, epoch: 1, seq: 1,
        source: 'daemon', confidence: 'high',
        type: 'assistant.text',
        payload: { text: 'live, not restored from disk' },
      } as TimelineEvent]);
    });
    // Precondition: the event really is in the rendered timeline before the
    // read settles — otherwise this test could not detect the regression.
    await waitFor(() => expect(screen.getByTestId('probe-live').textContent).toBe('1'));

    act(() => { for (const resolve of pendingReads.splice(0)) resolve([]); });
    // A fallback read may be issued only after the first resolves.
    await waitFor(() => {
      if (pendingReads.length > 0) {
        act(() => { for (const resolve of pendingReads.splice(0)) resolve([]); });
      }
      expect(screen.getByTestId('probe-live').getAttribute('data-state')).not.toBe('running');
    });

    // The event is real and on screen — but it did not come from the local
    // store, so the local verdict must stay "nothing here".
    expect(screen.getByTestId('probe-live').getAttribute('data-state')).toBe('empty');
    expect(screen.getByTestId('probe-live').getAttribute('data-count')).toBe('0');
  });
  it('re-accounts the local snapshot when the hook switches sessions', async () => {
    // On a session switch the mount-time seed no longer applies, so the
    // localStorage path is the ONLY thing that can register a local hit for the
    // new key. Without it an empty IDB read reports the new session as having
    // no local copy when it does.
    const seeded = makeEvents('deck_switch_target', 5);
    localStorage.setItem('rcc_timeline_snapshot:srv:deck_switch_target', JSON.stringify(seeded));
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { historyStatus } = useTimeline(session, null, 'srv');
      return h('div', {
        'data-testid': 'probe-switch',
        'data-state': historyStatus?.steps.cache ?? '',
      }, String(historyStatus?.counts.cache ?? ''));
    }

    // Start on a session with nothing stored, then switch to the seeded one.
    const view = render(h(Probe, { session: 'deck_switch_origin' }));
    await waitFor(() => {
      expect(screen.getByTestId('probe-switch').getAttribute('data-state')).toBe('empty');
    });

    view.rerender(h(Probe, { session: 'deck_switch_target' }));

    // Let the async IDB completion land too — asserting the FIRST 'done' would
    // pass even if the empty read later degraded it back to 'empty'/0.
    await waitFor(() => {
      expect(screen.getByTestId('probe-switch').getAttribute('data-state')).toBe('done');
    });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });

    expect(screen.getByTestId('probe-switch').getAttribute('data-state')).toBe('done');
    expect(screen.getByTestId('probe-switch').textContent).toBe('5');
  });
  it('raw-render paints a switched module-cache session before passive effects run', async () => {
    const target = makeEvents('deck_raw_switch_mem_target', 5);
    __setTimelineCacheForTests('srv:deck_raw_switch_mem_target', target);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { events: seen, loading } = useTimeline(session, null, 'srv');
      return h('div', {
        id: 'probe-raw-switch-mem',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const harness = createRawPreactHarness();
    try {
      preactRender(h(Probe, { session: 'deck_raw_switch_mem_origin' }), harness.container);
      await flushPrePaintUpdates();
      expect(harness.container.querySelector('#probe-raw-switch-mem')?.textContent).toBe('0:');

      preactRender(h(Probe, { session: 'deck_raw_switch_mem_target' }), harness.container);
      await flushPrePaintUpdates();

      // This intentionally avoids Testing Library's act(). Passive effects are
      // parked in queuedPassiveFrames, so old useEffect-only bootstrapping stays
      // invisible here. The selected session must be available before those
      // passive effects (and before any async IDB/daemon history) run.
      expect(harness.queuedPassiveFrames.length).toBeGreaterThan(0);
      expect(harness.container.querySelector('#probe-raw-switch-mem')?.textContent).toBe('5:deck_raw_switch_mem_target-0');
      expect(harness.container.querySelector('#probe-raw-switch-mem')?.getAttribute('data-loading')).toBe('false');
    } finally {
      harness.cleanup();
    }
  });

  it('raw-render paints a switched localStorage session before passive effects run', async () => {
    const target = makeEvents('deck_raw_switch_snapshot_target', 6);
    localStorage.setItem('rcc_timeline_snapshot:srv:deck_raw_switch_snapshot_target', JSON.stringify(target));
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { events: seen, loading } = useTimeline(session, null, 'srv');
      return h('div', {
        id: 'probe-raw-switch-localstorage',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const harness = createRawPreactHarness();
    try {
      preactRender(h(Probe, { session: 'deck_raw_switch_snapshot_origin' }), harness.container);
      await flushPrePaintUpdates();
      expect(harness.container.querySelector('#probe-raw-switch-localstorage')?.textContent).toBe('0:');

      preactRender(h(Probe, { session: 'deck_raw_switch_snapshot_target' }), harness.container);
      await flushPrePaintUpdates();

      expect(harness.queuedPassiveFrames.length).toBeGreaterThan(0);
      expect(harness.container.querySelector('#probe-raw-switch-localstorage')?.textContent).toBe('6:deck_raw_switch_snapshot_target-0');
      expect(harness.container.querySelector('#probe-raw-switch-localstorage')?.getAttribute('data-loading')).toBe('false');
    } finally {
      harness.cleanup();
    }
  });

  it('raw-render clears stale events immediately when switching to a session without any synchronous seed', async () => {
    const origin = makeEvents('deck_raw_switch_cold_origin', 3);
    __setTimelineCacheForTests('srv:deck_raw_switch_cold_origin', origin);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { events: seen, loading } = useTimeline(session, null, 'srv');
      return h('div', {
        id: 'probe-raw-switch-cold',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const harness = createRawPreactHarness();
    try {
      preactRender(h(Probe, { session: 'deck_raw_switch_cold_origin' }), harness.container);
      await flushPrePaintUpdates();
      expect(harness.container.querySelector('#probe-raw-switch-cold')?.textContent).toBe('3:deck_raw_switch_cold_origin-0');

      preactRender(h(Probe, { session: 'deck_raw_switch_cold_target' }), harness.container);
      await flushPrePaintUpdates();

      // The old session's bubbles must not survive until passive bootstrap gets
      // around to clearing them. Showing a fast loading state is preferable to
      // painting the wrong conversation.
      expect(harness.queuedPassiveFrames.length).toBeGreaterThan(0);
      expect(harness.container.querySelector('#probe-raw-switch-cold')?.textContent).toBe('0:');
      expect(harness.container.querySelector('#probe-raw-switch-cold')?.getAttribute('data-loading')).toBe('true');
    } finally {
      harness.cleanup();
    }
  });

  it('raw-render paints a retained inactive session before passive effects run when it becomes active', async () => {
    const sessionName = 'deck_raw_retained_activate_snapshot';
    const target = makeEvents(sessionName, 4);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ active }: { active: boolean }) {
      const { events: seen, loading } = useTimeline(sessionName, null, 'srv', {
        isActiveSession: active,
        isVisible: active,
      });
      return h('div', {
        id: 'probe-raw-retained-activate',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const harness = createRawPreactHarness();
    try {
      preactRender(h(Probe, { active: false }), harness.container);
      await flushPrePaintUpdates();
      expect(harness.container.querySelector('#probe-raw-retained-activate')?.textContent).toBe('0:');

      // Finish the inactive mount's passive bootstrap before writing the seed.
      // Otherwise Preact may flush that old passive effect at the beginning of
      // the next render and a useEffect-only implementation could read the
      // newly written snapshot before the active render, falsely passing.
      await drainQueuedPassiveFrames(harness.queuedPassiveFrames);
      expect(harness.queuedPassiveFrames).toHaveLength(0);

      localStorage.setItem(`rcc_timeline_snapshot:srv:${sessionName}`, JSON.stringify(target));
      preactRender(h(Probe, { active: true }), harness.container);
      await flushPrePaintUpdates();

      expect(harness.queuedPassiveFrames.length).toBeGreaterThan(0);
      expect(harness.container.querySelector('#probe-raw-retained-activate')?.textContent).toBe('4:deck_raw_retained_activate_snapshot-0');
      expect(harness.container.querySelector('#probe-raw-retained-activate')?.getAttribute('data-loading')).toBe('false');
    } finally {
      harness.cleanup();
    }
  });

  it('paints a switched session from module cache immediately before async history loads', () => {
    const target = makeEvents('deck_switch_mem_target', 7);
    __setTimelineCacheForTests('srv:deck_switch_mem_target', target);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { events: seen, loading } = useTimeline(session, null, 'srv');
      return h('div', {
        'data-testid': 'probe-switch-sync',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const view = render(h(Probe, { session: 'deck_switch_mem_origin' }));
    expect(screen.getByTestId('probe-switch-sync').textContent).toBe('0:');

    view.rerender(h(Probe, { session: 'deck_switch_mem_target' }));

    // No waitFor/async flush: the selected session's local cache must be
    // visible in the same browser turn, before IDB/daemon history can answer.
    expect(screen.getByTestId('probe-switch-sync').textContent).toBe('7:deck_switch_mem_target-0');
    expect(screen.getByTestId('probe-switch-sync').getAttribute('data-loading')).toBe('false');
  });
  it('paints a switched session from localStorage immediately before IndexedDB loads', () => {
    const target = makeEvents('deck_switch_snapshot_target', 6);
    localStorage.setItem('rcc_timeline_snapshot:srv:deck_switch_snapshot_target', JSON.stringify(target));
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ session }: { session: string }) {
      const { events: seen, loading } = useTimeline(session, null, 'srv');
      return h('div', {
        'data-testid': 'probe-switch-localstorage',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const view = render(h(Probe, { session: 'deck_switch_snapshot_origin' }));
    expect(screen.getByTestId('probe-switch-localstorage').textContent).toBe('0:');

    view.rerender(h(Probe, { session: 'deck_switch_snapshot_target' }));

    // Regression for mobile tab switches that showed an empty pane with only
    // "load earlier messages": useState's mount initializer does not re-run
    // on a session prop change, so the switch path must synchronously re-seed.
    expect(screen.getByTestId('probe-switch-localstorage').textContent).toBe('6:deck_switch_snapshot_target-0');
    expect(screen.getByTestId('probe-switch-localstorage').getAttribute('data-loading')).toBe('false');
  });
  it('paints a retained inactive session from localStorage immediately when it becomes active', () => {
    const sessionName = 'deck_retained_activate_snapshot';
    const target = makeEvents(sessionName, 4);
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    function Probe({ active }: { active: boolean }) {
      const { events: seen, loading } = useTimeline(sessionName, null, 'srv', {
        isActiveSession: active,
        isVisible: active,
      });
      return h('div', {
        'data-testid': 'probe-retained-activate',
        'data-loading': String(loading),
      }, `${seen.length}:${String(seen[0]?.payload.text ?? '')}`);
    }

    const view = render(h(Probe, { active: false }));
    expect(screen.getByTestId('probe-retained-activate').textContent).toBe('0:');

    // Simulate the production retained-window case: the inactive hook instance
    // survives, and another already-mounted presentation / pagehide writes the
    // local tail before this retained window is focused. The session/cacheKey
    // does NOT change, so only the active flip can synchronously re-seed it.
    localStorage.setItem(`rcc_timeline_snapshot:srv:${sessionName}`, JSON.stringify(target));
    view.rerender(h(Probe, { active: true }));

    expect(screen.getByTestId('probe-retained-activate').textContent).toBe('4:deck_retained_activate_snapshot-0');
    expect(screen.getByTestId('probe-retained-activate').getAttribute('data-loading')).toBe('false');
  });
  it('does not carry one session\'s local count into the next', async () => {
    // Switching from a session WITH a local copy to one without must not
    // inherit the previous ledger — that would report a cold session as a
    // healthy local hit: the same false positive this ledger exists to stop,
    // across sessions instead of across sources.
    //
    // A connected ws stub is required, not decoration: with `ws: null` the
    // switched-to session settles into `idle`/`skipped` (no daemon path exists
    // to drive it), so the cache verdict never resolves and nothing is assertable.
    const seeded = makeEvents('deck_carry_from', 5);
    localStorage.setItem('rcc_timeline_snapshot:srv:deck_carry_from', JSON.stringify(seeded));
    vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
    vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
    vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);

    const ws: WsClient = {
      get connected() { return true; },
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest: () => 'history-carry',
    } as unknown as WsClient;

    function Probe({ session }: { session: string }) {
      const { historyStatus } = useTimeline(session, ws, 'srv');
      return h('div', {
        'data-testid': 'probe-carry',
        'data-state': historyStatus?.steps.cache ?? '',
      }, String(historyStatus?.counts.cache ?? ''));
    }

    const view = render(h(Probe, { session: 'deck_carry_from' }));
    await waitFor(() => {
      expect(screen.getByTestId('probe-carry').textContent).toBe('5');
    });

    view.rerender(h(Probe, { session: 'deck_carry_to' }));
    await waitFor(() => {
      expect(screen.getByTestId('probe-carry').getAttribute('data-state')).not.toBe('running');
    });
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 0); }); });

    // The new session has nothing stored; the previous 5 must not follow it.
    expect(screen.getByTestId('probe-carry').getAttribute('data-state')).toBe('empty');
    expect(screen.getByTestId('probe-carry').textContent).toBe('0');
  });
  // Cold start: the status must say WHICH of "still coming" vs "nothing will be
  // fetched" applies. Reporting a blanket idle made the pane render its
  // empty-chat placeholder with no progress strip while history was on its way.
  describe('cold-start daemon step', () => {
    function mountProbe(opts: { connected: boolean; isActiveSession: boolean; sessionName: string }) {
      vi.spyOn(TimelineDB.prototype, 'open').mockResolvedValue();
      vi.spyOn(TimelineDB.prototype, 'getLastSeqAndEpoch').mockResolvedValue(null);
      vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
      const ws: WsClient = {
        get connected() { return opts.connected; },
        onMessage: () => () => {},
        sendTimelineHistoryRequest: () => 'h1',
      } as unknown as WsClient;

      let daemon = '';
      function Probe() {
        // No serverId: the blank-pane HTTP self-heal would otherwise park an
        // unrelated `http` step in pending and mask what `daemon` is doing.
        const { historyStatus } = useTimeline(opts.sessionName, ws, undefined, {
          isActiveSession: opts.isActiveSession,
        });
        daemon = historyStatus?.steps.daemon ?? '';
        return h('div', { 'data-testid': 'probe-daemon' }, daemon);
      }
      render(h(Probe));
      return () => daemon;
    }

    it('keeps the daemon step pending while an active timeline waits for the socket', async () => {
      const read = mountProbe({ connected: false, isActiveSession: true, sessionName: `deck_cold_wait_${Date.now()}` });

      // Assert the SETTLED state, not the transient one: the blanket idle reset
      // used to wipe this the moment `loading` cleared.
      await vi.waitFor(() => expect(read()).toBe('pending'), { timeout: 3_000 });
      await act(async () => { await new Promise((r) => setTimeout(r, 250)); });
      expect(read()).toBe('pending');
    });

    it('starts daemon history before a cold IndexedDB read resolves', async () => {
      const sessionName = `deck_cold_idb_stall_${Date.now()}`;
      vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(() => new Promise(() => {}));
      const sendTimelineHistoryRequest = vi.fn(() => 'h-idb-stall');
      const ws: WsClient = {
        connected: true,
        onMessage: () => () => {},
        sendTimelineHistoryRequest,
      } as unknown as WsClient;

      function Probe() {
        const timeline = useTimeline(sessionName, ws, 'srv', { isActiveSession: true });
        return h('div', {
          'data-testid': 'probe-idb-stall',
          'data-cache': timeline.historyStatus?.steps.cache ?? '',
          'data-daemon': timeline.historyStatus?.steps.daemon ?? '',
        });
      }
      render(h(Probe));

      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sessionName, 200));
      expect(screen.getByTestId('probe-idb-stall').getAttribute('data-cache')).toBe('running');
      expect(screen.getByTestId('probe-idb-stall').getAttribute('data-daemon')).toBe('running');
    });

    it('ends the cache-only spinner and starts HTTP recovery when IndexedDB never settles', async () => {
      vi.useFakeTimers();
      const sessionName = `deck_cold_idb_deadline_${Date.now()}`;
      vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockImplementation(() => new Promise(() => {}));
      const ws: WsClient = {
        connected: true,
        onMessage: () => () => {},
        sendTimelineHistoryRequest: vi.fn(() => 'h-idb-deadline'),
      } as unknown as WsClient;

      function Probe() {
        const timeline = useTimeline(sessionName, ws, 'srv', { isActiveSession: true });
        return h('div', {
          'data-testid': 'probe-idb-deadline',
          'data-loading': String(timeline.loading),
          'data-cache': timeline.historyStatus?.steps.cache ?? '',
        });
      }
      render(h(Probe));
      await act(async () => { await flushMicrotasks(); });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_200);
        await vi.advanceTimersByTimeAsync(1);
        await flushMicrotasks();
      });

      expect(screen.getByTestId('probe-idb-deadline').getAttribute('data-loading')).toBe('false');
      expect(screen.getByTestId('probe-idb-deadline').getAttribute('data-cache')).toBe('offline');
      expect(fetchHistorySpy).toHaveBeenCalled();
    });

    it('marks the daemon step offline when an inactive timeline will never request', async () => {
      const read = mountProbe({ connected: false, isActiveSession: false, sessionName: `deck_cold_inactive_${Date.now()}` });

      // Inactive timelines deliberately never issue the request, so a spinner
      // here would never resolve — this must be terminal, not pending.
      await vi.waitFor(() => expect(read()).toBe('offline'), { timeout: 3_000 });
    });

    it('gives up waiting for the socket after a bound instead of spinning forever', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const read = mountProbe({ connected: false, isActiveSession: true, sessionName: `deck_cold_bound_${Date.now()}` });
        await vi.waitFor(() => expect(read()).toBe('pending'), { timeout: 3_000 });

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000 + 500); });
      expect(read()).toBe('offline');
    } finally {
      vi.useRealTimers();
    }
  });
});

  it('bounds persisted localStorage rcc_timeline_snapshot:* count across many servers while sparing the active server', async () => {
    vi.useFakeTimers();
    try {
      __clearPersistedTimelineSnapshotsForTests();
      const baseServer = 'srv-active-cap';
      for (let i = 0; i < 14; i += 1) {
        const srv = i === 0 || i >= 12 ? baseServer : `srv-cap-${i}`;
        const sessionName = `deck_cap_${i}_brain`;
        const cacheKey = `${srv}:${sessionName}`;
        __setTimelineCacheForTests(cacheKey, [
          {
            eventId: `ev-${i}`,
            sessionId: sessionName,
            ts: 1000 + i,
            epoch: 1,
            seq: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'assistant.text',
            payload: { text: `msg-${i}` },
          },
        ]);
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      }
      const snapshotKeys: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (key?.startsWith('rcc_timeline_snapshot:')) snapshotKeys.push(key);
      }
      expect(snapshotKeys.length).toBeLessThanOrEqual(12);
      expect(localStorage.getItem(`rcc_timeline_snapshot:${baseServer}:deck_cap_0_brain`)).not.toBeNull();
      expect(localStorage.getItem(`rcc_timeline_snapshot:${baseServer}:deck_cap_13_brain`)).not.toBeNull();
      expect(localStorage.getItem('rcc_timeline_snapshot:srv-cap-1:deck_cap_1_brain')).toBeNull();
      expect(localStorage.getItem('rcc_timeline_snapshot:srv-cap-2:deck_cap_2_brain')).toBeNull();
    } finally {
      __clearPersistedTimelineSnapshotsForTests();
      vi.useRealTimers();
    }
  });

  it('evicts oldest unsubscribed sessions past MAX_CACHED_SESSIONS (24), refreshes MRU on read, and preserves active subscribers', () => {
    const subscribedKey = 'srv:deck_lru_subscribed';
    const unsubscribe = getTimelineStore(subscribedKey).subscribe(() => {});
    try {
      __setTimelineCacheForTests(subscribedKey, makeEvents('deck_lru_subscribed', 2));

      for (let i = 0; i < 25; i += 1) {
        const key = `srv:deck_lru_${i}`;
        __setTimelineCacheForTests(key, makeEvents(`deck_lru_${i}`, 2));
        if (i === 2) {
          // Read session 0 after writing sessions 1 & 2 so 0 moves to MRU and 1, 2 become oldest idle keys.
          expect(getCachedTimelineEvents('srv', 'deck_lru_0')).toHaveLength(2);
        }
      }

      const cachedKeys = __getTimelineCacheKeysForTests();
      expect(cachedKeys.length).toBeLessThanOrEqual(24);
      expect(cachedKeys).toContain(subscribedKey);
      expect(cachedKeys).toContain('srv:deck_lru_0');
      expect(__getTimelineCacheForTests(subscribedKey)).toHaveLength(2);
      // Oldest unsubscribed idle keys (1 and 2) were evicted while read-refreshed 0 and newer keys stay bounded.
      expect(cachedKeys).not.toContain('srv:deck_lru_1');
      expect(cachedKeys).not.toContain('srv:deck_lru_2');
      expect(__getTimelineSnapshotBookkeepingKeysForTests()).not.toContain('srv:deck_lru_1');
      expect(getTimelineStoreKeys()).not.toContain('srv:deck_lru_1');
      expect(peekTimelineStore('srv:deck_lru_not_allocated')?.events).toEqual([]);
      expect(getTimelineStoreKeys()).not.toContain('srv:deck_lru_not_allocated');
    } finally {
      unsubscribe();
    }
  });

  it('keeps hot idle caches bounded on routine iOS hide/pagehide while pruning all idle caches on imcodes:memory-warning', () => {
    const activeKey = 'srv:deck_mem_active';
    const hotIdleKey = 'srv:deck_mem_idle_hot';
    const overflowIdleKey = 'srv:deck_mem_idle_overflow';
    const unsubscribe = getTimelineStore(activeKey).subscribe(() => {});
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    try {
      document.documentElement.removeAttribute('data-native-platform');
      __setTimelineCacheForTests(activeKey, makeEvents('deck_mem_active', 2));
      __setTimelineCacheForTests(overflowIdleKey, makeEvents('deck_mem_idle_overflow', 2));
      for (let i = 0; i < 4; i += 1) {
        __setTimelineCacheForTests(`srv:deck_mem_idle_${i}`, makeEvents(`deck_mem_idle_${i}`, 2));
      }
      __setTimelineCacheForTests(hotIdleKey, makeEvents('deck_mem_idle_hot', 2));

      // Non-iOS pagehide keeps all 7 cached entries (limit is 32 on desktop).
      window.dispatchEvent(new Event('pagehide'));
      expect(__getTimelineCacheForTests(overflowIdleKey)).toHaveLength(2);
      expect(__getTimelineCacheForTests(hotIdleKey)).toHaveLength(2);

      // Routine iOS pagehide enforces mobile hot LRU budget (6) without wiping recent hot idle caches.
      document.documentElement.setAttribute('data-native-platform', 'ios');
      window.dispatchEvent(new Event('pagehide'));
      expect(__getTimelineCacheForTests(overflowIdleKey)).toBeUndefined();
      expect(__getTimelineCacheForTests(hotIdleKey)).toHaveLength(2);
      expect(__getTimelineCacheForTests(activeKey)).toHaveLength(2);

      // Real imcodes:memory-warning drops all idle entries while retaining active subscribers.
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(__getTimelineCacheForTests(hotIdleKey)).toBeUndefined();
      expect(__getTimelineCacheForTests(activeKey)).toHaveLength(2);
      expect(pruneIdleTimelineCaches(new Set([activeKey]))).toEqual([]);
    } finally {
      unsubscribe();
      if (prevPlatform === null) {
        document.documentElement.removeAttribute('data-native-platform');
      } else {
        document.documentElement.setAttribute('data-native-platform', prevPlatform);
      }
    }
  });

  it('keeps the 25th active subscriber bound to canonical store across memory-warning and converges idle excess on unsubscribe', () => {
    const unsubs: Array<() => void> = [];
    try {
      for (let i = 0; i < 24; i += 1) {
        const key = `srv:deck_active_full_${i}`;
        unsubs.push(getTimelineStore(key).subscribe(() => {}));
        __setTimelineCacheForTests(key, makeEvents(`deck_active_full_${i}`, 1));
      }

      const key25 = 'srv:deck_active_full_24';
      const listener25 = vi.fn();
      const unsub25 = getTimelineStore(key25).subscribe(listener25);
      unsubs.push(unsub25);

      expect(getTimelineStoreKeys()).toContain(key25);
      expect(getTimelineStoreKeys()).toHaveLength(25);
      expect(hasTimelineStoreSubscribers(key25)).toBe(true);

      __setTimelineCacheForTests(key25, makeEvents('deck_active_full_24', 2));
      expect(listener25).toHaveBeenCalled();
      expect(__getTimelineCacheForTests(key25)).toHaveLength(2);

      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(__getTimelineCacheForTests(key25)).toHaveLength(2);
      expect(getTimelineStoreKeys()).toContain(key25);

      // Unsubscribing the 25th entry converges both stores and eventsCache back down to 24.
      unsub25();
      unsubs.pop();
      expect(getTimelineStoreKeys()).toHaveLength(24);
      expect(getTimelineStoreKeys()).not.toContain(key25);
      expect(__getTimelineCacheKeysForTests()).toHaveLength(24);
      expect(__getTimelineCacheForTests(key25)).toBeUndefined();
    } finally {
      for (const unsub of unsubs) unsub();
    }
  });

  it('drains and persists frame-coalesced durable events before imcodes:memory-warning or LRU eviction drops idle cache', () => {
    const putSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    __clearPersistedTimelineSnapshotsForTests();
    try {
      // 1. memory-warning before next animation frame flushes queued durable tool.call
      ingestTimelineEventForCache({
        eventId: 'tool-mw-1',
        sessionId: 'deck_idle_mw_tool',
        ts: 1000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { tool: 'bash' },
      }, 'srv');
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));

      const mwPersistedIds = putSpy.mock.calls.flatMap((args) => (args[0] as TimelineEvent[]).map((e) => e.eventId));
      expect(mwPersistedIds).toContain('tool-mw-1');
      expect(localStorage.getItem('rcc_timeline_snapshot:srv:deck_idle_mw_tool')).toContain('tool-mw-1');
      expect(__getTimelineCacheForTests('srv:deck_idle_mw_tool')).toBeUndefined();

      // 2. LRU eviction before next animation frame flushes queued durable tool.result
      putSpy.mockClear();
      __setTimelineCacheForTests('srv:deck_lru_tool_victim', makeEvents('deck_lru_tool_victim', 1));
      ingestTimelineEventForCache({
        eventId: 'tool-lru-1',
        sessionId: 'deck_lru_tool_victim',
        ts: 2000,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.result',
        payload: { output: 'ok' },
      }, 'srv');
      for (let i = 0; i < 24; i += 1) {
        __setTimelineCacheForTests(`srv:deck_lru_filler_${i}`, makeEvents(`deck_lru_filler_${i}`, 1));
      }

      const lruPersistedIds = putSpy.mock.calls.flatMap((args) => (args[0] as TimelineEvent[]).map((e) => e.eventId));
      expect(lruPersistedIds).toContain('tool-lru-1');
      expect(localStorage.getItem('rcc_timeline_snapshot:srv:deck_lru_tool_victim')).toContain('tool-lru-1');
      expect(__getTimelineCacheForTests('srv:deck_lru_tool_victim')).toBeUndefined();

      // 3. Incognito idle session queued events still never persist on memory-warning eviction
      putSpy.mockClear();
      ingestTimelineEventForCache({
        eventId: 'tool-incog-1',
        sessionId: 'deck_incog_mw_tool',
        ts: 3000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.call',
        payload: { tool: 'secret', incognito: true },
      }, 'srv');
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      const incogPersistedIds = putSpy.mock.calls.flatMap((args) => (args[0] as TimelineEvent[]).map((e) => e.eventId));
      expect(incogPersistedIds).not.toContain('tool-incog-1');
      expect(localStorage.getItem('rcc_timeline_snapshot:srv:deck_incog_mw_tool')).toBeNull();
    } finally {
      __clearPersistedTimelineSnapshotsForTests();
    }
  });

  it('applies compact mobile/iOS LRU caps (6 caches, 8 stores, 400 history events) without altering desktop limits', () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    try {
      document.documentElement.setAttribute('data-native-platform', 'ios');

      for (let i = 0; i < 10; i += 1) {
        __setTimelineCacheForTests(`srv:ios_lru_${i}`, makeEvents(`ios_lru_${i}`, 2));
      }
      expect(__getTimelineCacheKeysForTests().length).toBeLessThanOrEqual(6);
      expect(getTimelineStoreKeys().length).toBeLessThanOrEqual(8);

      // Independent stores beyond 8 idle cap also evict on subscribe->unsubscribe
      const unsubs: Array<() => void> = [];
      for (let i = 0; i < 10; i += 1) {
        unsubs.push(getTimelineStore(`srv:ios_store_${i}`).subscribe(() => {}));
      }
      expect(getTimelineStoreKeys().length).toBeGreaterThanOrEqual(10);
      for (const unsub of unsubs) unsub();
      expect(getTimelineStoreKeys().length).toBeLessThanOrEqual(8);

      // History window merges cap to 400 on constrained mobile iOS vs 2000 on desktop
      const mobileExpanded = __mergeTimelineEventsForTests(
        makeEvents('ios_hist', 350),
        Array.from({ length: 120 }, (_, idx) => ({
          eventId: `ios_hist-${350 + idx}`,
          sessionId: 'ios_hist',
          ts: 350 + idx,
          epoch: 1,
          seq: 350 + idx,
          source: 'daemon' as const,
          confidence: 'high' as const,
          type: 'assistant.text',
          payload: { text: `ios_hist-${350 + idx}` },
        })),
        2000,
      );
      expect(mobileExpanded.length).toBeLessThanOrEqual(400 + 300 + 21);
    } finally {
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('preserves normal active/hot timelines across routine iOS hide/background-trim (only trimming >400) while imcodes:memory-warning compacts >120 and clears idle caches', () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const bigKey = 'srv:ios_big_active';
    const smallKey = 'srv:ios_small_active';
    const idleKey = 'srv:ios_idle_hidden';
    const unsubBig = getTimelineStore(bigKey).subscribe(() => {});
    const unsubSmall = getTimelineStore(smallKey).subscribe(() => {});
    try {
      __setTimelineCacheForTests(bigKey, makeEvents('ios_big_active', 240));
      __setTimelineCacheForTests(smallKey, makeEvents('ios_small_active', 40));
      __setTimelineCacheForTests(idleKey, makeEvents('ios_idle_hidden', 10));

      // Non-iOS desktop visibilitychange=hidden must NOT evict idle or compact active caches
      document.documentElement.removeAttribute('data-native-platform');
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(__getTimelineCacheForTests(idleKey)).toHaveLength(10);
      expect(__getTimelineCacheForTests(bigKey)).toHaveLength(240);

      // Routine iOS visibilitychange=hidden & imcodes:background-trim keep normal <=400 active timelines and hot idle caches intact!
      document.documentElement.setAttribute('data-native-platform', 'ios');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));
      expect(__getTimelineCacheForTests(idleKey)).toHaveLength(10);
      expect(__getTimelineCacheForTests(bigKey)).toHaveLength(240);
      expect(__getTimelineCacheForTests(smallKey)).toHaveLength(40);

      // Routine iOS background trim DOES cap genuinely oversized (>400) active timelines to 400
      __setTimelineCacheForTests(bigKey, makeEvents('ios_big_active', 520));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(__getTimelineCacheForTests(bigKey)).toHaveLength(400);
      expect(__getTimelineCacheForTests(bigKey)?.[0]?.eventId).toBe('ios_big_active-120');
      expect(__getTimelineCacheForTests(bigKey)?.[399]?.eventId).toBe('ios_big_active-519');
      expect(__getTimelineCacheForTests(idleKey)).toHaveLength(10);

      // Real iOS imcodes:memory-warning drops idle caches and compacts >120 to newest 120, leaving <=120 untouched
      window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      expect(__getTimelineCacheForTests(idleKey)).toBeUndefined();
      const compacted = __getTimelineCacheForTests(bigKey)!;
      expect(compacted).toHaveLength(120);
      expect(compacted[0]?.eventId).toBe('ios_big_active-400');
      expect(compacted[119]?.eventId).toBe('ios_big_active-519');
      expect(isTimelineHistoryCanonicalOrdered(compacted)).toBe(true);
      expect(getTimelineStore(bigKey).getSnapshot().events).toHaveLength(120);
      expect(__getTimelineCacheForTests(smallKey)).toHaveLength(40);
      expect(getTimelineStore(smallKey).getSnapshot().events).toHaveLength(40);
    } finally {
      unsubBig();
      unsubSmall();
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('keeps TimelineDB and loadOlderEvents working after iOS RAM compaction to 120 events', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(makeEvents('deck_compact_older', 200));
    const sendTimelinePageRequest = vi.fn().mockReturnValue('req-older-1');
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineRequest: vi.fn().mockReturnValue('req-hist-1'),
      sendTimelinePageRequest,
    } as unknown as WsClient;

    document.documentElement.setAttribute('data-native-platform', 'ios');
    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function Harness() {
      hookResult = useTimeline('deck_compact_older', ws, 'srv', { isActiveSession: true, isVisible: true });
      return null;
    }

    const view = render(h(Harness, null));
    try {
      await waitFor(() => expect(hookResult?.events).toHaveLength(200));

      // Backward pagination before compaction exhausts older history (hasMore=false -> hasOlderHistory=false)
      sendTimelinePageRequest.mockReturnValueOnce('req-older-0');
      act(() => {
        hookResult?.loadOlderEvents();
      });
      await act(async () => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_compact_older',
            requestId: 'req-older-0',
            epoch: 1,
            events: [],
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      await waitFor(() => expect(hookResult?.hasOlderHistory).toBe(false));
      sendTimelinePageRequest.mockClear();

      // Compaction trims RAM down to newest 120 events and re-enables older history loading
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => {
        expect(hookResult?.events).toHaveLength(120);
        expect(hookResult?.events[0]?.eventId).toBe('deck_compact_older-80');
        expect(hookResult?.hasOlderHistory).toBe(true);
      });

      // Calling loadOlderEvents requests events before the compacted tail's oldest event (ts=80)
      act(() => {
        hookResult?.loadOlderEvents();
      });
      expect(sendTimelinePageRequest).toHaveBeenCalledWith(
        'deck_compact_older',
        expect.objectContaining({ beforeTs: 80 }),
        expect.any(Number),
      );
      // TimelineDB still retains all 200 durable events
      expect(getRecentSpy).toHaveBeenCalled();
    } finally {
      view.unmount();
      getRecentSpy.mockRestore();
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('invalidates in-flight older pagination across compaction so late empty or structured responses never strand removed history', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(makeEvents('deck_inflight_older', 200));
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const sendTimelinePageRequest = vi.fn().mockReturnValue('req-older-inflight-1');
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineRequest: vi.fn().mockReturnValue('req-hist-1'),
      sendTimelinePageRequest,
    } as unknown as WsClient;

    document.documentElement.setAttribute('data-native-platform', 'ios');
    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function Harness() {
      hookResult = useTimeline('deck_inflight_older', ws, 'srv', { isActiveSession: true, isVisible: true });
      return null;
    }

    const view = render(h(Harness, null));
    try {
      await waitFor(() => expect(hookResult?.events).toHaveLength(200));

      // 1. Start older pagination BEFORE compaction (requests beforeTs=0)
      act(() => {
        hookResult?.loadOlderEvents();
      });
      expect(sendTimelinePageRequest).toHaveBeenCalledWith(
        'deck_inflight_older',
        expect.objectContaining({ beforeTs: 0 }),
        expect.any(Number),
      );
      expect(hookResult?.loadingOlder).toBe(true);

      // 2. Memory warning compacts 0..199 -> 80..199 while req-older-inflight-1 is still in flight
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => {
        expect(hookResult?.events).toHaveLength(120);
        expect(hookResult?.events[0]?.eventId).toBe('deck_inflight_older-80');
        expect(hookResult?.loadingOlder).toBe(false);
        expect(hookResult?.hasOlderHistory).toBe(true);
      });

      // 3. Late empty hasMore:false response for pre-trim req-older-inflight-1 must NOT set hasOlderHistory=false
      await act(async () => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_inflight_older',
            requestId: 'req-older-inflight-1',
            epoch: 1,
            events: [],
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      expect(hookResult?.hasOlderHistory).toBe(true);
      expect(hookResult?.events).toHaveLength(120);

      // 4. Repeat with structured cursor older response arriving after a second trim:
      //    persists to IDB without leaving a hole in RAM or skipping 0..79 on next loadOlderEvents()
      await act(async () => {
        __setTimelineCacheForTests('srv:deck_inflight_older', makeEvents('deck_inflight_older', 200));
      });
      await waitFor(() => expect(hookResult?.events).toHaveLength(200));
      sendTimelinePageRequest.mockReturnValueOnce('req-older-inflight-2');
      act(() => {
        hookResult?.loadOlderEvents();
      });
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => expect(hookResult?.events).toHaveLength(120));

      const ancientEvent = {
        eventId: 'deck_inflight_older-ancient-1',
        sessionId: 'deck_inflight_older',
        ts: -10,
        epoch: 1,
        seq: 0,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: 'ancient' },
      };
      putEventsSpy.mockClear();
      await act(async () => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.PAGE,
            sessionName: 'deck_inflight_older',
            requestId: 'req-older-inflight-2',
            epoch: 1,
            events: [ancientEvent],
            hasMore: true,
            nextCursor: { direction: TIMELINE_CURSOR_DIRECTIONS.OLDER, beforeTs: -10 },
          } as unknown as ServerMessage);
        }
      });
      // Ancient disjoint row was saved to IDB, NOT merged around the 0..79 hole in RAM
      expect(putEventsSpy).toHaveBeenCalledWith([expect.objectContaining({ eventId: 'deck_inflight_older-ancient-1' })]);
      expect(hookResult?.events).toHaveLength(120);
      expect(hookResult?.events[0]?.eventId).toBe('deck_inflight_older-80');

      // 5. Next loadOlderEvents() derives cursor from compacted oldest retained event (beforeTs=80)
      sendTimelinePageRequest.mockClear();
      sendTimelinePageRequest.mockReturnValueOnce('req-older-after-trim');
      act(() => {
        hookResult?.loadOlderEvents();
      });
      expect(sendTimelinePageRequest).toHaveBeenCalledWith(
        'deck_inflight_older',
        expect.objectContaining({ beforeTs: 80 }),
        expect.any(Number),
      );

      // Response for missing 0..79 merges cleanly back
      await act(async () => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.PAGE,
            sessionName: 'deck_inflight_older',
            requestId: 'req-older-after-trim',
            epoch: 1,
            events: makeEvents('deck_inflight_older', 80),
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      await waitFor(() => {
        expect(hookResult?.events).toHaveLength(200);
        expect(hookResult?.events[0]?.eventId).toBe('deck_inflight_older-0');
      });
    } finally {
      view.unmount();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('compacts mounted passive summary useTimeline hooks synchronously without waiting for the passive flush timer', async () => {
    vi.useFakeTimers();
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(makeEvents('deck_passive_compact', 200));
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineRequest: vi.fn().mockReturnValue('req-hist-passive'),
    } as unknown as WsClient;

    document.documentElement.setAttribute('data-native-platform', 'ios');
    __setTimelineCacheForTests('srv:deck_passive_compact', makeEvents('deck_passive_compact', 200));
    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function PassiveHarness() {
      hookResult = useTimeline('deck_passive_compact', ws, 'srv', {
        subscriptionMode: 'summary',
        isActiveSession: false,
        isVisible: false,
      });
      return null;
    }

    const view = render(h(PassiveHarness, null));
    try {
      expect(hookResult?.events).toHaveLength(200);

      // Dispatch memory warning and assert BEFORE advancing the 500-750ms passive flush timer
      act(() => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      expect(hookResult?.events).toHaveLength(120);
      expect(hookResult?.events[0]?.eventId).toBe('deck_passive_compact-80');

      // Advancing past the old passive timer window must NOT restore dropped rows, and later merges still deliver cleanly
      act(() => {
        ingestTimelineEventForCache({
          eventId: 'deck_passive_compact-200',
          sessionId: 'deck_passive_compact',
          ts: 200,
          epoch: 1,
          seq: 200,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'live-200' },
        }, 'srv');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(hookResult?.events).toHaveLength(121);
      expect(hookResult?.events[0]?.eventId).toBe('deck_passive_compact-80');
      expect(hookResult?.events[120]?.eventId).toBe('deck_passive_compact-200');
    } finally {
      view.unmount();
      vi.useRealTimers();
      getRecentSpy.mockRestore();
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('retains stale older-page invalidation across intervening forceRefresh and rejects late structured older pages across sibling same-session hooks', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue(makeEvents('deck_shared_older', 200));
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const sendTimelinePageRequest = vi.fn().mockReturnValue('req-shared-older-pretrim');
    const sendTimelineHistoryRequest = vi.fn().mockReturnValue('req-shared-forward-refresh');
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineRequest: vi.fn().mockReturnValue('req-hist-shared'),
      sendTimelineHistoryRequest,
      sendTimelinePageRequest,
    } as unknown as WsClient;

    document.documentElement.setAttribute('data-native-platform', 'ios');
    let hookA: ReturnType<typeof useTimeline> | null = null;
    let hookB: ReturnType<typeof useTimeline> | null = null;
    function DualHarness() {
      hookA = useTimeline('deck_shared_older', ws, 'srv', { isActiveSession: true, isVisible: true });
      hookB = useTimeline('deck_shared_older', ws, 'srv', { isActiveSession: false, isVisible: true, subscriptionMode: 'summary' });
      return null;
    }

    const view = render(h(DualHarness, null));
    try {
      await waitFor(() => {
        expect(hookA?.events).toHaveLength(200);
        expect(hookB?.events).toHaveLength(200);
      });

      // 1. Only Hook A initiates older pagination before compaction
      act(() => {
        hookA?.loadOlderEvents();
      });
      expect(sendTimelinePageRequest).toHaveBeenCalledWith(
        'deck_shared_older',
        expect.objectContaining({ beforeTs: 0 }),
        expect.any(Number),
      );

      // 2. Memory warning compacts 0..199 -> 80..199 on both presentations
      await act(async () => {
        window.dispatchEvent(new CustomEvent('imcodes:memory-warning'));
      });
      await waitFor(() => {
        expect(hookA?.events).toHaveLength(120);
        expect(hookB?.events).toHaveLength(120);
      });

      // 3. Intervening normal forceRefresh (sendForwardHistoryRequest with non-NEWER cursor) MUST NOT clear stale older tombstone
      act(() => {
        hookA?.forceRefresh();
      });
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith('deck_shared_older', expect.any(Number));

      // 4. Late structured older page for pre-trim req-shared-older-pretrim broadcasts to BOTH Hook A and Hook B:
      //    neither Hook A nor sibling Hook B may fall through to forward sync, overwrite olderCursorRef, or merge disjoint rows!
      const ancientEvent = {
        eventId: 'deck_shared_older-ancient-1',
        sessionId: 'deck_shared_older',
        ts: -25,
        epoch: 1,
        seq: 0,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: 'ancient-shared' },
      };
      putEventsSpy.mockClear();
      await act(async () => {
        for (const fn of [...messageListeners]) {
          fn({
            type: TIMELINE_MESSAGES.PAGE,
            sessionName: 'deck_shared_older',
            requestId: 'req-shared-older-pretrim',
            epoch: 1,
            events: [ancientEvent],
            hasMore: true,
            nextCursor: { direction: TIMELINE_CURSOR_DIRECTIONS.OLDER, beforeTs: -25 },
          } as unknown as ServerMessage);
        }
      });
      expect(putEventsSpy).toHaveBeenCalledWith([expect.objectContaining({ eventId: 'deck_shared_older-ancient-1' })]);
      expect(hookA?.events).toHaveLength(120);
      expect(hookB?.events).toHaveLength(120);
      expect(hookA?.events[0]?.eventId).toBe('deck_shared_older-80');
      expect(hookB?.events[0]?.eventId).toBe('deck_shared_older-80');

      // 5. Next loadOlderEvents() on BOTH Hook A and sibling Hook B still uses compacted oldest row (beforeTs=80)
      sendTimelinePageRequest.mockClear();
      sendTimelinePageRequest.mockReturnValueOnce('req-shared-older-b');
      act(() => {
        hookB?.loadOlderEvents();
      });
      expect(sendTimelinePageRequest).toHaveBeenCalledWith(
        'deck_shared_older',
        expect.objectContaining({ beforeTs: 80 }),
        expect.any(Number),
      );
    } finally {
      view.unmount();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('counterexample: mergeHistoryEventsYielding and applyRecoveredEvents apply newest chunks first and preserve ascending final order', async () => {
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const sendTimelineRequest = vi.fn().mockReturnValue('req-hist-newest');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest: sendTimelineRequest,
      sendTimelineRequest,
      sendTimelinePageRequest: vi.fn(),
    } as unknown as WsClient;

    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function Harness() {
      hookResult = useTimeline('deck_newest_yielding', ws, 'srv', { isActiveSession: true, isVisible: true });
      return null;
    }

    const view = render(h(Harness, null));
    try {
      await waitFor(() => expect(sendTimelineRequest).toHaveBeenCalled());

      // 1. mergeHistoryEventsYielding (>10 events -> 10-event chunks): first synchronous chunk must be NEWEST [15..24], NOT [0..9]
      vi.useFakeTimers();
      const wsEvents = makeEvents('deck_newest_yielding', 25);
      act(() => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_newest_yielding',
            requestId: 'req-hist-newest',
            epoch: 1,
            events: wsEvents,
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      expect(hookResult?.events).toHaveLength(10);
      expect(hookResult?.events[0]?.eventId).toBe('deck_newest_yielding-15');
      expect(hookResult?.events[9]?.eventId).toBe('deck_newest_yielding-24');

      // Advancing remaining macrotasks completes all 25 events in ascending chronological order
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(hookResult?.events).toHaveLength(25);
      expect(hookResult?.events.map((e) => e.ts)).toEqual(wsEvents.map((e) => e.ts));
      expect(isTimelineHistoryCanonicalOrdered(hookResult!.events)).toBe(true);

      // 2. applyRecoveredEvents (>20 events -> 20-event chunks): first chunk applied before setTimeout(0) yields must be NEWEST [25..44]
      let resolveHttp!: (value: { events: TimelineEvent[]; epoch: number; hasMore: boolean }) => void;
      fetchHistorySpy.mockImplementationOnce(() => new Promise((res) => {
        resolveHttp = res;
      }));
      const recoveredBatch = Array.from({ length: 45 }, (_, idx) => ({
        eventId: `backfill-${idx}`,
        sessionId: 'deck_newest_yielding',
        ts: 1_000 + idx,
        epoch: 1,
        seq: 1_000 + idx,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: `backfill-${idx}` },
      }));
      act(() => {
        hookResult?.forceRefresh();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchHistorySpy).toHaveBeenCalled();

      await act(async () => {
        resolveHttp({ events: recoveredBatch, epoch: 1, hasMore: false });
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
      const afterFirstChunkIds = (hookResult?.events ?? []).map((e) => e.eventId);
      expect(afterFirstChunkIds).toContain('backfill-44');
      expect(afterFirstChunkIds).toContain('backfill-25');
      expect(afterFirstChunkIds).not.toContain('backfill-0');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      const recoveredOnly = (hookResult?.events ?? []).filter((e) => e.eventId.startsWith('backfill-'));
      expect(recoveredOnly).toHaveLength(45);
      expect(recoveredOnly[0]?.eventId).toBe('backfill-0');
      expect(recoveredOnly[44]?.eventId).toBe('backfill-44');
      expect(isTimelineHistoryCanonicalOrdered(hookResult!.events)).toBe(true);
    } finally {
      vi.useRealTimers();
      view.unmount();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      fetchHistorySpy.mockReset();
    }
  });

  it('counterexample (P0 #1): persists full WS HISTORY/REPLAY and HTTP batches upfront, flushes cache on mid-drain unmount, and never advances verifiedCursor past unapplied chunks', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const sendTimelineHistoryRequest = vi.fn().mockReturnValue('req-hist-abort-1');
    const sendReplayRequest = vi.fn().mockReturnValue('req-replay-abort-1');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest,
      sendTimelineRequest: sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
      sendReplayRequest,
    } as unknown as WsClient;

    const renderHarness = (sessionName: string) => {
      let current: ReturnType<typeof useTimeline> | null = null;
      function Harness() {
        current = useTimeline(sessionName, ws, 'srv', { isActiveSession: true, isVisible: true });
        return null;
      }
      const view = render(h(Harness, null));
      return { view, get: () => current };
    };

    try {
      // A. WS HISTORY: 25 events arrive; unmount immediately after chunk 1 ([15..24]) before setTimeout(0) runs [0..14]
      const h1 = renderHarness('deck_abort_hist');
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();
      const histEvents = Array.from({ length: 25 }, (_, i) => ({
        eventId: `ah-${i}`,
        sessionId: 'deck_abort_hist',
        ts: 100 + i,
        epoch: 1,
        seq: i + 1,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: `ah-${i}` },
      }));
      putEventsSpy.mockClear();
      act(() => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_abort_hist',
            requestId: 'req-hist-abort-1',
            epoch: 1,
            events: histEvents,
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      // Immediately after synchronous chunk 1: only newest 10 in state, ALL 25 already sent to IDB putEvents, cursor NOT yet at seq 25!
      expect(h1.get()?.events).toHaveLength(10);
      expect(putEventsSpy.mock.calls.flatMap((c) => c[0]).map((e) => e.eventId)).toContain('ah-0');
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_hist')).toBeUndefined();

      // Unmount before macrotask chunk 2 fires -> flushRemainingToCache folds [0..14] into eventsCache without cursor overshoot
      h1.view.unmount();
      vi.useRealTimers();
      expect(__getTimelineCacheForTests('srv:deck_abort_hist')).toHaveLength(25);
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_hist')).toBeUndefined();

      sendTimelineHistoryRequest.mockClear();
      const h1Reopen = renderHarness('deck_abort_hist');
      expect(h1Reopen.get()?.events).toHaveLength(25);
      expect(h1Reopen.get()?.events[0]?.eventId).toBe('ah-0');
      expect(h1Reopen.get()?.events[24]?.eventId).toBe('ah-24');
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      expect(sendTimelineHistoryRequest.mock.calls[0]?.[2]).toBeUndefined();
      h1Reopen.view.unmount();

      // B. WS REPLAY: pre-seed seq 1..2, then receive 25 replay events (seq 10..34) -> unmount after chunk 1
      const h2 = renderHarness('deck_abort_replay');
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      act(() => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_abort_replay',
            requestId: 'req-hist-abort-1',
            epoch: 1,
            events: [
              { eventId: 'ar-base-1', sessionId: 'deck_abort_replay', ts: 1, epoch: 1, seq: 1, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: '1' } },
              { eventId: 'ar-base-2', sessionId: 'deck_abort_replay', ts: 2, epoch: 1, seq: 2, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: '2' } },
            ],
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      await waitFor(() => expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_replay')?.seq).toBe(2));

      vi.useFakeTimers();
      putEventsSpy.mockClear();
      const replayBatch = Array.from({ length: 25 }, (_, i) => ({
        eventId: `ar-rep-${i}`,
        sessionId: 'deck_abort_replay',
        ts: 100 + i,
        epoch: 1,
        seq: 10 + i,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: `rep-${i}` },
      }));
      act(() => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.REPLAY,
            sessionName: 'deck_abort_replay',
            epoch: 1,
            events: replayBatch,
            truncated: false,
          } as unknown as ServerMessage);
        }
      });
      expect(putEventsSpy.mock.calls.flatMap((c) => c[0]).map((e) => e.eventId)).toContain('ar-rep-0');
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_replay')?.seq).toBe(2);
      h2.view.unmount();
      vi.useRealTimers();
      expect(__getTimelineCacheForTests('srv:deck_abort_replay')).toHaveLength(27);
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_replay')?.seq).toBe(2);

      // C. HTTP applyRecoveredEvents: 45 recovered events -> unmount after chunk 1 before setTimeout(0) yields
      const h3 = renderHarness('deck_abort_http');
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();
      let resolveHttp!: (v: { events: TimelineEvent[]; epoch: number; hasMore: boolean }) => void;
      fetchHistorySpy.mockImplementationOnce(() => new Promise((res) => { resolveHttp = res; }));
      const httpBatch = Array.from({ length: 45 }, (_, i) => ({
        eventId: `ahttp-${i}`,
        sessionId: 'deck_abort_http',
        ts: 500 + i,
        epoch: 1,
        seq: 500 + i,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: `ahttp-${i}` },
      }));
      act(() => {
        h3.get()?.forceRefresh();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      putEventsSpy.mockClear();
      await act(async () => {
        resolveHttp({ events: httpBatch, epoch: 1, hasMore: false });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      expect(putEventsSpy.mock.calls.flatMap((c) => c[0]).map((e) => e.eventId)).toContain('ahttp-0');
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_http')).toBeUndefined();
      h3.view.unmount();
      vi.useRealTimers();
      expect(__getTimelineCacheForTests('srv:deck_abort_http')).toHaveLength(45);
      expect(__getVerifiedTimelineCursorForTests('srv:deck_abort_http')).toBeUndefined();
    } finally {
      vi.useRealTimers();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      fetchHistorySpy.mockReset();
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('counterexample (P0 #2): applies forward chronological transport.queue.snapshot -> delivery across yielded chunks so queue state converges without delivery_without_baseline', async () => {
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const sendTimelineHistoryRequest = vi.fn().mockReturnValue('req-queue-chunk');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest,
      sendTimelineRequest: sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
    } as unknown as WsClient;

    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function Harness() {
      hookResult = useTimeline('deck_queue_chunk_order', ws, 'srv', { isActiveSession: true, isVisible: true });
      return null;
    }

    const view = render(h(Harness, null));
    try {
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      // Chunk 2 (oldest [0..4]): transport.queue.snapshot adding pending cmd-cross-chunk
      // Chunk 1 (newest [5..14]): transport.queue.delivery clearing cmd-cross-chunk
      const filler = Array.from({ length: 13 }, (_, i) => ({
        eventId: `q-mid-${i}`,
        sessionId: 'deck_queue_chunk_order',
        ts: 20 + i,
        epoch: 1,
        seq: 20 + i,
        source: 'daemon' as const,
        confidence: 'high' as const,
        type: 'assistant.text',
        payload: { text: `mid-${i}` },
      }));
      const batch: TimelineEvent[] = [
        {
          eventId: 'q-snap-1',
          sessionId: 'deck_queue_chunk_order',
          ts: 10,
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'transport.queue.snapshot',
          payload: {
            type: 'transport.queue.snapshot',
            sessionName: 'deck_queue_chunk_order',
            queueEpoch: 'eq-1',
            queueAuthorityId: 'auth-1',
            pendingMessageVersion: 1,
            pendingMessageEntries: [
              {
                clientMessageId: 'cmd-cross-chunk',
                text: 'queued across chunk',
                status: 'queued',
                placement: 'normal',
                ordinal: 0,
                createdAt: 10,
                updatedAt: 10,
              },
            ],
            failedMessageEntries: [],
            source: 'test',
          },
        } as unknown as TimelineEvent,
        ...filler,
        {
          eventId: 'q-deliv-1',
          sessionId: 'deck_queue_chunk_order',
          ts: 50,
          epoch: 1,
          seq: 50,
          source: 'daemon',
          confidence: 'high',
          type: 'transport.queue.delivery',
          payload: {
            type: 'transport.queue.delivery',
            sessionName: 'deck_queue_chunk_order',
            clientMessageId: 'cmd-cross-chunk',
            queueEpoch: 'eq-1',
            queueAuthorityId: 'auth-1',
            pendingMessageVersion: 2,
            deliveryFrameId: 'df-1',
            deliveryFrameVersion: 2,
          },
        } as unknown as TimelineEvent,
      ];

      act(() => {
        hookResult?.addOptimisticUserMessage('queued across chunk', 'cmd-cross-chunk', { queueAppend: true });
      });

      act(() => {
        for (const fn of messageListeners) {
          fn({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: 'deck_queue_chunk_order',
            requestId: 'req-queue-chunk',
            epoch: 1,
            events: batch,
            hasMore: false,
          } as unknown as ServerMessage);
        }
      });
      // Immediately after newest chunk 1 AND after chunk 2 completes: snapshot -> delivery already converged forward, so cmd-cross-chunk never flips back to queued: true!
      const optAfterChunk1 = hookResult?.events.find((e) => e.payload.commandId === 'cmd-cross-chunk');
      expect(optAfterChunk1?.payload.pending).toBe(false);
      expect(optAfterChunk1?.payload.acked).toBe(true);
      expect(optAfterChunk1?.payload.queued).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      const optAfterChunk2 = hookResult?.events.find((e) => e.payload.commandId === 'cmd-cross-chunk');
      expect(optAfterChunk2?.payload.pending).toBe(false);
      expect(optAfterChunk2?.payload.acked).toBe(true);
      expect(optAfterChunk2?.payload.queued).toBeUndefined();
      expect(hookResult?.events.some((e) => e.eventId === 'q-mid-0')).toBe(true);
      expect(hookResult?.events.some((e) => e.eventId === 'q-mid-12')).toBe(true);
    } finally {
      vi.useRealTimers();
      view.unmount();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
    }
  });

  it('counterexample (P0 #3): preserves unverified live event markers (>120 and <=400) across routine iOS hide/background-trim so unverified events never promote to verified cursor', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const prevVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const sendTimelineHistoryRequest = vi.fn().mockReturnValue('req-unverified');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn(() => () => {}),
      sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
    } as unknown as WsClient;

    document.documentElement.setAttribute('data-native-platform', 'ios');
    let hookResult: ReturnType<typeof useTimeline> | null = null;
    function Harness() {
      hookResult = useTimeline('deck_unverified_160', ws, 'srv', { isActiveSession: true, isVisible: true });
      return null;
    }

    const view = render(h(Harness, null));
    try {
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      for (let i = 0; i < 160; i += 1) {
        ingestTimelineEventForCache({
          eventId: `unv-live-${i}`,
          sessionId: 'deck_unverified_160',
          ts: 1000 + i,
          epoch: 1,
          seq: 1000 + i,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: `live-${i}` },
        }, 'srv', { live: true });
      }
      await waitFor(() => expect(hookResult?.events).toHaveLength(160));
      expect(__getUnverifiedLiveEventIdsForTests('srv:deck_unverified_160')).toHaveLength(160);
      expect(__getVerifiedTimelineCursorForTests('srv:deck_unverified_160')).toBeUndefined();

      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new CustomEvent('imcodes:background-trim'));

      // All 160 events remain in cache AND retain unverified status -> still no verified cursor derived from unverified live events!
      expect(__getTimelineCacheForTests('srv:deck_unverified_160')).toHaveLength(160);
      expect(__getUnverifiedLiveEventIdsForTests('srv:deck_unverified_160')).toHaveLength(160);
      expect(__getVerifiedTimelineCursorForTests('srv:deck_unverified_160')).toBeUndefined();

      sendTimelineHistoryRequest.mockClear();
      view.unmount();
      const reopenView = render(h(Harness, null));
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      expect(sendTimelineHistoryRequest.mock.calls[0]?.[2]).toBeUndefined();
      reopenView.unmount();
    } finally {
      view.unmount();
      getRecentSpy.mockRestore();
      if (prevVisibility) Object.defineProperty(document, 'visibilityState', prevVisibility);
      else delete (document as { visibilityState?: string }).visibilityState;
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('counterexample (Round 3 P0): rejects stale yielded completion across epoch switches on HISTORY, REPLAY, and HTTP recovery without regressing verifiedCursor, seqRef, or unverified live markers', async () => {
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    const messageListeners = new Set<(msg: ServerMessage) => void>();
    const sendTimelineHistoryRequest = vi.fn().mockReturnValue('req-ov-hist');
    const sendTimelineReplayRequest = vi.fn().mockReturnValue('req-ov-replay');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest,
      sendTimelineRequest: sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
      sendTimelineReplayRequest,
      sendSnapshotRequest: vi.fn(),
    } as unknown as WsClient;

    const emit = (msg: Record<string, unknown>) => {
      for (const fn of messageListeners) {
        fn(msg as unknown as ServerMessage);
      }
    };

    const makeEvents = (sessionName: string, prefix: string, count: number, epoch: number, seqStart: number, tsStart: number): TimelineEvent[] =>
      Array.from({ length: count }, (_, i) => ({
        eventId: `${prefix}-${i}`,
        sessionId: sessionName,
        ts: tsStart + i,
        epoch,
        seq: seqStart + i,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.text',
        payload: { text: `${prefix}-${i}` },
      }));

    const renderHarness = (sessionName: string) => {
      let current: ReturnType<typeof useTimeline> | null = null;
      function Harness() {
        current = useTimeline(sessionName, ws, 'srv', { isActiveSession: true, isVisible: true });
        return null;
      }
      const view = render(h(Harness, null));
      return { view, get: () => current };
    };

    try {
      // 1. Long HISTORY (epoch 1, seq 1..25, ts 1000..1024) overlapped by short HISTORY (epoch 2, seq 1..5, ts 200..204)
      const s1 = 'deck_ov_hist_hist';
      const v1 = renderHarness(s1);
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: s1,
          requestId: 'req-ov-hist',
          epoch: 1,
          events: makeEvents(s1, 'hh1', 25, 1, 1, 1000),
          hasMore: false,
        });
      });
      // Inject an unverified live event in epoch 2 (ts 500 > epoch2 maxTs 204, yet < stale epoch1 maxTs 1024)
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: s1,
          requestId: 'req-ov-hist-2',
          epoch: 2,
          events: makeEvents(s1, 'hh2', 5, 2, 1, 200),
          hasMore: false,
        });
        ingestTimelineEventForCache({
          eventId: 'hh2-unv-live',
          sessionId: s1,
          ts: 500,
          epoch: 2,
          seq: 99,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'unv-e2' },
        }, 'srv', { live: true });
      });

      // Drain remaining chunks from epoch 1
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${s1}`)).toEqual({ epoch: 2, seq: 5, maxTs: 204 });
      expect(__getUnverifiedLiveEventIdsForTests(`srv:${s1}`)).toContain('hh2-unv-live');

      sendTimelineReplayRequest.mockClear();
      act(() => {
        emit({ type: 'session.event', event: 'connected' });
      });
      expect(sendTimelineReplayRequest).toHaveBeenCalledWith(s1, 5, 2);
      v1.view.unmount();
      vi.useRealTimers();

      // 2. Long HISTORY (epoch 1, seq 1..25, ts 1000..1024) overlapped by short REPLAY (epoch 2, seq 1..5, ts 200..204)
      const s2 = 'deck_ov_hist_replay';
      const v2 = renderHarness(s2);
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: s2,
          requestId: 'req-ov-hist',
          epoch: 1,
          events: makeEvents(s2, 'hr1', 25, 1, 1, 1000),
          hasMore: false,
        });
        emit({
          type: TIMELINE_MESSAGES.REPLAY,
          sessionName: s2,
          epoch: 2,
          events: makeEvents(s2, 'hr2', 5, 2, 1, 200),
          truncated: false,
        });
        ingestTimelineEventForCache({
          eventId: 'hr2-unv-live',
          sessionId: s2,
          ts: 500,
          epoch: 2,
          seq: 99,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'unv-e2' },
        }, 'srv', { live: true });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${s2}`)).toEqual({ epoch: 2, seq: 5, maxTs: 204 });
      expect(__getUnverifiedLiveEventIdsForTests(`srv:${s2}`)).toContain('hr2-unv-live');

      sendTimelineReplayRequest.mockClear();
      act(() => {
        emit({ type: 'session.event', event: 'connected' });
      });
      expect(sendTimelineReplayRequest).toHaveBeenCalledWith(s2, 5, 2);
      v2.view.unmount();
      vi.useRealTimers();

      // 3. Long REPLAY (epoch 1, seq 10..34, ts 1000..1024) overlapped by short HISTORY (epoch 2, seq 1..5, ts 200..204)
      const s3 = 'deck_ov_replay_hist';
      const v3 = renderHarness(s3);
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      act(() => {
        emit({
          type: TIMELINE_MESSAGES.REPLAY,
          sessionName: s3,
          epoch: 1,
          events: makeEvents(s3, 'rh1', 25, 1, 10, 1000),
          truncated: false,
        });
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: s3,
          requestId: 'req-ov-hist',
          epoch: 2,
          events: makeEvents(s3, 'rh2', 5, 2, 1, 200),
          hasMore: false,
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${s3}`)).toEqual({ epoch: 2, seq: 5, maxTs: 204 });

      sendTimelineReplayRequest.mockClear();
      act(() => {
        emit({ type: 'session.event', event: 'connected' });
      });
      expect(sendTimelineReplayRequest).toHaveBeenCalledWith(s3, 5, 2);
      v3.view.unmount();
      vi.useRealTimers();

      // 4. Long HISTORY (epoch 1, seq 1..25) overlapped by REPLAY (epoch 2, truncated: true, seq 1..5)
      //    Must protect seqRef (never let stale epoch 1 seq=25 mix into epochRef=2 when verifiedCursor isn't set!)
      const s4 = 'deck_ov_replay_trunc';
      const v4 = renderHarness(s4);
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: s4,
          requestId: 'req-ov-hist',
          epoch: 1,
          events: makeEvents(s4, 'rt1', 25, 1, 1, 1000),
          hasMore: false,
        });
        emit({
          type: TIMELINE_MESSAGES.REPLAY,
          sessionName: s4,
          epoch: 2,
          events: makeEvents(s4, 'rt2', 5, 2, 1, 200),
          truncated: true,
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${s4}`)).toBeUndefined();

      sendTimelineReplayRequest.mockClear();
      act(() => {
        emit({ type: 'session.event', event: 'connected' });
      });
      expect(sendTimelineReplayRequest).toHaveBeenCalledWith(s4, 5, 2);
      v4.view.unmount();
      vi.useRealTimers();

      // 5. Yielding HTTP applyRecoveredEvents (epoch 1, 45 events seq 100..144) overlapped mid-drain by WS REPLAY (epoch 2, seq 1..5)
      const s5 = 'deck_ov_http_ws';
      const v5 = renderHarness(s5);
      await waitFor(() => expect(sendTimelineHistoryRequest).toHaveBeenCalled());
      vi.useFakeTimers();

      let resolveHttp!: (v: { events: TimelineEvent[]; epoch: number; hasMore: boolean }) => void;
      fetchHistorySpy.mockImplementationOnce(() => new Promise((res) => { resolveHttp = res; }));
      act(() => {
        v5.get()?.forceRefresh();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      await act(async () => {
        resolveHttp({ events: makeEvents(s5, 'http1', 45, 1, 100, 1000), epoch: 1, hasMore: false });
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
      });
      // HTTP has applied chunk 1 (20 events) and is paused at setTimeout(0). Now WS REPLAY epoch 2 arrives!
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.REPLAY,
          sessionName: s5,
          epoch: 2,
          events: makeEvents(s5, 'ws2', 5, 2, 1, 200),
          truncated: false,
        });
      });
      // Finish HTTP applyRecoveredEvents -> recordVerifiedNewestPage must reject stale epoch 1!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${s5}`)).toEqual({ epoch: 2, seq: 5, maxTs: 204 });

      sendTimelineReplayRequest.mockClear();
      act(() => {
        emit({ type: 'session.event', event: 'connected' });
      });
      expect(sendTimelineReplayRequest).toHaveBeenCalledWith(s5, 5, 2);
      v5.view.unmount();
    } finally {
      vi.useRealTimers();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      fetchHistorySpy.mockReset();
    }
  });

  it('auto catches up same-epoch seq gaps, coalesces streaming bursts, recovers SEQ_GAP before fromSeq, handles cross-epoch jumps, and cleans up on unmount (Cx10)', async () => {
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    fetchHistorySpy.mockReset();
    fetchHistorySpy.mockResolvedValue({ events: [], epoch: 2, hasMore: false, nextCursor: null });

    const messageListeners = new Set<(msg: ServerMessage) => void>();
    let reqCounter = 0;
    const sendTimelineHistoryRequest = vi.fn(() => `hist-gap-${++reqCounter}`);
    const sendTimelineReplayRequest = vi.fn(() => 'replay-gap');
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest,
      sendTimelineRequest: sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
      sendTimelineReplayRequest,
      sendSnapshotRequest: vi.fn(),
    } as unknown as WsClient;

    const emit = (msg: Record<string, unknown>) => {
      for (const fn of messageListeners) fn(msg as unknown as ServerMessage);
    };

    try {
      vi.useFakeTimers();
      // 1. Cx10 same-epoch gap + burst coalescing: seq=22 verified, burst 23..82 skipped/gapped, seq=64 text & seq=66 idle arrive
      const sGap = 'deck_cx10_seq_gap';
      let currentHook: ReturnType<typeof useTimeline> | null = null;
      function Harness({ sessionName }: { sessionName: string }) {
        currentHook = useTimeline(sessionName, ws, 'srv', { isActiveSession: true, isVisible: true });
        return null;
      }
      const view = render(h(Harness, { sessionName: sGap }));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(sendTimelineHistoryRequest).toHaveBeenCalled();

      // Bootstrap epoch=2 up to seq=22 (tool.result)
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: sGap,
          requestId: 'hist-gap-1',
          epoch: 2,
          events: [
            { eventId: 'e-21', sessionId: sGap, ts: 1000, epoch: 2, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
            { eventId: 'e-22', sessionId: sGap, ts: 1010, epoch: 2, seq: 22, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 't1', status: 'succeeded' } },
          ],
          hasMore: false,
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(__getVerifiedTimelineCursorForTests(`srv:${sGap}`)).toEqual({ epoch: 2, seq: 22, maxTs: 1010 });

      sendTimelineHistoryRequest.mockClear();
      fetchHistorySpy.mockClear();
      // Burst of 55 gapped streaming frames starting at seq=25 (missed seq=23,24)
      act(() => {
        for (let seq = 25; seq < 80; seq += 1) {
          emit({
            type: TIMELINE_MESSAGES.EVENT,
            event: {
              eventId: `stream-${seq}`,
              sessionId: sGap,
              ts: 1100 + seq,
              epoch: 2,
              seq,
              source: 'daemon',
              confidence: 'high',
              type: 'assistant.text',
              payload: { text: `chunk-${seq}`, streaming: true },
            },
          });
        }
        emit({
          type: TIMELINE_MESSAGES.EVENT,
          event: {
            eventId: 'e-81-idle',
            sessionId: sGap,
            ts: 2000,
            epoch: 2,
            seq: 81,
            source: 'daemon',
            confidence: 'high',
            type: 'session.state',
            payload: { state: 'idle' },
          },
        });
      });

      // Debounce coalesces entire 56-event burst to 1 catch-up at 400ms
      expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
      expect(__getVerifiedTimelineCursorForTests(`srv:${sGap}`)).toEqual({ epoch: 2, seq: 22, maxTs: 1010 });
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });

      expect(sendTimelineHistoryRequest).toHaveBeenCalledTimes(1);
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
        sGap,
        200,
        undefined,
        undefined,
        { epoch: 2, afterSeq: 22, direction: 'newer' },
        expect.any(Number),
      );
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

      // Missing durable events recover via WS history -> verifiedCursor advances & unverified IDs clear
      const gapReqId = sendTimelineHistoryRequest.mock.results.at(-1)?.value as string;
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: sGap,
          requestId: gapReqId,
          epoch: 2,
          events: [
            { eventId: 'e-23', sessionId: sGap, ts: 1050, epoch: 2, seq: 23, source: 'daemon', confidence: 'high', type: 'tool.call', payload: { toolCallId: 't2', tool: 'Read' } },
            { eventId: 'e-24', sessionId: sGap, ts: 1060, epoch: 2, seq: 24, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 't2', status: 'succeeded' } },
            { eventId: 'e-80', sessionId: sGap, ts: 1990, epoch: 2, seq: 80, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'final reply', streaming: false } },
            { eventId: 'e-81-idle', sessionId: sGap, ts: 2000, epoch: 2, seq: 81, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
          ],
          hasMore: false,
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(__getVerifiedTimelineCursorForTests(`srv:${sGap}`)).toEqual({ epoch: 2, seq: 81, maxTs: 1990 });
      expect(__getUnverifiedLiveEventIdsForTests(`srv:${sGap}`)).toEqual([]);
      expect(currentHook?.events.some((ev) => ev.eventId === 'e-80')).toBe(true);

      // Next contiguous live event advances cleanly
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.EVENT,
          event: { eventId: 'e-82', sessionId: sGap, ts: 2100, epoch: 2, seq: 82, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
        });
      });
      expect(__getVerifiedTimelineCursorForTests(`srv:${sGap}`)).toEqual({ epoch: 2, seq: 82, maxTs: 1990 });

      // 2. TIMELINE_MESSAGES.SEQ_GAP: dropped [83..90] -> must anchor BEFORE fromSeq (seq=82), never at toSeq=90
      sendTimelineHistoryRequest.mockClear();
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.SEQ_GAP,
          sessionId: sGap,
          epoch: 2,
          fromSeq: 83,
          toSeq: 90,
          reason: 'backpressure',
          backfill: true,
        });
      });
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
        sGap,
        200,
        undefined,
        undefined,
        { epoch: 2, afterSeq: 82, direction: 'newer' },
        expect.any(Number),
      );

      // 3. Cross-epoch live jump (daemon restarted epoch 2 -> 3 without DAEMON_MSG.RECONNECTED)
      await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
      sendTimelineHistoryRequest.mockClear();
      fetchHistorySpy.mockClear();
      fetchHistorySpy.mockResolvedValueOnce({
        events: [
          { eventId: 'e3-1', sessionId: sGap, ts: 3000, epoch: 3, seq: 1, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'epoch 3 reply' } },
        ],
        epoch: 3,
        hasMore: false,
        nextCursor: null,
      });
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.EVENT,
          event: { eventId: 'e3-2', sessionId: sGap, ts: 3010, epoch: 3, seq: 2, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });
      // Both WS latest-window (no old epoch cursor) and HTTP manualLatestWindow ran; HTTP epoch 3 updates verified cursor!
      expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(sGap, 200);
      expect(__getVerifiedTimelineCursorForTests(`srv:${sGap}`)).toEqual({ epoch: 3, seq: 1, maxTs: 3000 });

      // 4. Unmount / session switch cancels pending gap catch-up timer so nothing leaks into next session
      sendTimelineHistoryRequest.mockClear();
      fetchHistorySpy.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.EVENT,
          event: { eventId: 'e3-gap', sessionId: sGap, ts: 3500, epoch: 3, seq: 5, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'gap before switch' } },
        });
      });
      view.rerender(h(Harness, { sessionName: 'deck_cx10_other' }));
      sendTimelineHistoryRequest.mockClear();
      fetchHistorySpy.mockClear();
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      // Must never fire catch-up for the switched-away session sGap
      expect(sendTimelineHistoryRequest).not.toHaveBeenCalledWith(sGap, expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());
      expect(fetchHistorySpy).not.toHaveBeenCalledWith('srv', sGap, expect.anything());
      view.unmount();
    } finally {
      vi.useRealTimers();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      fetchHistorySpy.mockReset();
    }
  });

  it('self-heals stale thinking/running tail when authoritative idle arrives (without open tools) while protecting fresh turns', async () => {
    vi.useFakeTimers();
    const sessionName = `deck_stale_thinking_${Date.now()}`;
    const serverId = `srv-stale-think-${Date.now()}`;
    __setTimelineCacheForTests(`${serverId}:${sessionName}`, [
      {
        eventId: `${sessionName}-think`,
        sessionId: sessionName,
        ts: 10_000,
        epoch: 1,
        seq: 21,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.thinking',
        payload: {},
      },
      {
        eventId: `${sessionName}-tool-done`,
        sessionId: sessionName,
        ts: 12_000,
        epoch: 1,
        seq: 22,
        source: 'daemon',
        confidence: 'high',
        type: 'tool.result',
        payload: { toolCallId: 'c1', status: 'succeeded' },
      },
    ]);
    fetchHistorySpy.mockReset();
    fetchHistorySpy.mockResolvedValue({
      events: [
        {
          eventId: `${sessionName}-final`,
          sessionId: sessionName,
          ts: 15_000,
          epoch: 1,
          seq: 64,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'recovered final answer', streaming: false },
        },
      ],
      epoch: 1,
      hasMore: false,
      nextCursor: null,
    });
    const ws: WsClient = {
      connected: true,
      onMessage: () => () => { /* noop */ },
      sendTimelineHistoryRequest: vi.fn(() => 'hist-stale-thinking'),
    } as unknown as WsClient;

    function Probe({ state, idleAt }: { state: string; idleAt?: number }) {
      const timeline = useTimeline(sessionName, ws, serverId, {
        authoritativeSessionState: state,
        authoritativeIdleAt: idleAt,
      });
      return h('div', { 'data-testid': 'stale-thinking-probe' }, String(timeline.events.length));
    }

    const view = render(h(Probe, { state: 'running' }));
    await act(async () => { await Promise.resolve(); });
    expect(fetchHistorySpy).not.toHaveBeenCalled();

    // Even with openToolCount=0, authoritative idle triggers manualLatestWindow self-heal for stale thinking!
    view.rerender(h(Probe, { state: 'idle', idleAt: 20_000 }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
    expect(fetchHistorySpy).toHaveBeenCalledWith(serverId, sessionName, expect.objectContaining({ afterTs: undefined, limit: 200 }));
    view.unmount();

    // Fresh turn newer than authoritativeIdleAt must NOT falsely trigger self-heal
    fetchHistorySpy.mockClear();
    const sFresh = `deck_fresh_turn_${Date.now()}`;
    __setTimelineCacheForTests(`${serverId}:${sFresh}`, [
      {
        eventId: `${sFresh}-user`,
        sessionId: sFresh,
        ts: 24_000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'new prompt' },
      },
      {
        eventId: `${sFresh}-think`,
        sessionId: sFresh,
        ts: 25_000,
        epoch: 1,
        seq: 2,
        source: 'daemon',
        confidence: 'high',
        type: 'assistant.thinking',
        payload: {},
      },
    ]);
    function FreshProbe() {
      useTimeline(sFresh, ws, serverId, {
        authoritativeSessionState: 'idle',
        authoritativeIdleAt: 20_000,
      });
      return null;
    }
    const freshView = render(h(FreshProbe));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
    });
    expect(fetchHistorySpy).not.toHaveBeenCalled();
    freshView.unmount();
    vi.useRealTimers();
  });

  it('counterexample (Round 2 P0 #1): preserves shared-cacheKey live-gap catch-up across sibling views when either view unmounts and cancels when all unmount', async () => {
    const getRecentSpy = vi.spyOn(TimelineDB.prototype, 'getRecentEvents').mockResolvedValue([]);
    const putEventsSpy = vi.spyOn(TimelineDB.prototype, 'putEvents').mockResolvedValue();
    fetchHistorySpy.mockReset();
    fetchHistorySpy.mockResolvedValue({ events: [], epoch: 2, hasMore: false, nextCursor: null });

    const messageListeners = new Set<(msg: ServerMessage) => void>();
    let reqCounter = 0;
    const sendTimelineHistoryRequest = vi.fn(() => `hist-mv-${++reqCounter}`);
    const ws = {
      connected: true,
      serverId: 'srv',
      supportsTimelineProtocolRevision: () => true,
      onMessage: vi.fn((fn: (msg: ServerMessage) => void) => {
        messageListeners.add(fn);
        return () => messageListeners.delete(fn);
      }),
      sendTimelineHistoryRequest,
      sendTimelineRequest: sendTimelineHistoryRequest,
      sendTimelinePageRequest: vi.fn(),
      sendTimelineReplayRequest: vi.fn(),
      sendSnapshotRequest: vi.fn(),
    } as unknown as WsClient;
    const emit = (msg: Record<string, unknown>) => {
      for (const fn of messageListeners) fn(msg as unknown as ServerMessage);
    };

    try {
      vi.useFakeTimers();
      for (const order of ['secondary-unmounts', 'primary-unmounts'] as const) {
        __resetTimelineCacheForTests();
        const sMv = `deck_mv_${order}`;
        function PrimaryView() {
          useTimeline(sMv, ws, 'srv', { isActiveSession: true, isVisible: true });
          return null;
        }
        function SecondaryView() {
          useTimeline(sMv, ws, 'srv', { isActiveSession: false, isVisible: true });
          return null;
        }
        const first = order === 'secondary-unmounts' ? render(h(PrimaryView)) : render(h(SecondaryView));
        const second = order === 'secondary-unmounts' ? render(h(SecondaryView)) : render(h(PrimaryView));
        await act(async () => { await vi.advanceTimersByTimeAsync(250); });

        // Bootstrap verified seq=22
        act(() => {
          emit({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: sMv,
            requestId: 'hist-mv-boot',
            epoch: 2,
            events: [
              { eventId: `${order}-22`, sessionId: sMv, ts: 1000, epoch: 2, seq: 22, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 't1', status: 'succeeded' } },
            ],
            hasMore: false,
          });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(20); });
        sendTimelineHistoryRequest.mockClear();
        fetchHistorySpy.mockClear();

        // Gapped live idle@seq=66 arrives
        act(() => {
          emit({
            type: TIMELINE_MESSAGES.EVENT,
            event: { eventId: `${order}-66`, sessionId: sMv, ts: 2000, epoch: 2, seq: 66, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
          });
        });

        // After 100ms, unmount the closing view; the surviving visible/active view keeps catch-up alive
        await act(async () => { await vi.advanceTimersByTimeAsync(100); });
        if (order === 'secondary-unmounts') {
          second.unmount();
        } else {
          second.unmount();
        }
        await act(async () => { await vi.advanceTimersByTimeAsync(2300); });

        expect(sendTimelineHistoryRequest).toHaveBeenCalledWith(
          sMv,
          200,
          undefined,
          undefined,
          { epoch: 2, afterSeq: 22, direction: 'newer' },
          expect.any(Number),
        );
        expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

        const reqId = sendTimelineHistoryRequest.mock.results.at(-1)?.value as string;
        act(() => {
          emit({
            type: TIMELINE_MESSAGES.HISTORY,
            sessionName: sMv,
            requestId: reqId,
            epoch: 2,
            events: [
              { eventId: `${order}-65`, sessionId: sMv, ts: 1990, epoch: 2, seq: 65, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'done' } },
              { eventId: `${order}-66`, sessionId: sMv, ts: 2000, epoch: 2, seq: 66, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
            ],
            hasMore: false,
          });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(20); });
        expect(__getVerifiedTimelineCursorForTests(`srv:${sMv}`)).toEqual({ epoch: 2, seq: 66, maxTs: 1990 });
        expect(__getUnverifiedLiveEventIdsForTests(`srv:${sMv}`)).toEqual([]);

        first.unmount();
      }

      // Closing ALL views before timer fires cancels pending catch-up cleanly
      __resetTimelineCacheForTests();
      const sCloseAll = 'deck_mv_close_all';
      function CloseAllView({ active }: { active: boolean }) {
        useTimeline(sCloseAll, ws, 'srv', { isActiveSession: active, isVisible: true });
        return null;
      }
      const v1 = render(h(CloseAllView, { active: true }));
      const v2 = render(h(CloseAllView, { active: false }));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.HISTORY,
          sessionName: sCloseAll,
          requestId: 'hist-close-boot',
          epoch: 2,
          events: [
            { eventId: 'ca-22', sessionId: sCloseAll, ts: 1000, epoch: 2, seq: 22, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 't1', status: 'succeeded' } },
          ],
          hasMore: false,
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      sendTimelineHistoryRequest.mockClear();
      fetchHistorySpy.mockClear();
      act(() => {
        emit({
          type: TIMELINE_MESSAGES.EVENT,
          event: { eventId: 'ca-66', sessionId: sCloseAll, ts: 2000, epoch: 2, seq: 66, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
        });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      v1.unmount();
      v2.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      expect(sendTimelineHistoryRequest).not.toHaveBeenCalled();
      expect(fetchHistorySpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      getRecentSpy.mockRestore();
      putEventsSpy.mockRestore();
      fetchHistorySpy.mockReset();
    }
  });

  it('counterexample (Round 2 P0 #4): defers subsequent stale-idle self-heal across 3s cooldown and in-flight HTTP, and cancels on recovery or switch', async () => {
    vi.useFakeTimers();
    try {
      const ws: WsClient = {
        connected: true,
        onMessage: () => () => { /* noop */ },
        sendTimelineHistoryRequest: vi.fn(() => 'hist-sh-deferred'),
      } as unknown as WsClient;

      // A. Back-to-back stale idle within 3s cooldown must fire once cooldown expires and recover reply-2
      const sessionA = `deck_sh_cd_${Date.now()}`;
      const serverA = `srv-sh-cd-${Date.now()}`;
      __setTimelineCacheForTests(`${serverA}:${sessionA}`, [
        { eventId: 'sh-think-1', sessionId: sessionA, ts: 10_000, epoch: 1, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      fetchHistorySpy.mockReset();
      fetchHistorySpy
        .mockResolvedValueOnce({
          events: [
            { eventId: 'sh-reply-1', sessionId: sessionA, ts: 12_000, epoch: 1, seq: 64, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'reply-1' } },
            { eventId: 'sh-idle-1', sessionId: sessionA, ts: 12_100, epoch: 1, seq: 64, source: 'daemon', confidence: 'high', type: 'session.state', payload: { state: 'idle' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        })
        .mockResolvedValueOnce({
          events: [
            { eventId: 'sh-reply-2', sessionId: sessionA, ts: 18_000, epoch: 1, seq: 66, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'reply-2' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        });

      let latestEvents: TimelineEvent[] = [];
      function ProbeA({ server = serverA, session, state, idleAt }: { server?: string; session: string; state: string; idleAt?: number }) {
        const timeline = useTimeline(session, ws, server, {
          authoritativeSessionState: state,
          authoritativeIdleAt: idleAt,
        });
        latestEvents = timeline.events;
        return null;
      }

      const viewA = render(h(ProbeA, { session: sessionA, state: 'idle', idleAt: 12_500 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      expect(latestEvents.some((e) => e.eventId === 'sh-reply-1')).toBe(true);

      // 350ms later: round 2 starts thinking-2 (seq=65)
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      __setTimelineCacheForTests(`${serverA}:${sessionA}`, [
        ...latestEvents,
        { eventId: 'sh-think-2', sessionId: sessionA, ts: 15_000, epoch: 1, seq: 65, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      viewA.rerender(h(ProbeA, { session: sessionA, state: 'running', idleAt: undefined }));
      await act(async () => { await Promise.resolve(); });

      // 350ms later (700ms total < 3000ms cooldown): authoritative idle arrives while HTTP already has seq=66 reply-2
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      fetchHistorySpy.mockClear();
      viewA.rerender(h(ProbeA, { session: sessionA, state: 'idle', idleAt: 19_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(fetchHistorySpy).not.toHaveBeenCalled();

      // Advance remaining cooldown (up to 5000ms) -> deferred self-heal MUST fire and recover reply-2
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      expect(latestEvents.some((e) => e.eventId === 'sh-reply-2')).toBe(true);
      viewA.unmount();

      // B. If round 2 recovers via timeline BEFORE cooldown ends OR session switches away, 0 extra requests fire
      const sessionB = `deck_sh_cancel_${Date.now()}`;
      const serverB = `srv-sh-cancel-${Date.now()}`;
      const bUser: TimelineEvent = { eventId: 'b-user-0', sessionId: sessionB, ts: 9_000, epoch: 1, seq: 0, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'prompt' } };
      __setTimelineCacheForTests(`${serverB}:${sessionB}`, [
        bUser,
        { eventId: 'b-think-1', sessionId: sessionB, ts: 10_000, epoch: 1, seq: 1, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      fetchHistorySpy.mockReset();
      fetchHistorySpy.mockResolvedValue({ events: [], epoch: 1, hasMore: false, nextCursor: null });
      const viewB = render(h(ProbeA, { server: serverB, session: sessionB, state: 'idle', idleAt: 11_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      __setTimelineCacheForTests(`${serverB}:${sessionB}`, [
        bUser,
        { eventId: 'b-think-2', sessionId: sessionB, ts: 14_000, epoch: 1, seq: 2, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'running', idleAt: undefined }));
      await act(async () => { await Promise.resolve(); });
      fetchHistorySpy.mockClear();
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'idle', idleAt: 15_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      // Recover before cooldown expires by delivering final reply
      __setTimelineCacheForTests(`${serverB}:${sessionB}`, [
        bUser,
        { eventId: 'b-think-2', sessionId: sessionB, ts: 14_000, epoch: 1, seq: 2, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
        { eventId: 'b-reply-2', sessionId: sessionB, ts: 14_500, epoch: 1, seq: 3, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'already arrived' } },
      ]);
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'idle', idleAt: 15_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(fetchHistorySpy).not.toHaveBeenCalled();

      // Switch session while deferred cooldown is pending -> cancels cleanly for old sessionB
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      __setTimelineCacheForTests(`${serverB}:${sessionB}`, [
        bUser,
        { eventId: 'b-think-3', sessionId: sessionB, ts: 20_000, epoch: 1, seq: 4, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'running', idleAt: undefined }));
      await act(async () => { await Promise.resolve(); });
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'idle', idleAt: 21_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      // Round 3 fired immediately (cooldown had elapsed) and starts a fresh 3s cooldown window
      expect(fetchHistorySpy.mock.calls.filter(([, s]) => s === sessionB)).toHaveLength(1);

      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      fetchHistorySpy.mockClear();
      __setTimelineCacheForTests(`${serverB}:${sessionB}`, [
        bUser,
        { eventId: 'b-think-4', sessionId: sessionB, ts: 25_000, epoch: 1, seq: 5, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'running', idleAt: undefined }));
      await act(async () => { await Promise.resolve(); });
      viewB.rerender(h(ProbeA, { server: serverB, session: sessionB, state: 'idle', idleAt: 26_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(fetchHistorySpy.mock.calls.filter(([, s]) => s === sessionB)).toHaveLength(0);

      viewB.rerender(h(ProbeA, { server: serverB, session: `${sessionB}_other`, state: 'running', idleAt: undefined }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(fetchHistorySpy.mock.calls.filter(([, s]) => s === sessionB)).toHaveLength(0);
      viewB.unmount();

      // C. If Round 1 manualLatestWindow HTTP is STILL in flight when Round 2 goes stale idle,
      // settling Round 1 triggers Round 2 after cooldown without dropping it as already-dispatched
      const sessionC = `deck_sh_inflight_${Date.now()}`;
      const serverC = `srv-sh-inflight-${Date.now()}`;
      __setTimelineCacheForTests(`${serverC}:${sessionC}`, [
        { eventId: 'c-think-1', sessionId: sessionC, ts: 10_000, epoch: 1, seq: 1, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      let resolveInFlight!: (val: any) => void;
      const pendingFetch = new Promise<any>((resolve) => { resolveInFlight = resolve; });
      fetchHistorySpy.mockReset();
      fetchHistorySpy
        .mockReturnValueOnce(pendingFetch)
        .mockResolvedValueOnce({
          events: [
            { eventId: 'c-reply-2', sessionId: sessionC, ts: 16_000, epoch: 1, seq: 3, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'after inflight' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        });

      const viewC = render(h(ProbeA, { server: serverC, session: sessionC, state: 'idle', idleAt: 11_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

      // While Round 1 is still pending, Round 2 thinking-2 arrives and goes idle
      __setTimelineCacheForTests(`${serverC}:${sessionC}`, [
        { eventId: 'c-think-1', sessionId: sessionC, ts: 10_000, epoch: 1, seq: 1, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
        { eventId: 'c-think-2', sessionId: sessionC, ts: 15_000, epoch: 1, seq: 2, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      viewC.rerender(h(ProbeA, { server: serverC, session: sessionC, state: 'idle', idleAt: 16_500 }));
      await act(async () => { await Promise.resolve(); });

      // Now Round 1 resolves without c-reply-2; Round 2 stays queued until cooldown elapses then fires!
      await act(async () => {
        resolveInFlight({ events: [], epoch: 1, hasMore: false, nextCursor: null });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(2);
      expect(latestEvents.some((e) => e.eventId === 'c-reply-2')).toBe(true);
      viewC.unmount();

      // D. Weak idle pre-check (idleAt=undefined) must NOT consume authoritative idle (idleAt=20_000)
      // check on the exact same timeline tail; duplicate proven notifications remain deduped.
      const sessionD = `deck_sh_weak_to_proven_${Date.now()}`;
      const serverD = `srv-sh-weak-${Date.now()}`;
      const dEvents: TimelineEvent[] = [
        { eventId: 'd-user', sessionId: sessionD, ts: 9_000, epoch: 1, seq: 20, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'go' } },
        { eventId: 'd-think', sessionId: sessionD, ts: 10_000, epoch: 1, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
        { eventId: 'd-tool-done', sessionId: sessionD, ts: 12_000, epoch: 1, seq: 22, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 'dc1', status: 'succeeded' } },
      ];
      __setTimelineCacheForTests(`${serverD}:${sessionD}`, dEvents);
      fetchHistorySpy.mockReset();
      fetchHistorySpy
        .mockResolvedValueOnce({
          events: dEvents.slice(1),
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        })
        .mockResolvedValueOnce({
          events: [
            { eventId: 'd-final-64', sessionId: sessionD, ts: 15_000, epoch: 1, seq: 64, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'final answer 64' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        });
      const viewD = render(h(ProbeA, { server: serverD, session: sessionD, state: 'idle', idleAt: undefined }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      expect(latestEvents.some((e) => e.eventId === 'd-final-64')).toBe(false);

      // 700ms later: independent authoritative idle arrives with idleAt=20_000 while tail events are unchanged
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      viewD.rerender(h(ProbeA, { server: serverD, session: sessionD, state: 'idle', idleAt: 20_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(2);
      expect(latestEvents.some((e) => e.eventId === 'd-final-64')).toBe(true);

      // Duplicate authoritative idle notification must NOT trigger extra fetches
      viewD.rerender(h(ProbeA, { server: serverD, session: sessionD, state: 'idle', idleAt: 25_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(2);
      viewD.unmount();

      // E. Same-tail weak -> proven upgrade while the weak probe HTTP is STILL in flight:
      // 1) if weak HTTP resolves empty/stale, proven follow-up still fires once after cooldown
      // 2) if weak HTTP already recovered final reply, proven follow-up cancels cleanly (0 extra HTTP)
      const sessionE = `deck_sh_weak_inflight_${Date.now()}`;
      const serverE = `srv-sh-weak-inflight-${Date.now()}`;
      const eEvents: TimelineEvent[] = [
        { eventId: 'e-user', sessionId: sessionE, ts: 9_000, epoch: 1, seq: 20, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'go' } },
        { eventId: 'e-think', sessionId: sessionE, ts: 10_000, epoch: 1, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
        { eventId: 'e-tool-done', sessionId: sessionE, ts: 12_000, epoch: 1, seq: 22, source: 'daemon', confidence: 'high', type: 'tool.result', payload: { toolCallId: 'ec1', status: 'succeeded' } },
      ];
      __setTimelineCacheForTests(`${serverE}:${sessionE}`, eEvents);
      let resolveWeakE!: (val: any) => void;
      const pendingWeakE = new Promise<any>((resolve) => { resolveWeakE = resolve; });
      fetchHistorySpy.mockReset();
      fetchHistorySpy
        .mockReturnValueOnce(pendingWeakE)
        .mockResolvedValueOnce({
          events: [
            { eventId: 'e-final-64', sessionId: sessionE, ts: 15_000, epoch: 1, seq: 64, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'final inflight 64' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        });
      const viewE = render(h(ProbeA, { server: serverE, session: sessionE, state: 'idle', idleAt: undefined }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);

      // Authoritative idleAt arrives BEFORE weak probe resolves
      viewE.rerender(h(ProbeA, { server: serverE, session: sessionE, state: 'idle', idleAt: 20_000 }));
      await act(async () => { await Promise.resolve(); });

      // Weak probe resolves stale -> proven upgrade still runs after cooldown and recovers e-final-64
      await act(async () => {
        resolveWeakE({ events: eEvents.slice(1), epoch: 1, hasMore: false, nextCursor: null });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(2);
      expect(latestEvents.some((e) => e.eventId === 'e-final-64')).toBe(true);
      viewE.unmount();

      // E2. If in-flight weak HTTP ALREADY recovered the final text, proven follow-up cancels (0 extra HTTP)
      const sessionE2 = `deck_sh_weak_inflight_recovered_${Date.now()}`;
      const serverE2 = `srv-sh-weak-inflight-rec-${Date.now()}`;
      const e2Events: TimelineEvent[] = [
        { eventId: 'e2-user', sessionId: sessionE2, ts: 9_000, epoch: 1, seq: 20, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'go' } },
        { eventId: 'e2-think', sessionId: sessionE2, ts: 10_000, epoch: 1, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ];
      __setTimelineCacheForTests(`${serverE2}:${sessionE2}`, e2Events);
      let resolveWeakE2!: (val: any) => void;
      const pendingWeakE2 = new Promise<any>((resolve) => { resolveWeakE2 = resolve; });
      fetchHistorySpy.mockReset();
      fetchHistorySpy.mockReturnValueOnce(pendingWeakE2);
      const viewE2 = render(h(ProbeA, { server: serverE2, session: sessionE2, state: 'idle', idleAt: undefined }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      viewE2.rerender(h(ProbeA, { server: serverE2, session: sessionE2, state: 'idle', idleAt: 20_000 }));
      await act(async () => { await Promise.resolve(); });
      await act(async () => {
        resolveWeakE2({
          events: [
            { eventId: 'e2-final-64', sessionId: sessionE2, ts: 15_000, epoch: 1, seq: 64, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'recovered on weak probe' } },
          ],
          epoch: 1,
          hasMore: false,
          nextCursor: null,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      expect(latestEvents.some((e) => e.eventId === 'e2-final-64')).toBe(true);
      viewE2.unmount();

      // Repeated proven idleAt notifications on unchanged unresolved stale tail dedupe to a single proven check
      const sessionF = `deck_sh_proven_dedup_${Date.now()}`;
      const serverF = `srv-sh-proven-dedup-${Date.now()}`;
      __setTimelineCacheForTests(`${serverF}:${sessionF}`, [
        { eventId: 'f-user', sessionId: sessionF, ts: 9_000, epoch: 1, seq: 20, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'go' } },
        { eventId: 'f-think', sessionId: sessionF, ts: 10_000, epoch: 1, seq: 21, source: 'daemon', confidence: 'high', type: 'assistant.thinking', payload: {} },
      ]);
      fetchHistorySpy.mockReset();
      fetchHistorySpy.mockResolvedValue({ events: [], epoch: 1, hasMore: false, nextCursor: null });
      const viewF = render(h(ProbeA, { server: serverF, session: sessionF, state: 'idle', idleAt: 20_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(20); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      viewF.rerender(h(ProbeA, { server: serverF, session: sessionF, state: 'idle', idleAt: 25_000 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
      viewF.unmount();
    } finally {
      vi.useRealTimers();
      fetchHistorySpy.mockReset();
    }
  });

  it('skips redundant snapshot writes when merged events are new references with identical content and avoids sessionStorage double-writes on constrained mobile', async () => {
    const prevPlatform = document.documentElement.getAttribute('data-native-platform');
    const serverId = 'srv_fp_test';
    const sessionId = `sess_${Date.now()}`;
    const cacheKey = `${serverId}:${sessionId}`;
    const storageKey = `rcc_timeline_snapshot:${cacheKey}`;
    const makeSample = () => ([
      { eventId: 'fp-1', sessionId, ts: 1000, epoch: 1, seq: 1, source: 'daemon', confidence: 'high', type: 'user.message', payload: { text: 'hello' } },
      { eventId: 'fp-2', sessionId, ts: 2000, epoch: 1, seq: 2, source: 'daemon', confidence: 'high', type: 'assistant.text', payload: { text: 'world response' } },
    ] as TimelineEvent[]);
    const { spies: [lsSetSpy, ssSetSpy], restore: restoreStorageSpies } = spyOnStorageMethods(
      [localStorage, sessionStorage],
      'setItem',
    );
    try {
      // Precondition: prove both spies actively intercept writes (prevents silent jsdom Storage no-op)
      const probeKey = `${storageKey}:__probe__`;
      localStorage.setItem(probeKey, '1');
      sessionStorage.setItem(probeKey, '1');
      expect(lsSetSpy.mock.calls.filter(([k]) => k === probeKey)).toHaveLength(1);
      expect(ssSetSpy.mock.calls.filter(([k]) => k === probeKey)).toHaveLength(1);
      localStorage.removeItem(probeKey);
      sessionStorage.removeItem(probeKey);
      lsSetSpy.mockClear();
      ssSetSpy.mockClear();

      document.documentElement.setAttribute('data-native-platform', 'ios');
      // Seed stale duplicate in sessionStorage to ensure mobile persist cleans it up
      sessionStorage.setItem(storageKey, '[{"eventId":"stale"}]');
      lsSetSpy.mockClear();
      ssSetSpy.mockClear();

      vi.useFakeTimers();
      try {
        for (const e of makeSample()) ingestTimelineEventForCache(e, serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();

        // Constrained mobile writes ONLY to localStorage and removes stale sessionStorage copy
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(ssSetSpy.mock.calls.filter(([k]) => k === storageKey)).toHaveLength(0);
        expect(sessionStorage.getItem(storageKey)).toBeNull();
        expect(localStorage.getItem(storageKey)).not.toBeNull();

        lsSetSpy.mockClear();
        ssSetSpy.mockClear();

        // Re-ingest identical event content with brand-new object references -> 0 writes!
        for (const e of makeSample()) ingestTimelineEventForCache(e, serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey)).toHaveLength(0);
        expect(ssSetSpy.mock.calls.filter(([k]) => k === storageKey)).toHaveLength(0);

        // Mutating nested attachments[0].daemonPath while keeping eventId, ts, seq, text, and
        // attachments.length identical MUST trigger a fresh snapshot write with the new path!
        const withAttA = {
          eventId: 'fp-att',
          sessionId,
          ts: 3000,
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'see img', attachments: [{ kind: 'image', name: 'a.png', daemonPath: '/repo/old.png' }] },
        } as unknown as TimelineEvent;
        ingestTimelineEventForCache(withAttA, serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(localStorage.getItem(storageKey)).toContain('/repo/old.png');

        lsSetSpy.mockClear();
        const withAttB = {
          eventId: 'fp-att',
          sessionId,
          ts: 3000,
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'see img', attachments: [{ kind: 'image', name: 'a.png', daemonPath: '/repo/new.png' }] },
        } as unknown as TimelineEvent;
        ingestTimelineEventForCache(withAttB, serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('/repo/new.png');

        // Mutating a depth-7 nested tool detail field while keeping eventId, ts, seq,
        // text, and value length identical MUST NOT be swallowed by the bounded fingerprint!
        const makeDeepTool = (leaf: string) => ({
          eventId: 'fp-deep-tool',
          sessionId,
          ts: 4000,
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'tool.call',
          payload: {
            tool: 'exec',
            input: { l1: { l2: { l3: { l4: { l5: { l6: { leaf } } } } } } },
          },
        } as unknown as TimelineEvent);
        lsSetSpy.mockClear();
        ingestTimelineEventForCache(makeDeepTool('val_aaaa'), serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(localStorage.getItem(storageKey)).toContain('val_aaaa');

        // Identical deep content (depth 7) with new object refs -> ZERO JSON.stringify AND ZERO setItem!
        const strSpy = vi.spyOn(JSON, 'stringify');
        lsSetSpy.mockClear();
        strSpy.mockClear();
        ingestTimelineEventForCache(makeDeepTool('val_aaaa'), serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey)).toHaveLength(0);
        const serializedToolCalls = strSpy.mock.calls.filter(([arg]) => {
          if (!arg || typeof arg !== 'object') return false;
          const rec = arg as Record<string, unknown>;
          return rec.eventId === 'fp-deep-tool' || rec.tool === 'exec' || rec.type === 'tool.call';
        });
        expect(serializedToolCalls).toHaveLength(0);
        strSpy.mockRestore();

        // Mutated depth-7 leaf of identical length -> MUST persist updated detail!
        lsSetSpy.mockClear();
        ingestTimelineEventForCache(makeDeepTool('val_bbbb'), serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('val_bbbb');

        // Extreme depth (34 > SNAPSHOT_HASH_MAX_DEPTH=32) still falls back safely and NEVER swallows mutations!
        const makeUltraDeep = (leaf: string) => {
          let cur: Record<string, unknown> = { leaf };
          for (let d = 0; d < 34; d += 1) cur = { n: cur };
          return {
            eventId: 'fp-ultra-deep',
            sessionId,
            ts: 5000,
            epoch: 1,
            seq: 5,
            source: 'daemon',
            confidence: 'high',
            type: 'tool.call',
            payload: { tool: 'deep', input: cur },
          } as unknown as TimelineEvent;
        };
        ingestTimelineEventForCache(makeUltraDeep('ultra_1111'), serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(localStorage.getItem(storageKey)).toContain('ultra_1111');
        lsSetSpy.mockClear();
        ingestTimelineEventForCache(makeUltraDeep('ultra_2222'), serverId);
        await vi.advanceTimersByTimeAsync(1_000);
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('ultra_2222');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      restoreStorageSpies();
      localStorage.removeItem(storageKey);
      sessionStorage.removeItem(storageKey);
      if (prevPlatform === null) document.documentElement.removeAttribute('data-native-platform');
      else document.documentElement.setAttribute('data-native-platform', prevPlatform);
    }
  });

  it('handles legacy timeline events with missing eventId, id-only frames, empty string vs undefined, and non-string type without crashing or colliding', async () => {
    const serverId = 'srv_legacy_fp';
    const sessionId = `sess_legacy_${Date.now()}`;
    const cacheKey = `${serverId}:${sessionId}`;
    const storageKey = `rcc_timeline_snapshot:${cacheKey}`;
    const { spies: [lsSetSpy], restore: restoreStorageSpies } = spyOnStorageMethods(
      [localStorage],
      'setItem',
    );
    try {
      const probeKey = `${storageKey}:__probe__`;
      localStorage.setItem(probeKey, '1');
      expect(lsSetSpy.mock.calls.filter(([k]) => k === probeKey)).toHaveLength(1);
      localStorage.removeItem(probeKey);
      lsSetSpy.mockClear();

      vi.useFakeTimers();
      try {
        // 1) Legacy id-only frame (eventId === undefined) must not throw and must persist
        const legacyA = {
          id: 'legacy-1',
          sessionId,
          ts: 1000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: { text: 'q1' },
        } as unknown as TimelineEvent;
        __setTimelineCacheForTests(cacheKey, [legacyA]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('legacy-1');

        // 2) Identical legacy content with new object ref skips redundant write
        lsSetSpy.mockClear();
        __setTimelineCacheForTests(cacheKey, [{ ...legacyA, payload: { text: 'q1' } }]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey)).toHaveLength(0);

        // 3) Distinct legacy id (still eventId === undefined) must NOT collide -> triggers fresh write
        lsSetSpy.mockClear();
        const legacyB = { ...legacyA, id: 'legacy-2' } as unknown as TimelineEvent;
        __setTimelineCacheForTests(cacheKey, [legacyB]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('legacy-2');

        // 4) eventId: '' vs eventId: undefined must NOT collide
        lsSetSpy.mockClear();
        const emptyId = {
          eventId: '',
          sessionId,
          ts: 1000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: { text: 'q1' },
        } as unknown as TimelineEvent;
        __setTimelineCacheForTests(cacheKey, [emptyId]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);

        // 5) Missing both eventId & id with persistable type must not throw and differentiates payload
        lsSetSpy.mockClear();
        const noIdAsk = {
          sessionId,
          ts: 2000,
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'ask.question',
          payload: { text: 'p1' },
        } as unknown as TimelineEvent;
        __setTimelineCacheForTests(cacheKey, [noIdAsk]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('p1');

        lsSetSpy.mockClear();
        const noIdAsk2 = {
          ...noIdAsk,
          payload: { text: 'p2' },
        } as unknown as TimelineEvent;
        __setTimelineCacheForTests(cacheKey, [noIdAsk2]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(lsSetSpy.mock.calls.filter(([k]) => k === storageKey).length).toBeGreaterThanOrEqual(1);
        expect(localStorage.getItem(storageKey)).toContain('p2');

        // 6) Direct fingerprint/equality checks: distinct sentinel tags for undefined/null/''/number,
        // non-string object type returns null safely (triggers serialized fallback) without throwing
        const base = { sessionId, ts: 2000, epoch: 1, seq: 2, payload: { text: 'x' } } as unknown as TimelineEvent;
        const fpUndefId = __computeTimelineSnapshotFingerprintForTests([{ ...base, type: 'ask.question' }]);
        const fpNullId = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: null, type: 'ask.question' } as unknown as TimelineEvent]);
        const fpEmptyId = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: '', type: 'ask.question' } as unknown as TimelineEvent]);
        const fpLegacyA = __computeTimelineSnapshotFingerprintForTests([{ ...base, id: 'a', type: 'ask.question' } as unknown as TimelineEvent]);
        const fpLegacyB = __computeTimelineSnapshotFingerprintForTests([{ ...base, id: 'b', type: 'ask.question' } as unknown as TimelineEvent]);
        const fpEventIdA = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 'a', type: 'ask.question' } as unknown as TimelineEvent]);
        const fpNumId = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 1, type: 'ask.question' } as unknown as TimelineEvent]);
        const fpStrNumId = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: '1', type: 'ask.question' } as unknown as TimelineEvent]);
        const distinct = new Set([fpUndefId, fpNullId, fpEmptyId, fpLegacyA, fpLegacyB, fpEventIdA, fpNumId, fpStrNumId]);
        expect(distinct.size).toBe(8);
        expect(distinct.has(null)).toBe(false);

        const fpUndefType = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 't1', type: undefined } as unknown as TimelineEvent]);
        const fpNullType = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 't1', type: null } as unknown as TimelineEvent]);
        const fpEmptyType = __computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 't1', type: '' } as unknown as TimelineEvent]);
        expect(new Set([fpUndefType, fpNullType, fpEmptyType]).size).toBe(3);
        expect(__computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: 't1', type: { nested: 'weird' } } as unknown as TimelineEvent])).toBeNull();
        expect(__computeTimelineSnapshotFingerprintForTests([{ ...base, eventId: { nested: 'id' }, type: 'ask.question' } as unknown as TimelineEvent])).toBeNull();
        expect(__isSameSnapshotEventForTests(
          { ...base, id: 'legacy-1', type: 'ask.question' } as unknown as TimelineEvent,
          { ...base, id: 'legacy-2', type: 'ask.question' } as unknown as TimelineEvent,
        )).toBe(false);
        expect(__isSameSnapshotEventForTests(
          { ...base, id: 'legacy-1', type: 'ask.question' } as unknown as TimelineEvent,
          { ...base, id: 'legacy-1', type: 'ask.question' } as unknown as TimelineEvent,
        )).toBe(true);
        // Missing type/non-string type never throws on cache ingest/flush either
        __setTimelineCacheForTests(cacheKey, [{ ...base, type: undefined } as unknown as TimelineEvent]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        __setTimelineCacheForTests(cacheKey, [{ ...base, type: { nested: 'weird' } } as unknown as TimelineEvent]);
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();

        // 7) Short-circuit hot-path guard: when a pendingTail is already queued during the
        // 750ms debounce window and only the last event changes, scheduleTimelineSnapshotPersist
        // must NOT call computeTimelineSnapshotFingerprint over the shared prefix payload.
        let nestedPrefixReads = 0;
        const prefixPayload: Record<string, unknown> = { text: 'prefix-body' };
        Object.defineProperty(prefixPayload, 'nestedDetail', {
          enumerable: true,
          get() {
            nestedPrefixReads += 1;
            return { k: 'v' };
          },
        });
        const prefixEvent = {
          eventId: 'sc-prefix-1',
          sessionId,
          ts: 3000,
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: prefixPayload,
        } as unknown as TimelineEvent;
        const tailV1 = {
          eventId: 'sc-tail',
          sessionId,
          ts: 3100,
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'tail-v1' },
        } as unknown as TimelineEvent;
        const tailV2 = {
          ...tailV1,
          ts: 3200,
          payload: { text: 'tail-v2-latest' },
        } as unknown as TimelineEvent;

        // First call has no pendingTail -> fingerprints once (reads nestedDetail once)
        __setTimelineCacheForTests(cacheKey, [prefixEvent, tailV1]);
        expect(nestedPrefixReads).toBe(1);
        nestedPrefixReads = 0;

        // Second call while pendingTail is already armed (only tail changed) ->
        // areTimelineSnapshotTailsSame short-circuits on identical prefixEvent reference
        // (never enters deepSnapshotEqual) and MUST NOT run computeTimelineSnapshotFingerprint.
        __setTimelineCacheForTests(cacheKey, [prefixEvent, tailV2]);
        expect(nestedPrefixReads).toBe(0);

        // Flush still persists the latest tailV2 content (and hashes once during flush)
        await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
        __flushTimelineSnapshotsBeforeFreezeForTests();
        expect(localStorage.getItem(storageKey)).toContain('tail-v2-latest');
      } finally {
        vi.useRealTimers();
      }
    } finally {
      restoreStorageSpies();
      localStorage.removeItem(storageKey);
      sessionStorage.removeItem(storageKey);
    }
  });
});
