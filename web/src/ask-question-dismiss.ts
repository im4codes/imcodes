import { createContext } from 'preact';
import { ASK_QUESTION_EVENT_ID_MAX_BYTES } from '@shared/push-notifications.js';
import { sha256HexSync } from '@shared/sha256.js';
import { ASK_QUESTION_WAIT_MS } from '@shared/ask-question-timing.js';
import { safeLocalStorageRemoveItem, safeLocalStorageSetItem } from './local-storage-quota.js';

export const ASK_QUESTION_DISMISS_STORAGE_KEY = 'imcodes_ask_question_closed_v1';
export const ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY = 'imcodes_ask_question_blocking_suppressed_v1';
export const MAX_PERSISTED_ASK_DISMISSALS = 512;

// Decides whether a shown AskUserQuestion card has gone stale and should be
// auto-dismissed.
//
// The claude-code SDK self-continues (picks an answer on its own) if a question
// is left unanswered. We deliberately KEEP the card up while the model is still
// working on that auto-choice — answering is interrupt-based, so the user can
// still click an option to override the model mid-run if its auto-choice looks
// wrong. The card is only dismissed once the session's turn has actually
// finished (returns to idle); a short grace ignores an idle "blip" that can fire
// the instant the question's tool call pauses the turn.

export interface PendingQuestionDismissRef {
  sessionName: string;
  /** epoch ms when the question card was shown */
  askedAt: number;
  /** blocking wait duration ms before idle auto-dismiss may retire an unanswered card */
  waitMs?: number;
}

export interface LivePendingQuestionLike {
  sessionName: string;
  toolUseId: string;
  eventId?: string;
  nonBlocking?: boolean;
  sawPostAskIdle?: boolean;
}

/**
 * Decide whether a live human `user.message` (without an explicit `askToolUseId`)
 * settles a blocking pending question on the same session.
 * Mirrors `reconcilePendingQuestionsFromHistory`'s `latestHumanTerminalTs` check:
 * prefers the daemon `event.ts` (`askEventTs`) when known and falls back to client
 * `askedAt`, ignoring non-blocking async prompts, post-idle turns awaiting
 * async promotion, and pre-ask / equal-ts events.
 */
export function shouldDismissBlockingQuestionOnUserMessage(
  pq: LivePendingQuestionLike,
  event: { sessionId?: string; ts?: number },
  askEventTs: number | undefined,
  askedAt: number | undefined,
): boolean {
  if (pq.nonBlocking || pq.sawPostAskIdle) return false;
  if (!event.sessionId || pq.sessionName !== event.sessionId) return false;
  if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) return false;
  const referenceTs = typeof askEventTs === 'number' && Number.isFinite(askEventTs)
    ? askEventTs
    : (typeof askedAt === 'number' && Number.isFinite(askedAt) ? askedAt : undefined);
  if (referenceTs === undefined) return false;
  return event.ts > referenceTs;
}

export type AskQuestionDisposition = 'dismissed' | 'inline_dismissed' | 'answered';

export interface ScopedAskQuestionDismissal {
  serverId: string;
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined;
  submittedAnswers?: ReadonlyMap<string, string>;
  authoritativeQuestions?: ReadonlySet<string>;
  dismiss: (sessionName: string, toolUseId: string, eventId: string) => void;
  dismissInline?: (sessionName: string, toolUseId: string, eventId: string) => void;
}

export interface AskQuestionDismissContextValue extends ScopedAskQuestionDismissal {
  /**
   * Optional per-server resolver used by multi-server / Aggregate Workspace panes
   * whose `serverId` differs from the currently active `selectedServerId`.
   */
  resolveForServer?: (
    serverId: string | undefined,
    accountUserId?: string | null,
  ) => ScopedAskQuestionDismissal | null;
}

export const AskQuestionDismissContext = createContext<AskQuestionDismissContextValue | null>(null);

