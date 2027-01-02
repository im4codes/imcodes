import { isUserVisible } from './util/isUserVisible.js';
import {
  extractAskQuestionsFromToolCallPayload,
  extractToolResultIdentity,
  isAskQuestionToolCallPayload,
  isAsyncFallbackMcpAskToolCallEvent,
  isCompletedNativeAskToolResultPayload,
  isFailedToolResultPayload,
  isMcpAskUserToolCallPayloadIdentity,
  isMcpSurfacedAskResultPayload,
  isNonBlockingAskQuestion,
  isPotentialAskQuestionToolCallPayload,
  normalizeAskQuestionsPayload,
  readAnsweredNativeAskToolResultText,
  resolveAskQuestionEventToolUseId,
  type AskQuestionItem,
} from '@shared/ask-question-normalize.js';
export { extractToolResultIdentity, isNonBlockingAskQuestion };
import { isHumanUserMessage } from '@shared/chat-message-origin.js';
export { isHumanUserMessage };
import { PUSH_TIMELINE_EVENT_MAX_AGE_MS, TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';

import {
  ASYNC_ASK_QUESTION_MAX_AGE_MS,
  TERMINAL_SESSION_STATES,
  buildAskQuestionsSignature,
  hasDistinctAskIn,
  isCompletedTurnBoundaryEvent,
  recordAskIdentity,
  type AskLogicalIdentity,
  type FindPendingAsyncQuestionsOptions,
} from './ask-question-dock-expiry.js';
export { ASYNC_ASK_QUESTION_MAX_AGE_MS, type FindPendingAsyncQuestionsOptions };

export const PRE_ASK_FLUSH_REORDER_WINDOW_MS = 2000;
export const UNIDENTIFIED_TOOL_RESULT_MAX_GAP = 10;

function isUnidentifiedToolResultWithinRange(
  ownerIndex: number,
  unidentifiedResultIndex: number | null,
): boolean {
  return unidentifiedResultIndex !== null
    && unidentifiedResultIndex > ownerIndex
    && unidentifiedResultIndex - ownerIndex <= UNIDENTIFIED_TOOL_RESULT_MAX_GAP;
}

export interface PendingAsyncQuestionsResult {
  questions: TrailingAskQuestion[];
  /** Earliest `event.ts + ASYNC_ASK_QUESTION_MAX_AGE_MS` among kept dockMode asks with a completed human turn after them. */
  nextDockExpiryTs: number;
}

export interface TrailingAskQuestionOptions {
  /** Exclude events flagged with `suppressPush` (for modal recovery only; inline ChatView stays interactive). */
  excludePushSuppressed?: boolean;
  /** Skip async MCP `ask_user` fallback `tool.call` events (handled separately by `findPendingAsyncQuestions`). */
  skipAsyncFallbackMcpCalls?: boolean;
}

export function isAskQuestionPushSuppressed(event: MinimalEvent): boolean {
  return event.payload?.[TIMELINE_SUPPRESS_PUSH_FIELD] === true;
}

export function isStaleLiveAskQuestionEvent(event: MinimalEvent, nowMs: number = Date.now()): boolean {
  if (isAskQuestionPushSuppressed(event)) return true;
  return typeof event.ts === 'number'
    && Number.isFinite(event.ts)
    && nowMs - event.ts > PUSH_TIMELINE_EVENT_MAX_AGE_MS;
}

export interface TrailingAskQuestion {
  toolUseId: string;
  eventId?: string;
  questions: unknown[];
  waitMs?: number;
  nonBlocking?: boolean;
}

interface MinimalEvent {
  eventId?: string;
  type: string;
  ts?: number;
  hidden?: boolean;
  summary?: boolean;
  payload?: Record<string, unknown> & { streaming?: boolean };
}

function isWithinPreAskFlushWindow(askTs: number | undefined, trailingAssistantTextTs: readonly number[]): boolean {
  if (trailingAssistantTextTs.length === 0) return true;
  if (typeof askTs !== 'number' || !Number.isFinite(askTs)) return false;
  for (const textTs of trailingAssistantTextTs) {
    const delta = textTs - askTs;
    if (delta < 0 || delta > PRE_ASK_FLUSH_REORDER_WINDOW_MS) return false;
  }
  return true;
}

/**
 * Find an ask.question the agent is still waiting on, by looking at the TAIL of
 * the timeline: if the most recent user-visible event is an `ask.question` (or a
 * fallback raw `tool.call` for `ask_question` / `AskUserQuestion` from an older
 * daemon without a subsequent result or reply), the agent asked and nothing has
 * followed — it's still pending. Skip system and agent `user.message` events.
 * A later visible message from the conversation (or a matching `tool.result`)
 * means it's no longer awaiting input, so return null.
 *
 * Legacy daemon tolerance: older daemons can flush a pre-ask `assistant.text`
 * slightly after `ask.question` in the same turn (observed ~59ms later). When no
 * human `user.message` or matching `tool.result` follows and the trailing `assistant.text`
 * carries a finite `ts` within `0 <= text.ts - ask.ts <= 2000`, tolerate it
 * without reopening older questions that lack timestamps or arrive later.
 */
export interface TrailingAskQuestionScanResult {
  question: TrailingAskQuestion | null;
  /** Earliest event index inspected before deciding, or -1 if the scan reached the start without a boundary. */
  stopIndex: number;
}

export function findTrailingAskQuestionWithBoundary(
  events: readonly MinimalEvent[],
  minIndex = 0,
  options?: TrailingAskQuestionOptions,
): TrailingAskQuestionScanResult {
  const floor = Math.max(0, minIndex);
  const excludePushSuppressed = options?.excludePushSuppressed === true;
  const completedToolIds = new Set<string>();
  const answeredToolIds = new Set<string>();
  const answeredEventIds = new Set<string>();
  const answeredPairIds = new Set<string>();
  let pendingUnidentifiedResultIndex: number | null = null;
  const trailingAssistantTextTs: number[] = [];
  let trailingUnattributedUserTs: number | null = null;
  let sawIdleBeforeTrailingUser = false;
  const skipAsyncFallbackMcpCalls = options?.skipAsyncFallbackMcpCalls === true;
  for (let i = events.length - 1; i >= floor; i--) {
    const event = events[i];
    if (event.hidden) {
      continue;
    }
    if (isNonBlockingAskQuestion(event)) {
      pendingUnidentifiedResultIndex = null;
      continue;
    }
    if (skipAsyncFallbackMcpCalls && event.type === 'tool.call' && isMcpAskUserToolCallPayloadIdentity(event.payload)) {
      pendingUnidentifiedResultIndex = null;
      continue;
    }
    if (
      event.type === 'session.state'
      && typeof event.payload?.state === 'string'
      && TERMINAL_SESSION_STATES.has(event.payload.state)
    ) {
      return { question: null, stopIndex: i };
    }
    if (event.type === 'session.state' && event.payload?.state === 'idle') {
      if (trailingUnattributedUserTs !== null) {
        sawIdleBeforeTrailingUser = true;
      }
      continue;
    }
    if (event.type === 'tool.result') {
      if (event.summary || isMcpSurfacedAskResultPayload(event.payload)) {
        pendingUnidentifiedResultIndex = null;
        continue;
      }
      const id = extractToolResultIdentity(event.payload);
      if (id) {
        completedToolIds.add(id);
        pendingUnidentifiedResultIndex = null;
      } else {
        pendingUnidentifiedResultIndex = i;
      }
      continue;
    }
    if (event.type === 'tool.call') {
      const unclaimedResultIndex: number | null = pendingUnidentifiedResultIndex;
      pendingUnidentifiedResultIndex = null;
      if (isAskQuestionToolCallPayload(event.payload)) {
        const questions = extractAskQuestionsFromToolCallPayload(event.payload);
        const toolUseId = resolveAskQuestionEventToolUseId(event);
        if (questions.length === 0) {
          if (toolUseId && !completedToolIds.has(toolUseId) && isUnidentifiedToolResultWithinRange(i, unclaimedResultIndex)) {
            completedToolIds.add(toolUseId);
          } else if (!toolUseId && isUnidentifiedToolResultWithinRange(i, unclaimedResultIndex)) {
            pendingUnidentifiedResultIndex = unclaimedResultIndex;
          }
          continue;
        }
        if (event.payload?._merged === true || event.payload?._toolFailed === true) return { question: null, stopIndex: i };
        if (excludePushSuppressed && isAskQuestionPushSuppressed(event)) return { question: null, stopIndex: i };
        if (!isWithinPreAskFlushWindow(event.ts, trailingAssistantTextTs)) return { question: null, stopIndex: i };
        if (!isWithinPostIdleUserWaitWindow(event, trailingUnattributedUserTs, sawIdleBeforeTrailingUser)) {
          return { question: null, stopIndex: i };
        }
        if (
          (toolUseId && (completedToolIds.has(toolUseId) || answeredToolIds.has(toolUseId)))
          || (typeof event.eventId === 'string' && event.eventId && (
            answeredEventIds.has(event.eventId)
            || (toolUseId && answeredPairIds.has(`${toolUseId}\0${event.eventId}`))
          ))
          || isUnidentifiedToolResultWithinRange(i, unclaimedResultIndex)
        ) {
          return { question: null, stopIndex: i };
        }
        return {
          question: {
            toolUseId,
            ...(typeof event.eventId === 'string' && event.eventId ? { eventId: event.eventId } : {}),
            questions,
            ...(typeof event.payload?.waitMs === 'number' ? { waitMs: event.payload.waitMs } : {}),
          },
          stopIndex: i,
        };
      }
      continue;
    }
    if (!isUserVisible(event)) continue;
    if (event.type === 'user.message' && !isHumanUserMessage(event)) continue;
    if (event.type === 'user.message') {
      const msgToolUseId = readUserMessageAskToolUseId(event.payload);
      const msgEventId = readUserMessageAskQuestionEventId(event.payload);
      if (msgToolUseId || msgEventId) {
        if (String(event.payload?.text ?? '').trim().length > 0) {
          if (msgToolUseId && msgEventId) {
            answeredPairIds.add(`${msgToolUseId}\0${msgEventId}`);
          } else if (msgToolUseId) {
            answeredToolIds.add(msgToolUseId);
          } else if (msgEventId) {
            answeredEventIds.add(msgEventId);
          }
        }
        continue;
      }
      if (
        trailingUnattributedUserTs !== null
        || typeof event.ts !== 'number'
        || !Number.isFinite(event.ts)
      ) {
        return { question: null, stopIndex: i };
      }
      trailingUnattributedUserTs = event.ts;
      continue;
    }
    if (event.type === 'assistant.text') {
      if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) return { question: null, stopIndex: i };
      trailingAssistantTextTs.push(event.ts);
      continue;
    }
    if (event.type !== 'ask.question') return { question: null, stopIndex: i }; // a later visible message → not waiting
    if (excludePushSuppressed && isAskQuestionPushSuppressed(event)) return { question: null, stopIndex: i };
    if (!isWithinPreAskFlushWindow(event.ts, trailingAssistantTextTs)) return { question: null, stopIndex: i };
    if (!isWithinPostIdleUserWaitWindow(event, trailingUnattributedUserTs, sawIdleBeforeTrailingUser)) {
      return { question: null, stopIndex: i };
    }
    const questions = normalizeAskQuestionsPayload(event.payload?.questions);
    if (questions.length === 0) return { question: null, stopIndex: i };
    const toolUseId = resolveAskQuestionEventToolUseId(event);
    if (
      (toolUseId && (completedToolIds.has(toolUseId) || answeredToolIds.has(toolUseId)))
      || (typeof event.eventId === 'string' && event.eventId && (
        answeredEventIds.has(event.eventId)
        || (toolUseId && answeredPairIds.has(`${toolUseId}\0${event.eventId}`))
      ))
      || isUnidentifiedToolResultWithinRange(i, pendingUnidentifiedResultIndex)
    ) {
      return { question: null, stopIndex: i };
    }
    return {
      question: {
        toolUseId,
        ...(typeof event.eventId === 'string' && event.eventId ? { eventId: event.eventId } : {}),
        questions,
        ...(typeof event.payload?.waitMs === 'number' ? { waitMs: event.payload.waitMs } : {}),
      },
      stopIndex: i,
    };
  }
  return { question: null, stopIndex: -1 };
}

