/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES, type DeliverableRecord } from '@shared/deliverables.js';
import { TIMELINE_MESSAGES } from '@shared/timeline-protocol.js';

const fetchHistoryMock = vi.hoisted(() => vi.fn());
const apiMocks = vi.hoisted(() => ({
  listDeliverables: vi.fn(),
  getDeliverable: vi.fn(),
  recordDeliverable: vi.fn(),
  updateDeliverable: vi.fn(),
  deleteDeliverable: vi.fn(),
}));

vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchHistoryMock,
  fetchTimelineTextTailHttp: vi.fn(async () => null),
}));
vi.mock('../src/api/deliverables.js', () => ({
  listDeliverables: (...args: unknown[]) => apiMocks.listDeliverables(...args),
  getDeliverable: (...args: unknown[]) => apiMocks.getDeliverable(...args),
  recordDeliverable: (...args: unknown[]) => apiMocks.recordDeliverable(...args),
  updateDeliverable: (...args: unknown[]) => apiMocks.updateDeliverable(...args),
  deleteDeliverable: (...args: unknown[]) => apiMocks.deleteDeliverable(...args),
}));
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: true,
    rawValue: true,
    loaded: true,
    loading: false,
    stale: false,
    error: null,
    save: async () => undefined,
    set: () => undefined,
    reload: async () => true,
  }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (
      opts ? `${key}(${JSON.stringify(opts)})` : key
    ),
    i18n: { resolvedLanguage: 'en', language: 'en' },
  }),
}));

import type { TimelineEvent } from '../src/ws-client.js';
import {
  __resetTimelineCacheForTests,
  ingestTimelineEventForCache,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import { __resetDeliverableNavigationForTests, peekPendingDeliverableSourceJump } from '../src/deliverable-navigation.js';
import { ChatView } from '../src/components/ChatView.js';

function makeEvent(
  eventId: string,
  type: TimelineEvent['type'],
  ts: number,
  text: string,
  sessionId: string,
): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts,
    epoch: 1,
    seq: ts,
    source: type === 'user.message' ? 'user' : 'daemon',
    confidence: 'high',
    type,
    payload: { text },
  };
}

function makeDeliverable(id: string, title: string, ts: number, serverId: string, sessionName: string): DeliverableRecord {
  return {
    id,
    serverId,
    serverName: 'Box 1',
    sessionName,
    projectName: 'demo',
    projectDir: '/project',
    sourceEventId: null,
    sourceEventTs: ts,
    title,
    summary: '',
    tags: [],
    dedupKey: null,
    source: DELIVERABLE_SOURCES.MCP,
    pinned: false,
    pinnedAt: null,
    createdAt: ts,
    updatedAt: ts,
    items: [{
      id: `${id}_item`,
      deliverableId: id,
      sortOrder: 0,
      kind: DELIVERABLE_ITEM_KINDS.URL,
      name: title,
      note: '',
      serverId,
      serverName: 'Box 1',
      targetPath: null,
      cloudDocId: null,
      targetUrl: 'https://im.codes/demo',
      mediaCategory: DELIVERABLE_MEDIA_CATEGORIES.URL,
      mimeType: null,
      sizeBytes: null,
      createdAt: ts,
    }],
  };
}

