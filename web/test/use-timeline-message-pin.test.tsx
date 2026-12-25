/** @vitest-environment jsdom */
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { h } from 'preact';

const fetchHistoryMock = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchHistoryMock,
  fetchTimelineTextTailHttp: vi.fn(async () => null),
}));

import type { TimelineEvent } from '../src/ws-client.js';
import {
  __resetTimelineCacheForTests,
  __setTimelineCacheForTests,
  ingestTimelineEventForCache,
  useTimeline,
} from '../src/hooks/useTimeline.js';

function event(eventId: string, ts: number, text: string, sessionId = 'deck_pin_context'): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts,
    epoch: 1,
    seq: ts,
    source: 'daemon',
    confidence: 'high',
    type: 'assistant.text',
    payload: { text },
  };
}

describe('useTimeline pinned-message context loading', () => {
  beforeEach(() => {
    cleanup();
    __resetTimelineCacheForTests();
    fetchHistoryMock.mockReset();
  });
  afterEach(cleanup);

  it('loads bounded events before and after an old pinned event and merges them into the view', async () => {
    const sessionName = 'deck_pin_context';
    const serverId = 'srv-pin-context';
    ingestTimelineEventForCache(event('recent', 10_000, 'recent'), serverId);
    fetchHistoryMock
      .mockResolvedValueOnce({
        events: [event('before', 990, 'before'), event('anchor', 1_000, 'anchor')],
        hasMore: false,
      })
      .mockResolvedValueOnce({
        events: [event('anchor', 1_000, 'anchor'), event('after', 1_010, 'after')],
        hasMore: false,
      });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return <div data-testid="events">{timeline.events.map((item) => item.eventId).join('|')}</div>;
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('events').textContent).toContain('recent'));

    let located = false;
    await act(async () => {
      located = await timeline!.loadMessageContext('anchor', 1_000);
    });
    expect(located).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId('events').textContent).toContain('before|anchor|after');
    });
    expect(fetchHistoryMock).toHaveBeenNthCalledWith(1, serverId, sessionName, expect.objectContaining({ beforeTs: 1_001 }));
    expect(fetchHistoryMock).toHaveBeenNthCalledWith(2, serverId, sessionName, expect.objectContaining({ afterTs: 999 }));
  });

  it('fails closed when the pinned event no longer exists', async () => {
    let timeline: ReturnType<typeof useTimeline> | null = null;
    fetchHistoryMock.mockResolvedValue({ events: [], hasMore: false });
    function Probe() {
      timeline = useTimeline('deck_pin_context', null, 'srv-pin-context', { isActiveSession: false });
      return <div>probe</div>;
    }
    render(<Probe />);
    await act(async () => {
      await expect(timeline!.loadMessageContext('missing', 5_000)).resolves.toBe(false);
    });
  });

  it('keeps an old pinned context beside a full 2000-event recent window', async () => {
    const sessionName = 'deck_pin_context';
    const serverId = 'srv-pin-context';
    const recent = Array.from({ length: 2_000 }, (_, index) => (
      event(`recent-${index}`, 10_000 + index, `recent ${index}`)
    ));
    __setTimelineCacheForTests(`${serverId}:${sessionName}`, recent);
    fetchHistoryMock
      .mockResolvedValueOnce({
        events: [event('old-before', 990, 'before'), event('old-anchor', 1_000, 'anchor')],
        hasMore: false,
      })
      .mockResolvedValueOnce({
        events: [event('old-anchor', 1_000, 'anchor'), event('old-after', 1_010, 'after')],
        hasMore: false,
      });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return (
        <div data-testid="events">
          {timeline.events.some((item) => item.eventId === 'old-anchor') ? 'anchor-present' : 'anchor-missing'}
          {'|'}
          {timeline.events.length}
        </div>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('events').textContent).toBe('anchor-missing|2000'));

    await act(async () => {
      await expect(timeline!.loadMessageContext('old-anchor', 1_000)).resolves.toBe(true);
    });

    await waitFor(() => expect(screen.getByTestId('events').textContent).toBe('anchor-present|2003'));
  });

  it('does not oscillate when the first window containing a successor is already too dense', async () => {
    const sessionName = 'deck_pin_dense';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        return { events: [event('dense-anchor', 1_000, 'anchor', sessionName)], hasMore: false };
      }
      const upper = options.beforeTs ?? 0;
      if (upper > 220_000) {
        return { events: [event('dense-anchor', 1_000, 'anchor', sessionName)], hasMore: true };
      }
      if (upper > 200_000) {
        return {
          events: [
            event('dense-anchor', 1_000, 'anchor', sessionName),
            event('dense-successor', 200_000, 'successor', sessionName),
          ],
          hasMore: false,
        };
      }
      return { events: [event('dense-anchor', 1_000, 'anchor', sessionName)], hasMore: false };
    });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events">{timeline.events.map((item) => item.eventId).join('|')}</div>;
    }
    render(<Probe />);

    await act(async () => {
      await expect(timeline!.loadMessageContext('dense-anchor', 1_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events').textContent).toContain('dense-anchor|dense-successor'));
    expect(fetchHistoryMock.mock.calls.length).toBeLessThan(10);
  });

  it('loads turn boundary and following reply by timestamp when eventId is null, and returns false when nothing matches', async () => {
    const sessionName = 'deck_pin_ts_only';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        if ((options.beforeTs ?? 0) === 50_001) {
          return { events: [event('far-old', 1_000, 'way earlier', sessionName)], hasMore: false };
        }
        return {
          events: [
            { ...event('turn-user', 7_500, 'ship it', sessionName), type: 'user.message' as const },
            event('turn-old-reply', 8_000, 'earlier note', sessionName),
          ],
          hasMore: false,
        };
      }
      if ((options.afterTs ?? 0) === 49_999) {
        return { events: [], hasMore: false };
      }
      return {
        events: [
          event('turn-final', 10_500, 'final summary', sessionName),
        ],
        hasMore: false,
      };
    });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events">{timeline.events.map((item) => item.eventId).join('|')}</div>;
    }
    render(<Probe />);

    await act(async () => {
      await expect(timeline!.loadMessageContext(null, 50_000)).resolves.toBe(false);
    });
    await act(async () => {
      await expect(timeline!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => {
      const ids = screen.getByTestId('events').textContent ?? '';
      expect(ids).toContain('turn-user');
      expect(ids).toContain('turn-final');
    });
  });

  it('scans timestamp-only context past tool/task events across >60s and >20 events, and refuses to cross turn boundaries', async () => {
    const { resolveDeliverableAnchorTarget } = await import('../src/deliverable-capsule-matching.js');
    const { DELIVERABLE_SOURCES } = await import('@shared/deliverables.js');

    // Case A: tool.result at +1s inside first 60s window; real reply at +65s.
    const sessionA = 'deck_pin_ts_65s';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        return {
          events: [{ ...event('a-user', 9_000, 'go', sessionA), type: 'user.message' as const }],
          hasMore: false,
        };
      }
      const after = options.afterTs ?? 0;
      const before = options.beforeTs ?? 0;
      const rows = [
        { ...event('a-tool', 11_000, 'tool output', sessionA), type: 'tool.result' as const },
        event('a-reply', 75_000, 'final 65s reply', sessionA),
      ].filter((e) => e.ts > after && e.ts < before);
      return { events: rows, hasMore: false };
    });
    let tlA: ReturnType<typeof useTimeline> | null = null;
    function ProbeA() {
      tlA = useTimeline(sessionA, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-a">{tlA.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewA = render(<ProbeA />);
    await act(async () => {
      await expect(tlA!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events-a').textContent).toContain('a-reply'));
    const anchorA = resolveDeliverableAnchorTarget(
      {
        id: 'd-a',
        serverId: 'srv-pin-context',
        serverName: null,
        sessionName: sessionA,
        projectName: null,
        projectDir: null,
        sourceEventId: null,
        sourceEventTs: 10_000,
        title: 'A',
        summary: '',
        tags: [],
        dedupKey: null,
        source: DELIVERABLE_SOURCES.MCP,
        pinned: false,
        pinnedAt: null,
        createdAt: 10_000,
        updatedAt: 10_000,
        items: [],
      },
      tlA!.events.map((ev) => ({
        key: ev.eventId,
        type: ev.type === 'assistant.text' ? 'assistant-block' as const : 'event' as const,
        eventId: ev.eventId,
        eventIds: [ev.eventId],
        eventType: ev.type,
        ts: ev.ts,
        lastTs: ev.ts,
      })),
      'srv-pin-context',
      sessionA,
    );
    expect(anchorA?.eventId).toBe('a-reply');
    viewA.unmount();

    // Case B: 22 intermediate tool/task events before final reply inside 60s.
    const sessionB = 'deck_pin_ts_22tools';
    const manyTools = Array.from({ length: 22 }, (_, i) => ({
      ...event(`b-tool-${i}`, 10_100 + i * 100, `tool ${i}`, sessionB),
      type: i % 2 === 0 ? 'tool.call' as const : 'tool.result' as const,
    }));
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        return {
          events: [{ ...event('b-user', 9_000, 'go', sessionB), type: 'user.message' as const }],
          hasMore: false,
        };
      }
      return {
        events: [...manyTools, event('b-reply', 15_000, 'final after 22 tools', sessionB)],
        hasMore: false,
      };
    });
    let tlB: ReturnType<typeof useTimeline> | null = null;
    function ProbeB() {
      tlB = useTimeline(sessionB, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-b">{tlB.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewB = render(<ProbeB />);
    await act(async () => {
      await expect(tlB!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events-b').textContent).toContain('b-reply'));
    viewB.unmount();

    // Case C: next user.message boundary arrives before any qualified reply -> returns false (no cross-turn match).
    const sessionC = 'deck_pin_ts_boundary';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        return {
          events: [{ ...event('c-user', 9_000, 'go', sessionC), type: 'user.message' as const }],
          hasMore: false,
        };
      }
      return {
        events: [
          { ...event('c-tool', 10_500, 'tool', sessionC), type: 'tool.result' as const },
          { ...event('c-next-user', 11_000, 'next turn', sessionC), type: 'user.message' as const },
          event('c-other-reply', 11_500, 'unrelated next turn reply', sessionC),
        ],
        hasMore: false,
      };
    });
    let tlC: ReturnType<typeof useTimeline> | null = null;
    function ProbeC() {
      tlC = useTimeline(sessionC, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-c">{tlC.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewC = render(<ProbeC />);
    await act(async () => {
      await expect(tlC!.loadMessageContext(null, 10_000)).resolves.toBe(false);
    });
    expect(screen.getByTestId('events-c').textContent).not.toContain('c-other-reply');
    viewC.unmount();

    // Case D: adjacent previous turn reply@9200 inside 1500ms tolerance before own user@9500 -> must NOT stop early.
    const sessionD = 'deck_pin_ts_adj_turn';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const rows = [
        event('d-prev-reply', 9_200, 'previous turn reply', sessionD),
        { ...event('d-user', 9_500, 'new turn', sessionD), type: 'user.message' as const },
        { ...event('d-tool', 10_100, 'tool', sessionD), type: 'tool.result' as const },
        event('d-final', 32_000, 'current turn final', sessionD),
      ];
      if (options.afterTs === undefined) {
        return { events: rows.filter((e) => e.ts < (options.beforeTs ?? 0)), hasMore: false };
      }
      return {
        events: rows.filter((e) => e.ts > (options.afterTs ?? 0) && e.ts < (options.beforeTs ?? 0)),
        hasMore: false,
      };
    });
    let tlD: ReturnType<typeof useTimeline> | null = null;
    function ProbeD() {
      tlD = useTimeline(sessionD, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-d">{tlD.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewD = render(<ProbeD />);
    await act(async () => {
      await expect(tlD!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events-d').textContent).toContain('d-final'));
    viewD.unmount();

    // Case E: own user.message sits at the exact same millisecond as eventTs (10_000).
    const sessionE = 'deck_pin_ts_same_ms_user';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      const rows = [
        { ...event('e-user', 10_000, 'same ms user', sessionE), type: 'user.message' as const },
        { ...event('e-tool', 10_200, 'tool', sessionE), type: 'tool.result' as const },
        event('e-final', 12_000, 'final', sessionE),
      ];
      if (options.afterTs === undefined) {
        return { events: rows.filter((e) => e.ts < (options.beforeTs ?? 0)), hasMore: false };
      }
      return {
        events: rows.filter((e) => e.ts > (options.afterTs ?? 0) && e.ts < (options.beforeTs ?? 0)),
        hasMore: false,
      };
    });
    let tlE: ReturnType<typeof useTimeline> | null = null;
    function ProbeE() {
      tlE = useTimeline(sessionE, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-e">{tlE.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewE = render(<ProbeE />);
    await act(async () => {
      await expect(tlE!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events-e').textContent).toContain('e-final'));
    viewE.unmount();

    // Case F: real full-page hasMore=true (201 intermediate tools + final@32_000).
    const sessionF = 'deck_pin_ts_201_fullpage';
    const tools201 = Array.from({ length: 201 }, (_, i) => ({
      ...event(`f-tool-${i}`, 10_100 + i * 100, `t${i}`, sessionF),
      type: 'tool.result' as const,
    }));
    const allF = [
      { ...event('f-user', 9_000, 'go', sessionF), type: 'user.message' as const },
      ...tools201,
      event('f-final', 32_000, 'final after 201 tools', sessionF),
    ];
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number; limit?: number },
    ) => {
      const limit = options.limit ?? 200;
      const filtered = options.afterTs === undefined
        ? allF.filter((e) => e.ts < (options.beforeTs ?? 0))
        : allF.filter((e) => e.ts > (options.afterTs ?? 0) && e.ts < (options.beforeTs ?? 0));
      const slice = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
      return { events: slice, hasMore: filtered.length > limit };
    });
    let tlF: ReturnType<typeof useTimeline> | null = null;
    function ProbeF() {
      tlF = useTimeline(sessionF, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-f">{tlF.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewF = render(<ProbeF />);
    await act(async () => {
      await expect(tlF!.loadMessageContext(null, 10_000)).resolves.toBe(true);
    });
    await waitFor(() => expect(screen.getByTestId('events-f').textContent).toContain('f-final'));
    viewF.unmount();

    // Case G: >600 intermediate tools before reply@601 -> returns false safely without claiming success.
    const sessionG = 'deck_pin_ts_over_600';
    const tools605 = Array.from({ length: 605 }, (_, i) => ({
      ...event(`g-tool-${i}`, 10_001 + i, `t${i}`, sessionG),
      type: 'tool.result' as const,
    }));
    const allG = [
      { ...event('g-user', 9_000, 'go', sessionG), type: 'user.message' as const },
      ...tools605,
      event('g-final', 12_000, 'final past budget', sessionG),
    ];
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number; limit?: number },
    ) => {
      const limit = options.limit ?? 200;
      const filtered = options.afterTs === undefined
        ? allG.filter((e) => e.ts < (options.beforeTs ?? 0))
        : allG.filter((e) => e.ts > (options.afterTs ?? 0) && e.ts < (options.beforeTs ?? 0));
      const slice = filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
      return { events: slice, hasMore: filtered.length > limit };
    });
    let tlG: ReturnType<typeof useTimeline> | null = null;
    function ProbeG() {
      tlG = useTimeline(sessionG, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-g">{tlG.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewG = render(<ProbeG />);
    await act(async () => {
      await expect(tlG!.loadMessageContext(null, 10_000)).resolves.toBe(false);
    });
    expect(screen.getByTestId('events-g').textContent).not.toContain('g-final');
    viewG.unmount();

    // Case H: shouldCommit returning false prevents merging context into timeline state.
    const sessionH = 'deck_pin_ts_superseded';
    fetchHistoryMock.mockImplementation(async (
      _serverId: string,
      _sessionName: string,
      options: { afterTs?: number; beforeTs?: number },
    ) => {
      if (options.afterTs === undefined) {
        return { events: [{ ...event('h-user', 9_000, 'go', sessionH), type: 'user.message' as const }], hasMore: false };
      }
      return { events: [event('h-final', 11_000, 'should not merge', sessionH)], hasMore: false };
    });
    let tlH: ReturnType<typeof useTimeline> | null = null;
    function ProbeH() {
      tlH = useTimeline(sessionH, null, 'srv-pin-context', { isActiveSession: false });
      return <div data-testid="events-h">{tlH.events.map((i) => i.eventId).join('|')}</div>;
    }
    const viewH = render(<ProbeH />);
    await act(async () => {
      await expect(tlH!.loadMessageContext(null, 10_000, { shouldCommit: () => false })).resolves.toBe(false);
    });
    expect(screen.getByTestId('events-h').textContent).not.toContain('h-final');
    viewH.unmount();
  });
});