/** Resolve the scoped ask-question dismissal state for a specific pane `serverId` (and optional `accountUserId`). */
export function resolveAskQuestionDismissalForServer(
  ctx: AskQuestionDismissContextValue | null,
  serverId: string | undefined,
  accountUserId?: string | null,
): ScopedAskQuestionDismissal | null {
  if (!ctx || !serverId) return null;
  if (ctx.resolveForServer) return ctx.resolveForServer(serverId, accountUserId);
  return ctx.serverId === serverId ? ctx : null;
}

/** Canonical per-session composite identity key for pending AskUserQuestion cards. */
export function getPendingQuestionKey(sessionName: string, toolUseId: string, eventId?: string): string {
  const trimmedToolId = toolUseId.trim();
  if (trimmedToolId.length > 0) return `${sessionName}\0tool:${trimmedToolId}`;
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedEventId.length > 0) return `${sessionName}\0event:${trimmedEventId}`;
  return `${sessionName}\0no-id`;
}

/** Canonical per-session key for an oversized eventId-only question represented by `questionEventIdHash`. */
export function getPendingQuestionEventHashKey(sessionName: string, questionEventIdHash: string): string {
  return `${sessionName}\0eventHash:${questionEventIdHash.trim()}`;
}

const askEventIdHashCache = new Map<string, string>();
const askEventIdUtf8Encoder = new TextEncoder();

/** Deterministic bounded digest (`qevt_<32hex>`) matching server `hashAskQuestionEventId`. */
export function hashAskQuestionEventIdSync(rawEventId: string): string {
  const cached = askEventIdHashCache.get(rawEventId);
  if (cached) return cached;
  const digest = `qevt_${sha256HexSync(rawEventId).slice(0, 32)}`;
  askEventIdHashCache.set(rawEventId, digest);
  while (askEventIdHashCache.size > 128) {
    const oldest = askEventIdHashCache.keys().next().value;
    if (oldest === undefined) break;
    askEventIdHashCache.delete(oldest);
  }
  return digest;
}

/** True when a raw `eventId` exceeds the inline 512 UTF-8 byte bound and uses `questionEventIdHash`. */
export function isOversizedAskQuestionEventId(rawEventId: string | undefined): boolean {
  const trimmed = typeof rawEventId === 'string' ? rawEventId.trim() : '';
  return trimmed.length > 0 && askEventIdUtf8Encoder.encode(trimmed).length > ASK_QUESTION_EVENT_ID_MAX_BYTES;
}

/**
 * Look up a per-question map entry by direct cardKey, falling back to the
 * `eventHash:` key only for oversized eventId-only questions (no `toolUseId`, >512 UTF-8 bytes).
 */
export function getPendingQuestionMapValue<T>(
  map: ReadonlyMap<string, T> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): T | undefined {
  if (!map || map.size === 0) return undefined;
  const direct = map.get(getPendingQuestionKey(sessionName, toolUseId, eventId));
  if (direct !== undefined) return direct;
  const trimmedToolId = toolUseId.trim();
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!trimmedToolId && trimmedEventId && isOversizedAskQuestionEventId(trimmedEventId)) {
    return map.get(getPendingQuestionEventHashKey(sessionName, hashAskQuestionEventIdSync(trimmedEventId)));
  }
  return undefined;
}

/**
 * Look up a question's closure disposition by direct cardKey, falling back to the
 * `eventHash:` key only for oversized eventId-only questions (no `toolUseId`, >512 UTF-8 bytes).
 */
export function getPendingQuestionClosureDisposition(
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): AskQuestionDisposition | undefined {
  return getPendingQuestionMapValue(closedQuestions, sessionName, toolUseId, eventId);
}

/** True when `set` contains the question's direct cardKey or its oversized eventId-only `eventHash:` key. */
export function isPendingQuestionInSet(
  set: ReadonlySet<string> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): boolean {
  if (!set || set.size === 0) return false;
  if (set.has(getPendingQuestionKey(sessionName, toolUseId, eventId))) return true;
  const trimmedToolId = toolUseId.trim();
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  if (!trimmedToolId && trimmedEventId && isOversizedAskQuestionEventId(trimmedEventId)) {
    return set.has(getPendingQuestionEventHashKey(sessionName, hashAskQuestionEventIdSync(trimmedEventId)));
  }
  return false;
}

