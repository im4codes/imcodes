/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { RECENT_TOPIC_LIMITS, RECENT_TOPIC_SCOPES, type RecentTopicRecord } from '@shared/recent-topics.js';

const { fetchMock, updateMock, deleteMock, jumpMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  jumpMock: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => (
      opts?.count !== undefined ? `${key}:${opts.count}` : key
    ),
    i18n: { language: 'zh-CN', resolvedLanguage: 'zh-CN' },
  }),
}));

vi.mock('../src/api/recent-topics.js', () => ({
  fetchRecentTopics: fetchMock,
  updateRecentTopic: updateMock,
  deleteRecentTopic: deleteMock,
}));

vi.mock('../src/deliverable-navigation.js', () => ({
  requestDeliverableSourceJump: jumpMock,
}));

import { RecentTopicsPanel, RecentTopicsToggleButton } from '../src/components/RecentTopicsPanel.js';
import {
  clearRecentTopicsStore,
  getRecentTopicsState,
  invalidateRecentTopics,
  loadMoreRecentTopics,
  notifyRecentTopicsReconnect,
  setRecentTopicsCollapsed,
  setRecentTopicsPanelOpen,
} from '../src/recent-topics-store.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  notifyRecentTopicsIfToolEvent,
  requestRecentTopicAnchorLocate,
  resetRecentTopicToolTrackerForTests,
  resolveActiveTopicSession,
  resolveRecentTopicJumpTarget,
} from '../src/recent-topic-navigation.js';

function makeTopic(overrides: Partial<RecentTopicRecord> = {}): RecentTopicRecord {
  const now = Date.now();
  return {
    id: 'rtop_1',
    userId: 'u1',
    serverId: 'srv-1',
    serverName: 'mini',
    sessionName: 'deck_cd_brain',
    mainSessionName: 'deck_cd_brain',
    mainSessionLabel: 'CD Brain',
    projectName: 'imcodes',
    projectDir: '/repo',
    topicKey: 'k1',
    title: '实现最近话题',
    summary: '补齐 MCP 工具与侧边栏跳转',
    status: 'active',
    startEventId: 'ev-start',
    startEventTs: now - 120_000,
    endEventId: 'ev-end',
    endEventTs: now - 30_000,
    turnCount: 3,
    pinned: false,
    archived: false,
    createdAt: now - 120_000,
    updatedAt: now - 30_000,
    ...overrides,
  };
}

