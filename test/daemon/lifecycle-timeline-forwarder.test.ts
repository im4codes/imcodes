import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTimelineForwarder } from '../../src/daemon/lifecycle.js';
import type { TimelineEvent } from '../../src/daemon/timeline-event.js';
import { isVisibleSessionStatePayload } from '../../shared/session-activity-types.js';
import { TIMELINE_SUPPRESS_PUSH_FIELD } from '../../shared/push-notifications.js';

function makeEvent(
  seq: number,
  type: TimelineEvent['type'],
  payload: Record<string, unknown>,
  sessionId = 'deck_cdn-m_brain',
): TimelineEvent {
  return {
    eventId: `ev-${seq}`,
    sessionId,
    ts: 1000 + seq,
    epoch: 1,
    seq,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
  };
}

describe('createTimelineForwarder — visible session.state live preservation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('forwards stopping (user_cancel) immediately without being overwritten by follow-up idle 1ms later', async () => {
    const sent: TimelineEvent[] = [];
    const forward = createTimelineForwarder({
      serverLink: {
        send: (msg) => {
          if (msg.type === 'timeline.event') sent.push(msg.event as TimelineEvent);
        },
        sendTimelineEvent: (ev) => { sent.push(ev); },
      } as never,
      listSessions: () => [{ name: 'deck_cdn-m_brain', agentType: 'claude-code-sdk' }],
      getLastAssistantText: async () => undefined,
      shouldSuppressIdlePush: () => false,
      coalesceMs: 40,
    });

    forward(makeEvent(6, 'session.state', { state: 'stopping', reason: 'user_cancel' }));
    await vi.advanceTimersByTimeAsync(1);
    forward(makeEvent(7, 'session.state', { state: 'idle' }));

    // stopping is forwarded immediately on emit, before the 40ms coalesce window fires.
    expect(sent.map((e) => e.payload.state)).toEqual(['stopping']);

    await vi.advanceTimersByTimeAsync(40);
    expect(sent.map((e) => e.payload)).toEqual([
      { state: 'stopping', reason: 'user_cancel' },
      { state: 'idle' },
    ]);
  });

  it('clears pending stale running state so it never flushes after stopping', async () => {
    const sent: TimelineEvent[] = [];
    const forward = createTimelineForwarder({
      serverLink: {
        send: (msg) => {
          if (msg.type === 'timeline.event') sent.push(msg.event as TimelineEvent);
        },
        sendTimelineEvent: (ev) => { sent.push(ev); },
      } as never,
      listSessions: () => [{ name: 'deck_cdn-m_brain', agentType: 'claude-code-sdk' }],
      getLastAssistantText: async () => undefined,
      shouldSuppressIdlePush: () => false,
      coalesceMs: 40,
    });

    forward(makeEvent(5, 'session.state', { state: 'running' }));
    await vi.advanceTimersByTimeAsync(1);
    forward(makeEvent(6, 'session.state', { state: 'stopping', reason: 'user_cancel' }));
    await vi.advanceTimersByTimeAsync(50);

    expect(sent.map((e) => e.payload.state)).toEqual(['stopping']);
  });

  it('keeps coalescing high-frequency running -> queued -> idle bursts without visible states', async () => {
    const sent: TimelineEvent[] = [];
    const forward = createTimelineForwarder({
      serverLink: {
        send: (msg) => {
          if (msg.type === 'timeline.event') sent.push(msg.event as TimelineEvent);
        },
        sendTimelineEvent: (ev) => { sent.push(ev); },
      } as never,
      listSessions: () => [{ name: 'deck_cdn-m_brain', agentType: 'claude-code-sdk' }],
      getLastAssistantText: async () => undefined,
      shouldSuppressIdlePush: () => false,
      coalesceMs: 40,
    });

    forward(makeEvent(1, 'session.state', { state: 'queued' }));
    forward(makeEvent(2, 'session.state', { state: 'running' }));
    forward(makeEvent(3, 'session.state', { state: 'idle' }));
    expect(sent).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(40);
    expect(sent.map((e) => e.payload.state)).toEqual(['idle']);
  });

  it('treats error-bearing idle, stopped, and compacting as visible while keeping plain states hidden', () => {
    expect(isVisibleSessionStatePayload({ state: 'stopping', reason: 'user_cancel' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'stopped' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'compacting' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'started' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'starting' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'error' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'idle', error: 'crashed' })).toBe(true);
    expect(isVisibleSessionStatePayload({ state: 'idle' })).toBe(false);
    expect(isVisibleSessionStatePayload({ state: 'running' })).toBe(false);
    expect(isVisibleSessionStatePayload({ state: 'queued' })).toBe(false);
    expect(isVisibleSessionStatePayload({ text: 'synthetic-no-state' })).toBe(false);
  });

  it('attaches suppressPush to ask.question and session.state(permission) only for suppressed task-pair/auto sessions while keeping Brain and post-close manual sessions unsuppressed', async () => {
    const sent: TimelineEvent[] = [];
    let suppressedSessions = new Set<string>(['deck_sub_worker1']);
    const forward = createTimelineForwarder({
      serverLink: {
        send: (msg) => {
          if (msg.type === 'timeline.event') sent.push(msg.event as TimelineEvent);
        },
        sendTimelineEvent: (ev) => { sent.push(ev); },
      } as never,
      listSessions: () => [
        { name: 'deck_cdn-m_brain', agentType: 'claude-code-sdk' },
        { name: 'deck_sub_worker1', agentType: 'codex-sdk' },
      ],
      getLastAssistantText: async () => undefined,
      shouldSuppressIdlePush: (name) => suppressedSessions.has(name),
      coalesceMs: 40,
    });

    // 1. Reused sub-session participating in an active task pair -> ask.question & permission carry suppressPush=true
    forward(makeEvent(1, 'ask.question', { toolUseId: 't1', questions: [{ question: 'Internal question?' }] }, 'deck_sub_worker1'));
    forward(makeEvent(2, 'session.state', { state: 'permission' }, 'deck_sub_worker1'));
    await vi.advanceTimersByTimeAsync(45);
    expect(sent).toHaveLength(2);
    expect(sent[0]!.payload[TIMELINE_SUPPRESS_PUSH_FIELD]).toBe(true);
    expect(sent[1]!.payload[TIMELINE_SUPPRESS_PUSH_FIELD]).toBe(true);

    // 2. Brain session asking the user remains unsuppressed
    forward(makeEvent(3, 'ask.question', { toolUseId: 't2', questions: [{ question: 'Approve release?' }] }, 'deck_cdn-m_brain'));
    forward(makeEvent(4, 'session.state', { state: 'permission' }, 'deck_cdn-m_brain'));
    await vi.advanceTimersByTimeAsync(45);
    expect(sent).toHaveLength(4);
    expect(sent[2]!.payload[TIMELINE_SUPPRESS_PUSH_FIELD]).toBeUndefined();
    expect(sent[3]!.payload[TIMELINE_SUPPRESS_PUSH_FIELD]).toBeUndefined();

    // 3. After the task pair finishes, reused sub-session resumes normal unsuppressed forwarding
    suppressedSessions = new Set<string>();
    forward(makeEvent(5, 'ask.question', { toolUseId: 't3', questions: [{ question: 'Manual sub prompt?' }] }, 'deck_sub_worker1'));
    await vi.advanceTimersByTimeAsync(5);
    expect(sent).toHaveLength(5);
    expect(sent[4]!.payload[TIMELINE_SUPPRESS_PUSH_FIELD]).toBeUndefined();
  });
});
