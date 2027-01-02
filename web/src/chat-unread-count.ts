import type { TimelineEvent } from './ws-client.js';

export interface UnreadTextFilterDeps {
  getDisplayText: (event: TimelineEvent) => string;
  isTaskPairNotification: (event: TimelineEvent) => boolean;
}

export interface UnreadTextEntry {
  eventId: string;
  index: number;
}

export const UNREAD_HEAD_BOUNDARY_SAMPLE_SIZE = 8;

/**
 * Sample up to the first few distinct eventIds in the current window so prepend
 * and window-widening checks can locate where the previous window resumed even
 * if the single leading event was removed or deduplicated.
 */
export function extractUnreadHeadBoundaryIds(events: readonly TimelineEvent[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < events.length && ids.length < UNREAD_HEAD_BOUNDARY_SAMPLE_SIZE; i += 1) {
    const id = events[i]!.eventId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/**
 * Locate where the previous window's leading boundary resumes in `events`.
 * Returns `0` when no prepend/widening is detected (including empty state or
 * complete scope/tail replacement).
 */
export function findPrependedPrefixEndIndex(
  events: readonly TimelineEvent[],
  previousHeadIds: readonly string[],
): number {
  if (previousHeadIds.length === 0 || events.length === 0) return 0;
  const headSet = new Set(previousHeadIds);
  for (let i = 0; i < events.length; i += 1) {
    if (headSet.has(events[i]!.eventId)) return i;
  }
  return 0;
}

/**
 * Return finalized, non-empty, user-visible assistant text replies paired with
 * their latest chronological index inside `events`.
 */
export function getFinalUnreadTextEntries(
  events: readonly TimelineEvent[],
  deps: UnreadTextFilterDeps,
): UnreadTextEntry[] {
  const lastByEventId = new Map<string, number>();
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.hidden || event.type !== 'assistant.text') continue;
    lastByEventId.set(event.eventId, i);
  }
  const entries: UnreadTextEntry[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.hidden || event.type !== 'assistant.text') continue;
    if (lastByEventId.get(event.eventId) !== i) continue;
    if (event.payload.streaming === true || event.payload.pending === true) continue;
    if (event.payload.automation === true) continue;
    if (deps.isTaskPairNotification(event)) continue;
    if (deps.getDisplayText(event).trim().length === 0) continue;
    entries.push({ eventId: event.eventId, index: i });
  }
  return entries;
}

/**
 * Return eventIds of finalized, non-empty, user-visible assistant text replies.
 *
 * Strictly excludes tool calls/results, file changes, thinking steps, status/system
 * notices, memory/task-pair events, automation messages, and intermediate streaming
 * or pending chunks, regardless of whether tool calls are shown in the timeline.
 */
export function getFinalUnreadTextEventIds(
  events: readonly TimelineEvent[],
  deps: UnreadTextFilterDeps,
): string[] {
  return getFinalUnreadTextEntries(events, deps).map((entry) => entry.eventId);
}
