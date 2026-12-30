/**
 * Pure helpers for resolving historical `ask.question` answers and cross-device
 * submitted/authoritative state in ChatView without scanning full event arrays
 * on every streaming chunk.
 */
import { resolveAskQuestionEventToolUseId } from '@shared/ask-question-normalize.js';
import {
  getPendingQuestionKey,
  getPendingQuestionMapValue,
  isPendingQuestionInSet,
} from '../ask-question-dismiss.js';
import {
  isHumanUserMessage,
  isInteractiveNonBlockingAskEvent,
  mergeAskPlaceholderToolCalls,
  readUserMessageAskQuestionEventId,
  readUserMessageAskToolUseId,
  resolveAskQuestionAnswerMap,
} from '../find-pending-question.js';
import type { TimelineEvent } from '../ws-client.js';
import type { TimelineHistorySignals } from './timeline-history-signals.js';

function forEachCandidateAskEvent(
  windowEvents: readonly TimelineEvent[],
  historySignals: Pick<TimelineHistorySignals, 'pendingAsyncAskEntries' | 'trailingAskEvent'>,
  visit: (ev: TimelineEvent) => void,
): void {
  const visitedEventIds = new Set<string>();
  const visitUnique = (ev: TimelineEvent | null | undefined): void => {
    if (!ev || ev.hidden || (ev.type !== 'ask.question' && ev.type !== 'tool.call')) return;
    if (ev.eventId) {
      if (visitedEventIds.has(ev.eventId)) return;
      visitedEventIds.add(ev.eventId);
    }
    visit(ev);
  };
  for (const ev of windowEvents) {
    visitUnique(ev);
  }
  for (const entry of historySignals.pendingAsyncAskEntries) {
    visitUnique(entry.event);
  }
  visitUnique(historySignals.trailingAskEvent);
}

/**
 * Merge local optimistic `submittedAskAnswers` with cross-device
 * `contextSubmittedAnswers` across both `windowEvents` and historical docked
 * ask entries (including `eventHash:` keys for oversized eventId-only cards).
 */
export function mergeSubmittedAskAnswersAcrossHistory(
  windowEvents: readonly TimelineEvent[],
  historySignals: Pick<TimelineHistorySignals, 'pendingAsyncAskEntries' | 'trailingAskEvent'>,
  submittedAskAnswers: Readonly<Record<string, string>>,
  contextSubmittedAnswers: ReadonlyMap<string, string> | undefined,
  authoritativeQuestions: ReadonlySet<string> | undefined,
  sessionId: string | null | undefined,
): Readonly<Record<string, string>> {
  if (!contextSubmittedAnswers || contextSubmittedAnswers.size === 0) {
    return submittedAskAnswers;
  }
  let next: Record<string, string> | null = null;
  forEachCandidateAskEvent(windowEvents, historySignals, (ev) => {
    const tid = resolveAskQuestionEventToolUseId(ev);
    const ownerSession = ev.sessionId || sessionId || '';
    const contextAnswer = getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId);
    if (!contextAnswer) return;
    const isAuthoritative = isPendingQuestionInSet(authoritativeQuestions, ownerSession, tid, ev.eventId);
    if (!next) next = { ...submittedAskAnswers };
    if (ev.eventId && (!next[ev.eventId] || (isAuthoritative && next[ev.eventId] !== contextAnswer))) {
      next[ev.eventId] = contextAnswer;
    }
    if (tid && (!next[tid] || (isAuthoritative && next[tid] !== contextAnswer))) {
      next[tid] = contextAnswer;
    }
  });
  return next ?? submittedAskAnswers;
}

/**
 * Track which ask card keys seen across both `windowEvents` and historical
 * docked ask entries are currently backed by `contextSubmittedAnswers`.
 */