describe('Deliverable timestamp-only jump integration (real useTimeline + ChatView)', () => {
  const serverId = 'srv_seq_gap';
  const sessionName = 'deck_seq_gap_brain';

  beforeEach(() => {
    cleanup();
    __resetTimelineCacheForTests();
    __resetDeliverableNavigationForTests();
    fetchHistoryMock.mockReset();
    apiMocks.listDeliverables.mockReset();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('keeps disjoint loaded context fragments isolated across sequential A -> B clicks', async () => {
    const fullHistory: TimelineEvent[] = [
      makeEvent('userA', 'user.message', 1_000, 'Question A', sessionName),
      makeEvent('fa', 'assistant.text', 1_500, 'Answer A', sessionName),
      makeEvent('userB', 'user.message', 2_000, 'Question B', sessionName),
      makeEvent('fb', 'assistant.text', 2_500, 'Answer B', sessionName),
      makeEvent('userRecent', 'user.message', 20_000, 'Recent ask', sessionName),
      makeEvent('recent', 'assistant.text', 20_100, 'Recent reply', sessionName),
    ];

    // Seed cache with only the last two rows.
    ingestTimelineEventForCache(fullHistory[4]!, serverId);
    ingestTimelineEventForCache(fullHistory[5]!, serverId);

    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? fullHistory.filter((ev) => ev.ts < before)
        : fullHistory.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });

    const delivA = makeDeliverable('del_A', 'Pack A', 1_200, serverId, sessionName);
    const delivB = makeDeliverable('del_B', 'Pack B', 2_200, serverId, sessionName);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [delivA, delivB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });

    function Harness() {
      const timeline = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: timeline.events,
        loading: timeline.loading,
        visible: true,
        sessionId: sessionName,
        serverId,
        workdir: '/project',
        hasOlderHistory: true,
        onLoadMessageContext: timeline.loadMessageContext,
        loadedTimelineRanges: timeline.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }

    const view = render(h(Harness, {}));
    const clickJump = async (delivId: string) => {
      fireEvent.click(await view.findByTestId('deliverables-trigger'));
      const cards = await view.findAllByTestId('deliverables-card');
      const card = cards.find((c) => c.getAttribute('data-deliverable-id') === delivId)!;
      const btn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!;
      fireEvent.click(btn);
    };

    // Step 1: Click A@1200 -> loads [userA@1000, fa@1500]; fa gets ONLY [del_A] and highlights.
    await clickJump('del_A');
    await waitFor(() => {
      const fa = view.container.querySelector('[data-event-id="fa"]');
      expect(fa?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    const faAfterA = view.container.querySelector('[data-event-id="fa"]')!;
    expect(Array.from(faAfterA.querySelectorAll('[data-testid="deliverable-capsule"]')).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['del_A']);
    expect(peekPendingDeliverableSourceJump()).toBeNull();

    // Step 2: Click B@2200 -> B sits in the unloaded gap (1500, 20000), so it MUST fetch its own context.
    await clickJump('del_B');
    await waitFor(() => {
      expect(fetchHistoryMock.mock.calls.some((call) => call[2]?.beforeTs === 2_201)).toBe(true);
    }, { timeout: 2_000 });
    await waitFor(() => {
      const fb = view.container.querySelector('[data-event-id="fb"]');
      expect(fb?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });

    const faAfterB = view.container.querySelector('[data-event-id="fa"]')!;
    const fbAfterB = view.container.querySelector('[data-event-id="fb"]')!;
    expect(Array.from(faAfterB.querySelectorAll('[data-testid="deliverable-capsule"]')).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['del_A']);
    expect(Array.from(fbAfterB.querySelectorAll('[data-testid="deliverable-capsule"]')).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['del_B']);
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('never restores gap-stitched fragments after snapshot reset and extends ranges when new events arrive on an initially empty cache', async () => {
    // 1. Reload / snapshot restore isolation (separate sessionName).
    const sReload = 'deck_seq_reload_brain';
    const reloadHistory: TimelineEvent[] = [
      makeEvent('r_userA', 'user.message', 1_000, 'Question A', sReload),
      makeEvent('r_fa', 'assistant.text', 1_500, 'Answer A', sReload),
      makeEvent('r_userB', 'user.message', 2_000, 'Question B', sReload),
      makeEvent('r_fb', 'assistant.text', 2_500, 'Answer B', sReload),
      makeEvent('r_userRecent', 'user.message', 20_000, 'Recent ask', sReload),
      makeEvent('r_recent', 'assistant.text', 20_100, 'Recent reply', sReload),
    ];
    ingestTimelineEventForCache(reloadHistory[4]!, serverId);
    ingestTimelineEventForCache(reloadHistory[5]!, serverId);
    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? reloadHistory.filter((ev) => ev.ts < before)
        : reloadHistory.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });
    const rDelivA = makeDeliverable('r_del_A', 'Pack A', 1_200, serverId, sReload);
    const rDelivB = makeDeliverable('r_del_B', 'Pack B', 2_200, serverId, sReload);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [rDelivA, rDelivB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });
    function ReloadHarness() {
      const timeline = useTimeline(sReload, null, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: timeline.events,
        loading: timeline.loading,
        visible: true,
        sessionId: sReload,
        serverId,
        workdir: '/project',
        hasOlderHistory: true,
        onLoadMessageContext: timeline.loadMessageContext,
        loadedTimelineRanges: timeline.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }
    const clickJumpIn = async (v: ReturnType<typeof render>, delivId: string) => {
      fireEvent.click(await v.findByTestId('deliverables-trigger'));
      const cards = await v.findAllByTestId('deliverables-card');
      const card = cards.find((c) => c.getAttribute('data-deliverable-id') === delivId)!;
      const btn = Array.from(card.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!;
      fireEvent.click(btn);
    };
    const v1 = render(h(ReloadHarness, {}));
    await clickJumpIn(v1, 'r_del_A');
    await waitFor(() => {
      expect(v1.container.querySelector('[data-event-id="r_fa"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    v1.unmount();

    // Flush snapshot & wipe memory cache (simulate page reload).
    __resetTimelineCacheForTests();
    const v1Reloaded = render(h(ReloadHarness, {}));
    await waitFor(() => expect(v1Reloaded.container.querySelector('[data-event-id="r_recent"]')).not.toBeNull());
    // Disjoint r_fa must NOT be persisted into snapshot, and r_del_B must NOT bind to r_fa.
    expect(v1Reloaded.container.querySelector('[data-event-id="r_fa"]')).toBeNull();
    expect(v1Reloaded.container.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(0);
    v1Reloaded.unmount();

    // 2. Empty initial cache -> click A -> unmount -> ingest B -> remount (separate sessionName).
    __resetTimelineCacheForTests();
    fetchHistoryMock.mockReset();
    const sEmpty = 'deck_seq_empty_brain';
    const emptyHistory: TimelineEvent[] = [
      makeEvent('e_userA', 'user.message', 1_000, 'Question A', sEmpty),
      makeEvent('e_fa', 'assistant.text', 1_500, 'Answer A', sEmpty),
    ];
    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? emptyHistory.filter((ev) => ev.ts < before)
        : emptyHistory.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });
    const eDelivA = makeDeliverable('e_del_A', 'Pack A', 1_200, serverId, sEmpty);
    const eDelivB = makeDeliverable('e_del_B', 'Pack B', 2_200, serverId, sEmpty);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [eDelivA, eDelivB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });
    function EmptyHarness() {
      const timeline = useTimeline(sEmpty, null, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: timeline.events,
        loading: timeline.loading,
        visible: true,
        sessionId: sEmpty,
        serverId,
        workdir: '/project',
        hasOlderHistory: true,
        onLoadMessageContext: timeline.loadMessageContext,
        loadedTimelineRanges: timeline.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }
    const v2 = render(h(EmptyHarness, {}));
    await clickJumpIn(v2, 'e_del_A');
    await waitFor(() => {
      expect(v2.container.querySelector('[data-event-id="e_fa"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    v2.unmount();

    ingestTimelineEventForCache(makeEvent('e_userB', 'user.message', 2_000, 'Question B', sEmpty), serverId);
    ingestTimelineEventForCache(makeEvent('e_fb', 'assistant.text', 2_500, 'Answer B', sEmpty), serverId);
    const v2Remount = render(h(EmptyHarness, {}));
    await waitFor(() => {
      const fb = v2Remount.container.querySelector('[data-event-id="e_fb"]');
      expect(fb?.querySelectorAll('[data-testid="deliverable-capsule"]')).toHaveLength(1);
    }, { timeout: 2_000 });
    expect(Array.from(v2Remount.container.querySelector('[data-event-id="e_fa"]')!.querySelectorAll('[data-testid="deliverable-capsule"]')).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['e_del_A']);
    expect(Array.from(v2Remount.container.querySelector('[data-event-id="e_fb"]')!.querySelectorAll('[data-testid="deliverable-capsule"]')).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['e_del_B']);
    v2Remount.unmount();
  });

  it('retains a 17th older disjoint fragment via LRU eviction and prunes evicted fragment events', async () => {
    const sLru = 'deck_seq_lru_brain';
    const tailEvents: TimelineEvent[] = [
      makeEvent('l_userRecent', 'user.message', 200_000, 'Recent ask', sLru),
      makeEvent('l_recent', 'assistant.text', 200_100, 'Recent reply', sLru),
    ];
    ingestTimelineEventForCache(tailEvents[0]!, serverId);
    ingestTimelineEventForCache(tailEvents[1]!, serverId);

    // 17th older fragment sitting BEFORE all 16 previously loaded fragments.
    const oldestTarget: TimelineEvent[] = [
      makeEvent('l_u_oldest', 'user.message', 1_000, 'Oldest U', sLru),
      makeEvent('l_a_oldest', 'assistant.text', 1_500, 'Oldest A', sLru),
    ];
    const allFragments: Array<{ start: number; end: number; events: TimelineEvent[] }> = [
      { start: 1_000, end: 1_500, events: oldestTarget },
    ];
    for (let i = 0; i < 16; i += 1) {
      const baseTs = 10_000 + i * 2_000;
      allFragments.push({
        start: baseTs,
        end: baseTs + 500,
        events: [
          makeEvent(`l_u_${i}`, 'user.message', baseTs, `U ${i}`, sLru),
          makeEvent(`l_a_${i}`, 'assistant.text', baseTs + 500, `A ${i}`, sLru),
        ],
      });
    }
    // Simulate each jump loading a truly disjoint history window separated by unloaded gaps.
    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const targetTs = options.afterTs !== undefined ? options.afterTs + 1 : (options.beforeTs ?? 0) - 1;
      const owner = allFragments.find((f) => targetTs >= f.start && targetTs <= f.end);
      const pool = owner ? owner.events : [];
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? pool.filter((ev) => ev.ts < before)
        : pool.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });

    const delivOldest = makeDeliverable('l_del_oldest', 'Oldest Pack', 1_200, serverId, sLru);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [delivOldest],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    let tl: ReturnType<typeof useTimeline> | null = null;
    function LruHarness() {
      tl = useTimeline(sLru, null, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: tl.events,
        loading: tl.loading,
        visible: true,
        sessionId: sLru,
        serverId,
        workdir: '/project',
        hasOlderHistory: true,
        onLoadMessageContext: tl.loadMessageContext,
        loadedTimelineRanges: tl.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }
    const v = render(h(LruHarness, {}));
    for (let i = 0; i < 16; i += 1) {
      await tl!.loadMessageContext(null, 10_200 + i * 2_000);
    }

    // Now click the 17th older fragment at 1200 -> must stay retained and highlight l_a_oldest!
    fireEvent.click(await v.findByTestId('deliverables-trigger'));
    fireEvent.click(await v.findByText('deliverables.jumpToSource'));
    await waitFor(() => {
      expect(v.container.querySelector('[data-event-id="l_a_oldest"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(v.container.querySelector('[data-event-id="l_a_oldest"]')?.querySelector('[data-testid="deliverable-capsule"]')).not.toBeNull();
    // Least-recently-used fragment #0 (10_000..10_500) must have been evicted alongside its events.
    expect(tl!.events.some((ev) => ev.eventId === 'l_a_0')).toBe(false);
    expect(tl!.loadedTimelineRanges?.some((r) => r.startTs === 1_000 && r.endTs === 1_500)).toBe(true);
  });

  it('extends loaded ranges when an interleaved loadOlderEvents page closes the gap and preserves ordinary-page rows across later context loads', async () => {
    const sPage = 'deck_seq_page_gap_brain';
    const fullHistory: TimelineEvent[] = [
      makeEvent('p_userA', 'user.message', 1_000, 'Question A', sPage),
      makeEvent('p_fa', 'assistant.text', 1_500, 'Answer A', sPage),
      makeEvent('p_userB', 'user.message', 2_000, 'Question B', sPage),
      makeEvent('p_fb', 'assistant.text', 2_500, 'Answer B', sPage),
      makeEvent('p_userRecent', 'user.message', 20_000, 'Recent ask', sPage),
      makeEvent('p_recent', 'assistant.text', 20_100, 'Recent reply', sPage),
    ];
    ingestTimelineEventForCache(fullHistory[4]!, serverId);
    ingestTimelineEventForCache(fullHistory[5]!, serverId);

    const listeners = new Set<(msg: Record<string, unknown>) => void>();
    let capturedReqId = '';
    let capturedBeforeTs: number | undefined;
    const fakeWs = {
      connected: true,
      serverId,
      protocolVersion: 3,
      supportsTimelineProtocolRevision: () => true,
      subscribeTimeline: () => () => {},
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      sendTimelinePageRequest: (_sess: string, cursor: { beforeTs?: number }) => {
        capturedReqId = 'req_older_page_1';
        capturedBeforeTs = cursor.beforeTs;
        return capturedReqId;
      },
      sendTimelineHistoryRequest: () => null,
      sendTimelineReplayRequest: () => null,
      getExplicitAccountUserId: () => undefined,
    } as unknown as import('../src/ws-client.js').WsClient;

    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? fullHistory.filter((ev) => ev.ts < before)
        : fullHistory.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });

    const pDelivA = makeDeliverable('p_del_A', 'Pack A', 1_200, serverId, sPage);
    const pDelivB = makeDeliverable('p_del_B', 'Pack B', 2_200, serverId, sPage);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [pDelivA, pDelivB],
      total: 2,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 2, pinned: 0, currentSession: 2 },
    });

    let tl: ReturnType<typeof useTimeline> | null = null;
    function PageHarness() {
      tl = useTimeline(sPage, fakeWs, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: tl.events,
        loading: tl.loading,
        visible: true,
        sessionId: sPage,
        serverId,
        workdir: '/project',
        hasOlderHistory: tl.hasOlderHistory,
        onLoadMessageContext: tl.loadMessageContext,
        loadedTimelineRanges: tl.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }

    const v = render(h(PageHarness, {}));
    // 1. Start loadOlderEvents BEFORE clicking A (matches exact interleaved order).
    tl!.loadOlderEvents();
    expect(capturedBeforeTs).toBe(20_000);

    // 2. Click A@1200 -> merges disjoint [1000, 1500] while page request is still in-flight.
    fireEvent.click(await v.findByTestId('deliverables-trigger'));
    const cards = await v.findAllByTestId('deliverables-card');
    const cardA = cards.find((c) => c.getAttribute('data-deliverable-id') === 'p_del_A')!;
    fireEvent.click(Array.from(cardA.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!);
    await waitFor(() => {
      expect(v.container.querySelector('[data-event-id="p_fa"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });

    // 3. Now deliver the ordinary backward PAGE closing the gap with hasMore: false.
    const pageMsg = {
      type: TIMELINE_MESSAGES.PAGE,
      sessionName: sPage,
      requestId: capturedReqId,
      events: fullHistory.slice(0, 4),
      hasMore: false,
      epoch: 1,
      seq: 1,
    };
    for (const fn of listeners) fn(pageMsg);

    // p_fb MUST display p_del_B immediately WITHOUT clicking B!
    await waitFor(() => {
      const fb = v.container.querySelector('[data-event-id="p_fb"]');
      expect(Array.from(fb?.querySelectorAll('[data-testid="deliverable-capsule"]') ?? []).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['p_del_B']);
    }, { timeout: 2_000 });

    // 4. Clicking B locates p_fb directly with zero extra HTTP context request.
    const httpCallsBeforeB = fetchHistoryMock.mock.calls.length;
    fireEvent.click(await v.findByTestId('deliverables-trigger'));
    const cards2 = await v.findAllByTestId('deliverables-card');
    const cardB = cards2.find((c) => c.getAttribute('data-deliverable-id') === 'p_del_B')!;
    fireEvent.click(Array.from(cardB.querySelectorAll('button')).find((b) => b.textContent?.includes('deliverables.jumpToSource'))!);
    await waitFor(() => {
      expect(v.container.querySelector('[data-event-id="p_fb"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 2_000 });
    expect(fetchHistoryMock.mock.calls.length).toBe(httpCallsBeforeB);

    // 5. Subsequent unrelated context load must preserve the ordinary-page events (p_fb still present).
    await tl!.loadMessageContext(null, 1_200);
    expect(tl!.events.some((ev) => ev.eventId === 'p_fb')).toBe(true);
    v.unmount();
  });

  it('merges partial hasMore:true older pages into the open tail and preserves ordinary-page rows across LRU fragment eviction', async () => {
    const sPartial = 'deck_seq_page_partial_lru_brain';
    const tailUser = makeEvent('pl_userRecent', 'user.message', 200_000, 'Recent ask', sPartial);
    const tailReply = makeEvent('pl_recent', 'assistant.text', 200_100, 'Recent reply', sPartial);
    const pageUserB = makeEvent('pl_userB', 'user.message', 100_000, 'Question B', sPartial);
    const pageFb = makeEvent('pl_fb', 'assistant.text', 100_500, 'Answer B', sPartial);
    ingestTimelineEventForCache(tailUser, serverId);
    ingestTimelineEventForCache(tailReply, serverId);

    const listeners = new Set<(msg: Record<string, unknown>) => void>();
    let capturedReqId = '';
    const fakeWs = {
      connected: true,
      serverId,
      protocolVersion: 3,
      supportsTimelineProtocolRevision: () => true,
      subscribeTimeline: () => () => {},
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        listeners.add(fn);
        return () => { listeners.delete(fn); };
      },
      sendTimelinePageRequest: () => {
        capturedReqId = 'req_older_partial_1';
        return capturedReqId;
      },
      sendTimelineHistoryRequest: () => null,
      sendTimelineReplayRequest: () => null,
      getExplicitAccountUserId: () => undefined,
    } as unknown as import('../src/ws-client.js').WsClient;

    // Disjoint pools for fragment 0..16 in [1000..17500], completely disjoint from pageUserB/pageFb@100000.
    const pool = Array.from({ length: 17 }, (_, i) => {
      const base = (i + 1) * 1_000;
      return {
        start: base,
        end: base + 500,
        events: [
          makeEvent(`pl_u_${i}`, 'user.message', base, `Ask ${i}`, sPartial),
          makeEvent(`pl_f_${i}`, 'assistant.text', base + 500, `Reply ${i}`, sPartial),
        ],
      };
    });
    fetchHistoryMock.mockImplementation(async (
      _sid: string,
      _sess: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const targetTs = options.afterTs !== undefined ? options.afterTs + 1 : (options.beforeTs ?? 0) - 1;
      const owner = pool.find((f) => targetTs >= f.start && targetTs <= f.end);
      const source = owner ? owner.events : [];
      const before = options.beforeTs ?? Number.POSITIVE_INFINITY;
      const rows = options.afterTs === undefined
        ? source.filter((ev) => ev.ts < before)
        : source.filter((ev) => ev.ts > options.afterTs! && ev.ts < before);
      return { events: rows, hasMore: false };
    });

    const delivB = makeDeliverable('pl_del_B', 'Pack B', 100_200, serverId, sPartial);
    apiMocks.listDeliverables.mockResolvedValue({
      items: [delivB],
      total: 1,
      page: 1,
      pageSize: 20,
      totalPages: 1,
      counts: { total: 1, pinned: 0, currentSession: 1 },
    });

    let tl: ReturnType<typeof useTimeline> | null = null;
    function PartialHarness() {
      tl = useTimeline(sPartial, fakeWs, serverId, { isActiveSession: false });
      return h(ChatView, {
        events: tl.events,
        loading: tl.loading,
        visible: true,
        sessionId: sPartial,
        serverId,
        workdir: '/project',
        hasOlderHistory: tl.hasOlderHistory,
        onLoadMessageContext: tl.loadMessageContext,
        loadedTimelineRanges: tl.loadedTimelineRanges,
        messagePinsEnabled: true,
      });
    }

    const v = render(h(PartialHarness, {}));
    // 1. Start loadOlderEvents before fragment 0 creates loadedRangesByCacheKey.
    tl!.loadOlderEvents();
    expect(capturedReqId).toBe('req_older_partial_1');

    // 2. Load fragment 0 ([1000, 1500]) while the older page request is in-flight.
    await tl!.loadMessageContext(null, 1_200);
    expect(tl!.loadedTimelineRanges?.some((r) => r.startTs === 1_000 && r.endTs === 1_500)).toBe(true);

    // 3. Deliver partial older page (hasMore: true) covering [100000, 200000).
    for (const fn of listeners) {
      fn({
        type: TIMELINE_MESSAGES.PAGE,
        sessionName: sPartial,
        requestId: capturedReqId,
        events: [pageUserB, pageFb],
        hasMore: true,
        epoch: 1,
        seq: 1,
      });
    }
    await waitFor(() => {
      const fb = v.container.querySelector('[data-event-id="pl_fb"]');
      expect(Array.from(fb?.querySelectorAll('[data-testid="deliverable-capsule"]') ?? []).map((el) => el.getAttribute('data-deliverable-id'))).toEqual(['pl_del_B']);
    }, { timeout: 2_000 });
    expect(tl!.loadedTimelineRanges?.some((r) => r.startTs === 100_000 && r.endTs === Number.POSITIVE_INFINITY)).toBe(true);

    // 4. Load 16 more disjoint fragments (total 17) to force LRU eviction of fragment 0.
    for (let i = 1; i < 17; i += 1) {
      await tl!.loadMessageContext(null, (i + 1) * 1_000 + 200);
    }
    expect(tl!.events.some((ev) => ev.eventId === 'pl_f_0')).toBe(false);
    expect(tl!.events.some((ev) => ev.eventId === 'pl_fb')).toBe(true);
    expect(tl!.loadedTimelineRanges?.some((r) => r.startTs === 100_000 && r.endTs === Number.POSITIVE_INFINITY)).toBe(true);
    v.unmount();
  });
});
