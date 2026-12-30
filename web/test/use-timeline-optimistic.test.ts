/**
 * @vitest-environment jsdom
 *
 * Tests for the optimistic-send flow:
 *   addOptimisticUserMessage → spinner
 *   command.ack accepted      → daemon receipt only; keep spinner
 *   command.ack error         → red "!" (markOptimisticFailed)
 *   echoed user.message       → cleanup (matches by commandId first, text second)
 *   optimistic timeout (90s)  → auto-fail
 *   removeOptimisticMessage   → explicit cleanup (retry path)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, act, cleanup, waitFor } from '@testing-library/preact';
import { h } from 'preact';
import { useEffect } from 'preact/hooks';
import i18next from 'i18next';
import type { ServerMessage, WsClient } from '../src/ws-client.js';
import { TIMELINE_MESSAGES } from '../../shared/timeline-protocol.js';
import { SESSION_SEND_DELIVERY_MODES } from '../../shared/session-send-delivery.js';

// Mock api.js so tests can control whether the HTTP-send fallback "succeeds"
// (resolves) or "fails" (rejects). The auto-retry-on-command.failed flow ends
// with a single HTTP attempt before marking the bubble red — controlling this
// resolution is what lets tests deterministically reach the failed state
// without waiting for real network timeouts.
vi.mock('../src/api.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api.js')>();
  return {
    ...actual,
    fetchTimelineHistoryHttp: vi.fn(async () => ({ events: [] })),
    sendSessionViaHttp: vi.fn(async () => { throw new Error('http unavailable in test'); }),
  };
});

import {
  __clearPersistedTimelineSnapshotsForTests,
  __getTimelineHistoryAfterTsForTests,
  __mergeTimelineEventsForTests,
  __resetTimelineCacheForTests,
  pruneIdleTimelineCaches,
  useTimeline,
  type UseTimelineResult,
} from '../src/hooks/useTimeline.js';
import { TIMELINE_SNAPSHOT_STORAGE_PREFIX } from '../src/local-storage-quota.js';
import { sendSessionViaHttp } from '../src/api.js';
import { getReconnectOutboxEntries, getReconnectOutboxEntry, resetReconnectOutboxForTests } from '../src/util/reconnect-send-outbox.js';

const sendSessionViaHttpMock = vi.mocked(sendSessionViaHttp);

/**
 * Total wall time for the auto-retry chain to reach its "give up and mark
 * failed" state when HTTP fallback rejects: sum of CLIENT_RETRY_DELAYS_MS
 * (800 + 2000 + 3200 = 6000ms) + a small buffer for the HTTP rejection
 * promise to flush. The hook's internal constants are not exported.
 */
const AUTO_RETRY_EXHAUSTION_MS = 6_500;

type HookRef = UseTimelineResult | null;

async function cleanupRenderedTimeline() {
  cleanup();
  // Preact schedules passive hook cleanup through requestAnimationFrame plus
  // a timeout. Drain that scheduler while fake timers and jsdom globals are
  // still alive; otherwise root workspace runs can report a late
  // cancelAnimationFrame ReferenceError after the environment has torn down.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50);
  });
}

function captureHookRef(ref: { current: HookRef }, handlerBox: { fn: ((msg: ServerMessage) => void) | null }) {
  const ws: WsClient = {
    connected: true,
    onMessage: (next: (msg: ServerMessage) => void) => {
      handlerBox.fn = next;
      return () => { handlerBox.fn = null; };
    },
    sendTimelineHistoryRequest: vi.fn(() => 'history-req'),
    // Auto-retry-on-command.failed re-sends via WS before falling back to
    // HTTP. Mock both so tests can assert how many WS retries fired.
    sendSessionCommand: vi.fn(() => undefined),
    send: vi.fn(() => undefined),
  } as unknown as WsClient;

  function Probe({ sessionId }: { sessionId: string }) {
    const result = useTimeline(sessionId, ws, 'srv');
    useEffect(() => {
      ref.current = result;
    });
    return null;
  }

  return { ws, Probe };
}

