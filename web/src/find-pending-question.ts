import { isUserVisible } from './util/isUserVisible.js';
import {
  extractAskQuestionsFromToolCallPayload,
  extractToolResultIdentity,
  isAskQuestionToolCallPayload,
  isAsyncFallbackMcpAskToolCallEvent,
  isFailedToolResultPayload,
  isMcpAskUserToolCallPayloadIdentity,
  isMcpSurfacedAskResultPayload,
  isPotentialAskQuestionToolCallPayload,
  normalizeAskQuestionsPayload,
  readAnsweredNativeAskToolResultText,
  resolveAskQuestionEventToolUseId,
} from '@shared/ask-question-normalize.js';
export { extractToolResultIdentity };
import { isCodexAsyncQuestionId } from '@shared/codex-user-input.js';
import { CHAT_MESSAGE_ORIGINS, classifyUserMessageOrigin } from '@shared/chat-message-origin.js';
import { PUSH_TIMELINE_EVENT_MAX_AGE_MS, TIMELINE_SUPPRESS_PUSH_FIELD } from '@shared/push-notifications.js';

export const PRE_ASK_FLUSH_REORDER_WINDOW_MS = 2000;
export const ASYNC_ASK_QUESTION_MAX_AGE_MS = 30 * 60 * 1000;
export const UNIDENTIFIED_TOOL_RESULT_MAX_GAP = 10;

function isUnidentifiedToolResultWithinRange(
  ownerIndex: number,
  unidentifiedResultIndex: number | null,
): boolean {
  return unidentifiedResultIndex !== null
    && unidentifiedResultIndex > ownerIndex
    && unidentifiedResultIndex - ownerIndex <= UNIDENTIFIED_TOOL_RESULT_MAX_GAP;
}

const TERMINAL_SESSION_STATES = new Set(['stopped', 'error']);

export interface FindPendingAsyncQuestionsOptions {
  /** Optional wall-clock reference (`Date.now()`) for age-based expiry of historical async prompts. */
  nowMs?: number;
  /** Keep push-suppressed and turn/age-expired prompts active (for persistent inline ChatView bottom docking until answered or inline-dismissed). */
  includeExpiredAndSuppressed?: boolean;
  /** Skip running `mergeAskPlaceholderToolCalls` internally when caller already merged with original boundaries. */
  skipPlaceholderMerge?: boolean;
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
  payload?: Record<string, unknown> & { streaming?: boolean };
}