function isWithinPostIdleUserWaitWindow(
  askEvent: MinimalEvent,
  trailingUnattributedUserTs: number | null,
  sawIdleBeforeTrailingUser: boolean,
): boolean {
  if (trailingUnattributedUserTs === null) return true;
  if (!sawIdleBeforeTrailingUser) return false;
  const waitMs = askEvent.payload?.waitMs;
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) return false;
  if (typeof askEvent.ts !== 'number' || !Number.isFinite(askEvent.ts)) return false;
  const delta = trailingUnattributedUserTs - askEvent.ts;
  return delta >= 0 && delta <= waitMs;
}

export function findTrailingAskQuestion(
  events: readonly MinimalEvent[],
  options?: TrailingAskQuestionOptions,
): TrailingAskQuestion | null {
  return findTrailingAskQuestionWithBoundary(events, 0, options).question;
}

export function isAsyncFallbackMcpAskToolCall(event: MinimalEvent): boolean {
  return isAsyncFallbackMcpAskToolCallEvent(event);
}

export function isInteractiveNonBlockingAskEvent(event: MinimalEvent): boolean {
  return isNonBlockingAskQuestion(event) || isAsyncFallbackMcpAskToolCall(event);
}

/**
 * Async questions close on an explicitly correlated answer, OR expire for modal
 * re-surfacing once the human has clearly moved on in the conversation or the
 * prompt has exceeded `ASYNC_ASK_QUESTION_MAX_AGE_MS`.
 */
function hasAskDetailInputOrRaw(detail: unknown): boolean {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return false;
  const record = detail as Record<string, unknown>;
  return record.input !== undefined || record.raw !== undefined;
}

export interface AskToolBoundary {
  readonly index: number;
  readonly kind: 'call' | 'result';
}

export interface MergeAskPlaceholderOptions {
  /** Original timeline indices parallel to `events` when `events` is a compressed slice. */
  originalIndices?: readonly number[];
  /** Sorted non-hidden `tool.call` / `tool.result` boundaries in the original timeline. */
  toolBoundaries?: readonly AskToolBoundary[];
}

function hasToolBoundaryStrictlyBetween(
  boundaries: readonly AskToolBoundary[],
  startIndex: number,
  endIndex: number,
): boolean {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boundaries[mid]!.index <= startIndex) lo = mid + 1;
    else hi = mid;
  }
  return lo < boundaries.length && boundaries[lo]!.index < endIndex;
}

/**
 * Pair unmerged potential ask `tool.call` placeholders with matching `tool.result`
 * events carrying `detail.input`/`detail.raw` or error state so full-history
 * pending and answer resolution matches `ChatView` merged rendering.
 */
