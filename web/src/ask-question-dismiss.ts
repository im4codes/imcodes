import { createContext } from 'preact';
import {
  matchesAskQuestionIdentity,
  parseAskQuestionResolutionTrackKey,
  resolveAskQuestionResolutionTrackKey,
} from '@shared/ask-answer.js';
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

export interface AskQuestionResolvedRecord {
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  answer?: string;
  disposition?: AskQuestionDisposition;
  authoritative?: boolean;
  /** Original canonical storage key when hydrated from persisted `localStorage` closures (handles >200B / `|` / `toolHash:` segments without weakening wire hash-only checks). */
  persistedKey?: string;
}

export interface ScopedAskQuestionDismissal {
  serverId: string;
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined;
  submittedAnswers?: ReadonlyMap<string, string>;
  authoritativeQuestions?: ReadonlySet<string>;
  /** Event-aware authoritative records keyed by `getPendingQuestionIdentityKey`. When present, takes precedence over legacy bare-`tool:` maps. */
  resolvedRecords?: ReadonlyMap<string, AskQuestionResolvedRecord>;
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

/** Canonical per-session composite identity key for pending AskUserQuestion cards (legacy single-key format). */
export function getPendingQuestionKey(sessionName: string, toolUseId: string, eventId?: string): string {
  const trimmedToolId = toolUseId.trim();
  if (trimmedToolId.length > 0) return `${sessionName}\0tool:${trimmedToolId}`;
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  if (trimmedEventId.length > 0) return `${sessionName}\0event:${trimmedEventId}`;
  return `${sessionName}\0no-id`;
}

/** Event-distinguishing canonical key (`pair:` for dual-ID, `tool:` / `event:` / `eventHash:` for single-ID). */
export function getPendingQuestionIdentityKey(
  sessionName: string,
  toolUseId: string,
  eventId?: string,
  questionEventIdHash?: string,
): string {
  const trackKey = resolveAskQuestionResolutionTrackKey(
    { toolUseId, eventId, questionEventIdHash },
    hashAskQuestionEventIdSync,
  );
  return trackKey ? `${sessionName}\0${trackKey}` : `${sessionName}\0no-id`;
}

/** Parse a stored key (either legacy `tool:` or canonical `pair:` / `event:` / `eventHash:`) into an identity record. */
export function parsePendingQuestionRecordKey(rawKey: string): {
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
} | null {
  const sep = rawKey.indexOf('\0');
  if (sep <= 0) return null;
  const sessionName = rawKey.slice(0, sep);
  const trackPart = rawKey.slice(sep + 1);
  if (trackPart === 'no-id') return null;
  const normalizedTrack = trackPart.startsWith('tool:') ? trackPart.slice('tool:'.length) : trackPart;
  const parsed = parseAskQuestionResolutionTrackKey(normalizedTrack);
  if (!parsed.toolUseId && !parsed.eventId && !parsed.questionEventIdHash) return null;
  return {
    sessionName,
    ...(parsed.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
    ...(parsed.eventId ? { eventId: parsed.eventId } : {}),
    ...(parsed.questionEventIdHash ? { questionEventIdHash: parsed.questionEventIdHash } : {}),
  };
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
 * Look up a per-question map entry strictly obeying event identity:
 * 1. Exact canonical `pair:` / single-ID key (`getPendingQuestionIdentityKey`).
 * 2. Exact `event:<eventId>` key when `eventId` is present (matches event-only snapshots on dual-ID cards).
 * 3. `eventHash:<digest>` key when `eventId` exceeds 512 UTF-8 bytes (matches hash-only snapshots on dual-ID cards).
 * 4. Legacy `tool:<toolUseId>` key (matches genuine tool-only receipts and legacy maps).
 */
export function getPendingQuestionMapValue<T>(
  map: ReadonlyMap<string, T> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): T | undefined {
  if (!map || map.size === 0) return undefined;
  const trimmedToolId = toolUseId.trim();
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const isOversized = Boolean(trimmedEventId && isOversizedAskQuestionEventId(trimmedEventId));
  const eventHash = isOversized ? hashAskQuestionEventIdSync(trimmedEventId) : undefined;

  const exactKey = getPendingQuestionIdentityKey(sessionName, trimmedToolId, trimmedEventId || undefined, eventHash);
  const exact = map.get(exactKey);
  if (exact !== undefined) return exact;

  if (trimmedEventId) {
    const byEvent = map.get(`${sessionName}\0event:${trimmedEventId}`);
    if (byEvent !== undefined) return byEvent;
    if (eventHash) {
      const byHash = map.get(getPendingQuestionEventHashKey(sessionName, eventHash));
      if (byHash !== undefined) return byHash;
    }
  }
  if (trimmedToolId) {
    const byLegacyTool = map.get(`${sessionName}\0tool:${trimmedToolId}`);
    if (byLegacyTool !== undefined) return byLegacyTool;
    const byBareTool = map.get(`${sessionName}\0${trimmedToolId}`);
    if (byBareTool !== undefined) return byBareTool;
  }
  return undefined;
}

/**
 * Look up the matching event-aware `AskQuestionResolvedRecord` in `records`,
 * enforcing `matchesAskQuestionIdentity` (dual-ID exact match wins; single-ID
 * aliases never cross-contaminate distinct events sharing a `toolUseId`).
 */
export function findAskQuestionResolvedRecord(
  records: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): AskQuestionResolvedRecord | undefined {
  if (!records || records.size === 0) return undefined;
  const trimmedToolId = toolUseId.trim();
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const isOversized = Boolean(trimmedEventId && isOversizedAskQuestionEventId(trimmedEventId));
  const eventHash = isOversized ? hashAskQuestionEventIdSync(trimmedEventId) : undefined;
  const candidate = {
    toolUseId: trimmedToolId,
    eventId: trimmedEventId,
    ...(eventHash ? { questionEventIdHash: eventHash } : {}),
  };

  // O(1) exact canonical key hit.
  const exactKey = getPendingQuestionIdentityKey(sessionName, trimmedToolId, trimmedEventId || undefined, eventHash);
  const exact = records.get(exactKey);
  if (exact && (exact.persistedKey === exactKey || matchesAskQuestionIdentity(candidate, exact))) {
    return exact;
  }

  // O(1) event-only / hash-only / legacy tool-only hits.
  if (trimmedEventId) {
    const byEvent = records.get(`${sessionName}\0event:${trimmedEventId}`);
    if (byEvent && matchesAskQuestionIdentity(candidate, byEvent)) return byEvent;
    if (eventHash) {
      const byHash = records.get(getPendingQuestionEventHashKey(sessionName, eventHash));
      if (byHash && matchesAskQuestionIdentity(candidate, byHash)) return byHash;
    }
  }
  if (trimmedToolId) {
    const bareKey = `${sessionName}\0${trimmedToolId}`;
    const toolKey = `${sessionName}\0tool:${trimmedToolId}`;
    const byToolOnly = records.get(bareKey) ?? records.get(toolKey);
    if (
      byToolOnly
      && matchesAskQuestionIdentity(candidate, byToolOnly)
      && (!(trimmedEventId || eventHash) || !hasOtherAskRecordForTool(records, sessionName, trimmedToolId, [bareKey, toolKey]))
    ) {
      return byToolOnly;
    }
  }

  // Fallback scan strictly only for event-only / hash-only lookups against a dual-ID record.
  if (!trimmedToolId && (trimmedEventId || eventHash)) {
    const prefix = `${sessionName}\0`;
    let uniqueMatch: AskQuestionResolvedRecord | undefined;
    for (const [key, rec] of records.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (!matchesAskQuestionIdentity(candidate, rec)) continue;
      if (uniqueMatch) return undefined;
      uniqueMatch = rec;
    }
    return uniqueMatch;
  }
  return undefined;
}

/** Merge/upgrade a resolution record under its canonical event-aware key without clobbering sibling events. */
export function upsertAskQuestionResolvedRecord(
  records: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined,
  patch: {
    sessionName: string;
    toolUseId?: string;
    eventId?: string;
    questionEventIdHash?: string;
    answer?: string;
    disposition?: AskQuestionDisposition;
    authoritative?: boolean;
    persistedKey?: string;
  },
  maxEntries: number = MAX_PERSISTED_ASK_DISMISSALS,
): { map: Map<string, AskQuestionResolvedRecord>; key: string; changed: boolean } {
  const sessionName = patch.sessionName.trim();
  const toolUseId = patch.toolUseId?.trim() || undefined;
  const eventId = patch.eventId?.trim() || undefined;
  const questionEventIdHash = patch.questionEventIdHash?.trim()
    || (eventId && isOversizedAskQuestionEventId(eventId) ? hashAskQuestionEventIdSync(eventId) : undefined);
  const key = patch.persistedKey?.trim()
    || getPendingQuestionIdentityKey(sessionName, toolUseId ?? '', eventId, questionEventIdHash);
  const next = new Map(records);
  const existing = next.get(key);
  const prevDisp = existing?.disposition;
  const incomingDisp = patch.disposition;
  const nextDisp: AskQuestionDisposition | undefined = !incomingDisp
    ? prevDisp
    : (prevDisp === 'answered' || incomingDisp === 'answered'
        ? 'answered'
        : (prevDisp === 'inline_dismissed' || incomingDisp === 'inline_dismissed'
            ? 'inline_dismissed'
            : 'dismissed'));
  const incomingAnswer = typeof patch.answer === 'string' && patch.answer.trim().length > 0
    ? patch.answer.trim()
    : undefined;
  const nextAnswer = incomingAnswer ?? existing?.answer;
  const nextAuth = Boolean(existing?.authoritative || patch.authoritative);
  const nextPersistedKey = patch.persistedKey?.trim() || existing?.persistedKey;
  const nextRecord: AskQuestionResolvedRecord = {
    sessionName,
    ...(toolUseId ?? existing?.toolUseId ? { toolUseId: toolUseId ?? existing?.toolUseId } : {}),
    ...(eventId ?? existing?.eventId ? { eventId: eventId ?? existing?.eventId } : {}),
    ...(questionEventIdHash ?? existing?.questionEventIdHash ? { questionEventIdHash: questionEventIdHash ?? existing?.questionEventIdHash } : {}),
    ...(nextAnswer !== undefined ? { answer: nextAnswer } : {}),
    ...(nextDisp !== undefined ? { disposition: nextDisp } : {}),
    ...(nextAuth ? { authoritative: true } : {}),
    ...(nextPersistedKey ? { persistedKey: nextPersistedKey } : {}),
  };
  const changed = !existing
    || existing.disposition !== nextRecord.disposition
    || existing.answer !== nextRecord.answer
    || existing.authoritative !== nextRecord.authoritative
    || existing.toolUseId !== nextRecord.toolUseId
    || existing.eventId !== nextRecord.eventId
    || existing.questionEventIdHash !== nextRecord.questionEventIdHash
    || existing.persistedKey !== nextRecord.persistedKey;
  if (!changed) return { map: next, key, changed: false };
  next.delete(key);
  next.set(key, nextRecord);
  while (next.size > maxEntries) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return { map: next, key, changed: true };
}

/**
 * Insert or merge a trusted canonical storage key directly (preserving `persistedKey`,
 * hashed `pair:` segments, and `toolHash:` keys without losing segments through re-parsing).
 */
export function upsertAskQuestionResolvedRecordByTrackKey(
  records: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined,
  rawKey: string,
  disposition: AskQuestionDisposition,
  maxEntries: number = MAX_PERSISTED_ASK_DISMISSALS,
): { map: Map<string, AskQuestionResolvedRecord>; key: string; changed: boolean } {
  const sep = rawKey.indexOf('\0');
  if (sep <= 0) {
    return { map: new Map(records), key: rawKey, changed: false };
  }
  const sessionName = rawKey.slice(0, sep);
  const trackPart = rawKey.slice(sep + 1);
  if (!trackPart || trackPart === 'no-id') {
    return { map: new Map(records), key: rawKey, changed: false };
  }
  const parsed = parsePendingQuestionRecordKey(rawKey);
  return upsertAskQuestionResolvedRecord(
    records,
    {
      sessionName,
      ...(parsed?.toolUseId ? { toolUseId: parsed.toolUseId } : {}),
      ...(parsed?.eventId ? { eventId: parsed.eventId } : {}),
      ...(parsed?.questionEventIdHash ? { questionEventIdHash: parsed.questionEventIdHash } : {}),
      disposition,
      persistedKey: rawKey,
    },
    maxEntries,
  );
}

/** Hydrate event-aware `AskQuestionResolvedRecord` entries from persisted `localStorage` closures. */
export function buildResolvedRecordsFromPersistedClosures(
  closures: ReadonlyMap<string, AskQuestionDisposition>,
  maxEntries: number = MAX_PERSISTED_ASK_DISMISSALS,
): Map<string, AskQuestionResolvedRecord> {
  let out = new Map<string, AskQuestionResolvedRecord>();
  for (const [rawKey, disposition] of closures.entries()) {
    const res = upsertAskQuestionResolvedRecordByTrackKey(out, rawKey, disposition, maxEntries);
    if (res.changed) out = res.map;
  }
  return out;
}

/**
 * Look up a question's closure disposition, preferring event-aware `resolvedRecords`
 * when provided so same-`toolUseId` different-`eventId` questions never collide.
 */
export function getPendingQuestionClosureDisposition(
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
  resolvedRecords?: ReadonlyMap<string, AskQuestionResolvedRecord>,
): AskQuestionDisposition | undefined {
  if (resolvedRecords) {
    return findAskQuestionResolvedRecord(resolvedRecords, sessionName, toolUseId, eventId)?.disposition;
  }
  return getPendingQuestionMapValue(closedQuestions, sessionName, toolUseId, eventId);
}

/**
 * Attribute a legacy tool-only reply/resolution (`toolUseId` with no `eventId`) to
 * an unambiguous event identity when available, refusing to guess across multiple
 * open events or synthesize a bare `tool:` key once event-aware records exist.
 */
export function resolveLegacyToolOnlyAskTarget(params: {
  sessionName: string;
  toolUseId: string;
  openQuestions: ReadonlyArray<{ sessionName: string; toolUseId: string; eventId?: string }>;
  resolvedRecords: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined;
}): { kind: 'event'; eventId: string } | { kind: 'skip' } | { kind: 'legacy_unmatched' } {
  const tid = params.toolUseId.trim();
  if (!tid) return { kind: 'skip' };
  const openEventIds = new Set<string>();
  let openEventlessCount = 0;
  for (const q of params.openQuestions) {
    if (q.sessionName !== params.sessionName || q.toolUseId.trim() !== tid) continue;
    const eid = typeof q.eventId === 'string' && q.eventId.trim() ? q.eventId.trim() : undefined;
    if (eid) openEventIds.add(eid);
    else openEventlessCount += 1;
  }
  if (openEventIds.size === 1) {
    const [onlyEventId] = openEventIds;
    return { kind: 'event', eventId: onlyEventId! };
  }
  if (openEventIds.size > 1) return { kind: 'skip' };
  if (openEventlessCount === 1) return { kind: 'legacy_unmatched' };
  if (params.resolvedRecords) {
    const eventAwareMatches: AskQuestionResolvedRecord[] = [];
    for (const rec of params.resolvedRecords.values()) {
      if (rec.sessionName === params.sessionName && rec.toolUseId === tid && (rec.eventId || rec.questionEventIdHash)) {
        eventAwareMatches.push(rec);
      }
    }
    if (eventAwareMatches.length > 0) {
      const only = eventAwareMatches.length === 1 ? eventAwareMatches[0]! : undefined;
      if (only?.eventId) return { kind: 'event', eventId: only.eventId };
      return { kind: 'skip' };
    }
  }
  return { kind: 'legacy_unmatched' };
}

/** True when `records` contains a different question record under the same `sessionName` + `toolUseId`. */
export function hasOtherAskRecordForTool(
  records: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined,
  sessionName: string,
  toolUseId: string,
  excludeKeys: ReadonlyArray<string>,
): boolean {
  const tid = toolUseId.trim();
  if (!records || !tid) return false;
  for (const [key, rec] of records.entries()) {
    if (excludeKeys.includes(key)) continue;
    if (rec.sessionName === sessionName && rec.toolUseId === tid) return true;
  }
  return false;
}

/** True when `set` contains the question's direct cardKey, event key, or oversized eventId `eventHash:` key. */
export function isPendingQuestionInSet(
  set: ReadonlySet<string> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): boolean {
  if (!set || set.size === 0) return false;
  const trimmedToolId = toolUseId.trim();
  const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
  const isOversized = Boolean(trimmedEventId && isOversizedAskQuestionEventId(trimmedEventId));
  const eventHash = isOversized ? hashAskQuestionEventIdSync(trimmedEventId) : undefined;
  if (set.has(getPendingQuestionIdentityKey(sessionName, trimmedToolId, trimmedEventId || undefined, eventHash))) return true;
  if (set.has(getPendingQuestionKey(sessionName, trimmedToolId, trimmedEventId || undefined))) return true;
  if (trimmedEventId) {
    if (set.has(`${sessionName}\0event:${trimmedEventId}`)) return true;
    if (eventHash && set.has(getPendingQuestionEventHashKey(sessionName, eventHash))) return true;
  }
  return false;
}

/** Build the memoized `AskQuestionDismissContextValue` with per-server caching & secondary-pane cancel routing. */
export function createAskQuestionDismissContextValue(params: {
  selectedServerId: string;
  activeAskAccountUserId: string | null;
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined;
  submittedAnswers: ReadonlyMap<string, string> | undefined;
  authoritativeQuestions: ReadonlySet<string> | undefined;
  resolvedRecords: ReadonlyMap<string, AskQuestionResolvedRecord> | undefined;
  getSelectedServerId: () => string | null;
  getActiveAccountUserId: () => string | null;
  resolveFallbackAccountUserId: (serverId: string) => string | null;
  isOwnedServer: (serverId: string) => boolean;
  getDismissedForServer: (serverId: string, accountUserId: string | null) => ReadonlyMap<string, AskQuestionDisposition> | undefined;
  getSubmittedForServer: (serverId: string, accountUserId: string | null) => ReadonlyMap<string, string> | undefined;
  getAuthoritativeForServer: (serverId: string, accountUserId: string | null) => ReadonlySet<string> | undefined;
  getResolvedRecordsForServer: (serverId: string, accountUserId: string | null) => ReadonlyMap<string, AskQuestionResolvedRecord> | undefined;
  dismissActive: (sessionName: string, toolUseId: string, eventId: string) => void;
  cancelActive: (sessionName: string, toolUseId: string, eventId: string, serverId: string) => void;
  recordSecondaryClosure: (
    serverId: string,
    accountUserId: string | null,
    sessionName: string,
    toolUseId: string,
    eventId: string,
    disposition: AskQuestionDisposition,
  ) => void;
  sendSecondaryCancel: (
    serverId: string,
    accountUserId: string | null,
    sessionName: string,
    toolUseId: string,
    eventId: string,
  ) => void;
}): AskQuestionDismissContextValue {
  const scopedCache = new Map<string, ScopedAskQuestionDismissal>();
  const contextValue: AskQuestionDismissContextValue = {
    serverId: params.selectedServerId,
    closedQuestions: params.closedQuestions,
    submittedAnswers: params.submittedAnswers,
    authoritativeQuestions: params.authoritativeQuestions,
    resolvedRecords: params.resolvedRecords,
    dismiss: (sessionName, toolUseId, eventId) => {
      if (params.getSelectedServerId() === params.selectedServerId) {
        params.dismissActive(sessionName, toolUseId, eventId);
      }
    },
    dismissInline: (sessionName, toolUseId, eventId) => {
      params.cancelActive(sessionName, toolUseId, eventId, params.selectedServerId);
    },
    resolveForServer: (targetServerId, accountUserId) => {
      const sid = typeof targetServerId === 'string' ? targetServerId.trim() : '';
      if (!sid) return null;
      const resolvedAccountUserId = (typeof accountUserId === 'string' && accountUserId.trim())
        ? accountUserId.trim()
        : (sid === params.selectedServerId
            ? params.activeAskAccountUserId
            : params.resolveFallbackAccountUserId(sid));
      if (sid === params.selectedServerId && (resolvedAccountUserId ?? null) === (params.activeAskAccountUserId ?? null)) {
        return contextValue;
      }
      const cacheKey = `${resolvedAccountUserId ?? ''}\0${sid}`;
      const cached = scopedCache.get(cacheKey);
      if (cached) return cached;
      const scoped: ScopedAskQuestionDismissal = {
        serverId: sid,
        closedQuestions: params.getDismissedForServer(sid, resolvedAccountUserId),
        submittedAnswers: params.getSubmittedForServer(sid, resolvedAccountUserId),
        authoritativeQuestions: params.getAuthoritativeForServer(sid, resolvedAccountUserId),
        resolvedRecords: params.getResolvedRecordsForServer(sid, resolvedAccountUserId),
        dismiss: (sessionName, toolUseId, eventId) => {
          if (params.getSelectedServerId() === sid && (params.getActiveAccountUserId() ?? null) === (resolvedAccountUserId ?? null)) {
            params.dismissActive(sessionName, toolUseId, eventId);
            return;
          }
          if (!hasPendingQuestionIdentity(toolUseId, eventId)) return;
          params.recordSecondaryClosure(sid, resolvedAccountUserId, sessionName, toolUseId, eventId, 'dismissed');
        },
        dismissInline: (sessionName, toolUseId, eventId) => {
          if (params.getSelectedServerId() === sid && (params.getActiveAccountUserId() ?? null) === (resolvedAccountUserId ?? null)) {
            params.cancelActive(sessionName, toolUseId, eventId, sid);
            return;
          }
          const trimmedToolUseId = toolUseId.trim();
          const trimmedEventId = typeof eventId === 'string' ? eventId.trim() : '';
          if (!hasPendingQuestionIdentity(trimmedToolUseId, trimmedEventId || undefined)) return;
          const wsAccountUserId = params.isOwnedServer(sid) ? null : resolvedAccountUserId;
          params.sendSecondaryCancel(sid, wsAccountUserId, sessionName, trimmedToolUseId, trimmedEventId);
          params.recordSecondaryClosure(sid, resolvedAccountUserId, sessionName, trimmedToolUseId, trimmedEventId, 'inline_dismissed');
        },
      };
      scopedCache.set(cacheKey, scoped);
      return scoped;
    },
  };
  return contextValue;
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

export interface PendingLegacyToolResolution {
  sessionName: string;
  toolUseId: string;
  answer?: string;
  disposition: AskQuestionDisposition;
  resolvedAt?: number;
}

/**
 * Strip pre-existing legacy bare `session\0toolUseId` and `session\0tool:toolUseId`
 * aliases when a question resolves with an event identity so sibling events can
 * never inherit an old tool-only closure or answer.
 */
export function stripLegacyBareToolAliases(params: {
  scope: string | null | undefined;
  sessionName: string;
  toolUseId: string;
  resolvedRecords?: ReadonlyMap<string, AskQuestionResolvedRecord>;
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
  submittedAnswers?: ReadonlyMap<string, string>;
  authoritativeQuestions?: ReadonlySet<string>;
  removePersisted?: boolean;
}): {
  resolvedRecords?: Map<string, AskQuestionResolvedRecord>;
  closedQuestions?: Map<string, AskQuestionDisposition>;
  submittedAnswers?: Map<string, string>;
  authoritativeQuestions?: Set<string>;
  changed: boolean;
} {
  const sessionName = params.sessionName.trim();
  const toolUseId = params.toolUseId.trim();
  if (!sessionName || !toolUseId) return { changed: false };
  const aliases = [`${sessionName}\0${toolUseId}`, `${sessionName}\0tool:${toolUseId}`];
  let changed = false;
  let nextRecords: Map<string, AskQuestionResolvedRecord> | undefined;
  if (params.resolvedRecords && aliases.some((k) => params.resolvedRecords!.has(k))) {
    nextRecords = new Map(params.resolvedRecords);
    for (const k of aliases) nextRecords.delete(k);
    changed = true;
  }
  let nextClosed: Map<string, AskQuestionDisposition> | undefined;
  if (params.closedQuestions && aliases.some((k) => params.closedQuestions!.has(k))) {
    nextClosed = new Map(params.closedQuestions);
    for (const k of aliases) nextClosed.delete(k);
    changed = true;
  }
  let nextSubmitted: Map<string, string> | undefined;
  if (params.submittedAnswers && aliases.some((k) => params.submittedAnswers!.has(k))) {
    nextSubmitted = new Map(params.submittedAnswers);
    for (const k of aliases) nextSubmitted.delete(k);
    changed = true;
  }
  let nextAuth: Set<string> | undefined;
  if (params.authoritativeQuestions && aliases.some((k) => params.authoritativeQuestions!.has(k))) {
    nextAuth = new Set(params.authoritativeQuestions);
    for (const k of aliases) nextAuth.delete(k);
    changed = true;
  }
  if (params.removePersisted !== false && params.scope) {
    removePersistedAskDismissals(params.scope, aliases);
  }
  return {
    ...(nextRecords ? { resolvedRecords: nextRecords } : {}),
    ...(nextClosed ? { closedQuestions: nextClosed } : {}),
    ...(nextSubmitted ? { submittedAnswers: nextSubmitted } : {}),
    ...(nextAuth ? { authoritativeQuestions: nextAuth } : {}),
    changed,
  };
}

export function removePersistedAskDismissal(
  scope: string | null | undefined,
  cardKey: string,
): void {
  removePersistedAskDismissals(scope, [cardKey]);
}

export function removePersistedAskDismissals(
  scope: string | null | undefined,
  cardKeys: ReadonlyArray<string>,
): void {
  if (!scope || cardKeys.length === 0) return;
  const targets = new Set(cardKeys.filter(Boolean));
  if (targets.size === 0) return;
  const entries = readPersistedAskEntries();
  const remaining = entries.filter(
    ([entryScope, entryKey]) => !(entryScope === scope && targets.has(entryKey)),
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
