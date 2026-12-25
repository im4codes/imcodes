/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';
import { DELIVERABLE_ITEM_KINDS, DELIVERABLE_MEDIA_CATEGORIES, DELIVERABLE_SOURCES, type DeliverableRecord } from '@shared/deliverables.js';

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
});
