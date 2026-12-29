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

  it('never exceeds maxTotalEvents or evicts text when budget is exhausted by text rows (including interleaved zero budget)', () => {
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

    // Interleaved history (>2 text/tool transitions) with maxTotalEvents=0 MUST return [].
    const interleaved: TimelineEvent[] = [
      makeEvent('i-text-1', 'user.message', 1, 1, { text: 'hi' }),
      makeEvent('i-tool-1', 'tool.call', 2, 2, { tool: 'a' }),
      makeEvent('i-text-2', 'assistant.text', 3, 3, { text: 'ok' }),
      makeEvent('i-tool-2', 'tool.call', 4, 4, { tool: 'b' }),
      makeEvent('i-text-3', 'assistant.text', 5, 5, { text: 'done' }),
    ];
    expect(mergeTimelineEventsWithTextPriority(interleaved, [], 0, 0, 0)).toEqual([]);
  });

  it('retains the earlier plausible token snapshot even when a newer bogus (>1.05x) or model-only usage.update sits in the tail', () => {
    const existing: TimelineEvent[] = [
      makeEvent('user-1', 'user.message', 10, 1, { text: 'Start' }),
      makeEvent('usage-valid', 'usage.update', 20, 2, {
        inputTokens: 150_000,
        cacheTokens: 25_000,
        contextWindow: 1_000_000,
        model: 'gemini-3-pro',
      }),
    ];
    const burst: TimelineEvent[] = [];
    for (let i = 0; i < 350; i += 1) {
      burst.push(makeEvent(`tool-${i}`, i % 2 === 0 ? 'tool.call' : 'tool.result', 100 + i, 10 + i, { tool: 'read' }));
    }
    // Tail contains BOTH a bogus >1.05x token snapshot AND a model-only metadata frame.
    burst.push(makeEvent('usage-bogus-tail', 'usage.update', 500, 500, {
      inputTokens: 1_200_000,
      cacheTokens: 0,
      contextWindow: 1_000_000,
    }));
    burst.push(makeEvent('usage-model-only-tail', 'usage.update', 501, 501, {
      model: 'gemini-3.5-pro',
      contextWindow: 1_000_000,
    }));

    // Grouped branch
    const grouped = mergeTimelineEventsWithTextPriority(existing, burst, 300, 300, 300);
    expect(grouped.length).toBeLessThanOrEqual(300);
    expect(grouped.some((e) => e.eventId === 'usage-valid')).toBe(true);
    expect(grouped.some((e) => e.eventId === 'usage-model-only-tail')).toBe(true);

    // Interleaved branch (>2 transitions)
    const interleaved: TimelineEvent[] = [
      makeEvent('iu-valid', 'usage.update', 10, 1, {
        inputTokens: 120_000,
        cacheTokens: 30_000,
        contextWindow: 1_000_000,
      }),
    ];
    let seq = 2;
    for (let i = 0; i < 180; i += 1) {
      interleaved.push(makeEvent(`it-${i}`, 'assistant.text', 20 + i * 2, seq++, { text: `t${i}` }));
      interleaved.push(makeEvent(`ic-${i}`, 'tool.call', 21 + i * 2, seq++, { tool: 'c' }));
    }
    interleaved.push(makeEvent('iu-model-only', 'usage.update', 999, seq++, { model: 'gemini-3.5-pro' }));
    const interleavedMerged = mergeTimelineEventsWithTextPriority(interleaved, [], 300, 300, 300);
    expect(interleavedMerged.length).toBeLessThanOrEqual(300);
    expect(interleavedMerged.some((e) => e.eventId === 'iu-valid')).toBe(true);
    expect(interleavedMerged.some((e) => e.eventId === 'iu-model-only')).toBe(true);
  });

  it('counterexample (R3 P0 #3): shares resolveContextWindow plausibility so sourceless gemini-4-flash 1.2M/2M tail does not evict valid 160k, while provider-sourced 2M tail is kept', () => {
    const existing: TimelineEvent[] = [
      makeEvent('u-valid-160k', 'usage.update', 10, 1, {
        inputTokens: 160_000,
        cacheTokens: 40_000,
        contextWindow: 1_000_000,
        model: 'gemini-4-flash',
      }),
    ];
    const burst: TimelineEvent[] = [];
    for (let i = 0; i < 350; i += 1) {
      burst.push(makeEvent(`t-${i}`, i % 2 === 0 ? 'tool.call' : 'tool.result', 100 + i, 10 + i, { tool: 'read' }));
    }

    // Legacy sourceless frame: gemini-4-flash infers 1M, so 1.2M > 1.05M -> implausible.
    const sourcelessTail = makeEvent('u-sourceless-bogus', 'usage.update', 500, 500, {
      inputTokens: 1_200_000,
      cacheTokens: 0,
      contextWindow: 2_000_000,
      model: 'gemini-4-flash',
    });
    const trimmedSourceless = mergeTimelineEventsWithTextPriority(existing, [...burst, sourcelessTail], 300, 300, 300);
    expect(trimmedSourceless.length).toBeLessThanOrEqual(300);
    expect(trimmedSourceless.some((e) => e.eventId === 'u-valid-160k')).toBe(true);

    // Same numbers WITH authoritative contextWindowSource: 'provider' -> plausible (1.2M <= 2.1M).
    const providerTail = makeEvent('u-provider-valid', 'usage.update', 500, 500, {
      inputTokens: 1_200_000,
      cacheTokens: 0,
      contextWindow: 2_000_000,
      contextWindowSource: 'provider',
      model: 'gemini-4-flash',
    });
    const trimmedProvider = mergeTimelineEventsWithTextPriority(existing, [...burst, providerTail], 300, 300, 300);
    expect(trimmedProvider.length).toBeLessThanOrEqual(300);
    expect(trimmedProvider.some((e) => e.eventId === 'u-provider-valid')).toBe(true);
    expect(trimmedProvider.some((e) => e.eventId === 'u-valid-160k')).toBe(false);
  });
});
