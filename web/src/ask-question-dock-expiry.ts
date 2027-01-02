import type { AskQuestionItem } from '@shared/ask-question-normalize.js';
import { isUserVisible } from './util/isUserVisible.js';

export const ASYNC_ASK_QUESTION_MAX_AGE_MS = 30 * 60 * 1000;

export const TERMINAL_SESSION_STATES = new Set(['stopped', 'error']);

export interface FindPendingAsyncQuestionsOptions {
  /** Optional wall-clock reference (`Date.now()`) for age-based expiry of historical async prompts. */
  nowMs?: number;
  /** Keep push-suppressed and turn/age-expired prompts active (raw unfiltered mode). */
  includeExpiredAndSuppressed?: boolean;
  /**
   * Persistent inline ChatView dock mode: keeps push-suppressed asks and aged asks
   * when zero unrelated human messages followed, while expiring non-blocking asks
   * once conversation moved on (>= 2 unrelated human messages, 1 unrelated human
   * message followed by a distinct newer ask, or 1 unrelated human message +
   * completed assistant turn + age > `ASYNC_ASK_QUESTION_MAX_AGE_MS`).
   */
  dockMode?: boolean;
  /** Optional deterministic anchor timestamp (e.g. timeline `lastVisibleTs`) for dockMode age expiry. */
  anchorTs?: number;
  /** Skip running `mergeAskPlaceholderToolCalls` internally when caller already merged with original boundaries. */
  skipPlaceholderMerge?: boolean;
}

export interface AskLogicalIdentity {
  toolUseId: string;
  eventId: string;
  /** Normalized question content signature for distinguishing duplicates vs reused toolUseIds. */
  questionsSignature?: string;
}

export function buildAskQuestionsSignature(questions: readonly AskQuestionItem[]): string {
  return JSON.stringify(questions.map((q) => ({
    h: typeof q.header === 'string' ? q.header.trim() : '',
    q: typeof q.question === 'string' ? q.question.trim() : '',
    m: q.multiSelect === true,
    o: Array.isArray(q.options)
      ? q.options.map((opt) => ({
          l: typeof opt.label === 'string' ? opt.label.trim() : '',
          d: typeof opt.description === 'string' ? opt.description.trim() : '',
        }))
      : [],
  })));
}

/**
 * Determine whether two ask events represent the same logical prompt so
 * duplicate rows (e.g. blocking followed by promoted non-blocking sharing an
 * eventId OR sharing a toolUseId with identical normalized question content)
 * never self-supersede, while genuinely different questions reusing a toolUseId
 * remain distinct.
 */
export function isSameAskLogicalIdentity(a: AskLogicalIdentity, b: AskLogicalIdentity): boolean {
  if (a.eventId && b.eventId && a.eventId === b.eventId) return true;
  if (a.toolUseId && b.toolUseId && a.toolUseId === b.toolUseId) {
    if (a.eventId && b.eventId) {
      return Boolean(
        a.questionsSignature
        && b.questionsSignature
        && a.questionsSignature === b.questionsSignature,
      );
    }
    return true;
  }
  return false;
}

export function hasDistinctAskIn(list: readonly AskLogicalIdentity[], current: AskLogicalIdentity): boolean {
  for (const item of list) {
    if (!isSameAskLogicalIdentity(item, current)) return true;
  }
  return false;
}

export function recordAskIdentity(list: AskLogicalIdentity[], candidate: AskLogicalIdentity): void {
  if (list.length >= 2) return;
  if (list.length === 1 && isSameAskLogicalIdentity(list[0]!, candidate)) return;
  list.push(candidate);
}

export function isCompletedTurnBoundaryEvent(
  event: {
    type: string;
    payload?: Record<string, unknown> & { streaming?: boolean };
  },
  options?: { includeTerminalStates?: boolean },
): boolean {
  if (event.type === 'assistant.text' && isUserVisible(event)) return true;
  if (event.type === 'session.state') {
    const state = event.payload?.state;
    if (state === 'idle') return true;
    return options?.includeTerminalStates === true
      && typeof state === 'string'
      && TERMINAL_SESSION_STATES.has(state);
  }
  return false;
}