export function mergeAskPlaceholderToolCalls<T extends MinimalEvent>(
  events: readonly T[],
  options?: MergeAskPlaceholderOptions,
): T[] {
  let hasPotentialCall = false;
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (!ev.hidden && ev.type === 'tool.call' && ev.payload?._merged !== true && isPotentialAskQuestionToolCallPayload(ev.payload)) {
      hasPotentialCall = true;
      break;
    }
  }
  if (!hasPotentialCall) return events as T[];

  const originalIndices = options?.originalIndices;
  const toolBoundaries = options?.toolBoundaries;
  const resultsById = new Map<string, number[]>();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.hidden || ev.type !== 'tool.result') continue;
    const id = extractToolResultIdentity(ev.payload);
    if (!id) continue;
    const bucket = resultsById.get(id);
    if (bucket) bucket.push(i);
    else resultsById.set(id, [i]);
  }

  let changed = false;
  const out = events.slice();
  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i];
    if (ev.hidden || ev.type !== 'tool.call' || ev.payload?._merged === true || !isPotentialAskQuestionToolCallPayload(ev.payload)) {
      continue;
    }
    const callId = extractToolResultIdentity(ev.payload);
    let resultIdx = -1;
    if (callId) {
      const bucket = resultsById.get(callId);
      while (bucket && bucket.length > 0) {
        const nextIdx = bucket.shift()!;
        if (nextIdx > i) {
          resultIdx = nextIdx;
          break;
        }
      }
    }
    if (resultIdx === -1) {
      const origI = originalIndices ? originalIndices[i]! : i;
      for (let j = i + 1; j < events.length; j += 1) {
        const candidate = events[j];
        if (candidate.hidden) continue;
        const origJ = originalIndices ? originalIndices[j]! : j;
        if (origJ - origI > UNIDENTIFIED_TOOL_RESULT_MAX_GAP) break;
        if (toolBoundaries && hasToolBoundaryStrictlyBetween(toolBoundaries, origI, origJ)) {
          break;
        }
        if (candidate.type === 'tool.result') {
          if (extractToolResultIdentity(candidate.payload)) break;
          resultIdx = j;
          break;
        }
        if (candidate.type === 'tool.call') break;
      }
    }
    if (resultIdx === -1) continue;
    const res = events[resultIdx];
    const failed = isFailedToolResultPayload(res.payload);
    if (!failed && !hasAskDetailInputOrRaw(res.payload?.detail)) continue;
    changed = true;
    out[i] = {
      ...ev,
      payload: {
        ...ev.payload,
        _merged: true,
        _toolFailed: failed,
        _callPayloadInput: ev.payload?.input,
        ...(ev.payload?.detail ? { _callDetail: ev.payload.detail } : {}),
        ...(res.payload?.detail ? { _resultDetail: res.payload.detail } : {}),
      },
    };
  }
  return changed ? out : (events as T[]);
}

export function findPendingAsyncQuestionsWithMeta(
  events: readonly MinimalEvent[],
  options?: FindPendingAsyncQuestionsOptions,
): PendingAsyncQuestionsResult {
  const sourceEvents = options?.skipPlaceholderMerge ? events : mergeAskPlaceholderToolCalls(events);
  let hasNonBlockingAsk = false;
  for (let i = 0; i < sourceEvents.length; i += 1) {
    const ev = sourceEvents[i]!;
    if (!ev.hidden && isInteractiveNonBlockingAskEvent(ev)) {
      hasNonBlockingAsk = true;
      break;
    }
  }
  if (!hasNonBlockingAsk) {
    return { questions: [], nextDockExpiryTs: Number.POSITIVE_INFINITY };
  }

  // Compute causal & structured unattributed answers upfront so answering a sibling
  // non-blocking ask via `[Header] Choice` does not count as an unrelated move-on turn.
  const causal = buildCausalAskAnswerIndex(sourceEvents);
  const structuredAnswers = resolveStructuredUnattributedAsyncAnswers(
    sourceEvents,
    causal,
  );

  const seen = new Set<string>();
  const pending: Array<TrailingAskQuestion & { eventIndex: number; expiryTs: number | null }> = [];
  const includeExpiredAndSuppressed = options?.includeExpiredAndSuppressed === true;
  const dockMode = options?.dockMode === true && !includeExpiredAndSuppressed;
  const explicitNow = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : undefined;
  const explicitAnchor = typeof options?.anchorTs === 'number' && Number.isFinite(options.anchorTs)
    ? options.anchorTs
    : undefined;
  const baseAnchor = explicitNow !== undefined && explicitAnchor !== undefined
    ? Math.max(explicitNow, explicitAnchor)
    : (explicitNow ?? explicitAnchor);
  let maxLaterTs: number | undefined;
  let humanUsersAfter = 0;
  let sawCompletedTurnAfter = false;
  let sawHumanWithCompletedTurnAfter = false;
  const asksAfter: AskLogicalIdentity[] = [];
  const asksAfterHuman: AskLogicalIdentity[] = [];
  const failedToolIds = new Set<string>();

  for (let index = sourceEvents.length - 1; index >= 0; index--) {
    const event = sourceEvents[index];
    if (event.hidden) continue;

    if (event.type === 'tool.result' && isFailedToolResultPayload(event.payload)) {
      const failedId = extractToolResultIdentity(event.payload);
      if (failedId) failedToolIds.add(failedId);
    }

  const isAskEvent = isAskTimelineEvent(event);
    const toolUseId = isAskEvent ? resolveAskQuestionEventToolUseId(event) : '';
    const askQuestions = isAskEvent
      ? (event.type === 'tool.call'
          ? extractAskQuestionsFromToolCallPayload(event.payload)
          : normalizeAskQuestionsPayload(event.payload?.questions))
      : [];
    const isFailedAskToolCall = event.type === 'tool.call'
      && (event.payload?._toolFailed === true || Boolean(toolUseId && failedToolIds.has(toolUseId)));
    const currentIdentity: AskLogicalIdentity = {
      toolUseId,
      eventId: typeof event.eventId === 'string' ? event.eventId.trim() : '',
      ...(askQuestions.length > 0 ? { questionsSignature: buildAskQuestionsSignature(askQuestions) } : {}),
    };

    if (isInteractiveNonBlockingAskEvent(event)) {
      if (event.type === 'tool.call' && toolUseId && failedToolIds.has(toolUseId)) {
        continue;
      }
      const dedupKey = toolUseId && event.eventId
        ? `pair:${toolUseId}\0${event.eventId}`
        : toolUseId
          ? `tool:${toolUseId}`
          : ((includeExpiredAndSuppressed || dockMode) && typeof event.eventId === 'string' && event.eventId ? `event:${event.eventId}` : '');
      if (dedupKey && !seen.has(dedupKey)) {
        seen.add(dedupKey);
        if (askQuestions.length > 0) {
          const anchorTs = baseAnchor !== undefined && maxLaterTs !== undefined
            ? Math.max(baseAnchor, maxLaterTs)
            : (baseAnchor ?? maxLaterTs);
          const hasFiniteTs = typeof event.ts === 'number' && Number.isFinite(event.ts);
          const isAged = hasFiniteTs
            && anchorTs !== undefined
            && anchorTs - event.ts! > ASYNC_ASK_QUESTION_MAX_AGE_MS;
          const sawHumanBeforeNewerAsk = hasDistinctAskIn(asksAfterHuman, currentIdentity);
          const expiredByTurn = includeExpiredAndSuppressed
            ? false
            : dockMode
              ? (humanUsersAfter >= 2 || sawHumanBeforeNewerAsk)
              : (humanUsersAfter >= 2 || sawHumanWithCompletedTurnAfter);
          const expiredByAge = includeExpiredAndSuppressed
            ? false
            : dockMode
              ? (sawHumanWithCompletedTurnAfter && isAged)
              : isAged;
          const suppressed = !includeExpiredAndSuppressed && !dockMode && isAskQuestionPushSuppressed(event);
          if (!suppressed && !expiredByTurn && !expiredByAge) {
            pending.push({
              toolUseId,
              eventId: event.eventId,
              questions: askQuestions,
              nonBlocking: true,
              eventIndex: index,
              expiryTs: dockMode && sawHumanWithCompletedTurnAfter && hasFiniteTs
                ? event.ts! + ASYNC_ASK_QUESTION_MAX_AGE_MS
                : null,
            });
          }
        }
      }
      if (isAskEvent && !isFailedAskToolCall && !causal.placeholderIndices.has(index)) {
        recordAskIdentity(asksAfter, currentIdentity);
      }
    } else if (isAskEvent && !isFailedAskToolCall && !causal.placeholderIndices.has(index)) {
      recordAskIdentity(asksAfter, currentIdentity);
    } else if (
      isHumanUserMessage(event)
      && isUserVisible(event)
      && !readUserMessageAskToolUseId(event.payload)
      && !readUserMessageAskQuestionEventId(event.payload)
      && (!dockMode || !structuredAnswers.claimedUserMsgIndices.has(index))
    ) {
      humanUsersAfter += 1;
      if (sawCompletedTurnAfter) {
        sawHumanWithCompletedTurnAfter = true;
      }
      for (const askId of asksAfter) {
        recordAskIdentity(asksAfterHuman, askId);
      }
    } else if (isCompletedTurnBoundaryEvent(event, { includeTerminalStates: dockMode })) {
      sawCompletedTurnAfter = true;
    }

    if (typeof event.ts === 'number' && Number.isFinite(event.ts)) {
      maxLaterTs = maxLaterTs === undefined ? event.ts : Math.max(maxLaterTs, event.ts);
    }
  }
  if (pending.length === 0) {
    return { questions: [], nextDockExpiryTs: Number.POSITIVE_INFINITY };
  }
  let nextDockExpiryTs = Number.POSITIVE_INFINITY;
  const kept = pending.reverse().filter((question) => {
    if (causal.explicitByEventIndex.has(question.eventIndex)) return false;
    if (causal.nativeByEventIndex.has(question.eventIndex)) return false;
    if (structuredAnswers.byEventIndex.has(question.eventIndex)) return false;
    if (question.expiryTs !== null && question.expiryTs < nextDockExpiryTs) {
      nextDockExpiryTs = question.expiryTs;
    }
    return true;
  }).map(({ eventIndex: _eventIndex, expiryTs: _expiryTs, ...rest }) => rest);
  return { questions: kept, nextDockExpiryTs };
}