export function isHumanUserMessage(event: MinimalEvent): boolean {
  return event.type === 'user.message'
    && classifyUserMessageOrigin(event.payload) === CHAT_MESSAGE_ORIGINS.USER;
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
      if (isMcpSurfacedAskResultPayload(event.payload)) {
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
      if (msgToolUseId) {
        answeredToolIds.add(msgToolUseId);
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

export function isNonBlockingAskQuestion(event: MinimalEvent): boolean {
  return event.type === 'ask.question' && (event.payload?.nonBlocking === true || isCodexAsyncQuestionId(event.payload?.toolUseId));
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

export function findPendingAsyncQuestions(
  events: readonly MinimalEvent[],
  options?: FindPendingAsyncQuestionsOptions,
): TrailingAskQuestion[] {
  const sourceEvents = options?.skipPlaceholderMerge ? events : mergeAskPlaceholderToolCalls(events);
  const seen = new Set<string>();
  const pending: TrailingAskQuestion[] = [];
  const includeExpiredAndSuppressed = options?.includeExpiredAndSuppressed === true;
  const explicitNow = typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : undefined;
  let maxLaterTs: number | undefined;
  let humanUsersAfter = 0;
  let sawCompletedTurnAfter = false;
  let sawHumanWithCompletedTurnAfter = false;
  const failedToolIds = new Set<string>();

  for (let index = sourceEvents.length - 1; index >= 0; index--) {
    const event = sourceEvents[index];
    if (event.hidden) continue;

    if (event.type === 'tool.result' && isFailedToolResultPayload(event.payload)) {
      const failedId = extractToolResultIdentity(event.payload);
      if (failedId) failedToolIds.add(failedId);
    }

    if (isInteractiveNonBlockingAskEvent(event)) {
      const toolUseId = resolveAskQuestionEventToolUseId(event);
      if (event.type === 'tool.call' && toolUseId && failedToolIds.has(toolUseId)) {
        continue;
      }
      const dedupKey = toolUseId
        ? `tool:${toolUseId}`
        : (includeExpiredAndSuppressed && typeof event.eventId === 'string' && event.eventId ? `event:${event.eventId}` : '');
      if (dedupKey && !seen.has(dedupKey)) {
        seen.add(dedupKey);
        const questions = event.type === 'tool.call'
          ? extractAskQuestionsFromToolCallPayload(event.payload)
          : normalizeAskQuestionsPayload(event.payload?.questions);
        if (questions.length > 0) {
          const expiredByTurn = !includeExpiredAndSuppressed && (humanUsersAfter >= 2 || sawHumanWithCompletedTurnAfter);
          const anchorTs = explicitNow !== undefined && maxLaterTs !== undefined
            ? Math.max(explicitNow, maxLaterTs)
            : explicitNow ?? maxLaterTs;
          const expiredByAge = !includeExpiredAndSuppressed
            && typeof event.ts === 'number'
            && Number.isFinite(event.ts)
            && anchorTs !== undefined
            && anchorTs - event.ts > ASYNC_ASK_QUESTION_MAX_AGE_MS;
          const suppressed = !includeExpiredAndSuppressed && isAskQuestionPushSuppressed(event);
          if (!suppressed && !expiredByTurn && !expiredByAge) {
            pending.push({ toolUseId, eventId: event.eventId, questions, nonBlocking: true });
          }
        }
      }
    } else if (isHumanUserMessage(event) && isUserVisible(event) && !readUserMessageAskToolUseId(event.payload)) {
      humanUsersAfter += 1;
      if (sawCompletedTurnAfter) {
        sawHumanWithCompletedTurnAfter = true;
      }
    } else if (
      (event.type === 'assistant.text' && isUserVisible(event))
      || (event.type === 'session.state' && event.payload?.state === 'idle')
    ) {
      sawCompletedTurnAfter = true;
    }

    if (typeof event.ts === 'number' && Number.isFinite(event.ts)) {
      maxLaterTs = maxLaterTs === undefined ? event.ts : Math.max(maxLaterTs, event.ts);
    }
  }
  if (pending.length === 0) return pending;
  const answers = readExplicitAskAnswers(sourceEvents);
  const nativeResultAnswers = readNativeAsyncToolResultAnswers(sourceEvents);
  return pending.reverse().filter(question =>
    !answers.has(question.toolUseId) && !nativeResultAnswers.has(question.toolUseId));
}

export interface HistoryAskQuestionSnapshot {
  trailing: TrailingAskQuestion | null;
  asyncQuestions: TrailingAskQuestion[];
  /** Canonical identity tokens (`tool:<toolUseId>` / `event:<eventId>`) present anywhere in `events`. */
  seenIdentities: ReadonlySet<string>;
  /** Tool use IDs explicitly answered by visible human `user.message` (`payload.askToolUseId`). */
  answeredToolIds: ReadonlySet<string>;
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
  if (trimmedTool) {
    const byTool = map.get(`tool:${trimmedTool}`);
    if (byTool) return byTool;
  }
  const trimmedEvent = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedEvent) {
    const byEvent = map.get(`event:${trimmedEvent}`);
    if (byEvent) return byEvent;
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
  if (trimmedTool) {
    const byTool = map.get(`tool:${trimmedTool}`);
    if (typeof byTool === 'number' && Number.isFinite(byTool)) return byTool;
  }
  const trimmedEvent = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedEvent) {
    const byEvent = map.get(`event:${trimmedEvent}`);
    if (typeof byEvent === 'number' && Number.isFinite(byEvent)) return byEvent;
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
      if (isMcpSurfacedAskResultPayload(event.payload)) continue;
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
  const answeredToolIds = new Set<string>([
    ...readExplicitAskAnswers(events).keys(),
    ...readNativeAsyncToolResultAnswers(events).keys(),
  ]);
  return {
    trailing: findTrailingAskQuestion(events, { excludePushSuppressed: true }),
    asyncQuestions: findPendingAsyncQuestions(events, options),
    seenIdentities,
    answeredToolIds,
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

function readExplicitAskAnswers(events: readonly MinimalEvent[]): Map<string, string> {
  const answers = new Map<string, string>();
  for (const event of events) {
    if (event.hidden || !isHumanUserMessage(event)) continue;
    const id = readUserMessageAskToolUseId(event.payload);
    const text = String(event.payload?.text ?? '').trim();
    if (id && text && !answers.has(id)) answers.set(id, text);
  }
  return answers;
}

function readToolResultAnswerText(payload: Record<string, unknown> | undefined): string {
  return readAnsweredNativeAskToolResultText(payload);
}

/**
 * Collect answers proved by a subsequent matching non-MCP `tool.result` for
 * interactive non-blocking `ask.question` cards (e.g. promoted blocking asks
 * or native async prompts resolved outside `user.message`). MCP `ask_user`
 * calls and `surfaced` confirmations are excluded so those cards stay pending.
 */
function readNativeAsyncToolResultAnswers(events: readonly MinimalEvent[]): Map<string, string> {
  const askKinds = new Map<string, 'native_async' | 'native_blocking' | 'mcp'>();
  const answers = new Map<string, string>();
  for (const event of events) {
    if (event.hidden) continue;
    if (event.type === 'tool.call' && isAsyncFallbackMcpAskToolCallEvent(event)) {
      const id = resolveAskQuestionEventToolUseId(event);
      if (id) askKinds.set(id, 'mcp');
      continue;
    }
    if (event.type === 'ask.question') {
      const id = resolveAskQuestionEventToolUseId(event);
      if (!id) continue;
      if (event.payload?.mcpAskUser === true) {
        askKinds.set(id, 'mcp');
      } else if (isNonBlockingAskQuestion(event)) {
        askKinds.set(id, 'native_async');
      } else {
        askKinds.set(id, 'native_blocking');
      }
      continue;
    }
    if (event.type === 'tool.result') {
      const id = extractToolResultIdentity(event.payload);
      if (!id) continue;
      if (askKinds.get(id) !== 'native_async') continue;
      const text = readAnsweredNativeAskToolResultText(event.payload);
      if (text && !answers.has(id)) {
        answers.set(id, text);
      }
    }
  }
  return answers;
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
): Map<string, string> {
  const sourceEvents = mergeAskPlaceholderToolCalls(events);
  const answers = new Map<string, string>();
  let explicitAsyncAnswers: Map<string, string> | undefined;
  let nativeAsyncResultAnswers: Map<string, string> | undefined;
  for (let i = 0; i < sourceEvents.length; i++) {
    const event = sourceEvents[i];
    if (!event.eventId || !isAskTimelineEvent(event)) continue;

    const directSubmitted = submittedAskAnswers?.[event.eventId]?.trim();
    const toolUseId = resolveAskQuestionEventToolUseId(event);
    const byToolSubmitted = toolUseId ? submittedAskAnswers?.[toolUseId]?.trim() : '';
    if (directSubmitted || byToolSubmitted) {
      answers.set(event.eventId, (directSubmitted || byToolSubmitted)!);
      continue;
    }

    if (isInteractiveNonBlockingAskEvent(event)) {
      explicitAsyncAnswers ??= readExplicitAskAnswers(sourceEvents);
      const answer = explicitAsyncAnswers.get(toolUseId);
      if (answer) {
        answers.set(event.eventId, answer);
        continue;
      }
      if (event.type === 'ask.question' && event.payload?.mcpAskUser !== true && toolUseId) {
        nativeAsyncResultAnswers ??= readNativeAsyncToolResultAnswers(sourceEvents);
        const resultAnswer = nativeAsyncResultAnswers.get(toolUseId);
        if (resultAnswer) {
          answers.set(event.eventId, resultAnswer);
          continue;
        }
      }
      continue;
    }

    if (toolUseId) {
      let explicitReply = '';
      for (let j = i + 1; j < sourceEvents.length; j++) {
        const next = sourceEvents[j];
        if (next.hidden) continue;
        if (next.type === 'user.message'
          && readUserMessageAskToolUseId(next.payload) === toolUseId
          && isHumanUserMessage(next)) {
          const text = String(next.payload?.text ?? '').trim();
          if (text) {
            explicitReply = text;
            break;
          }
        }
      }
      if (explicitReply) {
        answers.set(event.eventId, explicitReply);
        continue;
      }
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
      if (next.type === 'tool.result' && toolUseId) {
        const resId = extractToolResultIdentity(next.payload);
        if (resId && resId === toolUseId) {
          if (event.type === 'tool.call' && !isAsyncFallbackMcpAskToolCallEvent(event) && !isMcpSurfacedAskResultPayload(next.payload)) {
            resolvedFallback = readToolResultAnswerText(next.payload);
          }
          break;
        }
      }
      if (isHumanUserMessage(next) && isUserVisible(next)) {
        const msgToolUseId = readUserMessageAskToolUseId(next.payload);
        if (msgToolUseId) {
          if (msgToolUseId === toolUseId) break;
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
      const preMergedOut = readToolResultAnswerText(event.payload);
      if (preMergedOut) {
        answers.set(event.eventId, preMergedOut);
      }
    }
  }
  return answers;
}