/** True when a pending question carries a specific toolUseId or eventId suitable for dismiss tracking. */
export function hasPendingQuestionIdentity(toolUseId: string, eventId?: string): boolean {
  return toolUseId.trim().length > 0 || (typeof eventId === 'string' && eventId.trim().length > 0);
}

/**
 * Grace after showing the question before a session-idle event can dismiss it.
 * Guards against an idle that fires the instant the AskUserQuestion tool call
 * pauses the turn (before the model self-continues).
 */
export const ASK_QUESTION_STALE_GRACE_MS = 3000;

export function shouldDismissPendingQuestion(
  pending: PendingQuestionDismissRef | null,
  event: { sessionId: string; sessionIdle: boolean },
  now: number,
  graceMs: number = ASK_QUESTION_STALE_GRACE_MS,
): boolean {
  if (!pending) return false;
  if (event.sessionId !== pending.sessionName) return false;
  // Keep the card up while the model is still working — the user can interrupt
  // with a different choice. Only dismiss once the turn is genuinely done AND
  // the question's blocking wait window has elapsed.
  if (!event.sessionIdle) return false;
  const effectiveWaitMs = typeof pending.waitMs === 'number' && Number.isFinite(pending.waitMs) && pending.waitMs >= 0
    ? pending.waitMs
    : ASK_QUESTION_WAIT_MS;
  return now - pending.askedAt >= effectiveWaitMs + graceMs;
}

type PersistedAskEntry = [scope: string, cardKey: string, code: 'd' | 'i' | 'a'];

function readStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch { /* ignore */ }
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readPersistedAskEntries(): PersistedAskEntry[] {
  const storage = readStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PersistedAskEntry[] = [];
    for (const item of parsed) {
      if (
        Array.isArray(item)
        && item.length >= 3
        && typeof item[0] === 'string'
        && item[0].length > 0
        && typeof item[1] === 'string'
        && item[1].length > 0
        && (item[2] === 'd' || item[2] === 'i' || item[2] === 'a')
      ) {
        out.push([item[0], item[1], item[2]]);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function buildAskQuestionDismissScope(
  accountUserId: string | null | undefined,
  serverId: string | null | undefined,
): string | null {
  const sid = typeof serverId === 'string' ? serverId.trim() : '';
  if (!sid) return null;
  const aid = typeof accountUserId === 'string' && accountUserId.trim() ? accountUserId.trim() : 'default';
  return `${aid}\0${sid}`;
}

export function loadPersistedAskDismissals(scope: string | null | undefined): Map<string, AskQuestionDisposition> {
  const result = new Map<string, AskQuestionDisposition>();
  if (!scope) return result;
  for (const [entryScope, cardKey, code] of readPersistedAskEntries()) {
    if (entryScope === scope) {
      result.set(cardKey, code === 'a' ? 'answered' : code === 'i' ? 'inline_dismissed' : 'dismissed');
    }
  }
  return result;
}

export function persistAskQuestionDismissal(
  scope: string | null | undefined,
  cardKey: string,
  disposition: AskQuestionDisposition = 'dismissed',
  maxEntries: number = MAX_PERSISTED_ASK_DISMISSALS,
): boolean {
  if (!scope || !cardKey) return false;
  const entries = readPersistedAskEntries();
  let previousCode: 'd' | 'i' | 'a' | undefined;
  const remaining: PersistedAskEntry[] = [];
  for (const entry of entries) {
    if (entry[0] === scope && entry[1] === cardKey) {
      previousCode = entry[2];
    } else {
      remaining.push(entry);
    }
  }
  const nextCode: 'd' | 'i' | 'a' = previousCode === 'a' || disposition === 'answered'
    ? 'a'
    : previousCode === 'i' || disposition === 'inline_dismissed'
      ? 'i'
      : 'd';
  remaining.push([scope, cardKey, nextCode]);
  const cap = Math.max(1, Math.floor(maxEntries));
  const bounded = remaining.length > cap ? remaining.slice(-cap) : remaining;
  return safeLocalStorageSetItem(ASK_QUESTION_DISMISS_STORAGE_KEY, JSON.stringify(bounded));
}

export function removePersistedAskDismissal(
  scope: string | null | undefined,
  cardKey: string,
): void {
  if (!scope || !cardKey) return;
  const entries = readPersistedAskEntries();
  const remaining = entries.filter(
    ([entryScope, entryKey]) => !(entryScope === scope && entryKey === cardKey),
  );
  if (remaining.length === entries.length) return;
  if (remaining.length === 0) {
    safeLocalStorageRemoveItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
    return;
  }
  safeLocalStorageSetItem(ASK_QUESTION_DISMISS_STORAGE_KEY, JSON.stringify(remaining));
}

export function clearPersistedAskDismissals(accountUserId?: string | null): void {
  if (accountUserId === undefined) {
    safeLocalStorageRemoveItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
    safeLocalStorageRemoveItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY);
    return;
  }
  const aid = typeof accountUserId === 'string' && accountUserId.trim() ? accountUserId.trim() : 'default';
  const prefix = `${aid}\0`;
  const remaining = readPersistedAskEntries().filter(([entryScope]) => !entryScope.startsWith(prefix));
  if (remaining.length === 0) {
    safeLocalStorageRemoveItem(ASK_QUESTION_DISMISS_STORAGE_KEY);
  } else {
    safeLocalStorageSetItem(ASK_QUESTION_DISMISS_STORAGE_KEY, JSON.stringify(remaining));
  }
  const remainingBlocking = readPersistedBlockingEntries().filter(([entryScope]) => !entryScope.startsWith(prefix));
  if (remainingBlocking.length === 0) {
    safeLocalStorageRemoveItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY);
  } else {
    safeLocalStorageSetItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY, JSON.stringify(remainingBlocking));
  }
}