export function findPendingAsyncQuestions(
  events: readonly MinimalEvent[],
  options?: FindPendingAsyncQuestionsOptions,
): TrailingAskQuestion[] {
  return findPendingAsyncQuestionsWithMeta(events, options).questions;
}

export interface HistoryAskQuestionSnapshot {
  trailing: TrailingAskQuestion | null;
  asyncQuestions: TrailingAskQuestion[];
  /** Canonical identity tokens (`tool:<toolUseId>` / `event:<eventId>`) present anywhere in `events`. */
  seenIdentities: ReadonlySet<string>;
  /** Tool use IDs explicitly answered by visible human `user.message` (`payload.askToolUseId`). */
  answeredToolIds: ReadonlySet<string>;
  /** Event-attributed identities of resolved questions (preserves `eventId` so callers never write colliding bare `tool:` keys). */
  answeredIdentities?: ReadonlyArray<{ toolUseId?: string; eventId?: string }>;
  /** Tool use IDs resolved by a `tool.result` (`toolCallId` / `toolUseId` / `id`). */
  completedToolIds: ReadonlySet<string>;
  /** Highest finite `event.ts` across visible human `user.message` or unidentified `tool.result` events. */
  latestHumanTerminalTs: number | null;
  /** Highest finite `event.ts` across visible non-streaming `assistant.text` events. */
  latestAssistantTerminalTs: number | null;
  /** Highest finite `event.ts` across `session.state: 'idle'` events. */
  latestIdleTs?: number | null;
  /** Original daemon `event.ts` keyed by ask identity token (`tool:<id>` / `event:<id>`). */
  askEventTsByIdentity?: ReadonlyMap<string, number>;
  /** Prompt origin kind keyed by ask identity token (`tool:<id>` / `event:<id>`). */
  askKindsByIdentity?: ReadonlyMap<string, 'native' | 'mcp' | 'mcp_fallback'>;
}

export function resolveSnapshotAskKind(
  snapshot: Pick<HistoryAskQuestionSnapshot, 'askKindsByIdentity'>,
  toolUseId: string,
  eventId?: string,
): 'native' | 'mcp' | 'mcp_fallback' | undefined {
  const map = snapshot.askKindsByIdentity;
  if (!map) return undefined;
  const trimmedTool = toolUseId.trim();
  const trimmedEvent = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedTool && trimmedEvent) {
    const byPair = map.get(`pair:${trimmedTool}\0${trimmedEvent}`);
    if (byPair) return byPair;
  }
  if (trimmedEvent) {
    const byEvent = map.get(`event:${trimmedEvent}`);
    if (byEvent) return byEvent;
  }
  if (trimmedTool) {
    const byTool = map.get(`tool:${trimmedTool}`);
    if (byTool) return byTool;
  }
  return undefined;
}

export function resolveSnapshotAskEventTs(
  snapshot: Pick<HistoryAskQuestionSnapshot, 'askEventTsByIdentity'>,
  toolUseId: string,
  eventId?: string,
): number | undefined {
  const map = snapshot.askEventTsByIdentity;
  if (!map) return undefined;
  const trimmedTool = toolUseId.trim();
  const trimmedEvent = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedTool && trimmedEvent) {
    const byPair = map.get(`pair:${trimmedTool}\0${trimmedEvent}`);
    if (typeof byPair === 'number' && Number.isFinite(byPair)) return byPair;
  }
  if (trimmedEvent) {
    const byEvent = map.get(`event:${trimmedEvent}`);
    if (typeof byEvent === 'number' && Number.isFinite(byEvent)) return byEvent;
  }
  if (trimmedTool) {
    const byTool = map.get(`tool:${trimmedTool}`);
    if (typeof byTool === 'number' && Number.isFinite(byTool)) return byTool;
  }
  return undefined;
}

function resolveAskEventKind(event: MinimalEvent): 'native' | 'mcp' | 'mcp_fallback' {
  if (event.type === 'tool.call' && isAsyncFallbackMcpAskToolCallEvent(event)) return 'mcp_fallback';
  if (event.type === 'ask.question' && event.payload?.mcpAskUser === true) return 'mcp';
  return 'native';
}

function addSeenAskIdentity(
  seen: Set<string>,
  event: MinimalEvent,
  askEventTsByIdentity?: Map<string, number>,
  askKindsByIdentity?: Map<string, 'native' | 'mcp' | 'mcp_fallback'>,
): void {
  if (event.hidden) return;
  if (event.type !== 'ask.question' && !(event.type === 'tool.call' && isAskQuestionToolCallPayload(event.payload))) {
    return;
  }
  const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : undefined;
  const kind = resolveAskEventKind(event);
  const toolUseId = resolveAskQuestionEventToolUseId(event);
  if (toolUseId) {
    const token = `tool:${toolUseId}`;
    seen.add(token);
    if (ts !== undefined) askEventTsByIdentity?.set(token, ts);
    askKindsByIdentity?.set(token, kind);
  }
  const eventId = typeof event.eventId === 'string' ? event.eventId.trim() : '';
  if (eventId) {
    const token = `event:${eventId}`;
    seen.add(token);
    if (ts !== undefined) askEventTsByIdentity?.set(token, ts);
    askKindsByIdentity?.set(token, kind);
  }
  if (toolUseId && eventId) {
    const pairToken = `pair:${toolUseId}\0${eventId}`;
    if (ts !== undefined) askEventTsByIdentity?.set(pairToken, ts);
    askKindsByIdentity?.set(pairToken, kind);
  }
}

