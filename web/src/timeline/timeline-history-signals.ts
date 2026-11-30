import { CHAT_MESSAGE_ORIGINS, classifyUserMessageOrigin } from '@shared/chat-message-origin.js';
import { SDK_SUBAGENT_DETAIL_KIND } from '@shared/sdk-subagent-status.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import {
  findTrailingAskQuestionWithBoundary,
  type TrailingAskQuestion,
} from '../find-pending-question.js';
import type { TimelineEvent } from '../ws-client.js';
import { isAgentTodoCandidateEvent } from './agent-todos.js';
import {
  liveAssignmentStatusesKey,
  parseLiveAssignmentStatusEvent,
  type LiveAssignmentStatus,
} from './supervision-assignment-status.js';
import { resolveTimelineTailUpdate } from './timeline-history-meta.js';

export const TIMELINE_TOOL_LIKE_EVENT_TYPES = new Set<string>([
  'tool.call',
  'tool.result',
  'file.change',
  'memory.context',
  'assistant.thinking',
]);

export interface TimelineHistorySignals {
  readonly sessionId: string | null | undefined;
  readonly events: readonly TimelineEvent[];
  readonly sdkAgentEvents: TimelineEvent[];
  readonly hasSdkAgentEvents: boolean;
  readonly taskPairEvents: TimelineEvent[];
  readonly todoCandidateEvents: TimelineEvent[];
  readonly assignmentsMap: ReadonlyMap<string, LiveAssignmentStatus> | null;
  readonly assignmentStatusesSignature: string;
  readonly hasAnyToolEvent: boolean;
  readonly latestToolOrFileTs: number;
  readonly lastUserMessage: { index: number; event: TimelineEvent } | null;
  readonly latestMemoryContextIndex: number;
  readonly trailingAskQuestion: TrailingAskQuestion | null;
  readonly trailingAskStopIndex: number;
  readonly lastVisibleTs: number;
  readonly lastVisibleIndex: number;
}

export function isSdkSubagentTimelineEvent(event: TimelineEvent): boolean {
  if (event.type !== 'tool.call' && event.type !== 'tool.result') return false;
  const detail = event.payload?.detail;
  return Boolean(detail && typeof detail === 'object' && !Array.isArray(detail)
    && (detail as { kind?: unknown }).kind === SDK_SUBAGENT_DETAIL_KIND);
}

export function isEligibleLastSentUserEvent(event: TimelineEvent): boolean {
  if (event.type !== 'user.message') return false;
  const p = event.payload as Record<string, unknown> | undefined;
  if (!p || p.pending === true || p.failed === true) return false;
  if (classifyUserMessageOrigin(p) !== CHAT_MESSAGE_ORIGINS.USER) return false;
  const text = typeof p.text === 'string' ? p.text : '';
  return text.trim().length > 0;
}

function isVisibleTimestampEvent(event: TimelineEvent): boolean {
  return !event.hidden && event.type !== 'agent.status' && event.type !== 'usage.update';
}

function hasOverwrittenPrefixSignal(
  prev: TimelineHistorySignals,
  nextEvents: readonly TimelineEvent[],
  tailStart: number,
): boolean {
  const prevEvents = prev.events;
  if (prev.lastUserMessage && prev.lastUserMessage.index >= tailStart) return true;
  if (prev.latestMemoryContextIndex >= tailStart) return true;
  if (prev.trailingAskStopIndex >= tailStart) return true;

  for (let i = tailStart; i < prevEvents.length; i += 1) {
    const e = prevEvents[i];
    if (isSdkSubagentTimelineEvent(e)) return true;
    if (e.type === TASK_PAIR_TIMELINE_EVENT) return true;
    if (parseLiveAssignmentStatusEvent(e) !== null) return true;
    if (TIMELINE_TOOL_LIKE_EVENT_TYPES.has(e.type)) return true;
    if (e.type === 'tool.call' || e.type === 'file.change') return true;
    if (prev.trailingAskQuestion === null) {
      // Replacing a tool.result, non-assistant visible message, or shrinking an assistant.text ts
      // could re-expose an older ask.question before tailStart.
      if (e.type === 'tool.result' || e.type === 'ask.question') return true;
      if (e.type !== 'assistant.text' && !e.hidden && e.type !== 'usage.update' && e.type !== 'agent.status' && e.type !== 'session.state') {
        return true;
      }
      if (e.type === 'assistant.text') {
        const replacement = i < nextEvents.length ? nextEvents[i] : undefined;
        if (!replacement || replacement.type !== 'assistant.text' || typeof replacement.ts !== 'number' || replacement.ts < e.ts) {
          return true;
        }
      }
    }
  }
  return false;
}

