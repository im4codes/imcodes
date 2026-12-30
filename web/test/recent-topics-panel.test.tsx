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
  setRecentTopicsCollapsed,
  setRecentTopicsPanelOpen,
} from '../src/recent-topics-store.js';
import {
  notifyRecentTopicsIfToolEvent,
  requestRecentTopicAnchorLocate,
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
    expect(screen.getByTestId('recent-topic-turn-count').textContent).toContain('3');
    expect(screen.getByTestId('recent-topic-anchor-badge')).toBeTruthy();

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

  it('does not fetch while visible=false (closed mobile drawer) and refreshes on record_topic tool.result', async () => {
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

    notifyRecentTopicsIfToolEvent({ type: 'tool.call', payload: { toolUseId: 'c1', name: 'mcp__imcodes-memory__record_topic' } });
    notifyRecentTopicsIfToolEvent({ type: 'tool.result', payload: { toolUseId: 'c1', output: '{"status":"ok"}' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('prefers endEventId then falls back to startEventId or timestamp when locating anchor', () => {
    const tEnd = resolveRecentTopicJumpTarget(makeTopic(), 'zh-CN')!;
    expect(tEnd.eventId).toBe('ev-end');
    expect(tEnd.canLocate).toBe(true);
    expect(tEnd.mountQuote).toContain('关于话题「实现最近话题」');
    requestRecentTopicAnchorLocate(tEnd);
    expect(jumpMock).toHaveBeenCalledWith({
      serverId: 'srv-1',
      sessionName: 'deck_cd_brain',
      eventId: 'ev-end',
      eventTs: tEnd.eventTs,
    });

    const tTsOnly = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: null,
      endEventId: null,
      startEventTs: 111,
      endEventTs: 222,
    }), 'en')!;
    expect(tTsOnly.eventId).toBeNull();
    expect(tTsOnly.eventTs).toBe(222);
    expect(tTsOnly.canLocate).toBe(true);
  });
});