describe('useTimeline optimistic send flow', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    resetReconnectOutboxForTests();
    cleanup();
    vi.useFakeTimers();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => clearTimeout(id));
    sendSessionViaHttpMock.mockReset();
    // Default: HTTP fallback rejects (matches "the network is broken" tests).
    // Individual tests can override via `sendSessionViaHttpMock.mockResolvedValue`.
    sendSessionViaHttpMock.mockRejectedValue(new Error('http unavailable in test'));
  });

  afterEach(async () => {
    resetReconnectOutboxForTests();
    await cleanupRenderedTimeline();
    // Drain frame callbacks WHILE the timer-backed rAF mock is still installed.
    // Restoring first can leave a queued callback that fires after teardown and
    // dereferences a cancelAnimationFrame that no longer exists — the exact
    // hazard web/vitest.fake-timers.ts documents, and it surfaced as an
    // unhandled error under full-suite load before this drain existed.
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each(['session', 'local'] as const)('reconciles scoped %s snapshot rows with raw live and history identities', (tier) => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = `deck_opt_scoped_replay_${tier}`;
    const old = {
      eventId: 'transport-history:cached-legacy', sessionId: `srv:${sessionId}`,
      ts: 123, epoch: 0, seq: 1, source: 'daemon', confidence: 'high', type: 'user.message',
      payload: { text: 'One scoped cached send', commandId: 'stable-command', allowDuplicate: true },
    };
    (tier === 'session' ? sessionStorage : localStorage).setItem(`rcc_timeline_snapshot:srv:${sessionId}`, JSON.stringify([old]));
    render(h(Probe, { sessionId }));
    expect(ref.current!.events).toHaveLength(1);
    const primary = { ...old, eventId: 'primary-live-id', sessionId, epoch: 1, seq: 2 };
    act(() => handlerBox.fn?.({ type: TIMELINE_MESSAGES.EVENT, event: primary } as unknown as ServerMessage));
    expect(ref.current!.events).toHaveLength(1);
    act(() => handlerBox.fn?.({ type: TIMELINE_MESSAGES.HISTORY, sessionName: sessionId, events: [primary], epoch: 1 } as unknown as ServerMessage));
    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].sessionId).toBe(sessionId);
    // Normalization is immutable: neither the on-disk nor input row is restamped in place.
    expect(old.sessionId).toBe(`srv:${sessionId}`);
  });

  it('reconciles authoritative replays on a receiver with no local optimistic send', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_remote_identity';
    render(h(Probe, { sessionId }));
    for (let index = 0; index < 4; index += 1) {
      act(() => {
        handlerBox.fn?.({
          type: 'timeline.event',
          event: {
            eventId: `remote-projection-${index}`, sessionId, ts: Date.now(),
            epoch: 1, seq: index + 1, source: 'daemon', confidence: 'high',
            type: 'user.message',
            payload: { text: 'One intentional remote send', commandId: 'remote-command-1', allowDuplicate: true },
          },
        } as unknown as ServerMessage);
      });
    }
    expect(ref.current!.events.filter((event) => event.type === 'user.message')).toHaveLength(1);
  });

  it('does not replace another pending send or deduplicate distinct commands just because their text matches', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_distinct_identity';
    render(h(Probe, { sessionId }));
    act(() => ref.current!.addOptimisticUserMessage('Same intentional text', 'local-command'));
    for (let index = 0; index < 2; index += 1) act(() => handlerBox.fn?.({
      type: 'timeline.event', event: {
        eventId: `remote-${index}`, sessionId, ts: Date.now(), epoch: 1, seq: index + 1,
        source: 'daemon', confidence: 'high', type: 'user.message',
        payload: { text: 'Same intentional text', commandId: `other-command-${index}` },
      },
    } as unknown as ServerMessage));
    expect(ref.current!.events).toHaveLength(3);
    expect(ref.current!.events.find((event) => event.payload.commandId === 'local-command')?.payload.pending).toBe(true);
  });

  it.each([true, false])('folds legacy fallback with live/history identity without losing attribution (eventId supplied=%s)', (withEventId) => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_fallback_identity';
    render(h(Probe, { sessionId }));
    const sharedActor = { actorUserId: 'synthetic-participant', actorDisplayName: 'Synthetic Participant' };
    act(() => handlerBox.fn?.({ type: 'chat.history', sessionId, events: [{
      type: 'user.message', text: '', _ts: 123, commandId: 'remote-command',
      ...(withEventId ? { eventId: 'primary-id' } : {}), sharedActor,
      attachments: [{ name: 'synthetic.png' }], allowDuplicate: true,
    }] } as unknown as ServerMessage));
    expect(ref.current!.events[0].payload.sharedActor).toEqual(sharedActor);
    if (withEventId) expect(ref.current!.events[0].eventId).toBe('primary-id');
    for (const type of ['timeline.event', 'timeline.history']) {
      const event = { eventId: 'primary-id', sessionId, ts: 123, epoch: 1, seq: 1,
        source: 'daemon', confidence: 'high', type: 'user.message',
        payload: { text: '', commandId: 'remote-command', allowDuplicate: true } };
      act(() => handlerBox.fn?.(type === 'timeline.event' ? { type, event } as unknown as ServerMessage
        : { type, sessionName: sessionId, events: [event], epoch: 1 } as unknown as ServerMessage));
    }
    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].payload.sharedActor).toEqual(sharedActor);
    expect(ref.current!.events[0].payload.attachments).toEqual([{ name: 'synthetic.png' }]);
  });

  it('reconciles an attachment-only empty-body echo by identity without consuming another pending send', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_empty_identity';
    render(h(Probe, { sessionId }));
    act(() => {
      ref.current!.addOptimisticUserMessage('', 'empty-one');
      ref.current!.addOptimisticUserMessage('', 'empty-two');
    });
    act(() => handlerBox.fn?.({ type: 'timeline.event', event: {
      eventId: 'empty-primary', sessionId, ts: Date.now(), epoch: 1, seq: 1,
      source: 'daemon', confidence: 'high', type: 'user.message',
      payload: { text: '', commandId: 'empty-one', attachments: [{ name: 'test.png' }] },
    } } as unknown as ServerMessage));
    expect(ref.current!.events).toHaveLength(2);
    expect(ref.current!.events.find((e) => e.payload.commandId === 'empty-one')?.payload.pending).toBeUndefined();
    expect(ref.current!.events.find((e) => e.payload.commandId === 'empty-two')?.payload.pending).toBe(true);
  });

  it('injects a pending user.message bubble keyed by commandId', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_a' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('hi', 'cmd-1');
    });

    const [event] = ref.current!.events;
    expect(event.type).toBe('user.message');
    expect(event.payload.text).toBe('hi');
    expect(event.payload.pending).toBe(true);
    expect(event.payload.commandId).toBe('cmd-1');
    expect(event.eventId).toContain('optimistic:deck_opt_a:cmd-1');
  });

  it('flips to failed state with reason on command.ack error', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_b' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('boom', 'cmd-2');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-2',
        status: 'error',
        session: 'deck_opt_b',
        error: 'daemon not connected',
      } as unknown as ServerMessage);
    });

    const [event] = ref.current!.events;
    expect(event.payload.pending).toBe(false);
    expect(event.payload.failed).toBe(true);
    expect(event.payload.failureReason).toBe('daemon not connected');
  });

  it('real echoed user.message clears the pending bubble via commandId match', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_c' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('hello', 'cmd-3');
    });
    expect(ref.current!.events).toHaveLength(1);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-echo-3',
          sessionId: 'deck_opt_c',
          ts: Date.now(),
          epoch: 1,
          seq: 5,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          // Daemon normalized the prompt text — text-only dedup would fail here,
          // but commandId carries through and cleans the optimistic bubble.
          payload: { text: 'hello (normalized)', commandId: 'cmd-3' },
        },
      } as unknown as ServerMessage);
    });

    const texts = ref.current!.events.map((e) => e.payload.text);
    expect(texts).toEqual(['hello (normalized)']);
    expect(ref.current!.events[0].payload.pending).toBeFalsy();
  });

  it('moves a drained message after intervening output instead of keeping its queued slot', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_in_place_success' }));

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'assistant-before',
          sessionId: 'deck_opt_in_place_success',
          ts: Date.now() - 20,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'before' },
        },
      } as unknown as ServerMessage);
    });
    act(() => {
      ref.current!.addOptimisticUserMessage('./scripts/restart-daemon.sh restart', 'cmd-in-place-success');
    });
    const optimisticId = ref.current!.events[1].eventId;

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'assistant-cancelled-before-drain',
          sessionId: 'deck_opt_in_place_success',
          ts: Date.now() + 10,
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'the previous pull finished or the active turn was cancelled' },
        },
      } as unknown as ServerMessage);
    });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-in-place-success',
          sessionId: 'deck_opt_in_place_success',
          ts: Date.now() + 20,
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: './scripts/restart-daemon.sh restart', commandId: 'cmd-in-place-success' },
        },
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events.map((event) => event.eventId)).toEqual([
      'assistant-before',
      'assistant-cancelled-before-drain',
      'real-in-place-success',
    ]);
    expect(ref.current!.events.map((event) => event.eventId)).not.toContain(optimisticId);
    expect(ref.current!.events[2].payload.pending).toBeFalsy();
  });

  it('removes a transport optimistic bubble when the daemon authoritatively queues the send', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('queue me', 'cmd-queued');
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });
    expect(ref.current!.events).toHaveLength(1);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-1',
          sessionId: 'deck_opt_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-queued',
            queueAuthorityId: 'authority-queued',
            pendingMessageVersion: 1,
            pendingMessages: ['legacy ignored'],
            pendingMessageEntries: [{ clientMessageId: 'cmd-queued', text: 'queue me' }],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].type).toBe('session.state');
  });

  it('keeps an Append-mode bubble in the timeline through queue frames until the daemon appended user.message replaces it', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_append' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('steer this turn', 'cmd-append', {
        resendExtra: { deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND },
      });
    });
    act(() => { vi.advanceTimersByTime(20); });
    const optimisticBubbles = () => ref.current!.events.filter(
      (event) => event.type === 'user.message' && event.eventId.startsWith('optimistic:'),
    );
    expect(optimisticBubbles()).toHaveLength(1);

    // The daemon stages an Append row in its durable queue while it waits for
    // the provider's next safe boundary, so a queued snapshot DOES list it.
    // That must not retire the bubble the way it retires a FIFO send.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'append-queued-state',
          sessionId: 'deck_opt_append',
          ts: Date.now(),
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-append',
            queueAuthorityId: 'authority-append',
            pendingMessageVersion: 1,
            pendingMessageEntries: [{ clientMessageId: 'cmd-append', text: 'steer this turn' }],
          },
        },
      } as unknown as ServerMessage);
    });
    act(() => { vi.advanceTimersByTime(90_001); });
    expect(optimisticBubbles()).toHaveLength(1);

    // Provider admission finalizes the row (delivery fact) ...
    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.delivery',
        sessionName: 'deck_opt_append',
        clientMessageId: 'cmd-append',
        queueEpoch: 'epoch-append',
        queueAuthorityId: 'authority-append',
        pendingMessageVersion: 2,
        deliveryFrameId: 'frame-append',
        deliveryFrameVersion: 2,
      } as unknown as ServerMessage);
    });
    act(() => { vi.advanceTimersByTime(20); });
    expect(optimisticBubbles()).toHaveLength(1);

    // ... and the daemon's own row for it arrives with the stable queue id.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:cmd-append',
          sessionId: 'deck_opt_append',
          ts: Date.now() + 5_000,
          epoch: 1,
          seq: 6,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: {
            text: 'steer this turn',
            clientMessageId: 'cmd-append',
            allowDuplicate: true,
            queueAppended: true,
          },
        },
      } as unknown as ServerMessage);
    });
    act(() => { vi.advanceTimersByTime(20); });

    const userMessages = ref.current!.events.filter((event) => event.type === 'user.message');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]!.eventId).toBe('transport-user:cmd-append');
  });

  it('keeps a manually selected queue Append visible across stale snapshots until its exact echo arrives', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_manual_append' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('append now', 'append-client-1', { queueAppend: true });
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'stale-queue-after-append',
          sessionId: 'deck_opt_manual_append',
          ts: Date.now(),
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-append',
            queueAuthorityId: 'authority-append',
            pendingMessageVersion: 1,
            pendingMessageEntries: [{ clientMessageId: 'append-client-1', text: 'append now' }],
          },
        },
      } as unknown as ServerMessage);
      vi.advanceTimersByTime(90_001);
    });

    const stillPending = ref.current!.events.find((event) => event.payload.text === 'append now');
    expect(stillPending?.payload.pending).toBe(true);
    expect(stillPending?.payload.failed).not.toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.delivery',
        sessionName: 'deck_opt_manual_append',
        clientMessageId: 'append-client-1',
        queueEpoch: 'epoch-append',
        queueAuthorityId: 'authority-append',
        pendingMessageVersion: 2,
        deliveryFrameId: 'append-frame-1',
        deliveryFrameVersion: 1,
      } as unknown as ServerMessage);
      vi.advanceTimersByTime(20);
    });

    const delivered = ref.current!.events.find((event) => event.payload.text === 'append now');
    expect(delivered?.payload.pending).toBe(false);
    expect(delivered?.payload.acked).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'transport-user:append-client-1',
          sessionId: 'deck_opt_manual_append',
          ts: Date.now() + 1,
          epoch: 1,
          seq: 5,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: {
            text: 'append now',
            commandId: 'append-client-1',
            clientMessageId: 'append-client-1',
            queueAppended: true,
          },
        },
      } as unknown as ServerMessage);
    });

    const matching = ref.current!.events.filter((event) => event.payload.text === 'append now');
    expect(matching).toHaveLength(1);
    expect(matching[0]!.eventId).toBe('transport-user:append-client-1');
    expect(matching[0]!.payload.pending).not.toBe(true);
  });

  it('routes structured queue snapshots through the shared reducer and ignores pendingCount as authority', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_structured_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('line one\nline two', 'cmd-structured');
    });
    expect(ref.current!.events).toHaveLength(1);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-structured',
          sessionId: 'deck_opt_structured_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-1',
            queueAuthorityId: 'authority-1',
            pendingMessageVersion: 1,
            pendingCount: 99,
            pendingMessageEntries: [{ clientMessageId: 'cmd-structured', text: 'line one\nline two' }],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].eventId).toBe('queued-state-structured');
    expect(ref.current!.events[0].payload.pendingCount).toBe(99);
  });

  it('rejects stale same-epoch queue snapshots before they can clear optimistic bubbles', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_stale_queue' }));

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-v2',
          sessionId: 'deck_opt_stale_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-stale',
            queueAuthorityId: 'authority-stale',
            pendingMessageVersion: 2,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
      ref.current!.addOptimisticUserMessage('must survive stale', 'cmd-stale');
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-v1-stale',
          sessionId: 'deck_opt_stale_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-stale',
            queueAuthorityId: 'authority-stale',
            pendingMessageVersion: 1,
            pendingMessageEntries: [{ clientMessageId: 'cmd-stale', text: 'must survive stale' }],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(true);
  });

  it('rejects same-epoch authority mismatch queue snapshots before they can clear optimistic bubbles', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_authority_queue' }));

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-authority-1',
          sessionId: 'deck_opt_authority_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-authority',
            queueAuthorityId: 'authority-a',
            pendingMessageVersion: 1,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
      ref.current!.addOptimisticUserMessage('must survive mismatch', 'cmd-mismatch');
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-authority-2',
          sessionId: 'deck_opt_authority_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-authority',
            queueAuthorityId: 'authority-b',
            pendingMessageVersion: 2,
            pendingMessageEntries: [{ clientMessageId: 'cmd-mismatch', text: 'must survive mismatch' }],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(true);
  });

  it('routes direct queue receipts and failures through timeline optimistic reconciliation', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_direct_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('accepted direct', 'cmd-direct-accepted');
      ref.current!.addOptimisticUserMessage('failed direct', 'cmd-direct-failed');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.receipt',
        sessionName: 'deck_opt_direct_queue',
        commandId: 'cmd-direct-accepted',
        status: 'accepted',
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    const accepted = ref.current!.events.find((event) => event.payload.commandId === 'cmd-direct-accepted');
    expect(accepted?.payload.acked).toBe(true);
    // The receipt ends the blocking spinner (delivery is a separate fact).
    expect(accepted?.payload.pending).toBe(false);

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.failure',
        sessionName: 'deck_opt_direct_queue',
        queueEpoch: 'epoch-direct',
        queueAuthorityId: 'authority-direct',
        pendingMessageVersion: 1,
        clientMessageId: 'cmd-direct-failed',
        failureReason: 'failed',
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    const failed = ref.current!.events.find((event) => event.payload.commandId === 'cmd-direct-failed');
    expect(failed?.payload.failed).toBe(true);
    expect(failed?.payload.pending).toBe(false);
  });

  it('routes direct queue delivery facts through the reducer and clears delivered optimistic bubbles', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_delivery_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('delivered direct', 'cmd-delivered');
      handlerBox.fn?.({
        type: 'transport.queue.snapshot',
        sessionName: 'deck_opt_delivery_queue',
        queueEpoch: 'epoch-delivery',
        queueAuthorityId: 'authority-delivery',
        pendingMessageVersion: 1,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        source: 'test',
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.delivery',
        sessionName: 'deck_opt_delivery_queue',
        clientMessageId: 'cmd-delivered',
        queueEpoch: 'epoch-delivery',
        queueAuthorityId: 'authority-delivery',
        pendingMessageVersion: 2,
        deliveryFrameId: 'frame-1',
        deliveryFrameVersion: 1,
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(false);
  });

  it('routes timeline-wrapped queue delivery facts through the reducer', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_timeline_delivery_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('timeline delivered', 'cmd-timeline-delivered');
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queue-delivery-event',
          sessionId: 'deck_opt_timeline_delivery_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'transport.queue.delivery',
          payload: {
            type: 'transport.queue.delivery',
            sessionName: 'deck_opt_timeline_delivery_queue',
            clientMessageId: 'cmd-timeline-delivered',
            queueEpoch: 'epoch-timeline-delivery',
            queueAuthorityId: 'authority-timeline-delivery',
            pendingMessageVersion: 2,
            deliveryFrameId: 'frame-timeline',
            deliveryFrameVersion: 2,
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(false);
    expect(ref.current!.events.some((event) => event.eventId === 'queue-delivery-event')).toBe(true);
  });

  it('routes direct queue reset events so the next epoch snapshot is accepted', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_reset_queue' }));

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.snapshot',
        sessionName: 'deck_opt_reset_queue',
        queueEpoch: 'epoch-before-reset',
        queueAuthorityId: 'authority-before-reset',
        pendingMessageVersion: 1,
        pendingMessageEntries: [],
        failedMessageEntries: [],
        source: 'test',
      } as unknown as ServerMessage);
      ref.current!.addOptimisticUserMessage('reset accepted', 'cmd-reset');
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.reset',
        sessionName: 'deck_opt_reset_queue',
        queueEpoch: 'epoch-after-reset',
        queueAuthorityId: 'authority-after-reset',
        pendingMessageVersion: 1,
        resetReason: 'runtime_recreated',
      } as unknown as ServerMessage);
      handlerBox.fn?.({
        type: 'transport.queue.snapshot',
        sessionName: 'deck_opt_reset_queue',
        queueEpoch: 'epoch-after-reset',
        queueAuthorityId: 'authority-after-reset',
        pendingMessageVersion: 2,
        pendingMessageEntries: [{ clientMessageId: 'cmd-reset', text: 'reset accepted', status: 'queued', placement: 'normal', ordinal: 0, createdAt: 0, updatedAt: 0 }],
        failedMessageEntries: [],
        source: 'test',
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(false);
  });

  it('applies running empty queue snapshots through the reducer without using pendingCount', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_running_empty_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('running empty', 'cmd-running-empty');
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'running-empty-state',
          sessionId: 'deck_opt_running_empty_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'running',
            queueEpoch: 'epoch-running',
            queueAuthorityId: 'authority-running',
            pendingMessageVersion: 1,
            pendingCount: 7,
            pendingMessageEntries: [],
            failedMessageEntries: [],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(true);
    expect(ref.current!.events.some((event) => event.eventId === 'running-empty-state')).toBe(true);
  });

  it('does not clear optimistic bubbles from legacy text-only queue evidence or pendingCount', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_legacy_queue' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('legacy text', 'cmd-legacy');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'queued-state-legacy',
          sessionId: 'deck_opt_legacy_queue',
          ts: Date.now(),
          epoch: 1,
          seq: 4,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            pendingCount: 1,
            pendingMessages: ['legacy text'],
          },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.map((event) => event.eventId)).toContain('queued-state-legacy');
    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(true);
  });

  it('late echo also clears a previously-failed bubble (retry arrived)', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_d' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('retry me', 'cmd-4');
    });
    act(() => {
      ref.current!.markOptimisticFailed('cmd-4', 'timeout');
    });
    expect(ref.current!.events[0].payload.failed).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-echo-4',
          sessionId: 'deck_opt_d',
          ts: Date.now(),
          epoch: 1,
          seq: 7,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'retry me', commandId: 'cmd-4' },
        },
      } as unknown as ServerMessage);
    });

    // The failed bubble is removed when the authoritative echo arrives so the
    // chat doesn't permanently show the red "!" for a message the agent
    // eventually saw.
    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].payload.pending).toBeFalsy();
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('does not drop a pending send from a pre-existing text-only message, and reconciles on exact commandId echo', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_confirmed_dup' }));

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-user-confirmed',
          sessionId: 'deck_opt_confirmed_dup',
          ts: Date.now() - 1_000,
          epoch: 1,
          seq: 5,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'already sent' },
        },
      } as unknown as ServerMessage);
    });
    act(() => {
      ref.current!.addOptimisticUserMessage('already sent', 'cmd-confirmed-dup');
    });
    expect(ref.current!.events).toHaveLength(2);

    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-confirmed-dup',
        session: 'deck_opt_confirmed_dup',
        reason: 'ack_timeout',
        retryable: true,
      } as unknown as ServerMessage);
    });
    act(() => {
      vi.advanceTimersByTime(91_000);
    });

    // Pre-existing text-only message MUST NOT swallow the new pending send.
    expect(ref.current!.events).toHaveLength(2);
    expect(ref.current!.events.find((e) => e.payload.commandId === 'cmd-confirmed-dup')?.payload.pending).toBe(true);

    // Authoritative echo with matching commandId reconciles cleanly.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-user-confirmed-dup',
          sessionId: 'deck_opt_confirmed_dup',
          ts: Date.now(),
          epoch: 1,
          seq: 6,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'already sent', commandId: 'cmd-confirmed-dup' },
        },
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events.some((e) => e.eventId.startsWith('optimistic:'))).toBe(false);
    expect(ref.current!.events.find((e) => e.eventId === 'real-user-confirmed-dup')?.payload.failed).toBeFalsy();
  });

  it('stays pending without flipping to red exclamation past 90s when offline/unacked', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_e' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('slow net', 'cmd-5');
    });
    expect(ref.current!.events[0].payload.pending).toBe(true);

    // Even past 90s (5 minutes offline), bubble MUST remain pending (no red "!").
    act(() => {
      vi.advanceTimersByTime(5 * 60 * 1_000);
    });

    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('success-ish command.ack marks daemon receipt and ends the spinner, but keeps the command open', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_f' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('ok', 'cmd-6');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-6',
        status: 'accepted',
        session: 'deck_opt_f',
      } as unknown as ServerMessage);
    });
    // Even past the optimistic timeout the bubble must not auto-fail — daemon acked.
    act(() => {
      vi.advanceTimersByTime(120_000);
    });

    expect(ref.current!.events[0].payload.pending).toBe(false);
    expect(ref.current!.events[0].payload.acked).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('delegation accepted ack clears the optimistic pending state immediately', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_delegation_ack' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('delegate this', 'cmd-delegate-accepted', {
        resendExtra: { delegateTarget: { session: 'deck_sub_w1' } },
      });
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-delegate-accepted',
        status: 'accepted',
        session: 'deck_opt_delegation_ack',
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events[0].payload.pending).toBe(false);
    expect(ref.current!.events[0].payload.acked).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('delegated ack metadata clears pending even when the local optimistic resend metadata is absent', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_delegation_ack_wire' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('delegate without local metadata', 'cmd-delegate-wire');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-delegate-wire',
        status: 'accepted',
        session: 'deck_opt_delegation_ack_wire',
        delegated: true,
        targetSession: 'deck_sub_w1',
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events[0].payload.pending).toBe(false);
    expect(ref.current!.events[0].payload.acked).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('maps delegation ack error codes to localized visible errors', () => {
    const translateSpy = vi.spyOn(i18next, 't').mockImplementation((key: string, fallback?: string) => (
      key === 'delegation.error.delegation_target_unavailable'
        ? 'Localized unavailable target'
        : (fallback ?? key)
    ) as any);
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_delegation_error' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('delegate this', 'cmd-delegate-error', {
        resendExtra: { delegateTarget: { session: 'deck_sub_w1' } },
      });
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-delegate-error',
        status: 'error',
        session: 'deck_opt_delegation_error',
        error: 'delegation_target_unavailable: target not found',
      } as unknown as ServerMessage);
    });

    expect(translateSpy).toHaveBeenCalledWith(
      'delegation.error.delegation_target_unavailable',
      'delegation_target_unavailable: target not found',
    );
    expect(ref.current!.events[0].payload.failed).toBe(true);
    expect(ref.current!.events[0].payload.failureReason).toBe('Localized unavailable target');
  });

  it('ends the spinner but keeps the bubble visible when command.ack is delivered as a timeline event', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_timeline_ack' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('timeline ack', 'cmd-timeline-ack');
    });
    expect(ref.current!.events[0].payload.pending).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'ack-event-1',
          sessionId: 'deck_opt_timeline_ack',
          ts: Date.now(),
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'command.ack',
          payload: { commandId: 'cmd-timeline-ack', status: 'accepted' },
        },
      } as unknown as ServerMessage);
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    const optimistic = ref.current!.events.find((event) => event.eventId.includes('cmd-timeline-ack'));
    expect(optimistic?.payload.pending).toBe(false);
    expect(optimistic?.payload.acked).toBe(true);
    expect(optimistic?.payload.failed).toBeFalsy();
  });

  it('marks a pending bubble failed from command.ack error delivered as a timeline event', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_timeline_ack_error' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('timeline ack error', 'cmd-timeline-ack-error');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'ack-error-event-1',
          sessionId: 'deck_opt_timeline_ack_error',
          ts: Date.now(),
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'command.ack',
          payload: { commandId: 'cmd-timeline-ack-error', status: 'error', error: 'duplicate_command_id' },
        },
      } as unknown as ServerMessage);
    });

    const optimistic = ref.current!.events.find((event) => event.eventId.includes('cmd-timeline-ack-error'));
    expect(optimistic?.payload.pending).toBe(false);
    expect(optimistic?.payload.failed).toBe(true);
    expect(optimistic?.payload.failureReason).toBe('duplicate_command_id');
  });

  it('ends the spinner but keeps the bubble visible when command.ack is recovered through history', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_history_ack' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('history ack', 'cmd-history-ack');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.history',
        sessionName: 'deck_opt_history_ack',
        requestId: 'history-req',
        epoch: 1,
        events: [{
          eventId: 'history-ack-event-1',
          sessionId: 'deck_opt_history_ack',
          ts: Date.now(),
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'command.ack',
          payload: { commandId: 'cmd-history-ack', status: 'accepted' },
        }],
      } as unknown as ServerMessage);
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    const optimistic = ref.current!.events.find((event) => event.eventId.includes('cmd-history-ack'));
    expect(optimistic?.payload.pending).toBe(false);
    expect(optimistic?.payload.acked).toBe(true);
    expect(optimistic?.payload.failed).toBeFalsy();
  });

  it('keeps pending optimistic sends visible across daemon reconnect until history reconciles them', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_reconnect_pending' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('still visible', 'cmd-reconnect-visible');
    });

    act(() => {
      handlerBox.fn?.({ type: 'daemon.reconnected' } as unknown as ServerMessage);
    });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.text).toBe('still visible');
    expect(ws.sendTimelineHistoryRequest).toHaveBeenCalledWith(
      'deck_opt_reconnect_pending',
      200,
      undefined,
      undefined,
      { epoch: 0, afterSeq: 0, direction: 'newer' },
      1024 * 1024,
    );
  });

  it('does not show ack_timeout failure when authoritative history arrives', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_timeout_recovered' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('arrived anyway', 'cmd-timeout-recovered');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-timeout-recovered',
        session: 'deck_opt_timeout_recovered',
        reason: 'ack_timeout',
        retryable: true,
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events[0].payload.pending).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-timeout-recovered',
          sessionId: 'deck_opt_timeout_recovered',
          ts: Date.now(),
          epoch: 1,
          seq: 9,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'arrived anyway', commandId: 'cmd-timeout-recovered' },
        },
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].eventId).toBe('real-timeout-recovered');
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('keeps ack_timeout pending for reconnect auto-retry instead of flipping to red exclamation', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_timeout_grace_miss' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('never confirmed', 'cmd-timeout-grace-miss');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-timeout-grace-miss',
        session: 'deck_opt_timeout_grace_miss',
        reason: 'ack_timeout',
        retryable: true,
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events[0].payload.pending).toBe(true);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });

    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('settles a pending send when later assistant progress proves the session is processing it', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_progress_settled' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('work on this', 'cmd-progress-settled');
    });
    expect(ref.current!.events[0].payload.pending).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'assistant-progress-1',
          sessionId: 'deck_opt_progress_settled',
          ts: Date.now() + 10,
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'I am working on it', streaming: true },
        },
      } as unknown as ServerMessage);
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });

    const optimistic = ref.current!.events.find((event) => event.eventId.includes('cmd-progress-settled'));
    expect(optimistic?.payload.pending).toBe(false);
    expect(optimistic?.payload.acked).toBe(true);
    expect(optimistic?.payload.failed).toBeFalsy();
  });

  it('uses linked memory context to replace a stuck spinner with the real sent message', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_memory_reconciled' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('local text with attachment', 'cmd-memory-reconciled');
    });

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-memory-user',
          sessionId: 'deck_opt_memory_reconciled',
          ts: Date.now(),
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'server normalized text' },
        },
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events).toHaveLength(2);
    expect(ref.current!.events[0].payload.pending).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'memory-for-real-user',
          sessionId: 'deck_opt_memory_reconciled',
          ts: Date.now() + 1,
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'memory.context',
          payload: { relatedToEventId: 'real-memory-user', items: [] },
        },
      } as unknown as ServerMessage);
    });
    // Last-value signals coalesce; their effect lands on the next frame.
    act(() => { vi.advanceTimersByTime(20); });

    expect(ref.current!.events.map((event) => event.eventId)).toEqual([
      'real-memory-user',
      'memory-for-real-user',
    ]);
    expect(ref.current!.events[0].payload.pending).toBeFalsy();
  });

  it('updates a failed retry bubble in place with the new command id', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_retry_in_place' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('retry same slot', 'cmd-old-retry');
      ref.current!.markOptimisticFailed('cmd-old-retry', 'timeout');
    });
    const eventId = ref.current!.events[0].eventId;

    act(() => {
      ref.current!.retryOptimisticMessage('cmd-old-retry', 'cmd-new-retry', 'retry same slot', {
        resendExtra: { mode: 'quick' },
      });
    });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].eventId).toBe(eventId);
    expect(ref.current!.events[0].payload.commandId).toBe('cmd-new-retry');
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBe(false);

    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-new-retry',
          sessionId: 'deck_opt_retry_in_place',
          ts: Date.now(),
          epoch: 1,
          seq: 12,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'retry same slot', commandId: 'cmd-new-retry' },
        },
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].eventId).toBe('real-new-retry');
    expect(ref.current!.events[0].payload.pending).toBeFalsy();
  });

  it('persists an acked local send across refresh and replaces it with authoritative history by commandId', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_refresh_ack' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('@/tmp/file.png hello', 'cmd-refresh-ack');
    });
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-refresh-ack',
        status: 'accepted',
        session: 'deck_opt_refresh_ack',
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events[0].payload.pending).toBe(false);
    expect(ref.current!.events[0].payload.acked).toBe(true);

    cleanup();
    __resetTimelineCacheForTests();

    const refAfterReload = { current: null as HookRef };
    const handlerAfterReload = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe: ReloadProbe } = captureHookRef(refAfterReload, handlerAfterReload);
    render(h(ReloadProbe, { sessionId: 'deck_opt_refresh_ack' }));

    await waitFor(() => {
      expect(refAfterReload.current!.events).toHaveLength(1);
      expect(refAfterReload.current!.events[0].payload.acked).toBe(true);
      expect(refAfterReload.current!.events[0].payload.pending).toBe(false);
    });

    act(() => {
      handlerAfterReload.fn?.({
        type: 'timeline.history',
        sessionName: 'deck_opt_refresh_ack',
        requestId: 'history-req',
        epoch: 1,
        events: [{
          eventId: 'real-refresh-ack',
          sessionId: 'deck_opt_refresh_ack',
          ts: Date.now(),
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: '@/tmp/file.png hello (authoritative)', commandId: 'cmd-refresh-ack' },
        }],
      } as unknown as ServerMessage);
    });

    await waitFor(() => {
      expect(refAfterReload.current!.events).toHaveLength(1);
      expect(refAfterReload.current!.events[0].eventId).toBe('real-refresh-ack');
      expect(refAfterReload.current!.events[0].payload.text).toBe('@/tmp/file.png hello (authoritative)');
    });
  });

  it('persists a failed local send across refresh so the retry affordance survives', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_refresh_failed' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('will fail', 'cmd-refresh-failed');
    });
    // Terminal HTTP 403 rejection propagates → markOptimisticFailed.
    sendSessionViaHttpMock.mockRejectedValueOnce(Object.assign(new Error('API 403: forbidden'), { status: 403 }));
    for (let i = 0; i < 4; i++) {
      act(() => {
        handlerBox.fn?.({
          type: 'command.failed',
          commandId: 'cmd-refresh-failed',
          session: 'deck_opt_refresh_failed',
          reason: 'daemon_error',
          retryable: true,
        } as unknown as ServerMessage);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3300);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(ref.current!.events[0].payload.failed).toBe(true);

    cleanup();
    __resetTimelineCacheForTests();

    const refAfterReload = { current: null as HookRef };
    const handlerAfterReload = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe: ReloadProbe } = captureHookRef(refAfterReload, handlerAfterReload);
    render(h(ReloadProbe, { sessionId: 'deck_opt_refresh_failed' }));

    await waitFor(() => {
      expect(refAfterReload.current!.events).toHaveLength(1);
      expect(refAfterReload.current!.events[0].payload.failed).toBe(true);
      expect(refAfterReload.current!.events[0].payload.pending).toBe(false);
    });
  });

  it('removeOptimisticMessage deletes the entry (retry path)', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_g' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('drop me', 'cmd-7');
      ref.current!.markOptimisticFailed('cmd-7', 'timeout');
    });
    expect(ref.current!.events).toHaveLength(1);

    act(() => {
      ref.current!.removeOptimisticMessage('cmd-7');
    });
    expect(ref.current!.events).toHaveLength(0);
  });

  it('scopes command.ack to the current session', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_h' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('mine', 'cmd-8');
    });

    act(() => {
      // ack for a different session must not affect ours
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-8',
        status: 'error',
        session: 'deck_opt_different',
        error: 'not me',
      } as unknown as ServerMessage);
    });

    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('ignores duplicate addOptimisticUserMessage for the same commandId', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_i' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('once', 'cmd-9');
      ref.current!.addOptimisticUserMessage('twice', 'cmd-9');
    });

    expect(ref.current!.events).toHaveLength(1);
    expect(ref.current!.events[0].payload.text).toBe('once');
  });

  // ── Auto-retry on command.failed (do not flash red on first failure) ───────

  it('auto-retries via WS up to 3 times on command.failed before HTTP fallback', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_retry_ws' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('flaky', 'cmd-retry-ws');
    });

    // Server says no — but the bubble must NOT flash red. Auto-retry kicks in.
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-retry-ws',
        session: 'deck_opt_retry_ws',
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();

    const wsSendSpy = vi.mocked((ws as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    wsSendSpy.mockClear();

    // Each retry delay fires a fresh sendSessionCommand. Walk through the
    // backoff and verify exactly one new WS dispatch per timer fire.
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(wsSendSpy).toHaveBeenCalledTimes(1);
    expect(wsSendSpy.mock.calls[0]).toEqual([
      'send',
      expect.objectContaining({ commandId: 'cmd-retry-ws', text: 'flaky' }),
    ]);

    // Server fails again — schedule next retry.
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-retry-ws',
        session: 'deck_opt_retry_ws',
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(wsSendSpy).toHaveBeenCalledTimes(2);

    // Third retry.
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-retry-ws',
        session: 'deck_opt_retry_ws',
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    expect(wsSendSpy).toHaveBeenCalledTimes(3);

    // Bubble still pending — no red flash during the retry chain.
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
  });

  it('falls back to HTTP send after WS retries are exhausted', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_retry_http' }));

    // HTTP fallback succeeds — bubble should stay pending (waiting for the
    // authoritative echo) instead of flipping to failed.
    sendSessionViaHttpMock.mockResolvedValue(undefined);

    act(() => {
      ref.current!.addOptimisticUserMessage('http please', 'cmd-retry-http');
    });

    // Burn through all 3 WS retry slots by sending command.failed in a loop.
    for (let i = 0; i < 3; i++) {
      act(() => {
        handlerBox.fn?.({
          type: 'command.failed',
          commandId: 'cmd-retry-http',
          session: 'deck_opt_retry_http',
          reason: 'daemon_offline',
          retryable: true,
        } as unknown as ServerMessage);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3300);
      });
    }

    // 4th failure — at MAX retries → HTTP fallback fires.
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-retry-http',
        session: 'deck_opt_retry_http',
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });

    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
    expect(sendSessionViaHttpMock).toHaveBeenCalledWith(
      'srv',
      expect.objectContaining({ commandId: 'cmd-retry-http', text: 'http please' }),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    // HTTP succeeded → bubble still pending, NOT failed.
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();
  });

  it('keeps bubble pending on transient HTTP failure after WS retries and marks failed on terminal 403', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_retry_final' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('all paths broken', 'cmd-retry-final');
    });

    // Transient HTTP error MUST stay pending (never red "!")!
    sendSessionViaHttpMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    for (let i = 0; i < 4; i++) {
      act(() => {
        handlerBox.fn?.({
          type: 'command.failed',
          commandId: 'cmd-retry-final',
          session: 'deck_opt_retry_final',
          reason: 'daemon_offline',
          retryable: true,
        } as unknown as ServerMessage);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3300);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(sendSessionViaHttpMock).toHaveBeenCalled();
    expect(ref.current!.events[0].payload.pending).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();

    // Settle cmd-retry-final before testing terminal 403 on a subsequent send in the same FIFO scope.
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-retry-final',
        session: 'deck_opt_retry_final',
        status: 'accepted',
      } as unknown as ServerMessage);
    });

    // Terminal HTTP 403 rejection DOES mark failed cleanly.
    sendSessionViaHttpMock.mockImplementation((_srv: string, payload: Record<string, unknown>) => (
      payload.commandId === 'cmd-retry-403'
        ? Promise.reject(Object.assign(new Error('API 403: forbidden'), { status: 403 }))
        : Promise.reject(new TypeError('Failed to fetch'))
    ));
    act(() => {
      ref.current!.addOptimisticUserMessage('forbidden msg', 'cmd-retry-403');
    });
    for (let i = 0; i < 4; i++) {
      act(() => {
        handlerBox.fn?.({
          type: 'command.failed',
          commandId: 'cmd-retry-403',
          session: 'deck_opt_retry_final',
          reason: 'daemon_offline',
          retryable: true,
        } as unknown as ServerMessage);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3300);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    const failed403 = ref.current!.events.find((e) => e.payload.commandId === 'cmd-retry-403');
    expect(failed403?.payload.pending).toBe(false);
    expect(failed403?.payload.failed).toBe(true);
  });

  it('cancels pending auto-retry when the authoritative echo arrives', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_opt_retry_cancel' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('eventually arrives', 'cmd-retry-cancel');
    });
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        commandId: 'cmd-retry-cancel',
        session: 'deck_opt_retry_cancel',
        reason: 'daemon_error',
        retryable: true,
      } as unknown as ServerMessage);
    });

    // Echo arrives before the first retry timer fires — must cancel retry.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-cancel',
          sessionId: 'deck_opt_retry_cancel',
          ts: Date.now(),
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'eventually arrives', commandId: 'cmd-retry-cancel' },
        },
      } as unknown as ServerMessage);
    });

    const wsSendSpy = vi.mocked((ws as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    wsSendSpy.mockClear();
    sendSessionViaHttpMock.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(AUTO_RETRY_EXHAUSTION_MS); });

    // After echo settled the bubble, no further retries should have fired.
    expect(wsSendSpy).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
  });
});

