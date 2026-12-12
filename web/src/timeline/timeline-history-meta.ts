import type { TimelineEvent } from '../ws-client.js';

const TIMELINE_HISTORY_META = Symbol('imcodes.timelineHistoryMeta');
const MAX_RECENT_DELTAS = 32;

export interface TimelineTailDelta {
  readonly seqId: number;
  readonly parentSeqId: number;
  readonly tailStart: number;
}

export interface TimelineHistoryMeta {
  readonly epoch: number;
  readonly seqId: number;
  readonly length: number;
  readonly canonicalOrdered: boolean;
  readonly recentDeltas: readonly TimelineTailDelta[];
}

let nextEpochId = 1;
let nextSeqId = 1;
const fallbackMeta = new WeakMap<readonly TimelineEvent[], TimelineHistoryMeta>();

function setTimelineHistoryMeta(events: readonly TimelineEvent[], meta: TimelineHistoryMeta): void {
  if (Object.isExtensible(events)) {
    Object.defineProperty(events, TIMELINE_HISTORY_META, {
      value: meta,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    return;
  }
  fallbackMeta.set(events, meta);
}

export function getTimelineHistoryMeta(events: readonly TimelineEvent[]): TimelineHistoryMeta | undefined {
  const own = (events as unknown as Record<symbol, TimelineHistoryMeta | undefined>)[TIMELINE_HISTORY_META];
  return own ?? fallbackMeta.get(events);
}

export function isTimelineHistoryCanonicalOrdered(events: readonly TimelineEvent[]): boolean {
  return getTimelineHistoryMeta(events)?.canonicalOrdered === true;
}

/**
 * Mark an event array as a fresh timeline baseline (initial seed, session reset,
 * prepend, deletion, or arbitrary full merge).
 * `canonicalOrdered` must be `true` only when the array is proven sorted by `(ts, seq)`
 * (empty arrays or outputs from canonical `mergeTimelineEvents*`).
 */
export function markTimelineHistoryReset<T extends readonly TimelineEvent[]>(
  events: T,
  canonicalOrdered = events.length === 0,
): T {
  setTimelineHistoryMeta(events, {
    epoch: nextEpochId++,
    seqId: nextSeqId++,
    length: events.length,
    canonicalOrdered,
    recentDeltas: [],
  });
  return events;
}

/**
 * Record verifiable provenance that `next` was derived from `prev` by keeping
 * indices `0 .. tailStart - 1` identical and modifying/appending only `>= tailStart`.
 * Falls back to a full epoch reset whenever `prev` lacks valid provenance.
 */
export function markTimelineTailUpdate<T extends readonly TimelineEvent[]>(
  prev: readonly TimelineEvent[],
  next: T,
  tailStart: number,
): T {
  if (prev === next) return next;
  const prevMeta = getTimelineHistoryMeta(prev);
  if (
    !prevMeta
    || prevMeta.length !== prev.length
    || tailStart < 0
    || tailStart > prev.length
    || tailStart > next.length
  ) {
    return markTimelineHistoryReset(next);
  }
  const seqId = nextSeqId++;
  const recentDeltas = prevMeta.recentDeltas.length >= MAX_RECENT_DELTAS
    ? [...prevMeta.recentDeltas.slice(-(MAX_RECENT_DELTAS - 1)), { seqId, parentSeqId: prevMeta.seqId, tailStart }]
    : [...prevMeta.recentDeltas, { seqId, parentSeqId: prevMeta.seqId, tailStart }];
  setTimelineHistoryMeta(next, {
    epoch: prevMeta.epoch,
    seqId,
    length: next.length,
    canonicalOrdered: prevMeta.canonicalOrdered,
    recentDeltas,
  });
  return next;
}

/**
 * Resolve the lowest changed tail index from `prev` to `next` if and only if
 * `next` carries an unbroken, same-epoch lineage back to `prev`.
 */
export function resolveTimelineTailUpdate(
  prev: readonly TimelineEvent[] | null,
  next: readonly TimelineEvent[],
): { tailStart: number } | null {
  if (!prev || prev === next) return null;
  const prevMeta = getTimelineHistoryMeta(prev);
  const nextMeta = getTimelineHistoryMeta(next);
  if (!prevMeta || !nextMeta) return null;
  if (prevMeta.epoch !== nextMeta.epoch) return null;
  if (prevMeta.length !== prev.length || nextMeta.length !== next.length) return null;
  if (prevMeta.seqId === nextMeta.seqId) return null;

  let cursorSeqId = nextMeta.seqId;
  let minTailStart = next.length;
  const deltas = nextMeta.recentDeltas;
  for (let i = deltas.length - 1; i >= 0; i -= 1) {
    const delta = deltas[i];
    if (delta.seqId !== cursorSeqId) continue;
    if (delta.tailStart < minTailStart) minTailStart = delta.tailStart;
    cursorSeqId = delta.parentSeqId;
    if (cursorSeqId === prevMeta.seqId) {
      if (minTailStart < 0 || minTailStart > prev.length || minTailStart > next.length) return null;
      return { tailStart: minTailStart };
    }
  }
  return null;
}