export function collectHistoryAskQuestionSnapshot(
  events: readonly MinimalEvent[],
  options?: FindPendingAsyncQuestionsOptions,
): HistoryAskQuestionSnapshot {
  const seenIdentities = new Set<string>();
  const askEventTsByIdentity = new Map<string, number>();
  const askKindsByIdentity = new Map<string, 'native' | 'mcp' | 'mcp_fallback'>();
  const completedToolIds = new Set<string>();
  let latestHumanTerminalTs: number | null = null;
  let latestAssistantTerminalTs: number | null = null;
  let latestIdleTs: number | null = null;
  for (const event of events) {
    if (event.hidden) continue;
    addSeenAskIdentity(seenIdentities, event, askEventTsByIdentity, askKindsByIdentity);
    const ts = typeof event.ts === 'number' && Number.isFinite(event.ts) ? event.ts : null;
    if (
      event.type === 'session.state'
      && typeof event.payload?.state === 'string'
      && TERMINAL_SESSION_STATES.has(event.payload.state)
    ) {
      if (ts !== null && (latestHumanTerminalTs === null || ts > latestHumanTerminalTs)) {
        latestHumanTerminalTs = ts;
      }
      continue;
    }
    if (event.type === 'session.state' && event.payload?.state === 'idle') {
      if (ts !== null && (latestIdleTs === null || ts > latestIdleTs)) {
        latestIdleTs = ts;
      }
      continue;
    }
    if (event.type === 'tool.result') {
      if (event.summary || isMcpSurfacedAskResultPayload(event.payload)) continue;
      const id = extractToolResultIdentity(event.payload);
      if (id) {
        const askKind = askKindsByIdentity.get(`tool:${id}`);
        if (askKind === 'mcp') continue;
        if (askKind !== 'mcp_fallback' && isFailedToolResultPayload(event.payload)) continue;
        completedToolIds.add(id);
      } else if (ts !== null && (latestHumanTerminalTs === null || ts > latestHumanTerminalTs)) {
        latestHumanTerminalTs = ts;
      }
      continue;
    }
    if (event.type === 'user.message' && isHumanUserMessage(event)) {
      const msgToolUseId = readUserMessageAskToolUseId(event.payload);
      const msgEventId = readUserMessageAskQuestionEventId(event.payload);
      if ((msgToolUseId || msgEventId) && String(event.payload?.text ?? '').trim().length === 0) {
        continue;
      }
      if (ts !== null && (latestHumanTerminalTs === null || ts > latestHumanTerminalTs)) {
        latestHumanTerminalTs = ts;
      }
      continue;
    }
    if (event.type === 'assistant.text' && isUserVisible(event)) {
      if (ts !== null && (latestAssistantTerminalTs === null || ts > latestAssistantTerminalTs)) {
        latestAssistantTerminalTs = ts;
      }
    }
  }
  const sourceEvents = mergeAskPlaceholderToolCalls(events);
  const causal = buildCausalAskAnswerIndex(sourceEvents);
  const structuredAsyncAnswers = resolveStructuredUnattributedAsyncAnswers(
    sourceEvents,
    causal,
  );
  const answeredIdentities: Array<{ toolUseId?: string; eventId?: string }> = [];
  const seenAnsweredKeys = new Set<string>();
  const addAnsweredIdentity = (toolUseId?: string, eventId?: string) => {
    const tid = toolUseId?.trim() || '';
    const eid = eventId?.trim() || '';
    if (!tid && !eid) return;
    const dedup = `${tid}\0${eid}`;
    if (seenAnsweredKeys.has(dedup)) return;
    seenAnsweredKeys.add(dedup);
    answeredIdentities.push({
      ...(tid ? { toolUseId: tid } : {}),
      ...(eid ? { eventId: eid } : {}),
    });
  };
  const answeredToolIds = new Set<string>();
  const askToolCounts = new Map<string, number>();
  for (const ev of sourceEvents) {
    if (!ev.hidden && isAskTimelineEvent(ev)) {
      const tid = resolveAskQuestionEventToolUseId(ev);
      if (tid) askToolCounts.set(tid, (askToolCounts.get(tid) ?? 0) + 1);
    }
  }
  for (const idx of causal.explicitByEventIndex.keys()) {
    if (causal.placeholderIndices.has(idx)) continue;
    const ev = sourceEvents[idx]!;
    const tid = resolveAskQuestionEventToolUseId(ev);
    const eid = typeof ev.eventId === 'string' && ev.eventId.trim() ? ev.eventId.trim() : undefined;
    addAnsweredIdentity(tid, eid);
  }
  for (const idx of causal.nativeByEventIndex.keys()) {
    if (causal.placeholderIndices.has(idx)) continue;
    const ev = sourceEvents[idx]!;
    const tid = resolveAskQuestionEventToolUseId(ev);
    const eid = typeof ev.eventId === 'string' && ev.eventId.trim() ? ev.eventId.trim() : undefined;
    addAnsweredIdentity(tid, eid);
    if (tid && (askToolCounts.get(tid) ?? 0) <= 1) answeredToolIds.add(tid);
  }
  for (const idx of structuredAsyncAnswers.byEventIndex.keys()) {
    if (causal.placeholderIndices.has(idx)) continue;
    const ev = sourceEvents[idx]!;
    const tid = resolveAskQuestionEventToolUseId(ev);
    const eid = typeof ev.eventId === 'string' && ev.eventId.trim() ? ev.eventId.trim() : undefined;
    addAnsweredIdentity(tid, eid);
    if (tid && (askToolCounts.get(tid) ?? 0) <= 1) answeredToolIds.add(tid);
  }
  for (const tid of causal.unmatchedToolOnlyAnswers.keys()) {
    if (!askToolCounts.has(tid)) {
      // Do NOT emit bare tool-only entries into `answeredIdentities`: a partial history
      // slice lacking the question event must not persist a permanent `tool:` key that
      // closes future sibling questions sharing `toolUseId`.
      answeredToolIds.add(tid);
    }
  }
  for (const tid of causal.uniqueExplicitToolIds) {
    if ((askToolCounts.get(tid) ?? 0) <= 1) {
      answeredToolIds.add(tid);
    }
  }
  for (const eid of causal.unmatchedEventOnlyAnswers.keys()) {
    addAnsweredIdentity(undefined, eid);
  }
  return {
    trailing: findTrailingAskQuestion(events, { excludePushSuppressed: true }),
    asyncQuestions: findPendingAsyncQuestions(sourceEvents, { ...options, skipPlaceholderMerge: true }),
    seenIdentities,
    answeredToolIds,
    answeredIdentities,
    completedToolIds,
    latestHumanTerminalTs,
    latestAssistantTerminalTs,
    latestIdleTs,
    askEventTsByIdentity,
    askKindsByIdentity,
  };
}

export function isAnyAskBoundaryEvent(event: MinimalEvent): boolean {
  return event.type === 'ask.question'
    || (event.type === 'tool.call' && isAskQuestionToolCallPayload(event.payload));
}

function isAskTimelineEvent(event: MinimalEvent): boolean {
  if (event.type === 'ask.question') return normalizeAskQuestionsPayload(event.payload?.questions).length > 0;
  if (event.type === 'tool.call' && isAskQuestionToolCallPayload(event.payload)) {
    return extractAskQuestionsFromToolCallPayload(event.payload).length > 0;
  }
  return false;
}