describe('RecentTopicsPanel & store', () => {
  beforeEach(() => {
    cleanup();
    localStorage.clear();
    clearRecentTopicsStore();
    resetRecentTopicToolTrackerForTests();
    setRecentTopicsPanelOpen(true);
    setRecentTopicsCollapsed(false);
    fetchMock.mockReset();
    updateMock.mockReset();
    deleteMock.mockReset();
    jumpMock.mockReset();
  });

  it('fetches, renders, switches scopes, pins, quotes, jumps, and deletes topics without root state', async () => {
    const t1 = makeTopic();
    fetchMock.mockResolvedValue({
      items: [t1],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });
    updateMock.mockResolvedValue({ ...t1, pinned: true });
    deleteMock.mockResolvedValue(true);
    const onJump = vi.fn();
    const onQuote = vi.fn();
    const onAfter = vi.fn();

    render(
      <>
        <RecentTopicsToggleButton />
        <RecentTopicsPanel
          authUserId="u1"
          selectedServerId="srv-1"
          activeSessionName="deck_cd_brain"
          onJumpTopic={onJump}
          onQuoteTopic={onQuote}
          onAfterNavigate={onAfter}
        />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('recent-topic-card-rtop_1')).toBeTruthy();
    });
    expect(screen.getByText('实现最近话题')).toBeTruthy();
    // Default title-only mode hides summary, meta, turn count, and anchor badge.
    const summaryToggle = screen.getByTestId('recent-topics-summary-toggle') as HTMLInputElement;
    expect(summaryToggle.checked).toBe(false);
    expect(screen.queryByText('补齐 MCP 工具与侧边栏跳转')).toBeNull();
    expect(screen.queryByTestId('recent-topic-turn-count')).toBeNull();
    expect(screen.queryByTestId('recent-topic-anchor-badge')).toBeNull();

    // All 3 action buttons are icon-only (zero visible text) with accessible labels.
    for (const tid of ['recent-topic-pin-btn', 'recent-topic-quote-btn', 'recent-topic-delete-btn']) {
      const btn = screen.getByTestId(tid);
      expect(btn.textContent?.trim()).toBe('');
      expect(btn.querySelector('svg')).toBeTruthy();
      expect(btn.getAttribute('aria-label')).toBeTruthy();
    }

    // Check Summary toggle -> reveals summary, source (main/sub), turnCount, and anchor badge, and persists.
    fireEvent.click(summaryToggle);
    expect(summaryToggle.checked).toBe(true);
    expect(localStorage.getItem('imcodes_recent_topics_show_summary')).toBe('1');
    expect(screen.getByText('补齐 MCP 工具与侧边栏跳转')).toBeTruthy();
    expect(screen.getByTestId('recent-topic-turn-count').textContent).toContain('3');
    expect(screen.getByTestId('recent-topic-anchor-badge')).toBeTruthy();

    // Uncheck Summary toggle -> back to compact title-only mode.
    fireEvent.click(summaryToggle);
    expect(summaryToggle.checked).toBe(false);
    expect(localStorage.getItem('imcodes_recent_topics_show_summary')).toBe('0');
    expect(screen.queryByText('补齐 MCP 工具与侧边栏跳转')).toBeNull();

    fireEvent.click(screen.getByTestId('recent-topic-jump-btn'));
    expect(onJump).toHaveBeenCalledWith(t1);
    expect(onAfter).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('recent-topic-quote-btn'));
    expect(onQuote).toHaveBeenCalledWith(t1);

    fireEvent.click(screen.getByTestId('recent-topic-pin-btn'));
    await waitFor(() => expect(updateMock).toHaveBeenCalledWith('rtop_1', { pinned: true }));

    fireEvent.click(screen.getByTestId('recent-topics-scope-session'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(expect.objectContaining({
        scope: RECENT_TOPIC_SCOPES.SESSION,
        serverId: 'srv-1',
        sessionName: 'deck_cd_brain',
      }));
    });

    fireEvent.click(screen.getByTestId('recent-topic-delete-btn'));
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('rtop_1'));
    await waitFor(() => expect(screen.queryByTestId('recent-topic-card-rtop_1')).toBeNull());
  });

  it('ignores stale out-of-order responses when switching scope', async () => {
    let resolveSlow!: (v: unknown) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSlow = resolve; }))
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'fast', title: 'Fast Server Topic' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('recent-topics-scope-server'));
    await waitFor(() => expect(screen.getByText('Fast Server Topic')).toBeTruthy());

    resolveSlow({
      items: [makeTopic({ id: 'slow', title: 'Stale Slow Topic' })],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('Stale Slow Topic')).toBeNull();
    expect(screen.getByText('Fast Server Topic')).toBeTruthy();
  });

  it('handles raw transport-relay toolCallId events, deduplicates, ignores ordinary tools, and defers refresh while closed', async () => {
    fetchMock.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      pageSize: 30,
      totalPages: 0,
      counts: { total: 0, pinned: 0, active: 0 },
    });

    const { rerender } = render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible={false}
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Ordinary tool does not trigger refresh.
    notifyRecentTopicsIfToolEvent({ eventId: 'e-b1', type: 'tool.call', payload: { toolCallId: 'tb-1', tool: 'bash' } }, 'srv-1:deck_cd_brain');
    notifyRecentTopicsIfToolEvent({ eventId: 'e-b2', type: 'tool.result', payload: { toolCallId: 'tb-1', output: 'ok' } }, 'srv-1:deck_cd_brain');
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Raw transport-relay record_topic (toolCallId, no tool name on result) refreshes once; duplicate eventId ignored.
    notifyRecentTopicsIfToolEvent({ eventId: 'e-t1', type: 'tool.call', payload: { toolCallId: 'tc-1', tool: 'record_topic' } }, 'srv-1:deck_cd_brain');
    notifyRecentTopicsIfToolEvent({ eventId: 'e-t2', type: 'tool.result', payload: { toolCallId: 'tc-1', output: '{"status":"ok"}' } }, 'srv-1:deck_cd_brain');
    notifyRecentTopicsIfToolEvent({ eventId: 'e-t2', type: 'tool.result', payload: { toolCallId: 'tc-1', output: '{"status":"ok"}' } }, 'srv-1:deck_cd_brain');
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Close drawer: record_topic marks dirty without fetching; reopening drawer refreshes immediately.
    rerender(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible={false}
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    notifyRecentTopicsIfToolEvent({ eventId: 'e-t3', type: 'tool.call', payload: { toolCallId: 'tc-2', tool: 'record_topic' } }, 'srv-1:deck_cd_brain');
    notifyRecentTopicsIfToolEvent({ eventId: 'e-t4', type: 'tool.result', payload: { toolCallId: 'tc-2', output: '{"status":"ok"}' } }, 'srv-1:deck_cd_brain');
    await new Promise((r) => setTimeout(r, 15));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    rerender(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  });

  it('does not let an in-flight response started before closing clear a subsequent invalidation', async () => {
    let resolveFirst!: (val: unknown) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'rtop_fresh', title: 'Fresh After Reopen' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      });

    // 1) Open panel and start request #1 (stays pending).
    const { rerender } = render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // 2) Close panel while request #1 is still in flight.
    rerender(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible={false}
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );

    // 3) record_topic completes while drawer is closed -> invalidates without fetching.
    notifyRecentTopicsIfToolEvent({ eventId: 'e-stale-1', type: 'tool.call', payload: { toolCallId: 'tc-stale', tool: 'record_topic' } }, 'srv-1:deck_cd_brain');
    notifyRecentTopicsIfToolEvent({ eventId: 'e-stale-2', type: 'tool.result', payload: { toolCallId: 'tc-stale', output: '{"status":"ok"}' } }, 'srv-1:deck_cd_brain');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 4) Stale response #1 resolves AFTER invalidation -> must NOT clear dirty or reset TTL.
    resolveFirst({
      items: [makeTopic({ id: 'rtop_stale', title: 'Stale Before Mutation' })],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 5) Reopen drawer -> must refetch immediately and display Fresh After Reopen.
    rerender(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Fresh After Reopen')).toBeTruthy());
    expect(screen.queryByText('Stale Before Mutation')).toBeNull();
  });

  it('prefers opening start anchor with fallback metadata, promotes clean end over dirty/missing start, and marks chatLocateOnly + allowTimestampFallback', () => {
    const tStartFirst = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'ev-start',
      startEventTs: 100,
      endEventId: 'ev-end',
      endEventTs: 500,
    }), 'zh-CN')!;
    expect(tStartFirst.eventId).toBe('ev-start');
    expect(tStartFirst.eventTs).toBe(100);
    expect(tStartFirst.fallbackEventId).toBe('ev-end');
    expect(tStartFirst.fallbackEventTs).toBe(500);
    expect(tStartFirst.allowTimestampFallback).toBe(true);
    requestRecentTopicAnchorLocate(tStartFirst);
    expect(jumpMock).toHaveBeenCalledWith({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      eventId: 'ev-start',
      eventTs: 100,
      fallbackEventId: 'ev-end',
      fallbackEventTs: 500,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    // Dirty legacy tool start promotes readable end anchor to primary and keeps start as fallback.
    const tDirtyStart = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'transport-tool:old-call',
      startEventTs: 100,
      endEventId: 'ev-end',
      endEventTs: 500,
    }), 'zh-CN')!;
    expect(tDirtyStart.eventId).toBe('ev-end');
    expect(tDirtyStart.eventTs).toBe(500);
    expect(tDirtyStart.fallbackEventId).toBe('transport-tool:old-call');
    expect(tDirtyStart.fallbackEventTs).toBe(100);

    // When start only has a timestamp and end has a clean eventId, promote clean end and keep start ts fallback.
    const tEndClean = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: null,
      startEventTs: 100,
      endEventId: 'ev-end',
      endEventTs: 500,
    }), 'en')!;
    expect(tEndClean.eventId).toBe('ev-end');
    expect(tEndClean.eventTs).toBe(500);
    expect(tEndClean.fallbackEventId).toBeNull();
    expect(tEndClean.fallbackEventTs).toBe(100);
    expect(tEndClean.canLocate).toBe(true);

    // When end has no eventId (ts-only) and start has a clean eventId, keep start primary and end ts fallback.
    const tStartOverEndTs = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'ev-start',
      startEventTs: 100,
      endEventId: null,
      endEventTs: 500,
    }), 'en')!;
    expect(tStartOverEndTs.eventId).toBe('ev-start');
    expect(tStartOverEndTs.eventTs).toBe(100);
    expect(tStartOverEndTs.fallbackEventId).toBeNull();
    expect(tStartOverEndTs.fallbackEventTs).toBe(500);
    expect(tStartOverEndTs.canLocate).toBe(true);
  });

  it('resolves active foreground session across desktop focused sub-window, mobile fullscreen sub-session, and main session', () => {
    const subs = [{ id: 's1', sessionName: 'deck_sub_s1', serverId: 'srv-2' }];
    // Desktop focused sub-window
    expect(resolveActiveTopicSession({
      isMobile: false,
      selectedServerId: 'srv-1',
      activeSession: 'deck_main',
      focusedSubId: 's1',
      openSubIds: new Set(['s1']),
      visibleOpenWindowIds: new Set(['s1']),
      showTaskMode: false,
      subSessions: subs,
    })).toEqual({ serverId: 'srv-2', sessionName: 'deck_sub_s1' });

    // Mobile fullscreen sub-session (openSubIds has s1 even without desktop focus)
    expect(resolveActiveTopicSession({
      isMobile: true,
      selectedServerId: 'srv-1',
      activeSession: 'deck_main',
      focusedSubId: null,
      openSubIds: new Set(['s1']),
      visibleOpenWindowIds: new Set(),
      showTaskMode: false,
      subSessions: subs,
    })).toEqual({ serverId: 'srv-2', sessionName: 'deck_sub_s1' });

    // Returning to main session
    expect(resolveActiveTopicSession({
      isMobile: true,
      selectedServerId: 'srv-1',
      activeSession: 'deck_main',
      focusedSubId: null,
      openSubIds: new Set(),
      visibleOpenWindowIds: new Set(),
      showTaskMode: false,
      subSessions: subs,
    })).toEqual({ serverId: 'srv-1', sessionName: 'deck_main' });
  });

  it('coalesces rapid invalidations, refreshes on WS reconnect, shows subSessionLabel, and prevents horizontal clipping', async () => {
    fetchMock.mockResolvedValue({
      items: [makeTopic({
        id: 'rtop_sub',
        sessionName: 'deck_sub_abcd1234',
        mainSessionName: 'deck_cd_brain',
        mainSessionLabel: 'CD Brain',
        subSessionLabel: 'SubWorker',
      })],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Rapid burst coalesces into a single follow-up refresh.
    invalidateRecentTopics();
    invalidateRecentTopics();
    notifyRecentTopicsReconnect({ isReconnect: true });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 80));
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Summary mode displays "main / sub" source label.
    fireEvent.click(screen.getByTestId('recent-topics-summary-toggle'));
    expect(screen.getByText('mini · CD Brain / SubWorker')).toBeTruthy();

    // Narrow-sidebar anti-clipping CSS invariants present.
    const css = readFileSync(resolve(__dirname, '../src/styles/26-recent-topics.css'), 'utf8');
    expect(css).toContain('width: 100%;');
    expect(css).toContain('min-width: 0;');
    expect(css).toContain('max-width: 100%;');
    expect(css).toContain('overflow-x: hidden;');
    expect(css).toContain('overflow-wrap: anywhere;');
  });

  it('recovers from a failing in-flight GET when a push or reconnect invalidation arrived mid-flight, and does not loop on ordinary failure', async () => {
    let rejectFirst!: (err: unknown) => void;
    fetchMock
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'rtop_recovered', title: 'Recovered After Failure' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      })
      .mockRejectedValueOnce(new Error('network down'));

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // Push + reconnect arrive while GET #1 is in flight.
    invalidateRecentTopics();
    notifyRecentTopicsReconnect({ isReconnect: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // GET #1 fails -> shared follow-up triggers GET #2 automatically and clears error.
    rejectFirst(new Error('stale get failed'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Recovered After Failure')).toBeTruthy());
    expect(screen.queryByTestId('recent-topics-error')).toBeNull();

    // Ordinary failure with NO new invalidation surfaces error and does NOT retry loop.
    invalidateRecentTopics();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByTestId('recent-topics-error')).toBeTruthy());
    await new Promise((r) => setTimeout(r, 80));
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('loads multiple pages with deduplication, preserves fixed pageSize=30 on refresh, updates hasMore on delete, and discards stale page 2', async () => {
    const p1Items = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `t_${i + 1}`, title: `Topic ${i + 1}` }));
    const p2Items = [
      // Duplicate ID shifted from page 1 must be deduplicated cleanly.
      makeTopic({ id: 't_30', title: 'Topic 30 Dup' }),
      ...Array.from({ length: 29 }, (_, i) => makeTopic({ id: `t_${i + 31}`, title: `Topic ${i + 31}` })),
    ];
    const p3Items = Array.from({ length: 5 }, (_, i) => makeTopic({ id: `t_${i + 60}`, title: `Topic ${i + 60}` }));

    fetchMock
      .mockResolvedValueOnce({
        items: p1Items,
        total: 64,
        page: 1,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      .mockResolvedValueOnce({
        items: p2Items,
        total: 64,
        page: 2,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      .mockResolvedValueOnce({
        items: p3Items,
        total: 64,
        page: 3,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      // Refresh after page 3 fetched: fixed pageSize=30 for pages 1..3.
      .mockResolvedValueOnce({
        items: p1Items,
        total: 64,
        page: 1,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      .mockResolvedValueOnce({
        items: p2Items.slice(1),
        total: 64,
        page: 2,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      .mockResolvedValueOnce({
        items: p3Items,
        total: 64,
        page: 3,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('recent-topics-load-more-btn')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-t_59')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2, pageSize: 30 }));
    // t_30 appears exactly once despite overlap.
    expect(screen.getAllByTestId('recent-topic-card-t_30')).toHaveLength(1);
    expect(screen.getByTestId('recent-topics-load-more-btn')).toBeTruthy();

    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-t_64')).toBeTruthy());
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ page: 3, pageSize: 30 }));
    expect(screen.queryByTestId('recent-topics-load-more-btn')).toBeNull();

    // Refresh fetches pages 1, 2, 3 with fixed pageSize: 30 (never pageSize: 60 or 90).
    fetchMock.mockClear();
    fireEvent.click(screen.getByTestId('recent-topics-refresh-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock).toHaveBeenNthCalledWith(1, expect.objectContaining({ page: 1, pageSize: 30 }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ page: 2, pageSize: 30 }));
    expect(fetchMock).toHaveBeenNthCalledWith(3, expect.objectContaining({ page: 3, pageSize: 30 }));
  });

  it('hides Load More after delete drops total to loaded page boundary and discards stale page 2 on scope switch', async () => {
    const p1 = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `d_${i + 1}`, title: `Del ${i + 1}` }));
    deleteMock.mockResolvedValue(true);

    let resolvePage2!: (val: unknown) => void;
    fetchMock
      .mockResolvedValueOnce({
        items: p1,
        total: 31,
        page: 1,
        pageSize: 30,
        totalPages: 2,
        counts: { total: 31, pinned: 0, active: 31 },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolvePage2 = resolve; }))
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'srv_only', title: 'Server Only' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('recent-topics-load-more-btn')).toBeTruthy());

    // Start page 2 request, then switch scope before it resolves -> stale page 2 discarded.
    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    fireEvent.click(screen.getByTestId('recent-topics-scope-server'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-srv_only')).toBeTruthy());
    resolvePage2({
      items: [makeTopic({ id: 'stale_p2', title: 'Stale Page 2' })],
      total: 31,
      page: 2,
      pageSize: 30,
      totalPages: 2,
      counts: { total: 31, pinned: 0, active: 31 },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByTestId('recent-topic-card-stale_p2')).toBeNull();
    expect(screen.getByTestId('recent-topic-card-srv_only')).toBeTruthy();

    // Now test delete backfill boundary: 31 total (1..30 loaded) -> delete d_1 (no push)
    // -> backfill refreshes page 1 (2..31, total 30, hasMore=false) so d_31 is visible!
    cleanup();
    clearRecentTopicsStore();
    setRecentTopicsPanelOpen(true);
    setRecentTopicsCollapsed(false);
    fetchMock.mockReset();
    const p1With31 = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `d_${i + 1}`, title: `Del ${i + 1}` }));
    const refilled30 = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `d_${i + 2}`, title: `Del ${i + 2}` }));
    fetchMock
      .mockResolvedValueOnce({
        items: p1With31,
        total: 31,
        page: 1,
        pageSize: 30,
        totalPages: 2,
        counts: { total: 31, pinned: 0, active: 31 },
      })
      .mockResolvedValueOnce({
        items: refilled30,
        total: 30,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 30, pinned: 0, active: 30 },
      });
    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('recent-topics-load-more-btn')).toBeTruthy());
    const card1 = screen.getByTestId('recent-topic-card-d_1');
    fireEvent.click(card1.querySelector('[data-testid="recent-topic-delete-btn"]')!);
    await waitFor(() => expect(deleteMock).toHaveBeenCalledWith('d_1'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-d_31')).toBeTruthy());
    expect(screen.queryByTestId('recent-topic-card-d_1')).toBeNull();
    expect(screen.queryByTestId('recent-topics-load-more-btn')).toBeNull();
    expect(getRecentTopicsState().total).toBe(30);
    expect(getRecentTopicsState().counts.total).toBe(30);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.objectContaining({ page: 1, pageSize: 30 }));
  });

  it('blocks premature loadMore during delete backfill, avoids double-decrement after push refresh, and isolates late delete across query switch', async () => {
    const p1 = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `g_${i + 1}`, title: `Gap ${i + 1}` }));
    const refilled = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `g_${i + 2}`, title: `Gap ${i + 2}` }));
    const p2AfterBackfill = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `g_${i + 32}`, title: `Gap ${i + 32}` }));

    let resolveBackfill!: (v: unknown) => void;
    deleteMock.mockResolvedValue(true);
    fetchMock
      .mockResolvedValueOnce({
        items: p1,
        total: 64,
        page: 1,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 64, pinned: 0, active: 64 },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveBackfill = resolve; }))
      .mockResolvedValueOnce({
        items: p2AfterBackfill,
        total: 63,
        page: 2,
        pageSize: 30,
        totalPages: 3,
        counts: { total: 63, pinned: 0, active: 63 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-g_1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recent-topic-card-g_1').querySelector('[data-testid="recent-topic-delete-btn"]')!);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    // Attempting loadMore while backfill is pending MUST be a no-op (no stale offset fetch).
    await loadMoreRecentTopics({ serverId: 'srv-1', sessionName: 'deck_cd_brain' });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    resolveBackfill({
      items: refilled,
      total: 63,
      page: 1,
      pageSize: 30,
      totalPages: 3,
      counts: { total: 63, pinned: 0, active: 63 },
    });
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-g_31')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-g_32')).toBeTruthy());
    expect(fetchMock).toHaveBeenNthCalledWith(3, expect.objectContaining({ page: 2, pageSize: 30 }));

    // Case 2: Push refresh already removed item before DELETE resolves -> NO double decrement.
    cleanup();
    clearRecentTopicsStore();
    setRecentTopicsPanelOpen(true);
    setRecentTopicsCollapsed(false);
    fetchMock.mockReset();
    deleteMock.mockReset();
    let resolveDeletePush!: (v: boolean) => void;
    deleteMock.mockImplementationOnce(() => new Promise((resolve) => { resolveDeletePush = resolve; }));
    fetchMock
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'p_1', title: 'P1' }), makeTopic({ id: 'p_2', title: 'P2' })],
        total: 2,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 2, pinned: 0, active: 2 },
      })
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'p_2', title: 'P2' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-p_1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recent-topic-card-p_1').querySelector('[data-testid="recent-topic-delete-btn"]')!);
    invalidateRecentTopics();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(getRecentTopicsState().total).toBe(1);
    resolveDeletePush(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(getRecentTopicsState().total).toBe(1);
    expect(getRecentTopicsState().counts.total).toBe(1);

    // Case 3: Query switches while DELETE is in flight -> late delete does NOT decrement new query's total.
    cleanup();
    clearRecentTopicsStore();
    setRecentTopicsPanelOpen(true);
    setRecentTopicsCollapsed(false);
    fetchMock.mockReset();
    deleteMock.mockReset();
    let resolveLateDelete!: (v: boolean) => void;
    deleteMock.mockImplementationOnce(() => new Promise((resolve) => { resolveLateDelete = resolve; }));
    fetchMock
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'old_1', title: 'Old 1' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      })
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'new_1', title: 'New 1' }), makeTopic({ id: 'new_2', title: 'New 2' })],
        total: 2,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 2, pinned: 0, active: 2 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-old_1')).toBeTruthy());
    fireEvent.click(screen.getByTestId('recent-topic-card-old_1').querySelector('[data-testid="recent-topic-delete-btn"]')!);
    const searchInput = screen.getByTestId('recent-topics-search-input') as HTMLInputElement;
    fireEvent.input(searchInput, { target: { value: 'new' } });
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-new_1')).toBeTruthy());
    expect(getRecentTopicsState().total).toBe(2);
    resolveLateDelete(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(getRecentTopicsState().total).toBe(2);
    expect(getRecentTopicsState().counts.total).toBe(2);
  });

  it('debounces search input, clamps >200 chars, clears immediately, shows searchEmpty, forwards q to Load More, and clears on auth switch', async () => {
    fetchMock.mockResolvedValue({
      items: [makeTopic({ id: 'base_1', title: 'Base Topic' })],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });

    const { rerender } = render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const input = screen.getByTestId('recent-topics-search-input') as HTMLInputElement;
    // Rapid typing should debounce into a single query request.
    fetchMock.mockResolvedValueOnce({
      items: [],
      total: 0,
      page: 1,
      pageSize: 30,
      totalPages: 0,
      counts: { total: 1, pinned: 0, active: 1 },
    });
    fireEvent.input(input, { target: { value: 'a' } });
    fireEvent.input(input, { target: { value: 'au' } });
    fireEvent.input(input, { target: { value: 'auth' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 1000 });
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'auth', page: 1, pageSize: 30 }));
    await waitFor(() => expect(screen.getByTestId('recent-topics-search-empty')).toBeTruthy());

    // Clear button resets immediately without waiting for debounce.
    fetchMock.mockResolvedValueOnce({
      items: Array.from({ length: 30 }, (_, i) => makeTopic({ id: `m_${i + 1}`, title: `Match ${i + 1}` })),
      total: 35,
      page: 1,
      pageSize: 30,
      totalPages: 2,
      counts: { total: 35, pinned: 0, active: 35 },
    });
    fireEvent.click(screen.getByTestId('recent-topics-search-clear'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(input.value).toBe('');
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: undefined, page: 1, pageSize: 30 }));

    // Search query clamped to MAX_QUERY_CHARS (200) and forwarded on Load More.
    const longQ = 'x'.repeat(RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS + 25);
    const expectedQ = 'x'.repeat(RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS);
    fetchMock.mockResolvedValueOnce({
      items: Array.from({ length: 30 }, (_, i) => makeTopic({ id: `q_${i + 1}`, title: `Q ${i + 1}` })),
      total: 35,
      page: 1,
      pageSize: 30,
      totalPages: 2,
      counts: { total: 35, pinned: 0, active: 35 },
    });
    fetchMock.mockResolvedValueOnce({
      items: Array.from({ length: 5 }, (_, i) => makeTopic({ id: `q_${i + 31}`, title: `Q ${i + 31}` })),
      total: 35,
      page: 2,
      pageSize: 30,
      totalPages: 2,
      counts: { total: 35, pinned: 0, active: 35 },
    });
    fireEvent.input(input, { target: { value: longQ } });
    expect(input.value.length).toBe(RECENT_TOPIC_LIMITS.MAX_QUERY_CHARS);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4), { timeout: 1000 });
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: expectedQ, page: 1, pageSize: 30 }));

    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(fetchMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: expectedQ, page: 2, pageSize: 30 }));

    // Auth account switch clears both store query and search draft input.
    rerender(
      <RecentTopicsPanel
        authUserId="u2"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('preserves search input draft on same-account remount, syncs external non-empty query across dual panels, and protects active typing draft', async () => {
    fetchMock.mockResolvedValue({
      items: [makeTopic({ id: 'sync_1', title: 'Sync Topic' })],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });

    const first = render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    const input1 = screen.getByTestId('recent-topics-search-input') as HTMLInputElement;
    fireEvent.input(input1, { target: { value: 'filter-me' } });
    await waitFor(() => expect(getRecentTopicsState().query).toBe('filter-me'), { timeout: 1000 });

    // Unmount and remount with SAME account -> input MUST still show 'filter-me' matching active filter.
    first.unmount();
    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    const remountedInput = screen.getByTestId('recent-topics-search-input') as HTMLInputElement;
    expect(remountedInput.value).toBe('filter-me');

    // Dual mounted panels: committing a query on panel A syncs idle panel B;
    // active typing draft on panel B is NOT overwritten by panel A's commit.
    cleanup();
    clearRecentTopicsStore();
    setRecentTopicsPanelOpen(true);
    setRecentTopicsCollapsed(false);
    render(
      <>
        <RecentTopicsPanel
          authUserId="u1"
          selectedServerId="srv-1"
          activeSessionName="deck_cd_brain"
          visible
          onJumpTopic={vi.fn()}
          onQuoteTopic={vi.fn()}
        />
        <RecentTopicsPanel
          authUserId="u1"
          selectedServerId="srv-1"
          activeSessionName="deck_cd_brain"
          visible
          onJumpTopic={vi.fn()}
          onQuoteTopic={vi.fn()}
        />
      </>,
    );
    const [dualA, dualB] = screen.getAllByTestId('recent-topics-search-input') as HTMLInputElement[];
    fireEvent.input(dualA!, { target: { value: 'from-a' } });
    fireEvent.keyDown(dualA!, { key: 'Enter' });
    await waitFor(() => expect(dualB!.value).toBe('from-a'));

    // Start typing in dualB (debounce pending), then commit from dualA -> dualB keeps its draft.
    fireEvent.input(dualB!, { target: { value: 'typing-b' } });
    fireEvent.input(dualA!, { target: { value: 'from-a-2' } });
    fireEvent.keyDown(dualA!, { key: 'Enter' });
    expect(getRecentTopicsState().query).toBe('from-a-2');
    expect(dualB!.value).toBe('typing-b');
    // Wait for dualB debounce to finish cleanly before teardown.
    await waitFor(() => expect(getRecentTopicsState().query).toBe('typing-b'), { timeout: 1000 });
    expect(dualA!.value).toBe('typing-b');
  });

  it('recovers from a failing in-flight loadMore when an invalidation arrived mid-flight', async () => {
    const p1 = Array.from({ length: 30 }, (_, i) => makeTopic({ id: `lm_${i + 1}`, title: `LM ${i + 1}` }));
    let rejectLoadMore!: (err: unknown) => void;
    fetchMock
      .mockResolvedValueOnce({
        items: p1,
        total: 40,
        page: 1,
        pageSize: 30,
        totalPages: 2,
        counts: { total: 40, pinned: 0, active: 40 },
      })
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLoadMore = reject; }))
      .mockResolvedValueOnce({
        items: [makeTopic({ id: 'lm_fresh', title: 'LM Fresh' })],
        total: 1,
        page: 1,
        pageSize: 30,
        totalPages: 1,
        counts: { total: 1, pinned: 0, active: 1 },
      });

    render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        visible
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('recent-topics-load-more-btn')).toBeTruthy());

    fireEvent.click(screen.getByTestId('recent-topics-load-more-btn'));
    invalidateRecentTopics();
    rejectLoadMore(new Error('loadMore failed'));
    await waitFor(() => expect(screen.getByTestId('recent-topic-card-lm_fresh')).toBeTruthy());
    expect(screen.queryByTestId('recent-topics-error')).toBeNull();
  });

  it('defines narrow-sidebar anti-clipping CSS for search and load-more in dark and light themes', () => {
    const darkCss = readFileSync(resolve(__dirname, '../src/styles/26-recent-topics.css'), 'utf8');
    const lightCss = readFileSync(resolve(__dirname, '../src/styles/light/17-recent-topics.css'), 'utf8');
    expect(darkCss).toContain('.recent-topics-search-wrap');
    for (const selector of ['.recent-topics-search-input', '.recent-topics-search-clear', '.recent-topics-load-more-btn']) {
      expect(darkCss).toContain(selector);
      expect(lightCss).toContain(selector);
    }
    expect(darkCss).toContain('::-webkit-search-cancel-button');
  });

  it('defaults panel to open and expanded without writing localStorage, while honoring explicit stored collapsed/closed flags', async () => {
    localStorage.clear();
    vi.resetModules();
    const freshDefault = await import('../src/recent-topics-store.js');
    expect(freshDefault.getRecentTopicsState().panelOpen).toBe(true);
    expect(freshDefault.getRecentTopicsState().collapsed).toBe(false);
    expect(localStorage.getItem('imcodes_recent_topics_collapsed')).toBeNull();
    expect(localStorage.getItem('imcodes_recent_topics_open')).toBeNull();

    localStorage.setItem('imcodes_recent_topics_collapsed', '1');
    localStorage.setItem('imcodes_recent_topics_open', '0');
    vi.resetModules();
    const freshStored = await import('../src/recent-topics-store.js');
    expect(freshStored.getRecentTopicsState().panelOpen).toBe(false);
    expect(freshStored.getRecentTopicsState().collapsed).toBe(true);
  });

  it('renders summary toggle inside header actions directly before refresh button and hides it when collapsed', async () => {
    fetchMock.mockResolvedValue({
      items: [makeTopic()],
      total: 1,
      page: 1,
      pageSize: 30,
      totalPages: 1,
      counts: { total: 1, pinned: 0, active: 1 },
    });
    const { container } = render(
      <RecentTopicsPanel
        authUserId="u1"
        selectedServerId="srv-1"
        activeSessionName="deck_cd_brain"
        onJumpTopic={vi.fn()}
        onQuoteTopic={vi.fn()}
      />,
    );

    const headerActions = container.querySelector('.recent-topics-header-actions') as HTMLElement;
    const controls = container.querySelector('.recent-topics-controls') as HTMLElement;
    const summaryLabel = screen.getByTestId('recent-topics-summary-toggle').closest('label') as HTMLElement;
    const refreshBtn = screen.getByTestId('recent-topics-refresh-btn');

    expect(headerActions).toBeTruthy();
    expect(headerActions.contains(summaryLabel)).toBe(true);
    expect(headerActions.contains(refreshBtn)).toBe(true);
    expect(controls.contains(summaryLabel)).toBe(false);
    expect(summaryLabel.nextElementSibling).toBe(refreshBtn);

    fireEvent.click(screen.getByTestId('recent-topics-collapse-btn'));
    expect(container.querySelector('.recent-topics-header-actions')).toBeNull();
    expect(screen.queryByTestId('recent-topics-summary-toggle')).toBeNull();
  });
});
