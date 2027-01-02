import type { TimelineEvent } from './ws-client.js';

export interface UnreadTextFilterDeps {
  getDisplayText: (event: TimelineEvent) => string;
  isTaskPairNotification: (event: TimelineEvent) => boolean;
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
  const lastByEventId = new Map<string, number>();
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.hidden || event.type !== 'assistant.text') continue;
    lastByEventId.set(event.eventId, i);
  }
  const ids: string[] = [];
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!;
    if (event.hidden || event.type !== 'assistant.text') continue;
    if (lastByEventId.get(event.eventId) !== i) continue;
    if (event.payload.streaming === true || event.payload.pending === true) continue;
    if (event.payload.automation === true) continue;
    if (deps.isTaskPairNotification(event)) continue;
    if (deps.getDisplayText(event).trim().length === 0) continue;
    ids.push(event.eventId);
  }
  return ids;
}
