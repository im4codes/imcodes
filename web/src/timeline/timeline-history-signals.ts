import { CHAT_MESSAGE_ORIGINS, classifyUserMessageOrigin } from '@shared/chat-message-origin.js';
import { SDK_SUBAGENT_DETAIL_KIND } from '@shared/sdk-subagent-status.js';
import { TASK_PAIR_TIMELINE_EVENT } from '@shared/task-pair.js';
import {
  extractAskQuestionsFromToolCallPayload,
  isFailedToolResultPayload,
  isPotentialAskQuestionToolCallPayload,
  normalizeAskQuestionsPayload,
  resolveAskQuestionEventToolUseId,
} from '@shared/ask-question-normalize.js';
import {
  extractToolResultIdentity,
  findPendingAsyncQuestionsWithMeta,
  findTrailingAskQuestionWithBoundary,
  isHumanUserMessage,
  mergeAskPlaceholderToolCalls,
  readUserMessageAskQuestionEventId,
  readUserMessageAskToolUseId,
  type AskToolBoundary,
  type TrailingAskQuestion,
} from '../find-pending-question.js';
import { isUserVisible } from '../util/isUserVisible.js';
import type { TimelineEvent } from '../ws-client.js';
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

export type SdkTrackedBoundaryKind = 'sdk' | 'session_finish' | 'assistant_finish';

export interface SdkTrackedBoundary {
  readonly kind: SdkTrackedBoundaryKind;
  readonly eventId: string;
  readonly ts: number;
  readonly arrayPos: number;
}