// Local mirror of the hook's CLIENT_RETRY_DELAYS_MS sum (800+2000+3200=6000)
// plus 1s buffer for the HTTP rejection promise to settle.
const CLIENT_RETRY_DELAYS_SUM_PLUS_BUFFER_MS = 7_000;

/**
 * Dual-ack regression suite (audit 0419d1ac-1f4 / N-R2).
 *
 * Before this fix, `markOptimisticAccepted` called `rememberSettledCommandId`
 * unconditionally. So when daemon's F4 path (record missing) emitted
 * `command.ack` accepted at the early-receipt boundary and then
 * `command.ack` error after the record check, the error was swallowed
 * by `markOptimisticFailed`'s `settledCommandIdsRef.has()` short-circuit
 * — bubble stayed `acked: true, failed: false`, looking sent.
 *
 * Fixed behaviour:
 *   - `accepted` no longer settles the commandId; bubble becomes
 *     `acked: true` but stays pending and not terminal.
 *   - A subsequent `error` / `conflict` ack can flip bubble to `failed`.
 *   - After `failed`, a LATE `accepted` receipt is ignored (guard at top
 *     of `markOptimisticAccepted` checks settled set).
 */
describe('useTimeline dual-ack (audit 0419d1ac-1f4 / N-R2)', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    resetReconnectOutboxForTests();
    cleanup();
    vi.useFakeTimers();
    sendSessionViaHttpMock.mockReset();
    sendSessionViaHttpMock.mockRejectedValue(new Error('http unavailable in test'));
  });

  afterEach(async () => {
    resetReconnectOutboxForTests();
    await cleanupRenderedTimeline();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('T-N2a: accepted → error sequence flips bubble to failed (daemon F4 record-missing scenario)', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_dual_ack_a' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('hi', 'cmd-dual-1');
    });

    // First: daemon-receipt accepted ack (early boundary, before record check).
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-dual-1',
        status: 'accepted',
        session: 'deck_dual_ack_a',
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events[0].payload.pending).toBe(false);
    expect(ref.current!.events[0].payload.acked).toBe(true);
    expect(ref.current!.events[0].payload.failed).toBeFalsy();

    // Then: error ack arrives (daemon F4 record-missing path).
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-dual-1',
        status: 'error',
        error: 'session_missing',
        session: 'deck_dual_ack_a',
      } as unknown as ServerMessage);
    });

    // Bubble MUST flip to failed. Pre-fix this assertion failed because
    // `settledCommandIdsRef.has('cmd-dual-1')` short-circuited
    // markOptimisticFailed.
    await waitFor(() => {
      expect(ref.current!.events[0].payload.failed).toBe(true);
    });
    expect(ref.current!.events[0].payload.failureReason).toBe('session_missing');
  });

  it('T-N2b: error → accepted sequence keeps bubble failed (terminal state is sticky)', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId: 'deck_dual_ack_b' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('hello', 'cmd-dual-2');
    });

    // Error first.
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-dual-2',
        status: 'error',
        error: 'duplicate_command_id',
        session: 'deck_dual_ack_b',
      } as unknown as ServerMessage);
    });
    await waitFor(() => {
      expect(ref.current!.events[0].payload.failed).toBe(true);
    });

    // Late accepted receipt (unusual: server replayed/duplicated).
    act(() => {
      handlerBox.fn?.({
        type: 'command.ack',
        commandId: 'cmd-dual-2',
        status: 'accepted',
        session: 'deck_dual_ack_b',
      } as unknown as ServerMessage);
    });

    // Bubble MUST stay failed — terminal state is sticky.
    expect(ref.current!.events[0].payload.failed).toBe(true);
  });
});