export function collectSeenContextSubmittedAskIds(
  windowEvents: readonly TimelineEvent[],
  historySignals: Pick<TimelineHistorySignals, 'pendingAsyncAskEntries' | 'trailingAskEvent'>,
  contextSubmittedAnswers: ReadonlyMap<string, string> | undefined,
  sessionId: string | null | undefined,
): Array<{ cardKey: string; eventId?: string; toolUseId?: string }> {
  if (!contextSubmittedAnswers || contextSubmittedAnswers.size === 0) return [];
  const matches: Array<{ cardKey: string; eventId?: string; toolUseId?: string }> = [];
  forEachCandidateAskEvent(windowEvents, historySignals, (ev) => {
    const tid = resolveAskQuestionEventToolUseId(ev);
    const ownerSession = ev.sessionId || sessionId || '';
    if (getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId) === undefined) {
      return;
    }
    matches.push({
      cardKey: getPendingQuestionKey(ownerSession, tid, ev.eventId),
      ...(ev.eventId ? { eventId: ev.eventId } : {}),
      ...(tid ? { toolUseId: tid } : {}),
    });
  });
  return matches;
}

/**
 * Resolve answer text for ask events outside `windowEvents` using only
 * `historySignals.askLifecycleEntries` (O(askEvents + userMessages), stable across
 * streaming assistant chunks). Blocking asks outside the render window only accept
 * explicit/submitted matches to avoid stealing unrelated later replies when
 * `assistant.text` boundaries are absent from `askLifecycleEntries`.
 */
export function resolveHistoricalAskAnswerMap(
  askLifecycleEntries: TimelineHistorySignals['askLifecycleEntries'],
  toolBoundaries: TimelineHistorySignals['toolBoundaries'],
  mergedSubmittedAskAnswers: Readonly<Record<string, string>>,
  wasDismissed?: (eventId: string, toolUseId: string) => boolean,
): Map<string, string> {
  if (askLifecycleEntries.length === 0) return new Map();
  let hasAskEvent = false;
  for (let i = 0; i < askLifecycleEntries.length; i += 1) {
    const t = askLifecycleEntries[i]!.event.type;
    if (t === 'ask.question' || t === 'tool.call') {
      hasAskEvent = true;
      break;
    }
  }
  if (!hasAskEvent) return new Map();
  const events = mergeAskPlaceholderToolCalls(
    askLifecycleEntries.map((entry) => entry.event),
    {
      originalIndices: askLifecycleEntries.map((entry) => entry.index),
      toolBoundaries,
    },
  );
  const fullMap = resolveAskQuestionAnswerMap(events, mergedSubmittedAskAnswers, wasDismissed, {
    skipPlaceholderMerge: true,
  });
  if (fullMap.size === 0) return fullMap;
  const nonBlockingEventIds = new Set<string>();
  const blockingWithExplicit = new Set<string>();
  const explicitToolIds = new Set<string>();
  const explicitEventIds = new Set<string>();
  for (const ev of events) {
    if (ev.hidden || ev.type !== 'user.message' || !isHumanUserMessage(ev)) continue;
    const text = String(ev.payload?.text ?? '').trim();
    if (!text) continue;
    const askToolId = readUserMessageAskToolUseId(ev.payload);
    const askEventId = readUserMessageAskQuestionEventId(ev.payload);
    if (askToolId) explicitToolIds.add(askToolId);
    if (askEventId) explicitEventIds.add(askEventId);
  }
  for (const ev of events) {
    if (!ev.eventId) continue;
    if (isInteractiveNonBlockingAskEvent(ev)) {
      nonBlockingEventIds.add(ev.eventId);
    } else if (ev.type === 'ask.question' || ev.type === 'tool.call') {
      const tid = resolveAskQuestionEventToolUseId(ev);
      if (
        mergedSubmittedAskAnswers[ev.eventId]
        || (tid && mergedSubmittedAskAnswers[tid])
        || explicitEventIds.has(ev.eventId)
        || (tid && explicitToolIds.has(tid))
      ) {
        blockingWithExplicit.add(ev.eventId);
      }
    }
  }
  const filtered = new Map<string, string>();
  for (const [eventId, answer] of fullMap.entries()) {
    if (nonBlockingEventIds.has(eventId) || blockingWithExplicit.has(eventId)) {
      filtered.set(eventId, answer);
    }
  }
  return filtered;
}
