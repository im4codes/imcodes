import { TASK_PAIR_AUTOMATION_KIND } from '@shared/task-pair.js';

export interface LocateEventLike {
  eventId: string;
  type?: string;
  ts: number;
  payload?: Record<string, unknown> | null;
}

export interface LocateViewItemLike {
  key: string;
  type?: string;
  event?: { eventId: string; type?: string; ts?: number; payload?: Record<string, unknown> | null };
  eventIds?: readonly string[];
  toolEvents?: readonly { eventId: string; ts?: number; type?: string }[];
  linkedEvents?: readonly { eventId: string; ts?: number; type?: string }[];
  ts?: number;
  lastTs?: number;
}

export interface LocateAnchorCandidate {
  eventId: string;
  eventTs: number | null;
}

export interface LocateCandidateChain {
  idCandidates: LocateAnchorCandidate[];
  fallbackTimestamps: number[];
}

export const LOW_SIGNAL_TOPIC_ANCHOR_PREFIXES = [
  'transport-tool:',
  'task-pair-nudge:',
] as const;

export function normalizeLocateEventId(raw: string | null | undefined): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || null;
}

export function normalizeLocateEventTs(raw: number | null | undefined): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

export function isLowSignalTopicAnchorId(eventId: string | null | undefined): boolean {
  const normalized = normalizeLocateEventId(eventId);
  if (!normalized) return false;
  return LOW_SIGNAL_TOPIC_ANCHOR_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function viewItemMatchesEventId(
  item: LocateViewItemLike,
  eventId: string,
): boolean {
  return (
    item.key === eventId
    || item.event?.eventId === eventId
    || Boolean(item.eventIds?.includes(eventId))
    || Boolean(item.toolEvents?.some((te) => te.eventId === eventId))
    || Boolean(item.linkedEvents?.some((le) => le.eventId === eventId))
  );
}

export function computeRevealRenderItemLimit(
  items: ReadonlyArray<LocateViewItemLike>,
  eventId: string,
  currentLimit: number,
): number {
  const index = items.findIndex((item) => viewItemMatchesEventId(item, eventId));
  return index < 0 ? currentLimit : Math.max(currentLimit, items.length - index);
}

/**
 * Compute a one-shot renderItemLimit large enough to pull `eventId` from
 * `rawEvents` through BOTH `buildViewItemsTail` and `viewItems.slice(-limit)`.
 */
export function computeRawSourceRevealLimit(
  rawEvents: ReadonlyArray<{ eventId: string }>,
  eventId: string,
  currentLimit: number,
  windowStartIndex: number,
  increment: number,
  margin = 16,
): number {
  const rawIdx = rawEvents.findIndex((ev) => ev.eventId === eventId);
  if (rawIdx < 0) return currentLimit;
  const neededTailEvents = rawEvents.length - rawIdx;
  if (rawIdx >= windowStartIndex && neededTailEvents <= currentLimit) {
    return currentLimit;
  }
  const desired = Math.max(currentLimit + Math.max(1, increment), neededTailEvents + Math.max(0, margin));
  return Math.min(rawEvents.length, desired);
}

export function buildLocateCandidateChain(req: {
  eventId?: string | null;
  eventTs?: number | null;
  fallbackEventId?: string | null;
  fallbackEventTs?: number | null;
}): LocateCandidateChain {
  const idCandidates: LocateAnchorCandidate[] = [];
  const seenIds = new Set<string>();
  const pushId = (rawId: string | null | undefined, rawTs: number | null | undefined) => {
    const eventId = normalizeLocateEventId(rawId);
    if (!eventId || seenIds.has(eventId)) return;
    seenIds.add(eventId);
    idCandidates.push({ eventId, eventTs: normalizeLocateEventTs(rawTs) });
  };
  pushId(req.eventId, req.eventTs);
  pushId(req.fallbackEventId, req.fallbackEventTs);

  const fallbackTimestamps: number[] = [];
  const seenTs = new Set<number>();
  const pushTs = (rawTs: number | null | undefined) => {
    const ts = normalizeLocateEventTs(rawTs);
    if (ts === null || seenTs.has(ts)) return;
    seenTs.add(ts);
    fallbackTimestamps.push(ts);
  };
  pushTs(req.eventTs);
  pushTs(req.fallbackEventTs);

  return { idCandidates, fallbackTimestamps };
}

function isReadableConversationEvent(ev: LocateEventLike): boolean {
  if (ev.type === 'user.message') {
    return !(ev.payload?.automation === true && ev.payload?.automationKind === TASK_PAIR_AUTOMATION_KIND);
  }
  if (ev.type === 'assistant.text') {
    const text = typeof ev.payload?.text === 'string' ? ev.payload.text.trim() : '';
    return text.length > 0;
  }
  return false;
}

/**
 * Find the closest visible event to `targetTs`, strongly preferring readable
 * `user.message` / non-empty `assistant.text` messages over tool/system events.
 * Tie-breaks toward events at or before `targetTs`.
 */
export function findNearestVisibleEventByTimestamp(
  events: ReadonlyArray<LocateEventLike>,
  targetTs: number,
  options?: {
    skipEventIds?: ReadonlySet<string>;
    isCandidateAllowed?: (eventId: string) => boolean;
  },
): LocateEventLike | null {
  if (!Number.isFinite(targetTs) || targetTs <= 0 || events.length === 0) return null;
  const skip = options?.skipEventIds;
  const allow = options?.isCandidateAllowed;

  let bestReadable: { ev: LocateEventLike; dist: number; isAfter: boolean } | null = null;
  let bestFallback: { ev: LocateEventLike; dist: number; isAfter: boolean } | null = null;

  for (const ev of events) {
    if (!ev.eventId || !Number.isFinite(ev.ts) || ev.ts <= 0) continue;
    if (skip?.has(ev.eventId)) continue;
    if (allow && !allow(ev.eventId)) continue;
    const dist = Math.abs(ev.ts - targetTs);
    const isAfter = ev.ts > targetTs;
    const isBetter = (cur: { dist: number; isAfter: boolean } | null) => (
      !cur
      || dist < cur.dist
      || (dist === cur.dist && cur.isAfter && !isAfter)
    );
    if (isReadableConversationEvent(ev)) {
      if (isBetter(bestReadable)) bestReadable = { ev, dist, isAfter };
    } else if (ev.type !== 'memory.context' && ev.type !== 'session.meta') {
      if (isBetter(bestFallback)) bestFallback = { ev, dist, isAfter };
    }
  }

  return bestReadable?.ev ?? bestFallback?.ev ?? null;
}

export function isTimestampBracketedByEvents(
  events: ReadonlyArray<{ ts: number }>,
  targetTs: number,
): boolean {
  if (events.length === 0 || !Number.isFinite(targetTs) || targetTs <= 0) return false;
  const firstTs = events[0]!.ts;
  const lastTs = events[events.length - 1]!.ts;
  return firstTs <= targetTs && targetTs <= lastTs;
}

export interface FallbackLocateState {
  requestId: string;
  sessionScope: string;
  attemptedIds: Set<string>;
  attemptedTimestamps: Set<number>;
  loadedTimestamps: Set<number>;
  skippedRenderIds: Set<string>;
  inFlight: boolean;
}

export function createFallbackLocateState(
  requestId: string,
  sessionScope: string,
): FallbackLocateState {
  return {
    requestId,
    sessionScope,
    attemptedIds: new Set<string>(),
    attemptedTimestamps: new Set<number>(),
    loadedTimestamps: new Set<number>(),
    skippedRenderIds: new Set<string>(),
    inFlight: false,
  };
}

export type FallbackLocateAction =
  | { kind: 'wait' }
  | { kind: 'fetch'; eventId: string | null; eventTs: number }
  | { kind: 'widen'; nextLimit: number }
  | { kind: 'reveal'; eventId: string; eventTs: number | undefined }
  | { kind: 'fail' };

/**
 * Pure single-step state machine for recent-topic / fallback-enabled message
 * locating: primary ID -> fallback ID -> bounded context fetch -> nearest
 * visible readable message by timestamp -> safe failure.
 */
export function decideFallbackLocateAction(params: {
  req: {
    eventId?: string | null;
    eventTs?: number | null;
    fallbackEventId?: string | null;
    fallbackEventTs?: number | null;
  };
  state: FallbackLocateState;
  rawEvents: ReadonlyArray<LocateEventLike>;
  viewItems: ReadonlyArray<LocateViewItemLike>;
  effectiveRenderLimit: number;
  windowStartIndex: number;
  hiddenRenderedItemCount: number;
  renderIncrement: number;
  loading: boolean;
  isBootstrapInFlight: boolean;
  hasOlderHistory: boolean;
  canLoadContext: boolean;
  isTimestampCovered: (ts: number) => boolean;
}): FallbackLocateAction {
  const {
    req,
    state,
    rawEvents,
    viewItems,
    effectiveRenderLimit,
    windowStartIndex,
    hiddenRenderedItemCount,
    renderIncrement,
    loading,
    isBootstrapInFlight,
    hasOlderHistory,
    canLoadContext,
    isTimestampCovered,
  } = params;

  if (state.inFlight) return { kind: 'wait' };

  const chain = buildLocateCandidateChain(req);
  const anyCandidateInRaw = chain.idCandidates.some((cand) => (
    !state.skippedRenderIds.has(cand.eventId) && rawEvents.some((ev) => ev.eventId === cand.eventId)
  ));
  if ((loading || isBootstrapInFlight) && !anyCandidateInRaw) {
    return { kind: 'wait' };
  }

  const checkRenderable = (eventId: string, eventTs: number | null): FallbackLocateAction | 'skip' => {
    const itemLimit = computeRevealRenderItemLimit(viewItems, eventId, effectiveRenderLimit);
    const rawLimit = computeRawSourceRevealLimit(
      rawEvents,
      eventId,
      effectiveRenderLimit,
      windowStartIndex,
      renderIncrement,
    );
    const neededLimit = Math.max(itemLimit, rawLimit);
    if (neededLimit > effectiveRenderLimit) {
      return { kind: 'widen', nextLimit: neededLimit };
    }
    if (viewItems.some((item) => viewItemMatchesEventId(item, eventId))) {
      return { kind: 'reveal', eventId, eventTs: eventTs ?? undefined };
    }
    if (hiddenRenderedItemCount === 0 && windowStartIndex === 0) {
      state.skippedRenderIds.add(eventId);
      return 'skip';
    }
    state.skippedRenderIds.add(eventId);
    return 'skip';
  };

  for (const cand of chain.idCandidates) {
    if (state.skippedRenderIds.has(cand.eventId)) continue;
    if (rawEvents.some((ev) => ev.eventId === cand.eventId)) {
      const action = checkRenderable(cand.eventId, cand.eventTs);
      if (action !== 'skip') return action;
      continue;
    }
    if (cand.eventTs !== null && canLoadContext && !state.attemptedIds.has(cand.eventId)) {
      return { kind: 'fetch', eventId: cand.eventId, eventTs: cand.eventTs };
    }
  }

  const isTsUsable = (ts: number) => (
    state.loadedTimestamps.has(ts)
    || isTimestampCovered(ts)
    || isTimestampBracketedByEvents(rawEvents, ts)
    || (!hasOlderHistory && rawEvents.length > 0)
  );

  for (const ts of chain.fallbackTimestamps) {
    if (!isTsUsable(ts) && canLoadContext && !state.attemptedTimestamps.has(ts)) {
      return { kind: 'fetch', eventId: null, eventTs: ts };
    }
  }

  for (const ts of chain.fallbackTimestamps) {
    if (!isTsUsable(ts)) continue;
    while (true) {
      const nearest = findNearestVisibleEventByTimestamp(rawEvents, ts, {
        skipEventIds: state.skippedRenderIds,
      });
      if (!nearest) break;
      const action = checkRenderable(nearest.eventId, nearest.ts);
      if (action !== 'skip') return action;
    }
  }

  return { kind: 'fail' };
}