export function readUserMessageAskToolUseId(payload: Record<string, unknown> | undefined): string {
  const raw = payload?.askToolUseId;
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

export function readUserMessageAskQuestionEventId(payload: Record<string, unknown> | undefined): string {
  const raw = payload?.askQuestionEventId;
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

interface CausalAskResolution {
  text: string;
  index: number;
}

interface CausalAskAnswerIndex {
  explicitByEventIndex: Map<number, CausalAskResolution>;
  nativeByEventIndex: Map<number, CausalAskResolution>;
  /** Tool-only replies that had no matching ask event in the slice (for partial history compatibility). */
  unmatchedToolOnlyAnswers: Map<string, CausalAskResolution>;
  /** Tool-only replies bound to a single unambiguous preceding ask event (compat for `answeredToolIds`). */
  uniqueExplicitToolIds: Set<string>;
  /** Event-only replies that had no matching ask event in the slice. */
  unmatchedEventOnlyAnswers: Map<string, CausalAskResolution>;
  /** Indices of `tool.call` placeholder events paired with a canonical `ask.question` in the same logical group. */
  placeholderIndices: Set<number>;
}

/**
 * Single-pass causal binding of ask replies and native `tool.result`s over a
 * placeholder-merged timeline.
 *
 * - Explicit dual-ID `(askToolUseId, askQuestionEventId)` and `askQuestionEventId`-only
 *   replies bind strictly to the matching event identity.
 * - Legacy tool-only `askToolUseId` replies and native async `tool.result`s bind
 *   strictly at their arrival position to the unique unresolved preceding ask event
 *   sharing that `toolUseId`. Future questions appended later can never retroactively
 *   claim a prior reply or invalidate an already-bound answer.
 */
function buildCausalAskAnswerIndex(sourceEvents: readonly MinimalEvent[]): CausalAskAnswerIndex {
  const explicitByEventIndex = new Map<number, CausalAskResolution>();
  const nativeByEventIndex = new Map<number, CausalAskResolution>();
  const unmatchedToolOnlyAnswers = new Map<string, CausalAskResolution>();
  const uniqueExplicitToolIds = new Set<string>();
  const unmatchedEventOnlyAnswers = new Map<string, CausalAskResolution>();
  const placeholderIndices = new Set<number>();

  const failedToolIds = new Set<string>();
  const indexByPair = new Map<string, number>();
  const indexByEventId = new Map<string, number>();
  const askKindByIndex = new Map<number, 'native_async' | 'native_blocking' | 'mcp'>();
  const askToolByIndex = new Map<number, string>();
  for (let i = 0; i < sourceEvents.length; i += 1) {
    const ev = sourceEvents[i]!;
    if (ev.hidden) continue;
    if (ev.type === 'tool.result' && isFailedToolResultPayload(ev.payload)) {
      const failedId = extractToolResultIdentity(ev.payload);
      if (failedId) failedToolIds.add(failedId);
    }
  }
  for (let i = 0; i < sourceEvents.length; i += 1) {
    const ev = sourceEvents[i]!;
    if (ev.hidden) continue;
    if (!isAskTimelineEvent(ev) && !(ev.type === 'tool.call' && isAsyncFallbackMcpAskToolCallEvent(ev))) continue;
    const tid = resolveAskQuestionEventToolUseId(ev);
    if (ev.type === 'tool.call' && tid && failedToolIds.has(tid)) continue;
    const eid = typeof ev.eventId === 'string' && ev.eventId.trim() ? ev.eventId.trim() : '';
    if (tid && eid) indexByPair.set(`${tid}\0${eid}`, i);
    if (eid) indexByEventId.set(eid, i);
    if (tid) askToolByIndex.set(i, tid);
    if (ev.type === 'tool.call' && isAsyncFallbackMcpAskToolCallEvent(ev)) {
      askKindByIndex.set(i, 'mcp');
    } else if (ev.type === 'ask.question') {
      if (ev.payload?.mcpAskUser === true) askKindByIndex.set(i, 'mcp');
      else if (isNonBlockingAskQuestion(ev)) askKindByIndex.set(i, 'native_async');
      else askKindByIndex.set(i, 'native_blocking');
    } else if (isInteractiveNonBlockingAskEvent(ev)) {
      askKindByIndex.set(i, 'native_async');
    } else {
      askKindByIndex.set(i, 'native_blocking');
    }
  }

  const pendingByTool = new Map<string, number[]>();
  const removePending = (tid: string, idx: number) => {
    const list = pendingByTool.get(tid);
    if (!list) return;
    const pos = list.indexOf(idx);
    if (pos >= 0) list.splice(pos, 1);
    if (list.length === 0) pendingByTool.delete(tid);
  };

  const resolveUniqueOpenLogicalTargets = (open: number[] | undefined): number[] | null => {
    if (!open || open.length === 0) return null;
    if (open.length === 1) return [open[0]!];
    const canonicalCount = open.filter((idx) => sourceEvents[idx]?.type === 'ask.question').length;
    return canonicalCount === 1 ? [...open] : null;
  };

  const resolveLogicalAskKind = (targets: number[]): 'native_async' | 'native_blocking' | 'mcp' | undefined => {
    const canonicalIndices = targets.filter((idx) => sourceEvents[idx]?.type === 'ask.question');
    if (canonicalIndices.length === 1) {
      return askKindByIndex.get(canonicalIndices[0]!);
    }
    return askKindByIndex.get(targets[0]!);
  };

  const markLogicalPlaceholders = (targets: number[]) => {
    const canonicalIndices = targets.filter((idx) => sourceEvents[idx]?.type === 'ask.question');
    if (canonicalIndices.length !== 1) return;
    for (const idx of targets) {
      if (sourceEvents[idx]?.type === 'tool.call') {
        placeholderIndices.add(idx);
      }
    }
  };

  for (let i = 0; i < sourceEvents.length; i += 1) {
    const ev = sourceEvents[i]!;
    if (ev.hidden) continue;
    if (askKindByIndex.has(i)) {
      const tid = askToolByIndex.get(i);
      if (tid) {
        const list = pendingByTool.get(tid);
        if (list) list.push(i);
        else pendingByTool.set(tid, [i]);
      }
      continue;
    }
    if (ev.type === 'user.message' && isHumanUserMessage(ev)) {
      const msgToolId = readUserMessageAskToolUseId(ev.payload);
      const msgEventId = readUserMessageAskQuestionEventId(ev.payload);
      const text = String(ev.payload?.text ?? '').trim();
      if (!text || (!msgToolId && !msgEventId)) continue;
      if (msgToolId && msgEventId) {
        const targetIdx = indexByPair.get(`${msgToolId}\0${msgEventId}`);
        if (targetIdx !== undefined && !explicitByEventIndex.has(targetIdx)) {
          const openTargets = resolveUniqueOpenLogicalTargets(pendingByTool.get(msgToolId));
          if (openTargets && openTargets.includes(targetIdx)) {
            markLogicalPlaceholders(openTargets);
            for (const idx of openTargets) {
              if (!explicitByEventIndex.has(idx)) {
                explicitByEventIndex.set(idx, { text, index: i });
              }
              removePending(msgToolId, idx);
            }
          } else {
            explicitByEventIndex.set(targetIdx, { text, index: i });
            removePending(msgToolId, targetIdx);
          }
        }
        continue;
      }
      if (msgEventId) {
        const targetIdx = indexByEventId.get(msgEventId);
        if (targetIdx !== undefined && !explicitByEventIndex.has(targetIdx)) {
          const tid = askToolByIndex.get(targetIdx);
          const openTargets = tid ? resolveUniqueOpenLogicalTargets(pendingByTool.get(tid)) : null;
          if (tid && openTargets && openTargets.includes(targetIdx)) {
            markLogicalPlaceholders(openTargets);
            for (const idx of openTargets) {
              if (!explicitByEventIndex.has(idx)) {
                explicitByEventIndex.set(idx, { text, index: i });
              }
              removePending(tid, idx);
            }
          } else {
            explicitByEventIndex.set(targetIdx, { text, index: i });
            if (tid) removePending(tid, targetIdx);
          }
        } else if (targetIdx === undefined && !unmatchedEventOnlyAnswers.has(msgEventId)) {
          unmatchedEventOnlyAnswers.set(msgEventId, { text, index: i });
        }
        continue;
      }
      const open = pendingByTool.get(msgToolId);
      const targets = resolveUniqueOpenLogicalTargets(open);
      if (targets) {
        markLogicalPlaceholders(targets);
        for (const targetIdx of targets) {
          if (!explicitByEventIndex.has(targetIdx)) {
            explicitByEventIndex.set(targetIdx, { text, index: i });
          }
          removePending(msgToolId, targetIdx);
        }
        uniqueExplicitToolIds.add(msgToolId);
      } else if ((!open || open.length === 0) && !unmatchedToolOnlyAnswers.has(msgToolId)) {
        unmatchedToolOnlyAnswers.set(msgToolId, { text, index: i });
      }
      continue;
    }
    if (ev.type === 'tool.result') {
      const tid = extractToolResultIdentity(ev.payload);
      if (!tid) continue;
      const targets = resolveUniqueOpenLogicalTargets(pendingByTool.get(tid));
      if (!targets) continue;
      // Use the canonical ask.question's classification when paired with a placeholder tool.call
      // so a placeholder's default `native_blocking` never suppresses a `nonBlocking` ask result.
      if (resolveLogicalAskKind(targets) !== 'native_async') continue;
      if (!isCompletedNativeAskToolResultPayload(ev.payload, { summary: ev.summary === true })) continue;
      markLogicalPlaceholders(targets);
      const text = readAnsweredNativeAskToolResultText(ev.payload);
      for (const targetIdx of targets) {
        if (!nativeByEventIndex.has(targetIdx)) {
          nativeByEventIndex.set(targetIdx, { text, index: i });
        }
        removePending(tid, targetIdx);
      }
    }
  }

  return {
    explicitByEventIndex,
    nativeByEventIndex,
    unmatchedToolOnlyAnswers,
    uniqueExplicitToolIds,
    unmatchedEventOnlyAnswers,
    placeholderIndices,
  };
}

function extractAskEventQuestions(event: MinimalEvent): AskQuestionItem[] {
  return event.type === 'tool.call'
    ? extractAskQuestionsFromToolCallPayload(event.payload)
    : normalizeAskQuestionsPayload(event.payload?.questions);
}

function getHeaderedQuestionIndices(questions: readonly AskQuestionItem[]): number[] {
  const indices: number[] = [];
  for (let i = 0; i < questions.length; i += 1) {
    const header = typeof questions[i]?.header === 'string' ? questions[i]!.header!.trim() : '';
    if (header) indices.push(i);
  }
  return indices;
}

function matchesMultiSelectOptionLine(labels: readonly string[], line: string, startIdx = 0): boolean {
  for (let i = startIdx; i < labels.length; i += 1) {
    const label = labels[i]!;
    if (line === label) return true;
    const prefix = `${label}, `;
    if (line.startsWith(prefix) && matchesMultiSelectOptionLine(labels, line.slice(prefix.length), i + 1)) {
      return true;
    }
  }
  return false;
}

function matchesHeaderlessOptionLine(question: AskQuestionItem, rawLine: string): boolean {
  const trimmedLine = rawLine.trim();
  if (!trimmedLine || !Array.isArray(question.options) || question.options.length === 0) return false;
  const labels = question.options.map((opt) => opt.label.trim()).filter(Boolean);
  if (labels.length === 0) return false;
  if (labels.includes(trimmedLine)) return true;
  return question.multiSelect === true && matchesMultiSelectOptionLine(labels, trimmedLine);
}

function matchesStructuredAskAnswerText(
  questions: readonly AskQuestionItem[],
  rawText: string,
): boolean {
  const trimmed = rawText.trim();
  if (!trimmed || questions.length === 0) return false;
  const headeredIndices = getHeaderedQuestionIndices(questions);
  const lines = trimmed.split(/\r?\n/);
  if (headeredIndices.length === 0) {
    if (lines.length !== questions.length) return false;
    for (let i = 0; i < questions.length; i += 1) {
      if (!matchesHeaderlessOptionLine(questions[i]!, lines[i]!)) return false;
    }
    return true;
  }
  if (questions.length === 1) {
    const prefix = `[${questions[0]!.header!.trim()}] `;
    return lines[0]!.startsWith(prefix) && lines[0]!.slice(prefix.length).trim().length > 0;
  }
  if (lines.length < questions.length) return false;
  if (lines.length === questions.length) {
    for (let i = 0; i < questions.length; i += 1) {
      const line = lines[i]!;
      const header = typeof questions[i]?.header === 'string' ? questions[i]!.header!.trim() : '';
      if (header) {
        const prefix = `[${header}] `;
        if (!line.startsWith(prefix) || line.slice(prefix.length).trim().length === 0) return false;
      } else if (line.trim().length === 0) {
        return false;
      }
    }
    return true;
  }
  let lineCursor = 0;
  for (const qi of headeredIndices) {
    const prefix = `[${questions[qi]!.header!.trim()}] `;
    let matched = false;
    while (lineCursor < lines.length) {
      const candidate = lines[lineCursor]!;
      lineCursor += 1;
      if (candidate.startsWith(prefix) && candidate.slice(prefix.length).trim().length > 0) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}

interface StructuredUnattributedAsyncMatch {
  byEventIndex: Map<number, string>;
  byToolUseId: Map<string, string>;
  byEventId: Map<string, string>;
  claimedUserMsgIndices: Set<number>;
}

function resolveStructuredUnattributedAsyncAnswers(
  sourceEvents: readonly MinimalEvent[],
  causal: CausalAskAnswerIndex,
  submittedAskAnswers?: Readonly<Record<string, string>>,
  wasDismissed?: (eventId: string, toolUseId: string) => boolean,
): StructuredUnattributedAsyncMatch {
  const byEventIndex = new Map<number, string>();
  const byToolUseId = new Map<string, string>();
  const byEventId = new Map<string, string>();
  const claimedUserMsgIndices = new Set<number>();
  const failedToolIds = new Set<string>();
  for (const ev of sourceEvents) {
    if (!ev.hidden && ev.type === 'tool.result' && isFailedToolResultPayload(ev.payload)) {
      const failedId = extractToolResultIdentity(ev.payload);
      if (failedId) failedToolIds.add(failedId);
    }
  }

  interface CandidateAskEntry {
    index: number;
    toolUseId: string;
    eventId: string;
    logicalKey: string;
    questions: AskQuestionItem[];
    isHeadered: boolean;
  }
  const askEntries: CandidateAskEntry[] = [];
  for (let i = 0; i < sourceEvents.length; i += 1) {
    const event = sourceEvents[i]!;
    if (event.hidden || !isInteractiveNonBlockingAskEvent(event)) continue;
    const toolUseId = resolveAskQuestionEventToolUseId(event);
    if (event.type === 'tool.call' && toolUseId && failedToolIds.has(toolUseId)) continue;
    const questions = extractAskEventQuestions(event);
    if (questions.length === 0) continue;
    const eventId = typeof event.eventId === 'string' ? event.eventId : '';
    const logicalKey = `idx:${i}`;
    askEntries.push({
      index: i,
      toolUseId,
      eventId,
      logicalKey,
      questions,
      isHeadered: getHeaderedQuestionIndices(questions).length > 0,
    });
  }
  if (askEntries.length === 0) return { byEventIndex, byToolUseId, byEventId, claimedUserMsgIndices };

  // Pass 1: pre-reserve ALL known/submitted/dismissed asks and track the
  // timeline index where each resolved so an earlier same-header ask cannot
  // steal a later ask's already-submitted reply AND headerless matching knows
  // which asks were still unresolved at any given message index `j`.
  const resolvedAtIndexByLogicalKey = new Map<string, number>();
  const toolCounts = new Map<string, number>();
  for (const entry of askEntries) {
    if (entry.toolUseId) toolCounts.set(entry.toolUseId, (toolCounts.get(entry.toolUseId) ?? 0) + 1);
  }
  for (const entry of askEntries) {
    const hasUniqueToolId = Boolean(entry.toolUseId && (toolCounts.get(entry.toolUseId) ?? 0) === 1);
    const explicitHit = causal.explicitByEventIndex.get(entry.index);
    if (explicitHit !== undefined) {
      resolvedAtIndexByLogicalKey.set(entry.logicalKey, explicitHit.index);
      continue;
    }
    const nativeHit = causal.nativeByEventIndex.get(entry.index);
    if (nativeHit !== undefined) {
      resolvedAtIndexByLogicalKey.set(entry.logicalKey, nativeHit.index);
      continue;
    }
    const directSubmitted = entry.eventId ? submittedAskAnswers?.[entry.eventId]?.trim() : '';
    const byToolSubmitted = hasUniqueToolId ? submittedAskAnswers?.[entry.toolUseId]?.trim() : '';
    const localSubmitted = directSubmitted || byToolSubmitted || '';
    if (localSubmitted) {
      let echoIdx = Number.POSITIVE_INFINITY;
      for (let j = entry.index + 1; j < sourceEvents.length; j += 1) {
        if (claimedUserMsgIndices.has(j)) continue;
        const next = sourceEvents[j]!;
        if (next.hidden || !isHumanUserMessage(next) || !isUserVisible(next)) continue;
        if (readUserMessageAskToolUseId(next.payload) || readUserMessageAskQuestionEventId(next.payload)) continue;
        if (String(next.payload?.text ?? '').trim() === localSubmitted) {
          claimedUserMsgIndices.add(j);
          echoIdx = j;
          break;
        }
      }
      resolvedAtIndexByLogicalKey.set(entry.logicalKey, echoIdx);
      continue;
    }
    if (wasDismissed?.(entry.eventId, entry.toolUseId)) {
      resolvedAtIndexByLogicalKey.set(entry.logicalKey, entry.index);
    }
  }

  // Pass 2: match each remaining unclaimed unattributed visible human reply to
  // at most one unresolved ask (headered [Header] FIFO first, else unique
  // headerless exact-option match).
  const matchedTextByLogicalKey = new Map<string, string>();
  for (let j = 0; j < sourceEvents.length; j += 1) {
    if (claimedUserMsgIndices.has(j)) continue;
    const next = sourceEvents[j]!;
    if (next.hidden || !isHumanUserMessage(next) || !isUserVisible(next)) continue;
    if (readUserMessageAskToolUseId(next.payload) || readUserMessageAskQuestionEventId(next.payload)) continue;
    const text = String(next.payload?.text ?? '').trim();
    if (!text) continue;

    let claimed = false;
    for (const entry of askEntries) {
      if (entry.index >= j) break;
      if (!entry.isHeadered || resolvedAtIndexByLogicalKey.has(entry.logicalKey)) continue;
      if (matchesStructuredAskAnswerText(entry.questions, text)) {
        claimedUserMsgIndices.add(j);
        resolvedAtIndexByLogicalKey.set(entry.logicalKey, j);
        matchedTextByLogicalKey.set(entry.logicalKey, text);
        claimed = true;
        break;
      }
    }
    if (claimed) continue;

    const headerlessMatches = new Set<string>();
    for (const entry of askEntries) {
      if (entry.index >= j) break;
      if (entry.isHeadered) continue;
      const resolvedAt = resolvedAtIndexByLogicalKey.get(entry.logicalKey);
      if (resolvedAt !== undefined && resolvedAt < j) continue;
      if (matchesStructuredAskAnswerText(entry.questions, text)) {
        headerlessMatches.add(entry.logicalKey);
        if (headerlessMatches.size > 1) break;
      }
    }
    if (headerlessMatches.size === 1) {
      const [uniqueKey] = headerlessMatches;
      if (uniqueKey && !resolvedAtIndexByLogicalKey.has(uniqueKey)) {
        claimedUserMsgIndices.add(j);
        resolvedAtIndexByLogicalKey.set(uniqueKey, j);
        matchedTextByLogicalKey.set(uniqueKey, text);
      }
    }
  }

  for (const entry of askEntries) {
    const matched = matchedTextByLogicalKey.get(entry.logicalKey);
    if (!matched) continue;
    byEventIndex.set(entry.index, matched);
    if (entry.toolUseId && !byToolUseId.has(entry.toolUseId)) byToolUseId.set(entry.toolUseId, matched);
    if (entry.eventId && !byEventId.has(entry.eventId)) byEventId.set(entry.eventId, matched);
  }
  return { byEventIndex, byToolUseId, byEventId, claimedUserMsgIndices };
}

/**
 * Resolve concise human/tool answer text for answered `ask.question` and raw
 * ask `tool.call` events so historical & just-submitted timeline cards can render
 * a compact summary without duplicating unselected option boxes.
 *
 * Precedence:
 * 1. Local just-submitted answer in this ChatView instance (`submittedAskAnswers`).
 * 2. Explicit human `user.message` whose `payload.askToolUseId` matches `toolUseId`.
 * 3. For raw `tool.call`, matching `tool.result` output (or pre-merged output).
 * 4. Immediate unattributed visible human `user.message`, stopping at any visible
 *    `assistant.text`, any subsequent ask (including empty payloads), or a
 *    human `user.message` bound to another `askToolUseId`. A locally dismissed
 *    question never claims an unattributed reply.
 */
export function resolveAskQuestionAnswerMap(
  events: readonly MinimalEvent[],
  submittedAskAnswers?: Readonly<Record<string, string>>,
  wasDismissed?: (eventId: string, toolUseId: string) => boolean,
  options?: { skipPlaceholderMerge?: boolean },
): Map<string, string> {
  const sourceEvents = options?.skipPlaceholderMerge ? events : mergeAskPlaceholderToolCalls(events);
  const answers = new Map<string, string>();
  let causal: CausalAskAnswerIndex | undefined;
  let structuredAsyncAnswers: StructuredUnattributedAsyncMatch | undefined;
  const askToolCounts = new Map<string, number>();
  for (const ev of sourceEvents) {
    if (!ev.hidden && isAskTimelineEvent(ev)) {
      const tid = resolveAskQuestionEventToolUseId(ev);
      if (tid) askToolCounts.set(tid, (askToolCounts.get(tid) ?? 0) + 1);
    }
  }
  for (let i = 0; i < sourceEvents.length; i++) {
    const event = sourceEvents[i];
    if (!event.eventId || !isAskTimelineEvent(event)) continue;

    const directSubmitted = submittedAskAnswers?.[event.eventId]?.trim();
    const toolUseId = resolveAskQuestionEventToolUseId(event);
    const hasUniqueToolId = Boolean(toolUseId && (askToolCounts.get(toolUseId) ?? 0) === 1);
    const byToolSubmitted = hasUniqueToolId ? submittedAskAnswers?.[toolUseId]?.trim() : '';
    if (directSubmitted || byToolSubmitted) {
      answers.set(event.eventId, (directSubmitted || byToolSubmitted)!);
      continue;
    }

    if (isInteractiveNonBlockingAskEvent(event)) {
      causal ??= buildCausalAskAnswerIndex(sourceEvents);
      const explicitHit = causal.explicitByEventIndex.get(i);
      if (explicitHit?.text) {
        answers.set(event.eventId, explicitHit.text);
        continue;
      }
      const nativeHit = causal.nativeByEventIndex.get(i);
      if (nativeHit?.text) {
        answers.set(event.eventId, nativeHit.text);
        continue;
      }
      structuredAsyncAnswers ??= resolveStructuredUnattributedAsyncAnswers(
        sourceEvents,
        causal,
        submittedAskAnswers,
        wasDismissed,
      );
      const structuredAnswer = structuredAsyncAnswers.byEventIndex.get(i);
      if (structuredAnswer) {
        answers.set(event.eventId, structuredAnswer);
      }
      continue;
    }

    causal ??= buildCausalAskAnswerIndex(sourceEvents);
    const blockingExplicitHit = causal.explicitByEventIndex.get(i);
    if (blockingExplicitHit?.text) {
      answers.set(event.eventId, blockingExplicitHit.text);
      continue;
    }

    let resolvedFallback = '';
    for (let j = i + 1; j < sourceEvents.length; j++) {
      const next = sourceEvents[j];
      if (next.hidden) continue;
      if (isAnyAskBoundaryEvent(next)) {
        const nextToolUseId = resolveAskQuestionEventToolUseId(next);
        if (toolUseId && nextToolUseId === toolUseId) continue;
        break;
      }
      if (next.type === 'session.state') {
        const nextState = typeof next.payload?.state === 'string' ? next.payload.state : '';
        if (nextState === 'idle' || TERMINAL_SESSION_STATES.has(nextState)) {
          break;
        }
      }
      if (next.type === 'tool.result' && toolUseId && !next.summary) {
        const resId = extractToolResultIdentity(next.payload);
        if (resId && resId === toolUseId) {
          if (
            event.type === 'tool.call'
            && !isAsyncFallbackMcpAskToolCallEvent(event)
            && !isMcpSurfacedAskResultPayload(next.payload)
            && isCompletedNativeAskToolResultPayload(next.payload, { summary: false })
          ) {
            resolvedFallback = readAnsweredNativeAskToolResultText(next.payload);
          }
          break;
        }
      }
      if (isHumanUserMessage(next) && isUserVisible(next)) {
        const msgToolUseId = readUserMessageAskToolUseId(next.payload);
        const msgEventId = readUserMessageAskQuestionEventId(next.payload);
        if (msgToolUseId || msgEventId) {
          if ((toolUseId && msgToolUseId === toolUseId) || (event.eventId && msgEventId === event.eventId)) {
            const explicitText = String(next.payload?.text ?? '').trim();
            if (explicitText) {
              resolvedFallback = explicitText;
              break;
            }
            continue;
          }
          continue;
        }
        if (wasDismissed?.(event.eventId, toolUseId)) break;
        const text = String(next.payload?.text ?? '').trim();
        if (text) resolvedFallback = text;
        break;
      }
      if (next.type === 'assistant.text' && isUserVisible(next)) {
        if (
          typeof event.ts === 'number' && Number.isFinite(event.ts)
          && typeof next.ts === 'number' && Number.isFinite(next.ts)
          && next.ts >= event.ts
          && next.ts - event.ts <= PRE_ASK_FLUSH_REORDER_WINDOW_MS
        ) {
          continue;
        }
        break;
      }
    }
    if (resolvedFallback) {
      answers.set(event.eventId, resolvedFallback);
      continue;
    }

    if (event.type === 'tool.call' && !isAsyncFallbackMcpAskToolCallEvent(event)) {
      const preMergedOut = readAnsweredNativeAskToolResultText(event.payload);
      if (preMergedOut) {
        answers.set(event.eventId, preMergedOut);
      }
    }
  }
  return answers;
}