function buildFullTimelineHistorySignals(
  sessionId: string | null | undefined,
  events: readonly TimelineEvent[],
): TimelineHistorySignals {
  const sdkAgentEvents: TimelineEvent[] = [];
  const taskPairEvents: TimelineEvent[] = [];
  const todoCandidateEvents: TimelineEvent[] = [];
  let assignmentsMap: Map<string, LiveAssignmentStatus> | null = null;
  let hasAnyToolEvent = false;
  let latestToolOrFileTs = 0;
  let lastUserMessage: { index: number; event: TimelineEvent } | null = null;
  let latestMemoryContextIndex = -1;
  let lastVisibleTs = 0;
  let lastVisibleIndex = -1;

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (!hasAnyToolEvent && TIMELINE_TOOL_LIKE_EVENT_TYPES.has(event.type)) {
      hasAnyToolEvent = true;
    }
    if (event.type === 'tool.call' || event.type === 'file.change') {
      latestToolOrFileTs = event.ts;
    }
    if (isAgentTodoCandidateEvent(event)) {
      todoCandidateEvents.push(event);
    }
    if (isEligibleLastSentUserEvent(event)) {
      lastUserMessage = { index: i, event };
    }
    if (event.type === 'memory.context') {
      latestMemoryContextIndex = i;
    }
    if (isVisibleTimestampEvent(event)) {
      lastVisibleTs = event.ts;
      lastVisibleIndex = i;
    }
    if (event.type === TASK_PAIR_TIMELINE_EVENT) {
      taskPairEvents.push(event);
      continue;
    }
    if (isSdkSubagentTimelineEvent(event)) {
      sdkAgentEvents.push(event);
      continue;
    }
    const assignment = parseLiveAssignmentStatusEvent(event);
    if (assignment) {
      if (!assignmentsMap) assignmentsMap = new Map();
      const previous = assignmentsMap.get(assignment.assignmentId);
      if (!previous || assignment.ts >= previous.ts) {
        assignmentsMap.set(assignment.assignmentId, { status: assignment.status, ts: assignment.ts });
      }
    }
  }

  const askScan = findTrailingAskQuestionWithBoundary(events);
  return {
    sessionId,
    events,
    sdkAgentEvents,
    hasSdkAgentEvents: sdkAgentEvents.length > 0,
    taskPairEvents,
    todoCandidateEvents,
    assignmentsMap,
    assignmentStatusesSignature: assignmentsMap ? liveAssignmentStatusesKey(assignmentsMap) : '[]',
    hasAnyToolEvent,
    latestToolOrFileTs,
    lastUserMessage,
    latestMemoryContextIndex,
    trailingAskQuestion: askScan.question,
    trailingAskStopIndex: askScan.stopIndex,
    lastVisibleTs,
    lastVisibleIndex,
  };
}

/**
 * Derive full-history timeline signals incrementally when verifiable tail-update
 * provenance links `events` to `prev.events`, and fall back to a complete scan
 * on unverified arrays, replacements in history, prepends, deletions, or session switches.
 */
