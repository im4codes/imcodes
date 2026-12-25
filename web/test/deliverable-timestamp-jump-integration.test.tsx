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
});
