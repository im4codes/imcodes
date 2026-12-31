/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { RECENT_TOPIC_SCOPES, type RecentTopicRecord } from '@shared/recent-topics.js';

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
  invalidateRecentTopics,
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

  it('keeps eventId and eventTs from the same anchor, prefers endEventTs-only over startEventId, and marks chatLocateOnly', () => {
    const tEnd = resolveRecentTopicJumpTarget(makeTopic({ endEventId: 'ev-end', endEventTs: null, startEventTs: 100 }), 'zh-CN')!;
    expect(tEnd.eventId).toBe('ev-end');
    expect(tEnd.eventTs).toBeNull();
    requestRecentTopicAnchorLocate(tEnd);
    expect(jumpMock).toHaveBeenCalledWith({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      eventId: 'ev-end',
      eventTs: null,
      chatLocateOnly: true,
    });

    // When endEventId is missing but endEventTs is present, prefer endEventTs over older startEventId/startEventTs.
    const tEndTsOnly = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'ev-start',
      startEventTs: 100,
      endEventId: null,
      endEventTs: 500,
    }), 'en')!;
    expect(tEndTsOnly.eventId).toBeNull();
    expect(tEndTsOnly.eventTs).toBe(500);
    expect(tEndTsOnly.canLocate).toBe(true);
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
});