export interface TimelineHistorySignals {
  readonly sessionId: string | null | undefined;
  readonly events: readonly TimelineEvent[];
  readonly sdkAgentEvents: TimelineEvent[];
  readonly hasSdkAgentEvents: boolean;
  readonly sdkTrackedByIndex: ReadonlyMap<number, SdkTrackedBoundary> | null;
  readonly sdkMaxTrackedIndex: number;
  readonly sdkHasPostFinishSessionState: boolean;
  readonly sdkHasPostFinishAssistantText: boolean;
  readonly taskPairEvents: TimelineEvent[];
  readonly todoCandidateEvents: TimelineEvent[];
  readonly assignmentsMap: ReadonlyMap<string, LiveAssignmentStatus> | null;
  readonly assignmentStatusesSignature: string;
  readonly hasAnyToolEvent: boolean;
  readonly latestToolOrFileTs: number;
  readonly lastUserMessage: { index: number; event: TimelineEvent } | null;
  readonly latestMemoryContextIndex: number;
  readonly trailingAskQuestion: TrailingAskQuestion | null;
  readonly trailingAskEvent: TimelineEvent | null;
  readonly trailingAskStopIndex: number;
  readonly askLifecycleEntries: ReadonlyArray<{ readonly index: number; readonly event: TimelineEvent }>;
  readonly toolBoundaries: readonly AskToolBoundary[];
  readonly pendingAsyncAskEntries: ReadonlyArray<{ readonly index: number; readonly event: TimelineEvent }>;
  readonly nextDockExpiryTs: number;
  readonly lastVisibleTs: number;
  readonly lastVisibleIndex: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** Whether `event` carries an `sdkSubagent` structured detail payload (matches `sdk-subagent-aggregator`). */
export function isSdkSubagentTimelineEvent(event: TimelineEvent): boolean {
  const detail = asRecord(asRecord(event.payload)?.detail);
  return detail?.kind === SDK_SUBAGENT_DETAIL_KIND;
}

function isSdkSessionFinishEvent(event: TimelineEvent): boolean {
  if (event.type !== 'session.state') return false;
  const state = asRecord(event.payload)?.state;
  return state === 'idle' || state === 'error';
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

interface SdkSignalAccumulator {
  events: TimelineEvent[];
  trackedByIndex: Map<number, SdkTrackedBoundary> | null;
  maxTrackedIndex: number;
  hasPostFinishSessionState: boolean;
  hasPostFinishAssistantText: boolean;
  mutated: boolean;
}

function recordTrackedSdkEvent(
  acc: SdkSignalAccumulator,
  kind: SdkTrackedBoundaryKind,
  event: TimelineEvent,
  index: number,
  onMutate?: () => void,
): void {
  onMutate?.();
  const arrayPos = acc.events.length;
  acc.events.push(event);
  if (!acc.trackedByIndex) acc.trackedByIndex = new Map();
  acc.trackedByIndex.set(index, { kind, eventId: event.eventId, ts: event.ts, arrayPos });
  if (index > acc.maxTrackedIndex) acc.maxTrackedIndex = index;
  acc.mutated = true;
}

/**
 * Shared SDK lifecycle projection rule used identically by full rebuild and
 * incremental tail updates: after each SDK stretch, retains the first
 * `assistant.text` exit boundary (consumed only by Codex collab wrapper rows)
 * and independently retains the first parent `session.state` (`idle`/`error`)
 * boundary (satisfying both non-Codex and Codex exit rules), letting the
 * aggregator decide which rows retire without guessing from raw metadata.
 */
function applySdkLifecycleEvent(
  acc: SdkSignalAccumulator,
  event: TimelineEvent,
  index: number,
  onMutate?: () => void,
): void {
  if (isSdkSubagentTimelineEvent(event)) {
    recordTrackedSdkEvent(acc, 'sdk', event, index, onMutate);
    acc.hasPostFinishSessionState = false;
    acc.hasPostFinishAssistantText = false;
    return;
  }

  if (acc.events.length === 0) return;

  if (isSdkSessionFinishEvent(event)) {
    if (!acc.hasPostFinishSessionState) {
      recordTrackedSdkEvent(acc, 'session_finish', event, index, onMutate);
      acc.hasPostFinishSessionState = true;
      acc.hasPostFinishAssistantText = true;
    }
    return;
  }

  if (event.type === 'assistant.text' && !acc.hasPostFinishAssistantText) {
    recordTrackedSdkEvent(acc, 'assistant_finish', event, index, onMutate);
    acc.hasPostFinishAssistantText = true;
  }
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
    const tracked = prev.sdkTrackedByIndex?.get(i);
    if (tracked) {
      const replacement = i < nextEvents.length ? nextEvents[i] : undefined;
      if (
        tracked.kind !== 'assistant_finish'
        || !replacement
        || replacement.type !== 'assistant.text'
        || replacement.eventId !== tracked.eventId
      ) {
        return true;
      }
    } else if (i <= prev.sdkMaxTrackedIndex) {
      return true;
    }

    if (isSdkSubagentTimelineEvent(e) || isSdkSessionFinishEvent(e)) return true;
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

function hasAskResultDetail(detail: unknown): boolean {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
  const record = detail as Record<string, unknown>;
  return record.input !== undefined || record.raw !== undefined;
}

function isAskLifecycleCandidate(event: TimelineEvent): boolean {
  if (event.hidden) return false;
  if (event.type === 'ask.question') return true;
  if (event.type === 'tool.call') return isPotentialAskQuestionToolCallPayload(event.payload);
  if (event.type === 'tool.result') {
    return Boolean(
      extractToolResultIdentity(event.payload)
      || hasAskResultDetail(event.payload?.detail)
      || isFailedToolResultPayload(event.payload),
    );
  }
  if (event.type === 'user.message') {
    return Boolean(
      readUserMessageAskToolUseId(event.payload)
      || readUserMessageAskQuestionEventId(event.payload)
      || (isHumanUserMessage(event) && isUserVisible(event)),
    );
  }
  return false;
}

function isAskTurnBoundaryEvent(event: TimelineEvent): boolean {
  if (event.hidden) return false;
  if (event.type === 'assistant.text' && isUserVisible(event)) return true;
  if (event.type === 'session.state') {
    const state = event.payload?.state;
    return state === 'idle' || state === 'stopped' || state === 'error';
  }
  return false;
}

function shouldAppendAskLifecycleEvent(
  currentEntries: ReadonlyArray<{ readonly index: number; readonly event: TimelineEvent }>,
  event: TimelineEvent,
): boolean {
  if (isAskLifecycleCandidate(event)) return true;
  if (!isAskTurnBoundaryEvent(event)) return false;
  if (currentEntries.length === 0) return false;
  return !isAskTurnBoundaryEvent(currentEntries[currentEntries.length - 1]!.event);
}

function derivePendingAsyncAskState(
  entries: ReadonlyArray<{ readonly index: number; readonly event: TimelineEvent }>,
  toolBoundaries: readonly AskToolBoundary[],
  anchorTs?: number,
): { pendingAsyncAskEntries: Array<{ index: number; event: TimelineEvent }>; nextDockExpiryTs: number } {
  if (entries.length === 0) {
    return { pendingAsyncAskEntries: [], nextDockExpiryTs: Number.POSITIVE_INFINITY };
  }
  let hasAskEvent = false;
  for (let i = 0; i < entries.length; i += 1) {
    const t = entries[i]!.event.type;
    if (t === 'ask.question' || t === 'tool.call') {
      hasAskEvent = true;
      break;
    }
  }
  if (!hasAskEvent) {
    return { pendingAsyncAskEntries: [], nextDockExpiryTs: Number.POSITIVE_INFINITY };
  }
  const mergedEvents = mergeAskPlaceholderToolCalls(
    entries.map((entry) => entry.event),
    {
      originalIndices: entries.map((entry) => entry.index),
      toolBoundaries,
    },
  );
  const { questions: pending, nextDockExpiryTs } = findPendingAsyncQuestionsWithMeta(
    mergedEvents,
    {
      dockMode: true,
      skipPlaceholderMerge: true,
      ...(typeof anchorTs === 'number' && Number.isFinite(anchorTs) ? { anchorTs } : {}),
    },
  );
  if (pending.length === 0) {
    return { pendingAsyncAskEntries: [], nextDockExpiryTs };
  }
  const resolved: Array<{ index: number; event: TimelineEvent }> = [];
  for (const question of pending) {
    let fallbackEntry: { index: number; event: TimelineEvent } | null = null;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      const ev = mergedEvents[i]!;
      if (resolveAskQuestionEventToolUseId(ev) !== question.toolUseId) continue;
      if (question.eventId && ev.eventId !== question.eventId) continue;
      if (ev.type === 'ask.question' && normalizeAskQuestionsPayload(ev.payload?.questions).length > 0) {
        resolved.push({ index: entry.index, event: ev });
        fallbackEntry = null;
        break;
      }
      if (
        fallbackEntry === null
        && ev.type === 'tool.call'
        && extractAskQuestionsFromToolCallPayload(ev.payload).length > 0
      ) {
        fallbackEntry = { index: entry.index, event: ev };
      }
    }
    if (fallbackEntry !== null) {
      resolved.push(fallbackEntry);
    }
  }
  return { pendingAsyncAskEntries: resolved, nextDockExpiryTs };
}

function resolveCanonicalTrailingAskEntry(
  askLifecycleEntries: ReadonlyArray<{ readonly index: number; readonly event: TimelineEvent }>,
  question: TrailingAskQuestion,
  fallbackEvent: TimelineEvent | null,
  fallbackIndex: number,
): { event: TimelineEvent | null; index: number } {
  let askCountForTool = 0;
  if (question.toolUseId.trim()) {
    for (let i = 0; i < askLifecycleEntries.length; i += 1) {
      const ev = askLifecycleEntries[i]!.event;
      if (ev.type === 'ask.question' && resolveAskQuestionEventToolUseId(ev) === question.toolUseId) {
        askCountForTool += 1;
        if (askCountForTool > 1) break;
      }
    }
  }
  for (let i = askLifecycleEntries.length - 1; i >= 0; i -= 1) {
    const entry = askLifecycleEntries[i]!;
    const ev = entry.event;
    if (ev.type !== 'ask.question') continue;
    if (resolveAskQuestionEventToolUseId(ev) !== question.toolUseId) continue;
    const sameEvent = Boolean(question.eventId && ev.eventId === question.eventId);
    const canUpgradePlaceholder = Boolean(
      fallbackEvent?.type === 'tool.call'
      && askCountForTool === 1,
    );
    if (question.eventId && !sameEvent && !canUpgradePlaceholder) continue;
    if (normalizeAskQuestionsPayload(ev.payload?.questions).length > 0) {
      return { event: ev, index: entry.index };
    }
  }
  return { event: fallbackEvent, index: fallbackIndex };
}

function extractAskToolBoundary(event: TimelineEvent, index: number): AskToolBoundary | null {
  if (event.hidden) return null;
  if (event.type === 'tool.call') return { index, kind: 'call' };
  if (event.type === 'tool.result') return { index, kind: 'result' };
  return null;
}

function trimIndexedEntriesFromTail<T extends { readonly index: number }>(
  entries: readonly T[],
  tailStart: number,
): T[] {
  let end = entries.length;
  while (end > 0 && entries[end - 1]!.index >= tailStart) {
    end -= 1;
  }
  return entries.slice(0, end);
}

function resolveTaskPairEventsTailStart(
  prev: TimelineHistorySignals,
  tailStart: number,
): {
  askLifecycleEntriesCopy: Array<{ index: number; event: TimelineEvent }> | null;
  askLifecycleMutated: boolean;
  toolBoundariesCopy: AskToolBoundary[] | null;
  toolBoundariesMutated: boolean;
} {
  const lastAskLifecycle = prev.askLifecycleEntries.length > 0
    ? prev.askLifecycleEntries[prev.askLifecycleEntries.length - 1]!
    : null;
  const askLifecycleMutated = Boolean(lastAskLifecycle && lastAskLifecycle.index >= tailStart);
  const askLifecycleEntriesCopy = askLifecycleMutated
    ? trimIndexedEntriesFromTail(prev.askLifecycleEntries, tailStart)
    : null;
  const lastToolBoundary = prev.toolBoundaries.length > 0
    ? prev.toolBoundaries[prev.toolBoundaries.length - 1]!
    : null;
  const toolBoundariesMutated = Boolean(lastToolBoundary && lastToolBoundary.index >= tailStart);
  const toolBoundariesCopy = toolBoundariesMutated
    ? trimIndexedEntriesFromTail(prev.toolBoundaries, tailStart)
    : null;
  return {
    askLifecycleEntriesCopy,
    askLifecycleMutated,
    toolBoundariesCopy,
    toolBoundariesMutated,
  };
}

function buildFullTimelineHistorySignals(
  sessionId: string | null | undefined,
  events: readonly TimelineEvent[],
): TimelineHistorySignals {
  const sdkAcc: SdkSignalAccumulator = {
    events: [],
    trackedByIndex: null,
    maxTrackedIndex: -1,
    hasPostFinishSessionState: false,
    hasPostFinishAssistantText: false,
    mutated: false,
  };
  const taskPairEvents: TimelineEvent[] = [];
  const todoCandidateEvents: TimelineEvent[] = [];
  const askLifecycleEntries: Array<{ index: number; event: TimelineEvent }> = [];
  const toolBoundaries: AskToolBoundary[] = [];
  let assignmentsMap: Map<string, LiveAssignmentStatus> | null = null;
  let hasAnyToolEvent = false;
  let latestToolOrFileTs = 0;
  let lastUserMessage: { index: number; event: TimelineEvent } | null = null;
  let latestMemoryContextIndex = -1;
  let lastVisibleTs = 0;
  let lastVisibleIndex = -1;

  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (shouldAppendAskLifecycleEvent(askLifecycleEntries, event)) {
      askLifecycleEntries.push({ index: i, event });
    }
    const toolBoundary = extractAskToolBoundary(event, i);
    if (toolBoundary) {
      toolBoundaries.push(toolBoundary);
    }
    if (!hasAnyToolEvent && TIMELINE_TOOL_LIKE_EVENT_TYPES.has(event.type)) {
      hasAnyToolEvent = true;
    }
    if (event.type === 'tool.call' || event.type === 'file.change') {
      latestToolOrFileTs = event.ts;
    }
    if (event.type === 'tool.call' || event.type === 'tool.result') {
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
    applySdkLifecycleEvent(sdkAcc, event, i);
    if (event.type === TASK_PAIR_TIMELINE_EVENT) {
      taskPairEvents.push(event);
      continue;
    }
    if (isSdkSubagentTimelineEvent(event)) {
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

  const askScan = findTrailingAskQuestionWithBoundary(events, 0, { skipAsyncFallbackMcpCalls: true });
  const rawTrailingAskEvent = askScan.question && askScan.stopIndex >= 0
    ? events[askScan.stopIndex] ?? null
    : null;
  const canonicalTrailing = askScan.question
    ? resolveCanonicalTrailingAskEntry(askLifecycleEntries, askScan.question, rawTrailingAskEvent, askScan.stopIndex)
    : { event: null, index: -1 };
  const trailingAskEvent = canonicalTrailing.event;
  const { pendingAsyncAskEntries, nextDockExpiryTs } = derivePendingAsyncAskState(
    askLifecycleEntries,
    toolBoundaries,
    lastVisibleIndex >= 0 ? lastVisibleTs : undefined,
  );
  return {
    sessionId,
    events,
    sdkAgentEvents: sdkAcc.events,
    hasSdkAgentEvents: sdkAcc.events.length > 0,
    sdkTrackedByIndex: sdkAcc.trackedByIndex,
    sdkMaxTrackedIndex: sdkAcc.maxTrackedIndex,
    sdkHasPostFinishSessionState: sdkAcc.hasPostFinishSessionState,
    sdkHasPostFinishAssistantText: sdkAcc.hasPostFinishAssistantText,
    taskPairEvents,
    todoCandidateEvents,
    assignmentsMap,
    assignmentStatusesSignature: assignmentsMap ? liveAssignmentStatusesKey(assignmentsMap) : '[]',
    hasAnyToolEvent,
    latestToolOrFileTs,
    lastUserMessage,
    latestMemoryContextIndex,
    trailingAskQuestion: askScan.question,
    trailingAskEvent,
    trailingAskStopIndex: askScan.stopIndex,
    askLifecycleEntries,
    toolBoundaries,
    pendingAsyncAskEntries,
    nextDockExpiryTs,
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
  const sdkAcc: SdkSignalAccumulator = {
    events: prev.sdkAgentEvents,
    trackedByIndex: prev.sdkTrackedByIndex ? (prev.sdkTrackedByIndex as Map<number, SdkTrackedBoundary>) : null,
    maxTrackedIndex: prev.sdkMaxTrackedIndex,
    hasPostFinishSessionState: prev.sdkHasPostFinishSessionState,
    hasPostFinishAssistantText: prev.sdkHasPostFinishAssistantText,
    mutated: false,
  };
  let sdkCloned = false;
  const ensureSdkMutable = (): void => {
    if (sdkCloned) return;
    sdkCloned = true;
    sdkAcc.events = [...prev.sdkAgentEvents];
    sdkAcc.trackedByIndex = prev.sdkTrackedByIndex ? new Map(prev.sdkTrackedByIndex) : null;
  };

  let taskPairEventsCopy: TimelineEvent[] | null = null;
  let todoCandidateEventsCopy: TimelineEvent[] | null = null;
  const tailTrim = resolveTaskPairEventsTailStart(prev, tailStart);
  let askLifecycleEntriesCopy = tailTrim.askLifecycleEntriesCopy;
  let askLifecycleMutated = tailTrim.askLifecycleMutated;
  let toolBoundariesCopy = tailTrim.toolBoundariesCopy;
  let toolBoundariesMutated = tailTrim.toolBoundariesMutated;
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
    const currentAskLifecycle = askLifecycleEntriesCopy ?? prev.askLifecycleEntries;
    if (shouldAppendAskLifecycleEvent(currentAskLifecycle, event)) {
      askLifecycleMutated = true;
      if (!askLifecycleEntriesCopy) {
        askLifecycleEntriesCopy = prev.askLifecycleEntries.filter((entry) => entry.index < tailStart);
      }
      askLifecycleEntriesCopy.push({ index: i, event });
    }
    const toolBoundary = extractAskToolBoundary(event, i);
    if (toolBoundary) {
      toolBoundariesMutated = true;
      if (!toolBoundariesCopy) {
        toolBoundariesCopy = prev.toolBoundaries.filter((boundary) => boundary.index < tailStart);
      }
      toolBoundariesCopy.push(toolBoundary);
    }
    if (!hasAnyToolEvent && TIMELINE_TOOL_LIKE_EVENT_TYPES.has(event.type)) {
      hasAnyToolEvent = true;
    }
    if (event.type === 'tool.call' || event.type === 'file.change') {
      latestToolOrFileTs = event.ts;
    }
    if (event.type === 'tool.call' || event.type === 'tool.result') {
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

    const existingTracked = sdkAcc.trackedByIndex?.get(i);
    if (existingTracked && existingTracked.kind === 'assistant_finish') {
      if (event.ts !== existingTracked.ts) {
        ensureSdkMutable();
        sdkAcc.events[existingTracked.arrayPos] = event;
        sdkAcc.trackedByIndex!.set(i, { ...existingTracked, ts: event.ts });
        sdkAcc.mutated = true;
      }
    } else {
      applySdkLifecycleEvent(sdkAcc, event, i, ensureSdkMutable);
    }

    if (event.type === TASK_PAIR_TIMELINE_EVENT) {
      if (!taskPairEventsCopy) taskPairEventsCopy = [...prev.taskPairEvents];
      taskPairEventsCopy.push(event);
      continue;
    }
    if (isSdkSubagentTimelineEvent(event)) {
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
    ? findTrailingAskQuestionWithBoundary(events, tailStart, { skipAsyncFallbackMcpCalls: true })
    : findTrailingAskQuestionWithBoundary(events, Math.max(0, prev.trailingAskStopIndex), { skipAsyncFallbackMcpCalls: true });
  const trailingAskStopIndex = askScan.stopIndex >= 0
    ? askScan.stopIndex
    : (prev.trailingAskQuestion === null ? prev.trailingAskStopIndex : -1);
  const askLifecycleEntries = askLifecycleEntriesCopy ?? prev.askLifecycleEntries;
  const toolBoundaries = toolBoundariesCopy ?? prev.toolBoundaries;
  const dockAnchorExpired = lastVisibleIndex >= 0 && lastVisibleTs > prev.nextDockExpiryTs;
  const pendingAsyncAskState = askLifecycleMutated || toolBoundariesMutated || dockAnchorExpired
    ? derivePendingAsyncAskState(
        askLifecycleEntries,
        toolBoundaries,
        lastVisibleIndex >= 0 ? lastVisibleTs : undefined,
      )
    : { pendingAsyncAskEntries: prev.pendingAsyncAskEntries, nextDockExpiryTs: prev.nextDockExpiryTs };
  const pendingAsyncAskEntries = pendingAsyncAskState.pendingAsyncAskEntries;
  const nextDockExpiryTs = pendingAsyncAskState.nextDockExpiryTs;
  const rawTrailingAskEvent = !askScan.question || askScan.stopIndex < 0
    ? null
    : (askScan.stopIndex === prev.trailingAskStopIndex && prev.trailingAskEvent && askScan.stopIndex < tailStart
      ? prev.trailingAskEvent
      : (events[askScan.stopIndex] ?? null));
  const trailingAskEvent = askScan.question
    ? resolveCanonicalTrailingAskEntry(askLifecycleEntries, askScan.question, rawTrailingAskEvent, askScan.stopIndex).event
    : null;

  const sdkAgentEvents = sdkAcc.mutated ? sdkAcc.events : prev.sdkAgentEvents;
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
    sdkTrackedByIndex: sdkAcc.trackedByIndex,
    sdkMaxTrackedIndex: sdkAcc.maxTrackedIndex,
    sdkHasPostFinishSessionState: sdkAcc.hasPostFinishSessionState,
    sdkHasPostFinishAssistantText: sdkAcc.hasPostFinishAssistantText,
    taskPairEvents,
    todoCandidateEvents,
    assignmentsMap,
    assignmentStatusesSignature,
    hasAnyToolEvent,
    latestToolOrFileTs,
    lastUserMessage,
    latestMemoryContextIndex,
    trailingAskQuestion: askScan.question,
    trailingAskEvent,
    trailingAskStopIndex,
    askLifecycleEntries,
    toolBoundaries,
    pendingAsyncAskEntries,
    nextDockExpiryTs,
    lastVisibleTs,
    lastVisibleIndex,
  };
}
