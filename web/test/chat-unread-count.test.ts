import { describe, expect, it } from 'vitest';
import {
  extractUnreadHeadBoundaryIds,
  findPrependedPrefixEndIndex,
  getFinalUnreadTextEntries,
  getFinalUnreadTextEventIds,
} from '../src/chat-unread-count.js';
import type { TimelineEvent } from '../src/ws-client.js';

function ev(overrides: Partial<TimelineEvent> & { eventId: string; type: string }): TimelineEvent {
  return {
    sessionId: 'deck_test_brain',
    ts: 1000,
    epoch: 1,
    seq: 1,
    source: 'daemon',
    confidence: 'high',
    payload: {},
    ...overrides,
  } as TimelineEvent;
}

const deps = {
  getDisplayText: (event: TimelineEvent) => String(event.payload.text ?? ''),
  isTaskPairNotification: (event: TimelineEvent) => event.payload.isTaskPairNotice === true,
};

describe('getFinalUnreadTextEventIds', () => {
  it('counts only finalized non-empty assistant.text replies and excludes tools, thinking, and system events', () => {
    const events: TimelineEvent[] = [
      ev({ eventId: 't-1', type: 'assistant.thinking', payload: { text: 'thinking...' } }),
      ev({ eventId: 'tc-1', type: 'tool.call', payload: { toolName: 'Bash' } }),
      ev({ eventId: 'tr-1', type: 'tool.result', payload: { output: 'ok' } }),
      ev({ eventId: 'fc-1', type: 'file.change', payload: { path: 'a.ts' } }),
      ev({ eventId: 'ss-1', type: 'session.state', payload: { state: 'running' } }),
      ev({ eventId: 'as-1', type: 'agent.status', payload: { status: 'busy' } }),
      ev({ eventId: 'uu-1', type: 'usage.update', payload: { tokens: 120 } }),
      ev({ eventId: 'ca-1', type: 'command.ack', payload: { ok: true } }),
      ev({ eventId: 'mc-1', type: 'memory.context', payload: { items: [] } }),
      ev({ eventId: 'tp-1', type: 'task.pair', payload: { status: 'working' } }),
      ev({ eventId: 'aq-1', type: 'ask.question', payload: { question: 'pick one' } }),
      ev({ eventId: 'u-1', type: 'user.message', payload: { text: 'hello' } }),
      ev({ eventId: 'a-hidden', type: 'assistant.text', hidden: true, payload: { text: 'secret' } }),
      ev({ eventId: 'a-auto', type: 'assistant.text', payload: { text: 'heartbeat', automation: true } }),
      ev({ eventId: 'a-notice', type: 'assistant.text', payload: { text: 'pair notice', isTaskPairNotice: true } }),
      ev({ eventId: 'a-empty', type: 'assistant.text', payload: { text: '   ' } }),
      ev({ eventId: 'a-final-1', type: 'assistant.text', payload: { text: 'First reply' } }),
      ev({ eventId: 'a-final-2', type: 'assistant.text', payload: { text: 'Second reply', streaming: false, pending: false } }),
    ];

    expect(getFinalUnreadTextEventIds(events, deps)).toEqual(['a-final-1', 'a-final-2']);
  });

  it('excludes in-flight streaming/pending chunks and counts exactly once upon final update', () => {
    const streamingDeltas = Array.from({ length: 12 }, (_, idx) =>
      ev({
        eventId: 'a-stream',
        type: 'assistant.text',
        ts: 1000 + idx,
        payload: { text: `chunk ${idx}`, streaming: true },
      }),
    );
    expect(getFinalUnreadTextEventIds(streamingDeltas, deps)).toEqual([]);

    const pending = [
      ev({ eventId: 'a-stream', type: 'assistant.text', payload: { text: 'pending', pending: true } }),
    ];
    expect(getFinalUnreadTextEventIds(pending, deps)).toEqual([]);

    const finalized = [
      ...streamingDeltas,
      ev({ eventId: 'a-stream', type: 'assistant.text', ts: 2000, payload: { text: 'Final text', streaming: false } }),
    ];
    expect(getFinalUnreadTextEventIds(finalized, deps)).toEqual(['a-stream']);
  });

  it('respects the latest occurrence when an eventId reverts to streaming or becomes empty', () => {
    const events: TimelineEvent[] = [
      ev({ eventId: 'a-1', type: 'assistant.text', payload: { text: 'done', streaming: false } }),
      ev({ eventId: 'a-1', type: 'assistant.text', payload: { text: 're-streaming', streaming: true } }),
      ev({ eventId: 'a-2', type: 'assistant.text', payload: { text: 'non-empty' } }),
      ev({ eventId: 'a-2', type: 'assistant.text', payload: { text: '' } }),
    ];
    expect(getFinalUnreadTextEventIds(events, deps)).toEqual([]);
  });

  it('excludes marker-only assistant.text whose projected display text is empty', () => {
    const events: TimelineEvent[] = [
      ev({ eventId: 'a-marker', type: 'assistant.text', payload: { text: '<!-- IMCODES_TASK STARTED tsk_1 -->' } }),
      ev({ eventId: 'a-real', type: 'assistant.text', payload: { text: 'Visible answer' } }),
    ];
    expect(getFinalUnreadTextEventIds(events, {
      getDisplayText: (e) => String(e.payload.text ?? '').replace(/<!--[\s\S]*?-->/g, ''),
      isTaskPairNotification: () => false,
    })).toEqual(['a-real']);
  });

  it('locates prepended history prefixes without swallowing simultaneous tail arrivals or streaming completions', () => {
    const prev = [
      ev({ eventId: 'evt-20', type: 'user.message', payload: { text: 'u20' } }),
      ev({ eventId: 'evt-21', type: 'assistant.text', payload: { text: 'a21', streaming: true } }),
      ev({ eventId: 'evt-22', type: 'assistant.text', payload: { text: 'a22' } }),
    ];
    const headIds = extractUnreadHeadBoundaryIds(prev);
    expect(headIds).toEqual(['evt-20', 'evt-21', 'evt-22']);

    const next = [
      ev({ eventId: 'evt-18', type: 'user.message', payload: { text: 'u18' } }),
      ev({ eventId: 'evt-19', type: 'assistant.text', payload: { text: 'a19' } }),
      ev({ eventId: 'evt-20', type: 'user.message', payload: { text: 'u20' } }),
      ev({ eventId: 'evt-21', type: 'assistant.text', payload: { text: 'a21 final', streaming: false } }),
      ev({ eventId: 'evt-22', type: 'assistant.text', payload: { text: 'a22' } }),
      ev({ eventId: 'evt-23', type: 'assistant.text', payload: { text: 'a23 new' } }),
    ];
    const prefixEnd = findPrependedPrefixEndIndex(next, headIds);
    expect(prefixEnd).toBe(2);

    const entries = getFinalUnreadTextEntries(next, deps);
    expect(entries.filter((e) => e.index < prefixEnd).map((e) => e.eventId)).toEqual(['evt-19']);
    expect(entries.filter((e) => e.index >= prefixEnd).map((e) => e.eventId)).toEqual(['evt-21', 'evt-22', 'evt-23']);

    // Complete replacement finds no shared head boundary and returns 0.
    expect(findPrependedPrefixEndIndex([ev({ eventId: 'x-1', type: 'assistant.text', payload: { text: 'x' } })], headIds)).toBe(0);
    // First event removed still anchors cleanly on the second boundary eventId.
    expect(findPrependedPrefixEndIndex(next.filter((e) => e.eventId !== 'evt-20'), headIds)).toBe(2);
  });
});