export function evaluateTimelineHistorySignals(
  prev: TimelineHistorySignals | null,
  sessionId: string | null | undefined,
  events: readonly TimelineEvent[],
): TimelineHistorySignals {
  if (prev && prev.sessionId === sessionId && prev.events === events) {
    return prev;
  }
  const tailDelta = prev && prev.sessionId === sessionId
    ? resolveTimelineTailUpdate(prev.events, events)
    : null;
  if (!prev || !tailDelta || hasOverwrittenPrefixSignal(prev, events, tailDelta.tailStart)) {
    return buildFullTimelineHistorySignals(sessionId, events);
  }

  const tailStart = tailDelta.tailStart;
  let sdkEventsCopy: TimelineEvent[] | null = null;
  let taskPairEventsCopy: TimelineEvent[] | null = null;
  let todoCandidateEventsCopy: TimelineEvent[] | null = null;
  let assignmentsCopy: Map<string, LiveAssignmentStatus> | null = null;
  let assignmentChanged = false;
  let hasAnyToolEvent = prev.hasAnyToolEvent;
  let latestToolOrFileTs = prev.latestToolOrFileTs;
  let lastUserMessage = prev.lastUserMessage;
  let latestMemoryContextIndex = prev.latestMemoryContextIndex;
  let lastVisibleTs = -1;
  let lastVisibleIndex = -1;

  for (let i = tailStart; i < events.length; i += 1) {
    const event = events[i];
    if (!hasAnyToolEvent && TIMELINE_TOOL_LIKE_EVENT_TYPES.has(event.type)) {
      hasAnyToolEvent = true;
    }
    if (event.type === 'tool.call' || event.type === 'file.change') {
      latestToolOrFileTs = event.ts;
    }
    if (isAgentTodoCandidateEvent(event)) {
      if (!todoCandidateEventsCopy) todoCandidateEventsCopy = [...prev.todoCandidateEvents];
      todoCandidateEventsCopy.push(event);
    }
    if (isEligibleLastSentUserEvent(event)) {
      lastUserMessage = { index: i, event };
    }
    if (event.type === 'memory.context') {
      latestMemoryContextIndex = i;
    }
    if (isVisibleTimestampEvent(event)) {
      lastVisibleTs = event.ts;
      lastVisibleIndex = i;
    }
    if (event.type === TASK_PAIR_TIMELINE_EVENT) {
      if (!taskPairEventsCopy) taskPairEventsCopy = [...prev.taskPairEvents];
      taskPairEventsCopy.push(event);
      continue;
    }
    if (isSdkSubagentTimelineEvent(event)) {
      if (!sdkEventsCopy) sdkEventsCopy = [...prev.sdkAgentEvents];
      sdkEventsCopy.push(event);
      continue;
    }
    const assignment = parseLiveAssignmentStatusEvent(event);
    if (assignment) {
      const targetMap = assignmentsCopy ?? prev.assignmentsMap;
      const previous = targetMap?.get(assignment.assignmentId);
      if (!previous || assignment.ts >= previous.ts) {
        if (!assignmentsCopy) {
          assignmentsCopy = prev.assignmentsMap ? new Map(prev.assignmentsMap) : new Map();
        }
        if (!previous || previous.status !== assignment.status || previous.ts !== assignment.ts) {
          assignmentChanged = true;
        }
        assignmentsCopy.set(assignment.assignmentId, { status: assignment.status, ts: assignment.ts });
      }
    }
  }

  if (lastVisibleIndex < 0) {
    if (prev.lastVisibleIndex < tailStart) {
      lastVisibleTs = prev.lastVisibleTs;
      lastVisibleIndex = prev.lastVisibleIndex;
    } else {
      // Previously visible tail event was overwritten with a hidden/status event.
      return buildFullTimelineHistorySignals(sessionId, events);
    }
  }

  const askScan = prev.trailingAskQuestion === null
    ? findTrailingAskQuestionWithBoundary(events, tailStart)
    : findTrailingAskQuestionWithBoundary(events, Math.max(0, prev.trailingAskStopIndex));
  const trailingAskStopIndex = askScan.stopIndex >= 0
    ? askScan.stopIndex
    : (prev.trailingAskQuestion === null ? prev.trailingAskStopIndex : -1);

  const sdkAgentEvents = sdkEventsCopy ?? prev.sdkAgentEvents;
  const taskPairEvents = taskPairEventsCopy ?? prev.taskPairEvents;
  const todoCandidateEvents = todoCandidateEventsCopy ?? prev.todoCandidateEvents;
  const assignmentsMap = assignmentsCopy ?? prev.assignmentsMap;
  const assignmentStatusesSignature = assignmentChanged && assignmentsMap
    ? liveAssignmentStatusesKey(assignmentsMap)
    : prev.assignmentStatusesSignature;

  return {
    sessionId,
    events,
    sdkAgentEvents,
    hasSdkAgentEvents: sdkAgentEvents.length > 0,
    taskPairEvents,
    todoCandidateEvents,
    assignmentsMap,
    assignmentStatusesSignature,
    hasAnyToolEvent,
    latestToolOrFileTs,
    lastUserMessage,
    latestMemoryContextIndex,
    trailingAskQuestion: askScan.question,
    trailingAskStopIndex,
    lastVisibleTs,
    lastVisibleIndex,
  };
}