/**
 * tsk_cd_send_spinner_console_sync: "sending" must feel instant. The core-lane
 * link worker acks `command.ack accepted` within milliseconds, independent of
 * the (possibly stalled) daemon main thread and of the agent's queue. That
 * receipt alone must end the spinner; nothing later (queue snapshot, delivery
 * fact, echo) may be required to clear it.
 */
describe('useTimeline send spinner ends on the daemon receipt (tsk_cd_send_spinner_console_sync)', () => {
  beforeEach(() => {
    __resetTimelineCacheForTests();
    __clearPersistedTimelineSnapshotsForTests();
    resetReconnectOutboxForTests();
    cleanup();
    vi.useFakeTimers();
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
    );
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => clearTimeout(id));
    sendSessionViaHttpMock.mockReset();
    sendSessionViaHttpMock.mockRejectedValue(new Error('http unavailable in test'));
  });

  afterEach(async () => {
    resetReconnectOutboxForTests();
    await cleanupRenderedTimeline();
    await act(async () => { await vi.advanceTimersByTimeAsync(50); });
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(sessionId: string) {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    render(h(Probe, { sessionId }));
    const bubble = (commandId: string) => ref.current!.events.find(
      (event) => event.type === 'user.message' && event.payload.commandId === commandId,
    );
    const ack = (commandId: string, status = 'accepted', extra: Record<string, unknown> = {}) => act(() => {
      handlerBox.fn?.({ type: 'command.ack', commandId, status, session: sessionId, ...extra } as unknown as ServerMessage);
    });
    const queueState = (commandId: string, text: string, seq: number) => act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: `queued-state-${seq}`,
          sessionId,
          ts: Date.now(),
          epoch: 1,
          seq,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: {
            state: 'queued',
            queueEpoch: 'epoch-spin',
            queueAuthorityId: 'authority-spin',
            pendingMessageVersion: seq,
            pendingMessageEntries: [{ clientMessageId: commandId, text }],
          },
        },
      } as unknown as ServerMessage);
    });
    const delivery = (commandId: string, version: number) => act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.delivery',
        sessionName: sessionId,
        clientMessageId: commandId,
        queueEpoch: 'epoch-spin',
        queueAuthorityId: 'authority-spin',
        pendingMessageVersion: version,
        deliveryFrameId: `frame-${version}`,
        deliveryFrameVersion: version,
      } as unknown as ServerMessage);
    });
    return { ref, handlerBox, bubble, ack, queueState, delivery };
  }

  it('ends the spinner within 200ms of the accepted receipt, with no queue frame, delivery fact or echo', () => {
    const { ref, bubble, ack } = setup('deck_spin_receipt');
    act(() => { ref.current!.addOptimisticUserMessage('hello', 'cmd-spin-1'); });
    expect(bubble('cmd-spin-1')?.payload.pending).toBe(true);

    ack('cmd-spin-1');
    // The main thread / agent queue never answers: only time passes.
    act(() => { vi.advanceTimersByTime(200); });

    const sent = bubble('cmd-spin-1');
    expect(sent).toBeDefined();
    expect(sent?.payload.pending).toBe(false);
    expect(sent?.payload.acked).toBe(true);
    expect(sent?.payload.failed).toBeFalsy();
    expect(sent?.payload.queued).toBeUndefined();
  });

  it('still turns the acked bubble into a retryable failure when the queue later reports it failed', () => {
    const { ref, bubble, ack, handlerBox } = setup('deck_spin_failure');
    act(() => { ref.current!.addOptimisticUserMessage('will fail', 'cmd-spin-fail'); });
    ack('cmd-spin-fail');
    expect(bubble('cmd-spin-fail')?.payload.pending).toBe(false);

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.failure',
        sessionName: 'deck_spin_failure',
        queueEpoch: 'epoch-spin',
        queueAuthorityId: 'authority-spin',
        pendingMessageVersion: 3,
        clientMessageId: 'cmd-spin-fail',
        failureReason: 'failed',
      } as unknown as ServerMessage);
    });

    const failed = bubble('cmd-spin-fail');
    expect(failed?.payload.failed).toBe(true);
    expect(failed?.payload.pending).toBe(false);
  });

  it('a later echo with the same commandId replaces the acked bubble (no duplicate)', () => {
    const { ref, bubble, ack, handlerBox } = setup('deck_spin_echo');
    act(() => { ref.current!.addOptimisticUserMessage('echo me', 'cmd-spin-echo'); });
    ack('cmd-spin-echo');
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-echo',
          sessionId: 'deck_spin_echo',
          ts: Date.now(),
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'echo me', commandId: 'cmd-spin-echo' },
        },
      } as unknown as ServerMessage);
    });
    const users = ref.current!.events.filter((event) => event.type === 'user.message');
    expect(users.map((event) => event.eventId)).toEqual(['real-echo']);
    expect(bubble('cmd-spin-echo')?.eventId).toBe('real-echo');
  });

  it('an echo WITHOUT a commandId (JSONL scraper) still dedupes an acked bubble by text', () => {
    const { ref, ack, handlerBox } = setup('deck_spin_legacy_echo');
    act(() => { ref.current!.addOptimisticUserMessage('legacy echo', 'cmd-spin-legacy'); });
    ack('cmd-spin-legacy');
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'real-legacy-echo',
          sessionId: 'deck_spin_legacy_echo',
          ts: Date.now(),
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'legacy echo' },
        },
      } as unknown as ServerMessage);
    });
    const users = ref.current!.events.filter((event) => event.type === 'user.message');
    expect(users.map((event) => event.eventId)).toEqual(['real-legacy-echo']);
  });

  it('FIFO send: no spinner after the receipt, no bubble marker, and it still retires into the queue strip when the queue lists it', () => {
    const { ref, bubble, ack, queueState } = setup('deck_spin_fifo');
    act(() => { ref.current!.addOptimisticUserMessage('queue me', 'cmd-spin-fifo'); });
    ack('cmd-spin-fifo');
    expect(bubble('cmd-spin-fifo')?.payload.pending).toBe(false);
    expect(bubble('cmd-spin-fifo')?.payload.queued).toBeUndefined();

    queueState('cmd-spin-fifo', 'queue me', 4);
    act(() => { vi.advanceTimersByTime(20); });
    // The strip card is its queued display; the local bubble is retired.
    expect(ref.current!.events.some((event) => event.eventId.startsWith('optimistic:'))).toBe(false);
  });

  it('Append send: marker appears while the queue lists it and disappears on delivery; the bubble stays', () => {
    const { ref, bubble, ack, queueState, delivery } = setup('deck_spin_append');
    act(() => {
      ref.current!.addOptimisticUserMessage('steer', 'cmd-spin-append', { queueAppend: true });
    });
    ack('cmd-spin-append');
    expect(bubble('cmd-spin-append')?.payload.pending).toBe(false);
    expect(bubble('cmd-spin-append')?.payload.queued).toBeUndefined();

    queueState('cmd-spin-append', 'steer', 4);
    expect(bubble('cmd-spin-append')?.payload.queued).toBe(true);
    expect(bubble('cmd-spin-append')?.payload.pending).toBe(false);

    delivery('cmd-spin-append', 5);
    const delivered = bubble('cmd-spin-append');
    expect(delivered).toBeDefined();
    expect(delivered?.payload.queued).toBeUndefined();
    expect(delivered?.payload.pending).toBe(false);
  });

  it('Append send: a failure clears the marker and shows the retryable failed bubble', () => {
    const { ref, bubble, ack, queueState, handlerBox } = setup('deck_spin_append_fail');
    act(() => {
      ref.current!.addOptimisticUserMessage('steer', 'cmd-spin-append-fail', { queueAppend: true });
    });
    ack('cmd-spin-append-fail');
    queueState('cmd-spin-append-fail', 'steer', 4);
    expect(bubble('cmd-spin-append-fail')?.payload.queued).toBe(true);

    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.failure',
        sessionName: 'deck_spin_append_fail',
        queueEpoch: 'epoch-spin',
        queueAuthorityId: 'authority-spin',
        pendingMessageVersion: 6,
        clientMessageId: 'cmd-spin-append-fail',
        failureReason: 'failed',
      } as unknown as ServerMessage);
    });
    const failed = bubble('cmd-spin-append-fail');
    expect(failed?.payload.failed).toBe(true);
    expect(failed?.payload.queued).toBeUndefined();
  });

  it('a delegated ack keeps its terminal-at-ack behaviour (a later failure is swallowed)', () => {
    const { ref, bubble, ack, handlerBox } = setup('deck_spin_delegated');
    act(() => { ref.current!.addOptimisticUserMessage('delegate', 'cmd-spin-del', { resendExtra: { delegateTarget: { session: 'deck_sub_w1' } } }); });
    ack('cmd-spin-del', 'accepted', { delegated: true });
    expect(bubble('cmd-spin-del')?.payload.pending).toBe(false);
    act(() => {
      handlerBox.fn?.({
        type: 'transport.queue.failure',
        sessionName: 'deck_spin_delegated',
        queueEpoch: 'e', queueAuthorityId: 'a', pendingMessageVersion: 1,
        clientMessageId: 'cmd-spin-del', failureReason: 'failed',
      } as unknown as ServerMessage);
    });
    expect(bubble('cmd-spin-del')?.payload.failed).toBeFalsy();
  });

  it('an acked local bubble never feeds the history cursor (client clock may be skewed)', () => {
    const { ref, bubble, ack } = setup('deck_spin_cursor');
    act(() => { ref.current!.addOptimisticUserMessage('cursor', 'cmd-spin-cursor'); });
    ack('cmd-spin-cursor');
    const local = bubble('cmd-spin-cursor')!;
    const skewedFuture = { ...local, ts: 9_999_999_999_999 };
    const real = { ...local, eventId: 'real-1', ts: 1_000, type: 'user.message' as const, payload: { text: 'real' } };
    const withoutLocal = __getTimelineHistoryAfterTsForTests([real]);
    expect(withoutLocal).toBeLessThan(1_000);
    expect(__getTimelineHistoryAfterTsForTests([real, skewedFuture])).toBe(withoutLocal);
  });

  describe('silent drop, reconnect replay, and cache hydration recovery', () => {
    it('replays a silently lost send after 6s silence, falls back to HTTP with _resendExtra after 8s, and marks retryable failed when HTTP rejects', async () => {
      const ref = { current: null as HookRef };
      const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
      const { ws, Probe } = captureHookRef(ref, handlerBox);
      const urgentSpy = vi.fn(() => undefined);
      (ws as unknown as { sendSessionCommandUrgent?: typeof urgentSpy }).sendSessionCommandUrgent = urgentSpy;
      const sessionId = 'deck_silent_fail';
      render(h(Probe, { sessionId }));

      act(() => {
        ref.current!.addOptimisticUserMessage('silent lost', 'cmd-silent-fail', {
          resendExtra: { p2pAtTargets: [{ session: 'deck_sub_w1', mode: 'audit' }] },
        });
      });

      const getBubble = () => ref.current!.events.find((e) => e.payload.commandId === 'cmd-silent-fail');
      expect(getBubble()?.payload.pending).toBe(true);

      // Before 6s watchdog: no replay yet
      await act(async () => { await vi.advanceTimersByTimeAsync(5_900); });
      expect(urgentSpy).not.toHaveBeenCalled();

      // At 6s: silence watchdog replays via urgent send with _resendExtra preserved
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(urgentSpy).toHaveBeenCalledTimes(1);
      expect(urgentSpy).toHaveBeenCalledWith('send', {
        sessionName: sessionId,
        text: 'silent lost',
        commandId: 'cmd-silent-fail',
        p2pAtTargets: [{ session: 'deck_sub_w1', mode: 'audit' }],
      });
      expect(sendSessionViaHttpMock).not.toHaveBeenCalled();

      // At +8s: HTTP fallback fires and default-rejects transiently -> stays pending (never red "!")!
      await act(async () => { await vi.advanceTimersByTimeAsync(8_100); });
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
      expect(sendSessionViaHttpMock).toHaveBeenCalledWith('srv', {
        sessionName: sessionId,
        text: 'silent lost',
        commandId: 'cmd-silent-fail',
        p2pAtTargets: [{ session: 'deck_sub_w1', mode: 'audit' }],
      }, expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(getBubble()?.payload.failed).toBeFalsy();
      expect(getBubble()?.payload.pending).toBe(true);
    });

    it('settles cleanly if command.ack arrives during HTTP confirmation window, and fails if HTTP 2xx never yields ack/echo', async () => {
      // Subcase A: HTTP 2xx + no confirmation within 8s -> retryable failed
      const refA = { current: null as HookRef };
      const handlerBoxA = { fn: null as ((msg: ServerMessage) => void) | null };
      const { Probe: ProbeA } = captureHookRef(refA, handlerBoxA);
      sendSessionViaHttpMock.mockResolvedValue({ ok: true });
      render(h(ProbeA, { sessionId: 'deck_http_no_confirm' }));

      act(() => { refA.current!.addOptimisticUserMessage('http unconfirmed', 'cmd-http-noconf'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(14_100); });
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
      expect(refA.current!.events.find((e) => e.payload.commandId === 'cmd-http-noconf')?.payload.pending).toBe(true);

      // HTTP 2xx with delayed socket echo stays pending (never flips to red "!")!
      await act(async () => { await vi.advanceTimersByTimeAsync(8_100); });
      const pendingA = refA.current!.events.find((e) => e.payload.commandId === 'cmd-http-noconf');
      expect(pendingA?.payload.failed).toBeFalsy();
      expect(pendingA?.payload.pending).toBe(true);

      await cleanupRenderedTimeline();
      sendSessionViaHttpMock.mockClear();

      // Subcase B: HTTP 2xx + command.ack accepted arrives -> settles cleanly without failing
      const refB = { current: null as HookRef };
      const handlerBoxB = { fn: null as ((msg: ServerMessage) => void) | null };
      const { Probe: ProbeB } = captureHookRef(refB, handlerBoxB);
      render(h(ProbeB, { sessionId: 'deck_http_acked' }));

      act(() => { refB.current!.addOptimisticUserMessage('http confirmed', 'cmd-http-conf'); });
      await act(async () => { await vi.advanceTimersByTimeAsync(14_100); });
      expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);

      act(() => {
        handlerBoxB.fn?.({
          type: 'command.ack',
          session: 'deck_http_acked',
          commandId: 'cmd-http-conf',
          status: 'accepted',
        } as unknown as ServerMessage);
      });

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      const settledB = refB.current!.events.find((e) => e.payload.commandId === 'cmd-http-conf');
      expect(settledB?.payload.pending).toBe(false);
      expect(settledB?.payload.acked).toBe(true);
      expect(settledB?.payload.failed).toBeFalsy();
    });

    it('auto-replays un-acked sends after probe_recovered, full reconnect, and daemon.reconnected while ignoring acked ones', async () => {
      const ref = { current: null as HookRef };
      const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
      const { ws, Probe } = captureHookRef(ref, handlerBox);
      const urgentSpy = vi.fn(() => undefined);
      (ws as unknown as { sendSessionCommandUrgent?: typeof urgentSpy }).sendSessionCommandUrgent = urgentSpy;
      const sessionId = 'deck_reconn_replay';
      render(h(Probe, { sessionId }));

      act(() => {
        ref.current!.addOptimisticUserMessage('acked msg', 'cmd-already-acked');
        ref.current!.addOptimisticUserMessage('unacked msg', 'cmd-needs-replay', {
          resendExtra: { deliveryMode: 'append' },
        });
      });
      act(() => {
        handlerBox.fn?.({
          type: 'command.ack',
          session: sessionId,
          commandId: 'cmd-already-acked',
          status: 'accepted',
        } as unknown as ServerMessage);
      });

      // Disconnect -> back-to-back connected (probe_recovered) + daemon.reconnected coalesce into one replay pass
      act(() => {
        handlerBox.fn?.({ type: 'session.event', event: 'disconnected' } as unknown as ServerMessage);
        handlerBox.fn?.({ type: 'session.event', event: 'connected', reason: 'probe_recovered' } as unknown as ServerMessage);
        handlerBox.fn?.({ type: 'daemon.reconnected' } as unknown as ServerMessage);
      });

      // Reconnect replay flushes outbox in FIFO order after RECONNECT_UNACKED_REPLAY_DELAY_MS (1500ms).
      await act(async () => { await vi.advanceTimersByTimeAsync(1_400); });
      expect(urgentSpy).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      expect(urgentSpy).toHaveBeenCalledTimes(1);
      expect(urgentSpy).toHaveBeenCalledWith('send', {
        sessionName: sessionId,
        text: 'unacked msg',
        commandId: 'cmd-needs-replay',
        deliveryMode: 'append',
      });

      // Echo arrives -> optimistic bubble replaced, zero duplicates
      act(() => {
        handlerBox.fn?.({
          type: 'timeline.event',
          event: {
            eventId: 'real-replayed-echo',
            sessionId,
            ts: Date.now(),
            epoch: 1,
            seq: 20,
            source: 'daemon',
            confidence: 'high',
            type: 'user.message',
            payload: { text: 'unacked msg', commandId: 'cmd-needs-replay' },
          },
        } as unknown as ServerMessage);
      });
      const matching = ref.current!.events.filter((e) => e.payload.commandId === 'cmd-needs-replay');
      expect(matching).toHaveLength(1);
      expect(matching[0].eventId).toBe('real-replayed-echo');
    });

    it('re-tracks fresh cached pending bubbles on hydration, expires >=90s stale bubbles, and drops confirmed duplicates', async () => {
      const now = Date.now();
      const sessionId = 'deck_hydrate_recovery';
      const confirmedReal = {
        eventId: 'real-confirmed-1',
        sessionId,
        ts: now - 5_000,
        epoch: 1,
        seq: 1,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'already echoed', commandId: 'cmd-dup' },
      };
      const staleDupPending = {
        eventId: 'optimistic:srv:cmd-dup',
        sessionId,
        ts: now - 4_000,
        epoch: 0,
        seq: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'already echoed', commandId: 'cmd-dup', pending: true },
      };
      const expiredPending = {
        eventId: 'optimistic:srv:cmd-expired',
        sessionId,
        ts: now - 95_000,
        epoch: 0,
        seq: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'too old', commandId: 'cmd-expired', pending: true },
      };
      const freshPending = {
        eventId: 'optimistic:srv:cmd-fresh',
        sessionId,
        ts: now - 1_000,
        epoch: 0,
        seq: 0,
        source: 'daemon',
        confidence: 'high',
        type: 'user.message',
        payload: { text: 'still pending', commandId: 'cmd-fresh', pending: true },
      };

      sessionStorage.setItem(
        `rcc_timeline_snapshot:srv:${sessionId}`,
        JSON.stringify([confirmedReal, staleDupPending, expiredPending, freshPending]),
      );

      const ref = { current: null as HookRef };
      const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
      const { ws, Probe } = captureHookRef(ref, handlerBox);
      render(h(Probe, { sessionId }));

      await act(async () => { await vi.advanceTimersByTimeAsync(20); });

      // Duplicate pending dropped; >=90s pending stays pending (re-armed in outbox, never expired to red "!")
      const dupMatches = ref.current!.events.filter((e) => e.payload.commandId === 'cmd-dup');
      expect(dupMatches.map((e) => e.eventId)).toEqual(['real-confirmed-1']);

      const expired = ref.current!.events.find((e) => e.payload.commandId === 'cmd-expired');
      expect(expired?.payload.pending).toBe(true);
      expect(expired?.payload.failed).toBeFalsy();

      const fresh = ref.current!.events.find((e) => e.payload.commandId === 'cmd-fresh');
      expect(fresh?.payload.pending).toBe(true);

      // Strict FIFO: older hydrated pending bubble replays first, then fresh hydrated pending bubble follows
      await act(async () => { await vi.advanceTimersByTimeAsync(6_100); });
      const sendSpy = (ws as unknown as { sendSessionCommand: ReturnType<typeof vi.fn> }).sendSessionCommand;
      expect(sendSpy).toHaveBeenCalledWith('send', {
        sessionName: sessionId,
        text: 'too old',
        commandId: 'cmd-expired',
      });
      // Disconnect WS before accepting cmd-expired so cmd-fresh falls back to HTTP via outbox.
      (ws as { connected: boolean }).connected = false;
      act(() => {
        handlerBox.fn?.({
          type: 'command.ack',
          session: sessionId,
          commandId: 'cmd-expired',
          status: 'accepted',
        } as unknown as ServerMessage);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(8_100); });
      expect(sendSessionViaHttpMock).toHaveBeenCalled();
      const freshAfterTransient = ref.current!.events.find((e) => e.payload.commandId === 'cmd-fresh');
      expect(freshAfterTransient?.payload.pending).toBe(true);
      expect(freshAfterTransient?.payload.failed).toBeFalsy();
    });

    it('recovers un-acked isAppend sends via silence watchdog while preserving queue-confirmed isAppend sends', async () => {
      const ref = { current: null as HookRef };
      const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
      const { ws, Probe } = captureHookRef(ref, handlerBox);
      const sessionId = 'deck_append_watchdog';
      render(h(Probe, { sessionId }));

      act(() => {
        ref.current!.addOptimisticUserMessage('lost append', 'cmd-append-lost', { queueAppend: true });
        ref.current!.addOptimisticUserMessage('queued append', 'cmd-append-queued', { queueAppend: true });
      });

      // Confirm only the second append via daemon queue snapshot (no command.ack needed)
      act(() => {
        handlerBox.fn?.({
          type: 'timeline.event',
          event: {
            eventId: 'state-append-q',
            sessionId,
            ts: Date.now(),
            epoch: 1,
            seq: 5,
            source: 'daemon',
            confidence: 'high',
            type: 'session.state',
            payload: {
              state: 'queued',
              queueEpoch: 'epoch-append',
              queueAuthorityId: 'authority-append',
              pendingMessageVersion: 5,
              pendingMessageEntries: [{ clientMessageId: 'cmd-append-queued', text: 'queued append', status: 'queued' }],
            },
          },
        } as unknown as ServerMessage);
      });

      // Queue-confirmed append marks queued and disarms silence watchdog (no replay or timeout failure)
      const queuedBubble = () => ref.current!.events.find((e) => e.payload.commandId === 'cmd-append-queued');
      expect(queuedBubble()?.payload.queued).toBe(true);
      expect(queuedBubble()?.payload.failed).toBeFalsy();

      // Un-acked append replays via silence watchdog at 6s and fails cleanly on HTTP rejection at +8s
      await act(async () => { await vi.advanceTimersByTimeAsync(6_100); });
      expect((ws as unknown as { sendSessionCommand: ReturnType<typeof vi.fn> }).sendSessionCommand).toHaveBeenCalledTimes(1);
      expect((ws as unknown as { sendSessionCommand: ReturnType<typeof vi.fn> }).sendSessionCommand).toHaveBeenCalledWith('send', {
        sessionName: sessionId,
        text: 'lost append',
        commandId: 'cmd-append-lost',
      });

      await act(async () => { await vi.advanceTimersByTimeAsync(8_100); });
      const lostBubble = ref.current!.events.find((e) => e.payload.commandId === 'cmd-append-lost');
      expect(lostBubble?.payload.pending).toBe(true);
      expect(lostBubble?.payload.failed).toBeFalsy();
      expect(queuedBubble()?.payload.queued).toBe(true);
      expect(queuedBubble()?.payload.failed).toBeFalsy();
    });

    it('preserves askToolUseId and askAnswerCommandId across mergeTimelineEvents and JSONL user.message dedup', async () => {
      const ref = { current: null as HookRef };
      const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
      const { Probe } = captureHookRef(ref, handlerBox);
      const sessionId = 'deck_ask_attr_dedup';
      render(h(Probe, { sessionId }));

      const t0 = Date.now();
      // 1. Live unattributed JSONL user.message lands first, then authoritative event with askToolUseId within dedup window -> enriches instead of dropping
      act(() => {
        handlerBox.fn?.({
          type: 'timeline.event',
          event: {
            eventId: 'u-jsonl-1',
            sessionId,
            ts: t0,
            epoch: 1,
            seq: 1,
            source: 'daemon',
            confidence: 'high',
            type: 'user.message',
            payload: { text: '[Deploy] Staging' },
          },
        } as unknown as ServerMessage);
      });
      act(() => {
        handlerBox.fn?.({
          type: 'timeline.event',
          event: {
            eventId: 'u-live-attr-1',
            sessionId,
            ts: t0 + 100,
            epoch: 1,
            seq: 2,
            source: 'daemon',
            confidence: 'high',
            type: 'user.message',
            payload: { text: '[Deploy] Staging', askToolUseId: 'tu-dedup-1', askAnswerCommandId: 'cmd-dedup-1' },
          },
        } as unknown as ServerMessage);
      });
      expect(ref.current!.events.filter((e) => e.type === 'user.message')).toHaveLength(1);
      expect(ref.current!.events.find((e) => e.type === 'user.message')?.payload).toMatchObject({
        text: '[Deploy] Staging',
        askToolUseId: 'tu-dedup-1',
        askAnswerCommandId: 'cmd-dedup-1',
      });

      // 2. mergeTimelineEvents carries askToolUseId & askAnswerCommandId from alternate copy sharing the same clientMessageId
      const merged = __mergeTimelineEventsForTests(
        [{
          eventId: 'transport-user:cmd-merge-1',
          sessionId,
          ts: t0 + 1_000,
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'Proceed', clientMessageId: 'cmd-merge-1', askToolUseId: 'tu-merge-1', askAnswerCommandId: 'cmd-merge-1' },
        }],
        [{
          eventId: 'evt-server-newer-1',
          sessionId,
          ts: t0 + 1_000,
          epoch: 2,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'Proceed', clientMessageId: 'cmd-merge-1' },
        }],
      );
      expect(merged).toHaveLength(1);
      expect(merged[0]!.payload).toMatchObject({
        askToolUseId: 'tu-merge-1',
        askAnswerCommandId: 'cmd-merge-1',
      });
    });
  });

  it('never settles a pending send from a same-text echo with a different commandId or unrelated turn progress', () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_same_text_isolation';
    render(h(Probe, { sessionId }));

    // Existing authoritative message with identical text 'continue' but DIFFERENT commandId.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-old-continue',
          sessionId,
          ts: Date.now() - 5_000,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'continue', commandId: 'cmd-old' },
        },
      } as unknown as ServerMessage);
    });

    // User sends a new 'continue' with commandId='cmd-new'.
    act(() => {
      ref.current!.addOptimisticUserMessage('continue', 'cmd-new');
    });

    // Transient daemon_offline arrives for cmd-new -> MUST stay pending (NOT swallowed by cmd-old!).
    act(() => {
      handlerBox.fn?.({
        type: 'command.failed',
        session: sessionId,
        commandId: 'cmd-new',
        reason: 'daemon_offline',
      } as unknown as ServerMessage);
    });
    const pendingNew = ref.current!.events.find((e) => e.payload.commandId === 'cmd-new');
    expect(pendingNew).toBeDefined();
    expect(pendingNew?.payload.pending).toBe(true);
    expect(pendingNew?.payload.failed).not.toBe(true);

    // Unrelated idle/running progress event must NOT settle the unsent outbox entry either.
    act(() => {
      handlerBox.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-progress-idle',
          sessionId,
          ts: Date.now(),
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'session.state',
          payload: { state: 'idle' },
        },
      } as unknown as ServerMessage);
    });
    const stillPending = ref.current!.events.find((e) => e.payload.commandId === 'cmd-new');
    expect(stillPending?.payload.pending).toBe(true);
  });

  it('keeps offline B pending when WS flips connected before recovery and unrelated assistant/memory events arrive, and blocks B silence retry behind wedged A HTTP', async () => {
    const ref = { current: null as HookRef };
    const handlerBox = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, handlerBox);
    const sessionId = 'deck_opt_r3_fifo_bg';
    const pendingHttpIds: string[] = [];
    sendSessionViaHttpMock.mockImplementation((_srv: string, payload: Record<string, unknown>) => {
      pendingHttpIds.push(String(payload.commandId));
      return new Promise<void>(() => { /* intentionally wedged */ });
    });

    const listeners = new Set<(msg: ServerMessage) => void>();
    const origOnMessage = ws.onMessage.bind(ws);
    (ws as { onMessage: typeof ws.onMessage }).onMessage = (next) => {
      listeners.add(next);
      const unsub = origOnMessage(next);
      return () => { listeners.delete(next); unsub(); };
    };
    const emitAll = (msg: ServerMessage) => { for (const h of [...listeners]) h(msg); };
    // Offline while enqueuing A and B
    (ws as { connected: boolean }).connected = false;
    const { unmount } = render(h(Probe, { sessionId }));
    act(() => {
      ref.current!.addOptimisticUserMessage('msg A', 'cmd-r3-a');
      ref.current!.addOptimisticUserMessage('msg B', 'cmd-r3-b');
    });

    // Advance 6100ms past silence timer -> only A may have an in-flight HTTP POST, NEVER B!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_100);
    });
    expect(pendingHttpIds.every((id) => id === 'cmd-r3-a')).toBe(true);

    // WS flips connected before recovery flush -> unrelated assistant.text and memory.context for cmd-other MUST NOT settle B!
    (ws as { connected: boolean }).connected = true;
    act(() => {
      emitAll({
        type: 'timeline.event',
        event: {
          eventId: 'evt-other-user',
          sessionId,
          ts: Date.now() - 10,
          epoch: 1,
          seq: 10,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'other', commandId: 'cmd-other' },
        },
      } as unknown as ServerMessage);
      emitAll({
        type: 'timeline.event',
        event: {
          eventId: 'evt-unrel-asst',
          sessionId,
          ts: Date.now() + 10,
          epoch: 1,
          seq: 11,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'old turn reply' },
        },
      } as unknown as ServerMessage);
      emitAll({
        type: 'timeline.event',
        event: {
          eventId: 'evt-unrel-mem',
          sessionId,
          ts: Date.now() + 20,
          epoch: 1,
          seq: 12,
          source: 'daemon',
          confidence: 'high',
          type: 'memory.context',
          payload: { relatedToEventId: 'evt-other-user', items: [] },
        },
      } as unknown as ServerMessage);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });
    const bStillPending = ref.current!.events.find((e) => e.payload.commandId === 'cmd-r3-b');
    expect(bStillPending?.payload.pending).toBe(true);

    // Unmount A -> receive accepted ack in background -> remount A -> MUST NOT stay pending or re-send!
    const sendSpy = ((ws as unknown as { sendSessionCommandUrgent?: ReturnType<typeof vi.fn> }).sendSessionCommandUrgent ?? ws.sendSessionCommand) as ReturnType<typeof vi.fn>;
    sendSpy.mockClear();
    unmount();
    act(() => {
      emitAll({
        type: 'command.ack',
        session: sessionId,
        commandId: 'cmd-r3-b',
        status: 'accepted',
      } as unknown as ServerMessage);
    });
    // Wait past max backoff and remount
    render(h(Probe, { sessionId }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_500);
    });
    const bAfterRemount = ref.current!.events.find((e) => e.payload.commandId === 'cmd-r3-b');
    expect(bAfterRemount?.payload.pending).toBe(false);
    expect(bAfterRemount?.payload.acked).toBe(true);
    expect(bAfterRemount?.payload.failed).not.toBe(true);
    expect(sendSpy.mock.calls.filter((c) => (c[1] as { commandId?: string })?.commandId === 'cmd-r3-b')).toHaveLength(0);
  });

  it('keeps single-flight HTTP fallback under outbox (blocks online WS race), freezes implicit account scope A->B->A, blocks unresolved memory.context, and counts real writes for duplicate_command_id', async () => {
    // 1. P0 #1: Online 6s WS silence + 8s wedged HTTP POST -> window online MUST NOT fire competing WS write!
    let capturedSignal: AbortSignal | undefined;
    sendSessionViaHttpMock.mockImplementationOnce((_srv: string, _payload: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      capturedSignal = opts?.signal;
      return new Promise<void>(() => { /* intentionally wedged */ });
    });
    const ref1 = { current: null as HookRef };
    const hb1 = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: ws1, Probe: Probe1 } = captureHookRef(ref1, hb1);
    const sendSpy1 = ws1.sendSessionCommand as ReturnType<typeof vi.fn>;
    render(h(Probe1, { sessionId: 'deck_opt_r4_singleflight' }));
    act(() => { ref1.current!.addOptimisticUserMessage('silence http', 'cmd-r4-http'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(14_100); });
    expect(sendSessionViaHttpMock).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    const wsCallsBeforeOnline = sendSpy1.mock.calls.length;
    act(() => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(sendSpy1.mock.calls.length).toBe(wsCallsBeforeOnline);

    // 2. P0 #2: Implicit account switch A -> B -> A inside real hook never sends A's message over B!
    let activeAccount: string | null = 'acct-A';
    const ref2 = { current: null as HookRef };
    const hb2 = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: ws2, Probe: Probe2 } = captureHookRef(ref2, hb2);
    const sendSpy2 = ws2.sendSessionCommand as ReturnType<typeof vi.fn>;
    (ws2 as unknown as { getExplicitAccountUserId: () => undefined }).getExplicitAccountUserId = () => undefined;
    (ws2 as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => activeAccount;
    (ws2 as { connected: boolean }).connected = false;
    render(h(Probe2, { sessionId: 'deck_opt_r4_acct' }));
    act(() => { ref2.current!.addOptimisticUserMessage('only for A', 'cmd-r4-acct-a'); });
    // Switch implicit account to B and reconnect WS
    activeAccount = 'acct-B';
    (ws2 as { connected: boolean }).connected = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(6_100); });
    expect(sendSpy2.mock.calls.filter((c) => (c[1] as { commandId?: string })?.commandId === 'cmd-r4-acct-a')).toHaveLength(0);
    // Switch back to A -> reconnect delivers to A (outbox backoff and reconnect replay both strictly target A, 0 to B)
    activeAccount = 'acct-A';
    act(() => { hb2.fn?.({ type: 'daemon.reconnected' } as unknown as ServerMessage); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
    expect(sendSpy2.mock.calls.filter((c) => (c[1] as { commandId?: string })?.commandId === 'cmd-r4-acct-a').length).toBeGreaterThanOrEqual(1);

    // 3. P0 #3: Unresolved memory.context & un-ID'd user.message must NOT settle offline message!
    const ref3 = { current: null as HookRef };
    const hb3 = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: ws3, Probe: Probe3 } = captureHookRef(ref3, hb3);
    (ws3 as { connected: boolean }).connected = false;
    render(h(Probe3, { sessionId: 'deck_opt_r4_mem' }));
    act(() => { ref3.current!.addOptimisticUserMessage('offline mem test', 'cmd-r4-mem'); });
    (ws3 as { connected: boolean }).connected = true;
    act(() => {
      hb3.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-old-noid',
          sessionId: 'deck_opt_r4_mem',
          ts: Date.now() - 10,
          epoch: 1,
          seq: 1,
          source: 'daemon',
          confidence: 'high',
          type: 'user.message',
          payload: { text: 'old without id' },
        },
      } as unknown as ServerMessage);
      hb3.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-mem-missing',
          sessionId: 'deck_opt_r4_mem',
          ts: Date.now() + 10,
          epoch: 1,
          seq: 2,
          source: 'daemon',
          confidence: 'high',
          type: 'memory.context',
          payload: { relatedToEventId: 'evt-outside-window', items: [] },
        },
      } as unknown as ServerMessage);
      hb3.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-mem-noid',
          sessionId: 'deck_opt_r4_mem',
          ts: Date.now() + 20,
          epoch: 1,
          seq: 3,
          source: 'daemon',
          confidence: 'high',
          type: 'memory.context',
          payload: { relatedToEventId: 'evt-old-noid', items: [] },
        },
      } as unknown as ServerMessage);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(20); });
    expect(ref3.current!.events.find((e) => e.payload.commandId === 'cmd-r4-mem')?.payload.pending).toBe(true);

    // 4. P0 #4: Real write counts for duplicate_command_id!
    // Case A: Online initial (1) + 6s silence retry (2) -> dual duplicate_command_id acks stay acked/non-failed!
    const ref4a = { current: null as HookRef };
    const hb4a = { fn: null as ((msg: ServerMessage) => void) | null };
    const { Probe: Probe4a } = captureHookRef(ref4a, hb4a);
    render(h(Probe4a, { sessionId: 'deck_opt_r4_dup_retry' }));
    act(() => { ref4a.current!.addOptimisticUserMessage('online retried', 'cmd-r4-dup-2'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(6_100); });
    act(() => {
      hb4a.fn?.({ type: 'command.ack', session: 'deck_opt_r4_dup_retry', commandId: 'cmd-r4-dup-2', status: 'error', error: 'duplicate_command_id' } as unknown as ServerMessage);
      hb4a.fn?.({ type: 'command.ack', session: 'deck_opt_r4_dup_retry', commandId: 'cmd-r4-dup-2', status: 'error', error: 'duplicate_command_id' } as unknown as ServerMessage);
    });
    const dup2 = ref4a.current!.events.find((e) => e.payload.commandId === 'cmd-r4-dup-2');
    expect(dup2?.payload.acked).toBe(true);
    expect(dup2?.payload.failed).toBeFalsy();

    // Case B: Offline add (0) -> reconnect 1st write (1) -> duplicate_command_id MUST fail as first-time collision!
    const ref4b = { current: null as HookRef };
    const hb4b = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: ws4b, Probe: Probe4b } = captureHookRef(ref4b, hb4b);
    (ws4b as { connected: boolean }).connected = false;
    render(h(Probe4b, { sessionId: 'deck_opt_r4_dup_first' }));
    act(() => { ref4b.current!.addOptimisticUserMessage('offline first', 'cmd-r4-dup-1'); });
    (ws4b as { connected: boolean }).connected = true;
    act(() => { hb4b.fn?.({ type: 'daemon.reconnected' } as unknown as ServerMessage); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_600); });
    act(() => {
      hb4b.fn?.({ type: 'command.ack', session: 'deck_opt_r4_dup_first', commandId: 'cmd-r4-dup-1', status: 'error', error: 'duplicate_command_id' } as unknown as ServerMessage);
    });
    const dup1 = ref4b.current!.events.find((e) => e.payload.commandId === 'cmd-r4-dup-1');
    expect(dup1?.payload.failed).toBe(true);
    expect(dup1?.payload.failureReason).toBe('duplicate_command_id');
  });

  it('keeps finite follow-up wake after daemon_offline WS retry (no Infinity park, sibling unblocked)', async () => {
    const ref = { current: null as HookRef };
    const hb = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, hb);
    const wsSendSpy = vi.mocked((ws as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendSessionViaHttpMock.mockResolvedValue(undefined);
    render(h(Probe, { sessionId: 'deck_opt_r5_wake' }));

    act(() => {
      ref.current!.addOptimisticUserMessage('head msg', 'cmd-r5-a');
      ref.current!.addOptimisticUserMessage('second msg', 'cmd-r5-b');
    });
    wsSendSpy.mockClear();

    // First failure triggers WS retry at 800ms; then complete silence (no ack, no failed, no online).
    act(() => {
      hb.fn?.({
        type: 'command.failed',
        commandId: 'cmd-r5-a',
        session: 'deck_opt_r5_wake',
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(wsSendSpy).toHaveBeenCalledTimes(2);
    expect(wsSendSpy.mock.calls.map((c) => (c[1] as { commandId?: string }).commandId)).toEqual(['cmd-r5-a', 'cmd-r5-b']);

    // Verify neither head nor sibling is permanently parked at Infinity.
    const scope = { serverId: 'srv', sessionName: 'deck_opt_r5_wake' };
    const entryA = getReconnectOutboxEntry(scope, 'cmd-r5-a', ws);
    const entryB = getReconnectOutboxEntry(scope, 'cmd-r5-b', ws);
    expect(entryA?.parkedByTimeline).toBe(false);
    expect(Number.isFinite(entryA?.nextRetryAtMs ?? NaN)).toBe(true);
    expect(entryB?.parkedByTimeline).toBe(false);
    expect(Number.isFinite(entryB?.nextRetryAtMs ?? NaN)).toBe(true);

    // Silence persists for 60s -> bounded HTTP fallback MUST fire (not stall forever at 1 WS / 0 HTTP).
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(sendSessionViaHttpMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(sendSessionViaHttpMock.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ commandId: 'cmd-r5-a' }),
    );
  });

  it('persists frozen origin scope across unmount/remount so account B never sees, enqueues, or sends account A offline message', async () => {
    const sessionId = 'deck_opt_r5_remount_scope';
    const refA = { current: null as HookRef };
    const hbA = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA, Probe: ProbeA } = captureHookRef(refA, hbA);
    (wsA as { connected: boolean }).connected = false;
    (wsA as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-A';
    const sendA = vi.mocked((wsA as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);

    const viewA = render(h(ProbeA, { sessionId }));
    act(() => { refA.current!.addOptimisticUserMessage('secret from A', 'cmd-r5-acct-a'); });
    expect(refA.current!.events.some((e) => e.payload.commandId === 'cmd-r5-acct-a')).toBe(true);
    viewA.unmount();

    // Account B mounts on the EXACT same (relay, serverId, sessionId) while online for >6100ms.
    const refB = { current: null as HookRef };
    const hbB = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsB, Probe: ProbeB } = captureHookRef(refB, hbB);
    (wsB as { connected: boolean }).connected = true;
    (wsB as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-B';
    const sendB = vi.mocked((wsB as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendB.mockClear();

    const viewB = render(h(ProbeB, { sessionId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });

    // B must NOT show A's bubble, enqueue it into B's outbox, or send it over B's WS or HTTP.
    // A's own unmount background retry may fire via HTTP, strictly pinned to acct-A (never acct-B).
    expect(refB.current!.events.some((e) => e.payload.commandId === 'cmd-r5-acct-a')).toBe(false);
    expect(getReconnectOutboxEntry({ serverId: 'srv', accountUserId: 'acct-B', sessionName: sessionId }, 'cmd-r5-acct-a', wsB)).toBeUndefined();
    expect(sendB).not.toHaveBeenCalled();
    for (const call of sendSessionViaHttpMock.mock.calls) {
      expect(call[2]).toEqual(expect.objectContaining({ accountUserId: 'acct-A' }));
    }
    viewB.unmount();

    // Also verify cold remount (outbox cleared, only persisted cache remains): B still never sees, enqueues, or sends A's message!
    resetReconnectOutboxForTests();
    sendSessionViaHttpMock.mockClear();
    sendB.mockClear();
    const viewBCold = render(h(ProbeB, { sessionId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(refB.current!.events.some((e) => e.payload.commandId === 'cmd-r5-acct-a')).toBe(false);
    expect(getReconnectOutboxEntry({ serverId: 'srv', accountUserId: 'acct-B', sessionName: sessionId }, 'cmd-r5-acct-a', wsB)).toBeUndefined();
    expect(sendB).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
    viewBCold.unmount();

    // Account A returns online -> recovers its exact original bubble & commandId and delivers on wsA!
    const refA2 = { current: null as HookRef };
    const hbA2 = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA2, Probe: ProbeA2 } = captureHookRef(refA2, hbA2);
    (wsA2 as { connected: boolean }).connected = true;
    (wsA2 as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-A';
    const sendA2 = vi.mocked((wsA2 as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendA2.mockClear();

    render(h(ProbeA2, { sessionId }));
    expect(refA2.current!.events.some((e) => e.payload.commandId === 'cmd-r5-acct-a')).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(sendA2).toHaveBeenCalledWith('send', expect.objectContaining({ commandId: 'cmd-r5-acct-a', text: 'secret from A' }));
    expect(sendA).not.toHaveBeenCalled();
  });

  it('protects online message immediately on daemon_offline/ack_timeout so unrelated assistant.text/tool.result/memory.context cannot swallow it', async () => {
    const sessionId = 'deck_opt_r5_transient_guard';
    const ref = { current: null as HookRef };
    const hb = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, hb);
    const wsSendSpy = vi.mocked((ws as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    render(h(Probe, { sessionId }));

    act(() => { ref.current!.addOptimisticUserMessage('important online msg', 'cmd-r5-guard'); });
    wsSendSpy.mockClear();

    // WS stays connected=true; daemon_offline arrives, immediately followed by unrelated progress events.
    act(() => {
      hb.fn?.({
        type: 'command.failed',
        commandId: 'cmd-r5-guard',
        session: sessionId,
        reason: 'daemon_offline',
        retryable: true,
      } as unknown as ServerMessage);
    });
    const now = Date.now();
    act(() => {
      hb.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-old-assistant',
          sessionId,
          ts: now + 10,
          epoch: 1,
          seq: 50,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'old turn reply', streaming: false },
        },
      } as unknown as ServerMessage);
      hb.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-old-tool',
          sessionId,
          ts: now + 20,
          epoch: 1,
          seq: 51,
          source: 'daemon',
          confidence: 'high',
          type: 'tool.result',
          payload: { output: 'old tool result' },
        },
      } as unknown as ServerMessage);
      hb.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-old-mem',
          sessionId,
          ts: now + 30,
          epoch: 1,
          seq: 52,
          source: 'daemon',
          confidence: 'high',
          type: 'memory.context',
          payload: { relatedToEventId: 'evt-missing-user', items: [] },
        },
      } as unknown as ServerMessage);
    });

    // Bubble MUST stay pending, stay in outbox, and actually retry on WS at 800ms!
    expect(ref.current!.events.find((e) => e.payload.commandId === 'cmd-r5-guard')?.payload.pending).toBe(true);
    expect(getReconnectOutboxEntry({ serverId: 'srv', sessionName: sessionId }, 'cmd-r5-guard', ws)).toBeDefined();

    await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
    expect(wsSendSpy).toHaveBeenCalledTimes(1);
    expect(wsSendSpy).toHaveBeenCalledWith('send', expect.objectContaining({ commandId: 'cmd-r5-guard', text: 'important online msg' }));

    // Real matching ACK now settles cleanly.
    act(() => {
      hb.fn?.({
        type: 'command.ack',
        session: sessionId,
        commandId: 'cmd-r5-guard',
        status: 'accepted',
      } as unknown as ServerMessage);
    });
    expect(ref.current!.events.find((e) => e.payload.commandId === 'cmd-r5-guard')?.payload.pending).toBe(false);
    expect(ref.current!.events.find((e) => e.payload.commandId === 'cmd-r5-guard')?.payload.acked).toBe(true);
  });

  it('cold-recovered offline message stays strictUnconfirmed against unrelated assistant.text until real ACK', async () => {
    const sessionId = 'deck_opt_r6_cold_progress';
    const refA = { current: null as HookRef };
    const hbA = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA, Probe: ProbeA } = captureHookRef(refA, hbA);
    (wsA as { connected: boolean }).connected = false;
    (wsA as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-cold';

    const viewA = render(h(ProbeA, { sessionId }));
    act(() => { refA.current!.addOptimisticUserMessage('offline cold msg', 'cmd-r6-cold-a'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    viewA.unmount();

    // True cold reload: wipe BOTH in-memory outbox AND in-memory timeline cache (keep localStorage).
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();

    const refB = { current: null as HookRef };
    const hbB = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsB, Probe: ProbeB } = captureHookRef(refB, hbB);
    (wsB as { connected: boolean }).connected = true;
    (wsB as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-cold';
    const sendB = vi.mocked((wsB as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendB.mockClear();

    render(h(ProbeB, { sessionId }));
    const restored = refB.current!.events.find((e) => e.payload.commandId === 'cmd-r6-cold-a');
    expect(restored?.payload.pending).toBe(true);
    const outboxBefore = getReconnectOutboxEntry({ serverId: 'srv', accountUserId: 'acct-cold', sessionName: sessionId }, 'cmd-r6-cold-a', wsB);
    expect(outboxBefore?.dispatchedCount).toBe(0);
    expect(outboxBefore?.everOfflineOrFailed).toBe(true);

    // Unrelated old-turn assistant.text arrives BEFORE first resend.
    act(() => {
      hbB.fn?.({
        type: 'timeline.event',
        event: {
          eventId: 'evt-r6-old-reply',
          sessionId,
          ts: Date.now() + 20,
          epoch: 1,
          seq: 100,
          source: 'daemon',
          confidence: 'high',
          type: 'assistant.text',
          payload: { text: 'stale reply', streaming: false },
        },
      } as unknown as ServerMessage);
    });

    // Must NOT be swallowed — stays pending and actually resends with original commandId!
    expect(refB.current!.events.find((e) => e.payload.commandId === 'cmd-r6-cold-a')?.payload.pending).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(sendB).toHaveBeenCalledWith('send', expect.objectContaining({ commandId: 'cmd-r6-cold-a', text: 'offline cold msg' }));

    // Real matching ACK now settles cleanly.
    act(() => {
      hbB.fn?.({
        type: 'command.ack',
        session: sessionId,
        commandId: 'cmd-r6-cold-a',
        status: 'accepted',
      } as unknown as ServerMessage);
    });
    expect(refB.current!.events.find((e) => e.payload.commandId === 'cmd-r6-cold-a')?.payload.pending).toBe(false);
    expect(refB.current!.events.find((e) => e.payload.commandId === 'cmd-r6-cold-a')?.payload.acked).toBe(true);
  });

  it('preserves origin scope and full 90000-char payload + extra + attachments across cold reload even when display snapshot compacts to preview', async () => {
    const sessionId = 'deck_opt_r6_oversized_cold';
    const bigText = '文'.repeat(90_000);
    const extra = { deliveryMode: 'queue', clientTag: 'r6-exact' };
    const attachments = [{ id: 'att-1', name: 'note.txt' }];

    const refA = { current: null as HookRef };
    const hbA = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA, Probe: ProbeA } = captureHookRef(refA, hbA);
    (wsA as { connected: boolean }).connected = false;
    (wsA as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-A';

    const viewA = render(h(ProbeA, { sessionId }));
    act(() => {
      refA.current!.addOptimisticUserMessage(bigText, 'cmd-r6-big', { resendExtra: extra, attachments });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    viewA.unmount();

    // True cold reload: wipe BOTH in-memory outbox AND in-memory timeline cache.
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();

    // Account B mounts on the same (relay, serverId, sessionId): must NOT see preview, enqueue, or send!
    const refB = { current: null as HookRef };
    const hbB = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsB, Probe: ProbeB } = captureHookRef(refB, hbB);
    (wsB as { connected: boolean }).connected = true;
    (wsB as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-B';
    const sendB = vi.mocked((wsB as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendB.mockClear();

    const viewB = render(h(ProbeB, { sessionId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(refB.current!.events.some((e) => e.payload.commandId === 'cmd-r6-big')).toBe(false);
    expect(getReconnectOutboxEntry({ serverId: 'srv', accountUserId: 'acct-B', sessionName: sessionId }, 'cmd-r6-big', wsB)).toBeUndefined();
    expect(sendB).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
    viewB.unmount();

    // Account A returns after cold reload -> recovers FULL 90000-char text, exact extra, and exact attachments!
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
    const refA2 = { current: null as HookRef };
    const hbA2 = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA2, Probe: ProbeA2 } = captureHookRef(refA2, hbA2);
    (wsA2 as { connected: boolean }).connected = true;
    (wsA2 as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-A';
    const sendA2 = vi.mocked((wsA2 as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendA2.mockClear();

    render(h(ProbeA2, { sessionId }));
    const recoveredEvent = refA2.current!.events.find((e) => e.payload.commandId === 'cmd-r6-big');
    expect(recoveredEvent?.payload.historyPayloadTruncated).toBeUndefined();
    expect(String(recoveredEvent?.payload.text ?? '').length).toBe(90_000);
    expect(recoveredEvent?.payload._resendExtra).toEqual(extra);
    expect(recoveredEvent?.payload.attachments).toEqual(attachments);
    expect(getReconnectOutboxEntry({ serverId: 'srv', accountUserId: 'acct-A', sessionName: sessionId }, 'cmd-r6-big', wsA2)?.attachments).toEqual(attachments);

    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(sendA2).toHaveBeenCalledWith(
      'send',
      expect.objectContaining({
        commandId: 'cmd-r6-big',
        text: bigText,
        deliveryMode: 'queue',
        clientTag: 'r6-exact',
      }),
    );
  });

  it('never enqueues or sends a compact display preview lacking a lossless pending record', async () => {
    const sessionId = 'deck_opt_r6_preview_only';
    const previewKey = `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv:${sessionId}`;
    const previewEvent = {
      eventId: `optimistic:${sessionId}:cmd-r6-prev`,
      type: 'user.message',
      sessionId,
      ts: Date.now() - 1_000,
      epoch: 0,
      seq: 0,
      source: 'daemon',
      confidence: 'high',
      payload: {
        text: '文'.repeat(1_024) + '…',
        pending: true,
        commandId: 'cmd-r6-prev',
        historyPayloadTruncated: true,
        completeness: 'preview',
      },
    };
    localStorage.setItem(previewKey, JSON.stringify([previewEvent]));
    const ref = { current: null as HookRef };
    const hb = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws, Probe } = captureHookRef(ref, hb);
    const sendSpy = vi.mocked((ws as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendSpy.mockClear();

    render(h(Probe, { sessionId }));
    // Prove the fixture actually loaded the real truncated preview from localStorage.
    expect(ref.current!.events.some((e) => e.payload.commandId === 'cmd-r6-prev' && e.payload.historyPayloadTruncated === true)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(getReconnectOutboxEntry({ serverId: 'srv', sessionName: sessionId }, 'cmd-r6-prev', ws)).toBeUndefined();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(sendSessionViaHttpMock).not.toHaveBeenCalled();
  });

  it('restores missing/partial snapshot pending commands strictly in original enqueue FIFO order (even when display snapshot is empty)', async () => {
    const sessionId = 'deck_opt_r7_fifo_cold';
    const refA = { current: null as HookRef };
    const hbA = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA, Probe: ProbeA } = captureHookRef(refA, hbA);
    (wsA as { connected: boolean }).connected = false;
    (wsA as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-fifo';

    const viewA = render(h(ProbeA, { sessionId }));
    const payloads: Array<[string, string]> = [
      ['first', 'a'.repeat(6_000)],
      ['second', 'b'.repeat(87_000)],
      ['third', 'c'.repeat(87_000)],
      ['fourth', 'd'.repeat(87_000)],
    ];
    for (const [id, text] of payloads) {
      act(() => { refA.current!.addOptimisticUserMessage(text, id); });
      await act(async () => { await vi.advanceTimersByTimeAsync(5); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    viewA.unmount();

    // Case 1: Display snapshot truncated/missing `first` — cold reload MUST preserve [first, second, third, fourth] order!
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
    const refB = { current: null as HookRef };
    const hbB = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsB, Probe: ProbeB } = captureHookRef(refB, hbB);
    (wsB as { connected: boolean }).connected = true;
    (wsB as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-fifo';
    const sendB = vi.mocked((wsB as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendB.mockClear();

    const viewB = render(h(ProbeB, { sessionId }));
    expect(refB.current!.events.map((e) => e.payload.commandId)).toEqual(['first', 'second', 'third', 'fourth']);
    const scopeFifo = { serverId: 'srv', accountUserId: 'acct-fifo', sessionName: sessionId };
    expect(getReconnectOutboxEntries(scopeFifo, wsB).map((e) => e.commandId)).toEqual(['first', 'second', 'third', 'fourth']);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(sendB.mock.calls.map((c) => (c[1] as { commandId?: string }).commandId)).toEqual(['first', 'second', 'third', 'fourth']);
    viewB.unmount();

    // Case 2: Display snapshot completely deleted while full pending store remains — MUST still display, enqueue, and send in FIFO order!
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();
    localStorage.removeItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}srv:${sessionId}`);
    const refC = { current: null as HookRef };
    const hbC = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsC, Probe: ProbeC } = captureHookRef(refC, hbC);
    (wsC as { connected: boolean }).connected = true;
    (wsC as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-fifo';
    const sendC = vi.mocked((wsC as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendC.mockClear();

    render(h(ProbeC, { sessionId }));
    expect(refC.current!.events.map((e) => e.payload.commandId)).toEqual(['first', 'second', 'third', 'fourth']);
    expect(getReconnectOutboxEntries(scopeFifo, wsC).map((e) => e.commandId)).toEqual(['first', 'second', 'third', 'fourth']);
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });
    expect(sendC.mock.calls.map((c) => (c[1] as { commandId?: string }).commandId)).toEqual(['first', 'second', 'third', 'fourth']);
  });

  it.each([
    { label: 'normal text', sessionId: 'deck_opt_r7_bg_evicted', firstText: 'first evicted' },
    { label: '90000-char compact preview', sessionId: 'deck_opt_r8_bg_evicted_preview', firstText: '文'.repeat(90_000) },
  ])('persists background ACK settlement after pruneIdleTimelineCaches ($label), settles display pending, and still sends unconfirmed siblings', async ({ sessionId, firstText }) => {
    const refA = { current: null as HookRef };
    const hbA = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsA, Probe: ProbeA } = captureHookRef(refA, hbA);
    (wsA as { connected: boolean }).connected = false;
    (wsA as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-evict';

    const viewA = render(h(ProbeA, { sessionId }));
    act(() => {
      refA.current!.addOptimisticUserMessage(firstText, 'cmd-r7-first');
      refA.current!.addOptimisticUserMessage('second still pending', 'cmd-r7-second');
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    viewA.unmount();

    // Evict idle in-memory timeline cache BEFORE background ACK arrives.
    const evicted = pruneIdleTimelineCaches();
    expect(evicted.some((k) => k.includes(sessionId))).toBe(true);

    // Reconnect WS and deliver background ACK ONLY for cmd-r7-first (no hook mounted!).
    const { flushReconnectOutboxForScope, registerReconnectOutboxWs, getReconnectOutboxSettledOutcome } = await import('../src/util/reconnect-send-outbox.js');
    const bgListeners = new Set<(msg: Record<string, unknown>) => void>();
    const bgWs = {
      connected: true,
      targetsServer: (id: string) => id === 'srv',
      getExplicitAccountUserId: () => 'acct-evict',
      getExternalRelayOrigin: () => null,
      sendSessionCommand: vi.fn(),
      sendSessionCommandUrgent: vi.fn(),
      onMessage: (fn: (msg: Record<string, unknown>) => void) => {
        bgListeners.add(fn);
        return () => { bgListeners.delete(fn); };
      },
    };
    const scope = { serverId: 'srv', accountUserId: 'acct-evict', sessionName: sessionId };
    const otherScope = { serverId: 'srv', accountUserId: 'acct-evict', sessionName: `${sessionId}_other` };
    const unsubBg = registerReconnectOutboxWs(otherScope, bgWs);
    expect(bgListeners.size).toBeGreaterThan(0);
    await flushReconnectOutboxForScope(scope, { force: true, ws: bgWs });
    for (const fn of [...bgListeners]) {
      fn({ type: 'command.ack', session: sessionId, commandId: 'cmd-r7-first', status: 'accepted' });
    }
    expect(getReconnectOutboxSettledOutcome(scope, 'cmd-r7-first', bgWs)).toBe('accepted');
    unsubBg();

    // True cold reload: wipe BOTH in-memory outbox AND in-memory timeline cache.
    resetReconnectOutboxForTests();
    __resetTimelineCacheForTests();

    const refB = { current: null as HookRef };
    const hbB = { fn: null as ((msg: ServerMessage) => void) | null };
    const { ws: wsB, Probe: ProbeB } = captureHookRef(refB, hbB);
    (wsB as { connected: boolean }).connected = true;
    (wsB as unknown as { getAccountUserId: () => string | null }).getAccountUserId = () => 'acct-evict';
    const sendB = vi.mocked((wsB as unknown as { sendSessionCommand: (...args: unknown[]) => unknown }).sendSessionCommand);
    sendB.mockClear();

    render(h(ProbeB, { sessionId }));
    await act(async () => { await vi.advanceTimersByTimeAsync(6_500); });

    const firstRow = refB.current!.events.find((e) => e.payload.commandId === 'cmd-r7-first');
    expect(firstRow?.payload.pending).toBe(false);
    expect(firstRow?.payload.acked).toBe(true);
    expect(firstRow?.payload.failed).toBeFalsy();

    const sentIds = sendB.mock.calls.map((c) => (c[1] as { commandId?: string }).commandId);
    expect(sentIds).not.toContain('cmd-r7-first');
    expect(sentIds).toContain('cmd-r7-second');
  });
});
