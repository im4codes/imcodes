/**
 * Pure helpers for resolving historical `ask.question` answers and cross-device
 * submitted/authoritative state in ChatView without scanning full event arrays
 * or allocating unstable maps on every streaming chunk.
 */
import { resolveAskQuestionEventToolUseId } from '@shared/ask-question-normalize.js';
import {
  findAskQuestionResolvedRecord,
  getPendingQuestionIdentityKey,
  getPendingQuestionMapValue,
  isPendingQuestionInSet,
  type AskQuestionResolvedRecord,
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

function areSubmittedAnswerRecordsEqual(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  if (a === b) return true;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * Merge local optimistic `submittedAskAnswers` with cross-device
 * `contextSubmittedAnswers` / event-aware `resolvedRecords` across both
 * `windowEvents` and historical docked ask entries.
 *
 * - Strictly writes by `ev.eventId` when present (NEVER aliases to bare `tid`,
 *   preventing same-`toolUseId` different-`eventId` cross-contamination).
 * - Returns `prevMerged` (or `submittedAskAnswers`) verbatim when all entries
 *   match so downstream historical memoization performs 0 work on streaming chunks.
 */
export function mergeSubmittedAskAnswersAcrossHistory(
  windowEvents: readonly TimelineEvent[],
  historySignals: Pick<TimelineHistorySignals, 'pendingAsyncAskEntries' | 'trailingAskEvent'>,
  submittedAskAnswers: Readonly<Record<string, string>>,
  contextSubmittedAnswers: ReadonlyMap<string, string> | undefined,
  authoritativeQuestions: ReadonlySet<string> | undefined,
  sessionId: string | null | undefined,
  resolvedRecords?: ReadonlyMap<string, AskQuestionResolvedRecord>,
  prevMerged?: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> {
  const hasContext = Boolean(resolvedRecords?.size || contextSubmittedAnswers?.size);
  if (!hasContext) {
    return submittedAskAnswers;
  }
  let next: Record<string, string> | null = null;
  forEachCandidateAskEvent(windowEvents, historySignals, (ev) => {
    const tid = resolveAskQuestionEventToolUseId(ev);
    const ownerSession = ev.sessionId || sessionId || '';
    let contextAnswer: string | undefined;
    let isAuthoritative = false;
    if (resolvedRecords) {
      const rec = findAskQuestionResolvedRecord(resolvedRecords, ownerSession, tid, ev.eventId);
      contextAnswer = rec?.answer?.trim() || undefined;
      isAuthoritative = Boolean(rec?.authoritative);
    } else {
      contextAnswer = getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId)?.trim() || undefined;
      isAuthoritative = isPendingQuestionInSet(authoritativeQuestions, ownerSession, tid, ev.eventId);
    }
    if (!contextAnswer) return;
    const targetKey = ev.eventId || tid;
    if (!targetKey) return;
    const currentVal = (next ?? submittedAskAnswers)[targetKey];
    if (currentVal && (!isAuthoritative || currentVal === contextAnswer)) return;
    if (!next) next = { ...submittedAskAnswers };
    next[targetKey] = contextAnswer;
  });
  const candidate = next ?? submittedAskAnswers;
  if (prevMerged && areSubmittedAnswerRecordsEqual(prevMerged, candidate)) {
    return prevMerged;
  }
  return candidate;
}

/**
 * Track which ask card keys seen across both `windowEvents` and historical
 * docked ask entries are currently backed by cross-device answer state.
 */
export function collectSeenContextSubmittedAskIds(
  windowEvents: readonly TimelineEvent[],
  historySignals: Pick<TimelineHistorySignals, 'pendingAsyncAskEntries' | 'trailingAskEvent'>,
  contextSubmittedAnswers: ReadonlyMap<string, string> | undefined,
  sessionId: string | null | undefined,
  resolvedRecords?: ReadonlyMap<string, AskQuestionResolvedRecord>,
): Array<{ cardKey: string; sessionName: string; eventId?: string; toolUseId?: string }> {
  const hasContext = Boolean(resolvedRecords?.size || contextSubmittedAnswers?.size);
  if (!hasContext) return [];
  const matches: Array<{ cardKey: string; sessionName: string; eventId?: string; toolUseId?: string }> = [];
  forEachCandidateAskEvent(windowEvents, historySignals, (ev) => {
    const tid = resolveAskQuestionEventToolUseId(ev);
    const ownerSession = ev.sessionId || sessionId || '';
    const hasAnswer = resolvedRecords
      ? Boolean(findAskQuestionResolvedRecord(resolvedRecords, ownerSession, tid, ev.eventId)?.answer)
      : getPendingQuestionMapValue(contextSubmittedAnswers, ownerSession, tid, ev.eventId) !== undefined;
    if (!hasAnswer) return;
    matches.push({
      cardKey: getPendingQuestionIdentityKey(ownerSession, tid, ev.eventId),
      sessionName: ownerSession,
      ...(ev.eventId ? { eventId: ev.eventId } : {}),
      ...(tid ? { toolUseId: tid } : {}),
    });
  });
  return matches;
}

/**
 * Resolve answer text for ask events outside `windowEvents` using only
 * `historySignals.askLifecycleEntries` + `toolBoundaries` (O(askEvents + userMessages),
 * referentially stable across streaming assistant chunks). Blocking asks outside
 * the render window only accept explicit/submitted matches to avoid stealing
 * unrelated later replies when `assistant.text` boundaries are absent.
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
        || (!ev.eventId && tid && mergedSubmittedAskAnswers[tid])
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
