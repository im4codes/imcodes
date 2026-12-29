import { describe, expect, it } from 'vitest';
import { mergeTimelineEventsWithTextPriority } from '../../src/shared/timeline/merge.js';
import type { TimelineEvent } from '../../src/shared/timeline/types.js';

function makeEvent(
  eventId: string,
  type: TimelineEvent['type'],
  ts: number,
  seq: number,
  payload: Record<string, unknown> = {},
): TimelineEvent {
  return {
    eventId,
    sessionId: 'deck_test_brain',
    ts,
    seq,
    epoch: 1,
    source: 'daemon',
    confidence: 'high',
    type,
    payload,
  } as TimelineEvent;
}

describe('mergeTimelineEventsWithTextPriority usage.update retention', () => {
  it('retains the latest usage.update across a 400-event grouped tool burst without exceeding maxTotalEvents', () => {
    const existing: TimelineEvent[] = [
      makeEvent('user-1', 'user.message', 100, 1, { text: 'Start task' }),
      makeEvent('asst-1', 'assistant.text', 110, 2, { text: 'Working on it' }),
      makeEvent('usage-1', 'usage.update', 120, 3, {
        inputTokens: 140_000,
        cacheTokens: 20_000,
        contextWindow: 1_000_000,
        model: 'gemini-3-pro',
      }),
    ];
    const burst: TimelineEvent[] = [];
    for (let i = 0; i < 400; i += 1) {
      burst.push(makeEvent(`tool-${i}`, i % 2 === 0 ? 'tool.call' : 'tool.result', 200 + i, 10 + i, { tool: 'exec' }));
    }

    const merged = mergeTimelineEventsWithTextPriority(existing, burst, 300, 300, 300);
    expect(merged.length).toBeLessThanOrEqual(300);
    expect(merged.some((e) => e.eventId === 'user-1')).toBe(true);
    expect(merged.some((e) => e.eventId === 'asst-1')).toBe(true);
    expect(merged.some((e) => e.eventId === 'usage-1')).toBe(true);
    // Monotonic (ts, seq) ordering preserved.
    for (let i = 1; i < merged.length; i += 1) {
      const prev = merged[i - 1]!;
      const curr = merged[i]!;
      expect(prev.ts < curr.ts || (prev.ts === curr.ts && prev.seq <= curr.seq)).toBe(true);
    }
  });

  it('retains the latest plausible usage.update across an interleaved tool/text burst while honoring maxTotalEvents and text floor', () => {
    const events: TimelineEvent[] = [
      makeEvent('usage-plausible', 'usage.update', 10, 1, {
        inputTokens: 90_000,
        cacheTokens: 10_000,
        contextWindow: 1_000_000,
      }),
      makeEvent('usage-bogus', 'usage.update', 15, 2, {
        inputTokens: 2_000_000,
        cacheTokens: 0,
        contextWindow: 1_000_000,
      }),
    ];
    let seq = 3;
    for (let i = 0; i < 180; i += 1) {
      events.push(makeEvent(`text-${i}`, 'assistant.text', 100 + i * 2, seq++, { text: `msg ${i}` }));
      events.push(makeEvent(`tool-${i}`, 'tool.call', 101 + i * 2, seq++, { tool: 'read' }));
    }

    const merged = mergeTimelineEventsWithTextPriority(events, [], 300, 300, 300);
    expect(merged.length).toBeLessThanOrEqual(300);
    expect(merged.some((e) => e.eventId === 'usage-plausible')).toBe(true);
    expect(merged.some((e) => e.eventId === 'usage-bogus')).toBe(false);
    for (let i = 1; i < merged.length; i += 1) {
      const prev = merged[i - 1]!;
      const curr = merged[i]!;
      expect(prev.ts < curr.ts || (prev.ts === curr.ts && prev.seq <= curr.seq)).toBe(true);
    }
  });

  it('never exceeds maxTotalEvents or evicts text when budget is exhausted by text rows', () => {
    const events: TimelineEvent[] = [
      makeEvent('usage-old', 'usage.update', 1, 1, {
        inputTokens: 50_000,
        cacheTokens: 0,
        contextWindow: 200_000,
      }),
      makeEvent('text-1', 'assistant.text', 2, 2, { text: 'a' }),
      makeEvent('text-2', 'assistant.text', 3, 3, { text: 'b' }),
      makeEvent('text-3', 'assistant.text', 4, 4, { text: 'c' }),
    ];

    const merged = mergeTimelineEventsWithTextPriority(events, [], 2, 2, 2);
    expect(merged.length).toBe(2);
    expect(merged.map((e) => e.eventId)).toEqual(['text-2', 'text-3']);
    expect(mergeTimelineEventsWithTextPriority(events, [], 0, 0, 0)).toEqual([]);
  });
});
