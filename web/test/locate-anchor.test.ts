import { describe, expect, it } from 'vitest';
import {
  buildLocateCandidateChain,
  computeRawSourceRevealLimit,
  computeRevealRenderItemLimit,
  createFallbackLocateState,
  decideFallbackLocateAction,
  findNearestVisibleEventByTimestamp,
  isLowSignalTopicAnchorId,
  viewItemMatchesEventId,
} from '../src/timeline/locate-anchor.js';
import { resolveRecentTopicJumpTarget } from '../src/recent-topic-navigation.js';
import { TASK_PAIR_AUTOMATION_KIND } from '@shared/task-pair.js';
import type { RecentTopicRecord } from '@shared/recent-topics.js';

function makeTopic(overrides: Partial<RecentTopicRecord> = {}): RecentTopicRecord {
  return {
    id: 'topic-1',
    userId: 'u1',
    serverId: 'srv-1',
    serverName: 'Server 1',
    sessionName: 'deck_cd_brain',
    mainSessionName: 'deck_cd_brain',
    projectName: 'cd',
    title: 'Test topic',
    summary: 'Summary',
    status: 'active',
    keywords: [],
    startEventId: 'ev-start',
    startEventTs: 1_000,
    endEventId: 'ev-end',
    endEventTs: 2_000,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('locate-anchor helpers', () => {
  it('classifies legacy low-signal topic anchor prefixes', () => {
    expect(isLowSignalTopicAnchorId('transport-tool:abc')).toBe(true);
    expect(isLowSignalTopicAnchorId('task-pair-nudge:123')).toBe(true);
    expect(isLowSignalTopicAnchorId('user-msg-1')).toBe(false);
    expect(isLowSignalTopicAnchorId(null)).toBe(false);
  });

  it('resolveRecentTopicJumpTarget prioritizes start anchor, promotes clean end over dirty start, and preserves fallback', () => {
    const clean = resolveRecentTopicJumpTarget(makeTopic(), 'zh-CN')!;
    expect(clean).toMatchObject({
      eventId: 'ev-start',
      eventTs: 1_000,
      fallbackEventId: 'ev-end',
      fallbackEventTs: 2_000,
      allowTimestampFallback: true,
      canLocate: true,
    });

    const dirtyStart = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'transport-tool:call-1',
      startEventTs: 1_000,
      endEventId: 'ev-final',
      endEventTs: 2_500,
    }), 'en')!;
    expect(dirtyStart).toMatchObject({
      eventId: 'ev-final',
      eventTs: 2_500,
      fallbackEventId: 'transport-tool:call-1',
      fallbackEventTs: 1_000,
      allowTimestampFallback: true,
      canLocate: true,
    });

    const nudgeStart = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'task-pair-nudge:n1',
      startEventTs: 1_000,
      endEventId: 'ev-final',
      endEventTs: 2_500,
    }), 'en')!;
    expect(nudgeStart.eventId).toBe('ev-final');
    expect(nudgeStart.fallbackEventId).toBe('task-pair-nudge:n1');

    const bothDirty = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'transport-tool:a',
      startEventTs: 1_000,
      endEventId: 'transport-tool:b',
      endEventTs: 2_000,
    }), 'en')!;
    expect(bothDirty.eventId).toBe('transport-tool:a');
    expect(bothDirty.fallbackEventId).toBe('transport-tool:b');

    const onlyEnd = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: null,
      startEventTs: null,
      endEventId: 'ev-end',
      endEventTs: 3_000,
    }), 'en')!;
    expect(onlyEnd.eventId).toBe('ev-end');
    expect(onlyEnd.fallbackEventId).toBeNull();
    expect(onlyEnd.fallbackEventTs).toBeNull();

    const sameAnchor = resolveRecentTopicJumpTarget(makeTopic({
      startEventId: 'ev-same',
      startEventTs: 1_000,
      endEventId: 'ev-same',
      endEventTs: 1_000,
    }), 'en')!;
    expect(sameAnchor.fallbackEventId).toBeNull();
    expect(sameAnchor.fallbackEventTs).toBeNull();
  });

  it('matches presentation items across key, event, eventIds, toolEvents, and linkedEvents', () => {
    const item = {
      key: 'tg:1',
      type: 'tool-group',
      toolEvents: [{ eventId: 'transport-tool:mid-1' }],
      linkedEvents: [{ eventId: 'mem:link-1' }],
    };
    expect(viewItemMatchesEventId(item, 'tg:1')).toBe(true);
    expect(viewItemMatchesEventId(item, 'transport-tool:mid-1')).toBe(true);
    expect(viewItemMatchesEventId(item, 'mem:link-1')).toBe(true);
    expect(viewItemMatchesEventId(item, 'other')).toBe(false);
    expect(computeRevealRenderItemLimit([item, { key: 'a' }, { key: 'b' }], 'transport-tool:mid-1', 1)).toBe(3);
  });

  it('computes one-shot raw-source reveal limits for far-history anchors (>2,000 events)', () => {
    const raw = Array.from({ length: 2_857 }, (_, i) => ({ eventId: `ev-${i}` }));
    const limit = computeRawSourceRevealLimit(raw, 'ev-10', 100, 2_457, 100, 16);
    expect(limit).toBe(2_857);
    expect(computeRawSourceRevealLimit(raw, 'ev-2850', 100, 2_457, 100, 16)).toBe(100);
    expect(computeRawSourceRevealLimit(raw, 'missing', 100, 2_457, 100, 16)).toBe(100);
  });

  it('selects nearest readable conversation message over tool/automation events and tie-breaks earlier', () => {
    const events = [
      { eventId: 'u1', type: 'user.message', ts: 900, payload: { text: 'hello' } },
      { eventId: 'tool-at-ts', type: 'tool.result', ts: 1_000, payload: {} },
      { eventId: 'auto-at-ts', type: 'user.message', ts: 1_000, payload: { text: 'nudge', automation: true, automationKind: TASK_PAIR_AUTOMATION_KIND } },
      { eventId: 'a-after', type: 'assistant.text', ts: 1_100, payload: { text: 'world' } },
      { eventId: 'mem-at-ts', type: 'memory.context', ts: 1_000, payload: {} },
    ];
    expect(findNearestVisibleEventByTimestamp(events, 1_000)?.eventId).toBe('u1');
    expect(findNearestVisibleEventByTimestamp(events, 1_050)?.eventId).toBe('a-after');
    expect(findNearestVisibleEventByTimestamp(events, 1_000, { skipEventIds: new Set(['u1', 'a-after']) })?.eventId).toBe('tool-at-ts');
    expect(findNearestVisibleEventByTimestamp([], 1_000)).toBeNull();
  });

  it('decideFallbackLocateAction handles wait -> fetch -> widen -> reveal -> fallback -> fail cleanly', () => {
    const req = {
      eventId: 'primary-missing',
      eventTs: 1_000,
      fallbackEventId: 'fallback-ok',
      fallbackEventTs: 2_000,
    };
    const state = createFallbackLocateState('r1', 'srv:sess');
    const base = {
      req,
      state,
      rawEvents: [{ eventId: 'recent', type: 'assistant.text', ts: 9_000, payload: { text: 'tail' } }],
      viewItems: [{ key: 'recent', event: { eventId: 'recent' } }],
      effectiveRenderLimit: 100,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: true,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      canLoadContext: true,
      isTimestampCovered: () => false,
    };

    // Waits while initial load is in flight and no candidate exists in rawEvents.
    expect(decideFallbackLocateAction(base)).toEqual({ kind: 'wait' });

    // Once loaded, fetches primary ID with its paired timestamp.
    expect(decideFallbackLocateAction({ ...base, loading: false })).toEqual({
      kind: 'fetch',
      eventId: 'primary-missing',
      eventTs: 1_000,
    });

    // After primary fetch fails/misses, fetches fallback ID.
    state.attemptedIds.add('primary-missing');
    state.attemptedTimestamps.add(1_000);
    expect(decideFallbackLocateAction({ ...base, loading: false })).toEqual({
      kind: 'fetch',
      eventId: 'fallback-ok',
      eventTs: 2_000,
    });

    // Once fallback is merged far outside windowStartIndex, widens in one shot.
    const farRaw = [
      { eventId: 'fallback-ok', type: 'assistant.text', ts: 2_000, payload: { text: 'old' } },
      ...Array.from({ length: 1_500 }, (_, i) => ({ eventId: `ev-${i}`, type: 'assistant.text', ts: 3_000 + i, payload: { text: `m${i}` } })),
    ];
    expect(decideFallbackLocateAction({
      ...base,
      loading: false,
      rawEvents: farRaw,
      windowStartIndex: 1_200,
      hiddenRenderedItemCount: 1,
    })).toEqual({ kind: 'widen', nextLimit: 1_501 });

    // Once widened and present in viewItems, reveals directly.
    expect(decideFallbackLocateAction({
      ...base,
      loading: false,
      rawEvents: farRaw,
      viewItems: [{ key: 'fallback-ok', event: { eventId: 'fallback-ok' } }],
      effectiveRenderLimit: 1_501,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
    })).toEqual({ kind: 'reveal', eventId: 'fallback-ok', eventTs: 2_000 });

    // If all fetches failed and no timestamp is covered/bracketed, fails cleanly.
    const emptyState = createFallbackLocateState('r2', 'srv:sess');
    emptyState.attemptedIds.add('primary-missing');
    emptyState.attemptedIds.add('fallback-ok');
    emptyState.attemptedTimestamps.add(1_000);
    emptyState.attemptedTimestamps.add(2_000);
    expect(decideFallbackLocateAction({
      ...base,
      state: emptyState,
      loading: false,
      rawEvents: [],
      viewItems: [],
      hasOlderHistory: false,
    })).toEqual({ kind: 'fail' });
  });

  it('deduplicates candidate IDs and timestamps in buildLocateCandidateChain', () => {
    expect(buildLocateCandidateChain({
      eventId: '  ev-1 ',
      eventTs: 100,
      fallbackEventId: 'ev-1',
      fallbackEventTs: 100,
    })).toEqual({
      idCandidates: [{ eventId: 'ev-1', eventTs: 100 }],
      fallbackTimestamps: [100],
    });
  });

  it('does NOT treat an uncovered gap between disjoint loadedTimelineRanges as bracketed', () => {
    const disjoint = [
      { eventId: 'edge-old', type: 'user.message', ts: 1, payload: { text: 'very old' } },
      { eventId: 'edge-new', type: 'user.message', ts: 300_000, payload: { text: 'recent' } },
    ];
    const state = createFallbackLocateState('r-gap', 'srv:sess');
    const action = decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state,
      rawEvents: disjoint,
      viewItems: disjoint.map((ev) => ({ key: ev.eventId, event: { eventId: ev.eventId } })),
      effectiveRenderLimit: 100,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      hasLoadedRangeInfo: true,
      canLoadContext: true,
      isTimestampCovered: () => false,
    });
    expect(action).toEqual({ kind: 'fetch', eventId: null, eventTs: 100_000 });

    // Even after fetch fails, never snap to unrelated far edge event at ts=1.
    state.attemptedTimestamps.add(100_000);
    expect(decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state,
      rawEvents: disjoint,
      viewItems: disjoint.map((ev) => ({ key: ev.eventId, event: { eventId: ev.eventId } })),
      effectiveRenderLimit: 100,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      hasLoadedRangeInfo: true,
      canLoadContext: true,
      isTimestampCovered: () => false,
    })).toEqual({ kind: 'fail' });
  });

  it('handles 2,857 dense hidden tool.result events in O(N) without stalling', () => {
    const denseTools = Array.from({ length: 2_857 }, (_, i) => ({
      eventId: `tool-${i}`,
      type: 'tool.result',
      ts: 99_000 + i,
      payload: {},
    }));
    const state = createFallbackLocateState('r-dense', 'srv:sess');
    const started = performance.now();
    const action = decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state,
      rawEvents: denseTools,
      viewItems: [],
      effectiveRenderLimit: 5_000,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: false,
      hasLoadedRangeInfo: false,
      canLoadContext: false,
      isTimestampCovered: () => false,
    });
    const elapsedMs = performance.now() - started;
    expect(action).toEqual({ kind: 'fail' });
    expect(elapsedMs).toBeLessThan(200);

    // Mix of 2,856 hidden tool.result rows + 1 visible user.message selects the visible row in one pass.
    const mixed = [...denseTools];
    mixed[500] = { eventId: 'visible-user', type: 'user.message', ts: 99_500, payload: { text: 'real' } };
    const startedMixed = performance.now();
    const mixedAction = decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state: createFallbackLocateState('r-mixed', 'srv:sess'),
      rawEvents: mixed,
      viewItems: [{ key: 'visible-user', event: { eventId: 'visible-user' } }],
      effectiveRenderLimit: 5_000,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: false,
      hasLoadedRangeInfo: false,
      canLoadContext: false,
      isTimestampCovered: () => false,
    });
    expect(mixedAction).toEqual({ kind: 'reveal', eventId: 'visible-user', eventTs: 99_500 });
    expect(performance.now() - startedMixed).toBeLessThan(200);
  });

  it('widens to a closer out-of-window message instead of settling for the visible tail edge', () => {
    const messages = Array.from({ length: 2_857 }, (_, i) => ({
      eventId: `e${i}`,
      type: 'user.message',
      ts: 100_000 + i * 1_000,
      payload: { text: `msg ${i}` },
    }));
    const tailViewItems = messages.slice(2_757).map((ev) => ({
      key: ev.eventId,
      event: { eventId: ev.eventId },
    }));

    // Timestamp-only request matching e0 (outside windowStartIndex=2757) while e2757 is visible at tail edge.
    const state = createFallbackLocateState('r-tail-edge', 'srv:sess');
    expect(decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state,
      rawEvents: messages,
      viewItems: tailViewItems,
      effectiveRenderLimit: 100,
      windowStartIndex: 2_757,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      hasLoadedRangeInfo: true,
      canLoadContext: true,
      isTimestampCovered: () => true,
    })).toEqual({ kind: 'widen', nextLimit: 2_857 });

    // After widening, e0 is visible and revealed directly.
    expect(decideFallbackLocateAction({
      req: { eventId: null, eventTs: 100_000 },
      state,
      rawEvents: messages,
      viewItems: messages.map((ev) => ({ key: ev.eventId, event: { eventId: ev.eventId } })),
      effectiveRenderLimit: 2_857,
      windowStartIndex: 0,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      hasLoadedRangeInfo: true,
      canLoadContext: true,
      isTimestampCovered: () => true,
    })).toEqual({ kind: 'reveal', eventId: 'e0', eventTs: 100_000 });

    // Missing exact ID whose context fetch already returned nearby events at head (outside tail window):
    // must widen to e0 rather than snapping to visible tail edge e2757.
    const missingState = createFallbackLocateState('r-missing-head', 'srv:sess');
    missingState.attemptedIds.add('transport-tool:gone');
    missingState.attemptedTimestamps.add(100_000);
    missingState.loadedTimestamps.add(100_000);
    expect(decideFallbackLocateAction({
      req: { eventId: 'transport-tool:gone', eventTs: 100_000 },
      state: missingState,
      rawEvents: messages,
      viewItems: tailViewItems,
      effectiveRenderLimit: 100,
      windowStartIndex: 2_757,
      hiddenRenderedItemCount: 0,
      renderIncrement: 100,
      loading: false,
      isBootstrapInFlight: false,
      hasOlderHistory: true,
      hasLoadedRangeInfo: true,
      canLoadContext: true,
      isTimestampCovered: () => true,
    })).toEqual({ kind: 'widen', nextLimit: 2_857 });
  });
});