type PersistedBlockingSuppressEntry = [scope: string, cardKey: string];

function readPersistedBlockingEntries(): PersistedBlockingSuppressEntry[] {
  const storage = readStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: PersistedBlockingSuppressEntry[] = [];
    for (const item of parsed) {
      if (
        Array.isArray(item)
        && item.length >= 2
        && typeof item[0] === 'string'
        && item[0].length > 0
        && typeof item[1] === 'string'
        && item[1].length > 0
      ) {
        out.push([item[0], item[1]]);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function loadPersistedBlockingAskSuppressions(scope: string | null | undefined): Set<string> {
  const result = new Set<string>();
  if (!scope) return result;
  for (const [entryScope, cardKey] of readPersistedBlockingEntries()) {
    if (entryScope === scope) result.add(cardKey);
  }
  return result;
}

export function persistBlockingAskSuppression(
  scope: string | null | undefined,
  cardKey: string,
  maxEntries: number = MAX_PERSISTED_ASK_DISMISSALS,
): boolean {
  if (!scope || !cardKey) return false;
  const remaining = readPersistedBlockingEntries().filter(
    ([entryScope, entryKey]) => !(entryScope === scope && entryKey === cardKey),
  );
  remaining.push([scope, cardKey]);
  const cap = Math.max(1, Math.floor(maxEntries));
  const bounded = remaining.length > cap ? remaining.slice(-cap) : remaining;
  return safeLocalStorageSetItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY, JSON.stringify(bounded));
}

export function removePersistedBlockingAskSuppression(
  scope: string | null | undefined,
  cardKey: string,
): void {
  if (!scope || !cardKey) return;
  const entries = readPersistedBlockingEntries();
  const remaining = entries.filter(
    ([entryScope, entryKey]) => !(entryScope === scope && entryKey === cardKey),
  );
  if (remaining.length === entries.length) return;
  if (remaining.length === 0) {
    safeLocalStorageRemoveItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY);
    return;
  }
  safeLocalStorageSetItem(ASK_QUESTION_BLOCKING_SUPPRESS_STORAGE_KEY, JSON.stringify(remaining));
}
