// @vitest-environment jsdom
import { h } from 'preact';
import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchHistoryMock = vi.hoisted(() => vi.fn());
vi.mock('../src/api.js', () => ({
  fetchTimelineHistoryHttp: fetchHistoryMock,
  fetchTimelineTextTailHttp: vi.fn(async () => null),
}));

const showToolCallsPref = vi.hoisted(() => ({ value: true }));
vi.mock('../src/hooks/usePref.js', () => ({
  parseBooleanish: (raw: unknown) => (raw === true || raw === 'true' ? true : raw === false || raw === 'false' ? false : null),
  usePref: () => ({
    value: showToolCallsPref.value,
    rawValue: showToolCallsPref.value,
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

vi.mock('../src/api/deliverables.js', () => ({
  listDeliverables: vi.fn(async () => []),
  getDeliverable: vi.fn(async () => null),
  recordDeliverable: vi.fn(async () => null),
  updateDeliverable: vi.fn(async () => null),
  deleteDeliverable: vi.fn(async () => false),
}));

import { ChatView } from '../src/components/ChatView.js';
import { __resetRunKeysForTests } from '../src/components/chat-run-keys.js';
import {
  __resetDeliverableNavigationForTests,
  peekPendingDeliverableSourceJump,
  requestDeliverableSourceJump,
} from '../src/deliverable-navigation.js';
import {
  __resetTimelineCacheForTests,
  useTimeline,
} from '../src/hooks/useTimeline.js';
import type { TimelineEvent } from '../src/ws-client.js';

function makeEvent(
  eventId: string,
  ts: number,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  sessionId = 'deck_topic_test',
): TimelineEvent {
  return {
    eventId,
    sessionId,
    ts,
    epoch: 1,
    seq: ts,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
  };
}

describe('recent topic message locate integration', () => {
  beforeEach(() => {
    cleanup();
    showToolCallsPref.value = true;
    __resetRunKeysForTests();
    __resetDeliverableNavigationForTests();
    __resetTimelineCacheForTests();
    fetchHistoryMock.mockReset();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: function scrollTo(this: HTMLElement, opts: ScrollToOptions | number, y?: number) {
        this.scrollTop = typeof opts === 'number' ? (y ?? 0) : (opts.top ?? 0);
      },
    });
  });

  afterEach(cleanup);

  it('widens render window in one shot for far-history anchors (>1,500 events before tail) after async context merge', async () => {
    const tail = Array.from({ length: 1_600 }, (_, i) => (
      makeEvent(`tail_${i}`, 100_000 + i * 10, 'user.message', { text: `tail ${i}` })
    ));
    const oldTarget = makeEvent('evt_far_start', 1_000, 'user.message', { text: 'far origin message' });
    const onLoadMessageContext = vi.fn(async (eventId: string | null, eventTs: number) => {
      expect(eventId).toBe('evt_far_start');
      expect(eventTs).toBe(1_000);
      view.rerender(h(ChatView, {
        events: [oldTarget, ...tail],
        loading: false,
        visible: true,
        sessionId: 'deck_topic_test',
        serverId: 'srv_1',
        messagePinsEnabled: true,
        hasOlderHistory: true,
        onLoadMessageContext,
      }));
      return true;
    });

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_test',
      eventId: 'evt_far_start',
      eventTs: 1_000,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: tail,
      loading: false,
      visible: true,
      sessionId: 'deck_topic_test',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));

    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_far_start"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    expect(view.container.textContent).not.toContain('deliverables.locateFailed');
  });

  it('waits past 480ms while loading=true on session switch before locating arriving messages', async () => {
    const target = makeEvent('evt_delayed_arrival', 5_000, 'user.message', { text: 'delayed arrival' });
    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_switch',
      eventId: 'evt_delayed_arrival',
      eventTs: 5_000,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: [],
      loading: true,
      visible: true,
      sessionId: 'deck_topic_switch',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: true,
    }));

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(view.container.textContent).not.toContain('deliverables.locateFailed');
    expect(peekPendingDeliverableSourceJump()).not.toBeNull();

    view.rerender(h(ChatView, {
      events: [target],
      loading: false,
      visible: true,
      sessionId: 'deck_topic_switch',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));

    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_delayed_arrival"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('locates a collapsed tool event inside item.toolEvents', async () => {
    const events: TimelineEvent[] = [
      makeEvent('t_call_1', 1_000, 'tool.call', { tool: 'Read', toolCallId: 'c1', input: { path: 'a.ts' } }),
      makeEvent('transport-tool:mid-result', 1_100, 'tool.result', { tool: 'Read', toolCallId: 'c1', output: 'ok' }),
      makeEvent('t_call_2', 1_200, 'tool.call', { tool: 'Read', toolCallId: 'c2', input: { path: 'b.ts' } }),
      makeEvent('t_res_2', 1_300, 'tool.result', { tool: 'Read', toolCallId: 'c2', output: 'ok' }),
    ];

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_test',
      eventId: 'transport-tool:mid-result',
      eventTs: 1_100,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events,
      loading: false,
      visible: true,
      sessionId: 'deck_topic_test',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: false,
    }));

    await waitFor(() => {
      expect(view.container.querySelector('.chat-pin-located')).not.toBeNull();
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    expect(view.container.textContent).not.toContain('deliverables.locateFailed');
  });

  it('falls back from missing primary eventId to nearest visible message by timestamp when allowTimestampFallback is enabled', async () => {
    const nearby = makeEvent('evt_nearby_user', 9_900, 'user.message', { text: 'nearest readable' });
    const later = makeEvent('evt_recent_tail', 90_000, 'assistant.text', { text: 'tail message' });
    const onLoadMessageContext = vi.fn(async (eventId: string | null, eventTs: number, opts?: { allowTimestampFallback?: boolean }) => {
      expect(eventId).toBe('transport-tool:pruned-id');
      expect(eventTs).toBe(10_000);
      expect(opts?.allowTimestampFallback).toBe(true);
      view.rerender(h(ChatView, {
        events: [nearby, later],
        loading: false,
        visible: true,
        sessionId: 'deck_topic_test',
        serverId: 'srv_1',
        messagePinsEnabled: true,
        hasOlderHistory: true,
        onLoadMessageContext,
      }));
      return true;
    });

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_test',
      eventId: 'transport-tool:pruned-id',
      eventTs: 10_000,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: [later],
      loading: false,
      visible: true,
      sessionId: 'deck_topic_test',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));

    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_nearby_user"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('ignores stale async fetch results when user rapidly clicks a newer topic', async () => {
    let resolveFirst!: (ok: boolean) => void;
    const firstPromise = new Promise<boolean>((resolve) => { resolveFirst = resolve; });
    const targetB = makeEvent('evt_topic_b', 20_000, 'user.message', { text: 'topic B' });
    const onLoadMessageContext = vi.fn(async (eventId: string | null) => {
      if (eventId === 'evt_topic_a') return firstPromise;
      return false;
    });

    const reqA = requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_test',
      eventId: 'evt_topic_a',
      eventTs: 1_000,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: [targetB],
      loading: false,
      visible: true,
      sessionId: 'deck_topic_test',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));

    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledWith('evt_topic_a', 1_000, expect.anything()));

    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv_1',
        sessionName: 'deck_topic_test',
        eventId: 'evt_topic_b',
        eventTs: 20_000,
        allowTimestampFallback: true,
        chatLocateOnly: true,
      });
    });

    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_topic_b"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });

    await act(async () => {
      resolveFirst(true);
      await firstPromise;
    });

    expect(reqA.requestId).toBeTruthy();
    expect(peekPendingDeliverableSourceJump()).toBeNull();
    expect(view.container.textContent).not.toContain('deliverables.locateFailed');
  });

  it('fails gracefully and clears pending state when event is missing and session has no visible messages', async () => {
    const onLoadMessageContext = vi.fn(async () => false);
    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_empty_topic',
      eventId: 'evt_missing_only',
      eventTs: 1_000,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: [],
      loading: false,
      visible: true,
      sessionId: 'deck_empty_topic',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: false,
      onLoadMessageContext,
    }));

    await waitFor(() => {
      expect(view.container.textContent).toContain('deliverables.locateFailed');
    });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('useTimeline loadMessageContext merges nearby window only when allowTimestampFallback is true', async () => {
    const sessionName = 'deck_topic_ctx_fallback';
    const serverId = 'srv-ctx';
    fetchHistoryMock.mockImplementation(async (_srv: string, _sess: string, opts: { beforeTs?: number; afterTs?: number }) => {
      if (opts.afterTs === undefined) {
        return {
          events: [
            makeEvent('before_msg', 9_500, 'user.message', { text: 'before' }, sessionName),
          ],
          hasMore: false,
        };
      }
      return {
        events: [
          makeEvent('after_msg', 10_500, 'assistant.text', { text: 'after' }, sessionName),
        ],
        hasMore: false,
      };
    });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return <div data-testid="ids">{timeline.events.map((e) => e.eventId).join('|')}</div>;
    }
    render(<Probe />);

    await act(async () => {
      await expect(timeline!.loadMessageContext('missing_exact_id', 10_000)).resolves.toBe(false);
    });
    expect(screen.getByTestId('ids').textContent).toBe('');

    await act(async () => {
      await expect(
        timeline!.loadMessageContext('missing_exact_id', 10_000, { allowTimestampFallback: true }),
      ).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId('ids').textContent).toContain('before_msg|after_msg');
    });
  });

  it('useTimeline loadMessageContext with null eventId and allowTimestampFallback keeps user message without assistant reply', async () => {
    const sessionName = 'deck_topic_ts_no_reply';
    const serverId = 'srv-ctx-ts';
    fetchHistoryMock.mockImplementation(async (_srv: string, _sess: string, opts: { beforeTs?: number; afterTs?: number }) => {
      if (opts.afterTs === undefined) {
        return {
          events: [
            makeEvent('user_only_topic', 9_800, 'user.message', { text: 'opening question' }, sessionName),
          ],
          hasMore: false,
        };
      }
      return {
        events: [
          makeEvent('next_turn_user', 10_500, 'user.message', { text: 'unrelated next turn' }, sessionName),
        ],
        hasMore: false,
      };
    });

    let timeline: ReturnType<typeof useTimeline> | null = null;
    function Probe() {
      timeline = useTimeline(sessionName, null, serverId, { isActiveSession: false });
      return <div data-testid="ts-ids">{timeline.events.map((e) => e.eventId).join('|')}</div>;
    }
    render(<Probe />);

    // Default strict mode still returns false when no qualified assistant reply exists in turn.
    await act(async () => {
      await expect(timeline!.loadMessageContext(null, 10_000)).resolves.toBe(false);
    });
    expect(screen.getByTestId('ts-ids').textContent).toBe('');

    // Explicit allowTimestampFallback retains the nearby user message without requiring a reply.
    await act(async () => {
      await expect(
        timeline!.loadMessageContext(null, 10_000, { allowTimestampFallback: true }),
      ).resolves.toBe(true);
    });
    await waitFor(() => {
      expect(screen.getByTestId('ts-ids').textContent).toContain('user_only_topic');
    });
  });

  it('invalidates kept-alive window A in-flight jump when window B receives a newer cross-session jump', async () => {
    let resolveWindowA!: (ok: boolean) => void;
    let shouldCommitA: (() => boolean) | undefined;
    const windowAPromise = new Promise<boolean>((resolve) => { resolveWindowA = resolve; });
    const loadA = vi.fn(async (_id: string | null, _ts: number, opts?: { shouldCommit?: () => boolean }) => {
      shouldCommitA = opts?.shouldCommit;
      return windowAPromise;
    });
    const loadB = vi.fn(async () => false);
    const eventA = makeEvent('evt_a_late', 1_000, 'user.message', { text: 'window A' }, 'deck_win_a');
    const eventB = makeEvent('evt_b_fast', 2_000, 'user.message', { text: 'window B' }, 'deck_win_b');

    const view = render(
      h('div', null, [
        h('div', { key: 'a', 'data-testid': 'pane-a' }, h(ChatView, {
          events: [makeEvent('evt_a_tail', 9_000, 'assistant.text', { text: 'tail A' }, 'deck_win_a')],
          loading: false,
          visible: true,
          sessionId: 'deck_win_a',
          serverId: 'srv_1',
          messagePinsEnabled: true,
          hasOlderHistory: true,
          onLoadMessageContext: loadA,
        })),
        h('div', { key: 'b', 'data-testid': 'pane-b' }, h(ChatView, {
          events: [eventB],
          loading: false,
          visible: false,
          sessionId: 'deck_win_b',
          serverId: 'srv_2',
          messagePinsEnabled: true,
          hasOlderHistory: false,
          onLoadMessageContext: loadB,
        })),
      ]),
    );

    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv_1',
        sessionName: 'deck_win_a',
        eventId: 'evt_a_late',
        eventTs: 1_000,
        allowTimestampFallback: true,
        chatLocateOnly: true,
      });
    });
    await waitFor(() => expect(loadA).toHaveBeenCalledTimes(1));

    // User switches to kept-alive window B and jumps to evt_b_fast while window A is still loading.
    view.rerender(
      h('div', null, [
        h('div', { key: 'a', 'data-testid': 'pane-a' }, h(ChatView, {
          events: [makeEvent('evt_a_tail', 9_000, 'assistant.text', { text: 'tail A' }, 'deck_win_a')],
          loading: false,
          visible: false,
          sessionId: 'deck_win_a',
          serverId: 'srv_1',
          messagePinsEnabled: true,
          hasOlderHistory: true,
          onLoadMessageContext: loadA,
        })),
        h('div', { key: 'b', 'data-testid': 'pane-b' }, h(ChatView, {
          events: [eventB],
          loading: false,
          visible: true,
          sessionId: 'deck_win_b',
          serverId: 'srv_2',
          messagePinsEnabled: true,
          hasOlderHistory: false,
          onLoadMessageContext: loadB,
        })),
      ]),
    );

    act(() => {
      requestDeliverableSourceJump({
        serverId: 'srv_2',
        sessionName: 'deck_win_b',
        eventId: 'evt_b_fast',
        eventTs: 2_000,
        allowTimestampFallback: true,
        chatLocateOnly: true,
      });
    });

    await waitFor(() => {
      expect(view.getByTestId('pane-b').querySelector('[data-event-id="evt_b_fast"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });

    // Late window A fetch settles AFTER B succeeded: must not commit, scroll, highlight, or show error.
    expect(shouldCommitA?.()).toBe(false);
    await act(async () => {
      view.rerender(
        h('div', null, [
          h('div', { key: 'a', 'data-testid': 'pane-a' }, h(ChatView, {
            events: [eventA, makeEvent('evt_a_tail', 9_000, 'assistant.text', { text: 'tail A' }, 'deck_win_a')],
            loading: false,
            visible: false,
            sessionId: 'deck_win_a',
            serverId: 'srv_1',
            messagePinsEnabled: true,
            hasOlderHistory: true,
            onLoadMessageContext: loadA,
          })),
          h('div', { key: 'b', 'data-testid': 'pane-b' }, h(ChatView, {
            events: [eventB],
            loading: false,
            visible: true,
            sessionId: 'deck_win_b',
            serverId: 'srv_2',
            messagePinsEnabled: true,
            hasOlderHistory: false,
            onLoadMessageContext: loadB,
          })),
        ]),
      );
      resolveWindowA(true);
      await windowAPromise;
    });

    expect(view.getByTestId('pane-a').querySelector('.chat-pin-located')).toBeNull();
    expect(view.getByTestId('pane-a').textContent).not.toContain('deliverables.locateFailed');
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });

  it('widens to merged far-history nearby message on missing eventId even when readable tail messages are already visible', async () => {
    const tail = Array.from({ length: 1_600 }, (_, i) => (
      makeEvent(`tail_msg_${i}`, 200_000 + i * 1_000, 'user.message', { text: `tail ${i}` })
    ));
    const mergedNearby = makeEvent('evt_far_nearby', 1_000, 'user.message', { text: 'real old topic' });
    const onLoadMessageContext = vi.fn(async (eventId: string | null, eventTs: number) => {
      expect(eventId).toBe('transport-tool:gone');
      expect(eventTs).toBe(1_050);
      view.rerender(h(ChatView, {
        events: [mergedNearby, ...tail],
        loading: false,
        visible: true,
        sessionId: 'deck_topic_test',
        serverId: 'srv_1',
        messagePinsEnabled: true,
        hasOlderHistory: true,
        onLoadMessageContext,
      }));
      return true;
    });

    requestDeliverableSourceJump({
      serverId: 'srv_1',
      sessionName: 'deck_topic_test',
      eventId: 'transport-tool:gone',
      eventTs: 1_050,
      allowTimestampFallback: true,
      chatLocateOnly: true,
    });

    const view = render(h(ChatView, {
      events: tail,
      loading: false,
      visible: true,
      sessionId: 'deck_topic_test',
      serverId: 'srv_1',
      messagePinsEnabled: true,
      hasOlderHistory: true,
      onLoadMessageContext,
    }));

    await waitFor(() => expect(onLoadMessageContext).toHaveBeenCalledTimes(1));
    await waitFor(() => {
      expect(view.container.querySelector('[data-event-id="evt_far_nearby"]')?.classList.contains('chat-pin-located')).toBe(true);
    }, { timeout: 3_000 });
    expect(peekPendingDeliverableSourceJump()).toBeNull();
  });
});
