/**
 * Durable PostgreSQL store for resolved interactive `ask.question` cards.
 * Keeps cross-device / post-restart / cross-pod `ask.answer.resolved_snapshot`
 * consistent without retaining unbounded history per server.
 */
import type { AskAnswerResolvedItem, AskQuestionIdentityLike, AskQuestionResolvedDisposition } from '../../../shared/ask-answer.js';
import {
  matchesAskQuestionIdentity,
  resolveAskQuestionResolutionTrackKey,
} from '../../../shared/ask-answer.js';
import { ASK_QUESTION_EVENT_ID_MAX_BYTES } from '../../../shared/push-notifications.js';
import type { Database } from '../db/client.js';
import { encodeAskQuestionEventIdFields, hashAskQuestionEventId } from '../util/ask-question-event-id.js';

export const ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER = 512;
export const ASK_QUESTION_RESOLUTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const ASK_QUESTION_RESOLUTION_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_PRUNE_CACHE_SERVERS = 512;

const lastPrunedAtByServer = new Map<string, number>();

export interface PersistedAskQuestionResolution {
  trackKey: string;
  item: AskAnswerResolvedItem;
  incognito: boolean;
}

interface AskQuestionResolutionRow {
  session_name: string;
  track_key: string;
  tool_use_id: string | null;
  event_id: string | null;
  question_event_id_hash: string | null;
  answer: string | null;
  disposition: string;
  is_private: boolean;
  resolved_at: string | number;
  updated_at: string | number;
}

export interface UpsertAskQuestionResolutionOptions {
  nowMs?: number;
  maxRows?: number;
  maxAgeMs?: number;
  pruneIntervalMs?: number;
  forcePrune?: boolean;
}

export interface LoadAskQuestionResolutionsOptions {
  nowMs?: number;
  limit?: number;
  maxAgeMs?: number;
}

function nonEmptyOrNull(value: string | undefined | null): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function toFiniteMs(value: string | number | undefined, fallback: number): number {
  const num = typeof value === 'number' ? value : (typeof value === 'string' ? Number(value) : NaN);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
}

function shouldPruneServer(serverId: string, nowMs: number, intervalMs: number, forcePrune: boolean): boolean {
  if (forcePrune) {
    recordPruneTimestamp(serverId, nowMs);
    return true;
  }
  const previous = lastPrunedAtByServer.get(serverId);
  if (previous !== undefined && nowMs - previous < intervalMs) {
    return false;
  }
  recordPruneTimestamp(serverId, nowMs);
  return true;
}

function recordPruneTimestamp(serverId: string, nowMs: number): void {
  lastPrunedAtByServer.delete(serverId);
  lastPrunedAtByServer.set(serverId, nowMs);
  while (lastPrunedAtByServer.size > MAX_PRUNE_CACHE_SERVERS) {
    const oldest = lastPrunedAtByServer.keys().next().value;
    if (oldest === undefined) break;
    lastPrunedAtByServer.delete(oldest);
  }
}

export function resetAskQuestionResolutionPruneStateForTesting(): void {
  lastPrunedAtByServer.clear();
}

export async function pruneAskQuestionResolutionsForServer(
  db: Database,
  serverId: string,
  options?: { nowMs?: number; maxRows?: number; maxAgeMs?: number },
): Promise<void> {
  const nowMs = options?.nowMs ?? Date.now();
  const maxRows = Math.max(1, Math.trunc(options?.maxRows ?? ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER));
  const maxAgeMs = Math.max(1, Math.trunc(options?.maxAgeMs ?? ASK_QUESTION_RESOLUTION_MAX_AGE_MS));
  const cutoffMs = Math.max(0, nowMs - maxAgeMs);

  await db.execute(
    `DELETE FROM ask_question_resolutions
      WHERE server_id = $1
        AND (
          resolved_at < $2
          OR (session_name, track_key) IN (
            SELECT session_name, track_key
              FROM ask_question_resolutions
             WHERE server_id = $1
             ORDER BY resolved_at DESC, updated_at DESC, session_name ASC, track_key ASC
             OFFSET $3
          )
        )`,
    [serverId, cutoffMs, maxRows],
  );
}

export interface ResolvedAskQuestionMapEntry {
  item: AskAnswerResolvedItem;
  incognito: boolean;
}

/**
 * Derive a bounded, event-distinguishing PostgreSQL PK `track_key` so:
 * - Same `toolUseId` paired with different `eventId`s NEVER collide (`pair:...`).
 * - Multi-KB incompressible `eventId`-only identifiers never exceed btree index limits.
 * - Full `event_id` / `tool_use_id` / `question_event_id_hash` columns stay intact.
 */
export function toBoundedAskResolutionTrackKey(
  rawTrackKey: string,
  item: Pick<AskAnswerResolvedItem, 'toolUseId' | 'eventId' | 'questionEventIdHash'>,
): string {
  const canonical = resolveAskQuestionResolutionTrackKey(item, hashAskQuestionEventId);
  if (canonical) return canonical;
  const trimmedKey = rawTrackKey.trim();
  if (trimmedKey && Buffer.byteLength(trimmedKey, 'utf8') > ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return `keyHash:${hashAskQuestionEventId(trimmedKey)}`;
  }
  return trimmedKey;
}

function isExactDualAskIdentityMatch(candidate: AskQuestionIdentityLike, target: AskQuestionIdentityLike): boolean {
  const cTool = nonEmptyOrNull(candidate.toolUseId);
  const tTool = nonEmptyOrNull(target.toolUseId);
  const cEvent = nonEmptyOrNull(candidate.eventId);
  const tEvent = nonEmptyOrNull(target.eventId);
  const cHash = nonEmptyOrNull(candidate.questionEventIdHash);
  const tHash = nonEmptyOrNull(target.questionEventIdHash);
  if (!cTool || !tTool || cTool !== tTool) return false;
  if (cEvent && tEvent) return cEvent === tEvent;
  if (cHash && tHash) return cHash === tHash;
  return false;
}

/**
 * Find the matching resolution entry in `map` for `sessionName` + `candidate`:
 * - Direct canonical key hit MUST still pass `matchesAskQuestionIdentity`.
 * - Dual-ID exact match wins over any single-ID alias.
 * - Single-ID alias match succeeds ONLY when unique (never arbitrarily picks one
 *   of multiple distinct questions sharing a `toolUseId`).
 */
export function findMatchingAskResolutionEntry<T extends { item: AskAnswerResolvedItem }>(
  map: ReadonlyMap<string, T>,
  sessionName: string,
  candidate: AskQuestionIdentityLike,
): { cacheKey: string; entry: T } | undefined {
  const canonicalKey = resolveAskQuestionResolutionTrackKey(candidate, hashAskQuestionEventId);
  if (canonicalKey) {
    const directCacheKey = `${sessionName}\0${canonicalKey}`;
    const directEntry = map.get(directCacheKey);
    if (directEntry && matchesAskQuestionIdentity(candidate, directEntry.item)) {
      return { cacheKey: directCacheKey, entry: directEntry };
    }
  }
  const prefix = `${sessionName}\0`;
  const exactDualMatches: Array<{ cacheKey: string; entry: T }> = [];
  const aliasMatches: Array<{ cacheKey: string; entry: T }> = [];
  for (const [cacheKey, entry] of map.entries()) {
    if (!cacheKey.startsWith(prefix)) continue;
    if (!matchesAskQuestionIdentity(candidate, entry.item)) continue;
    if (isExactDualAskIdentityMatch(candidate, entry.item)) {
      exactDualMatches.push({ cacheKey, entry });
    } else {
      aliasMatches.push({ cacheKey, entry });
    }
  }
  if (exactDualMatches.length === 1) return exactDualMatches[0];
  if (exactDualMatches.length === 0 && aliasMatches.length === 1) return aliasMatches[0];
  return undefined;
}

function mergeTwoResolutionEntries(
  first: ResolvedAskQuestionMapEntry,
  second: ResolvedAskQuestionMapEntry,
): ResolvedAskQuestionMapEntry {
  const a = first.item;
  const b = second.item;
  const mergedDisposition: AskQuestionResolvedDisposition = a.disposition === 'answered' || b.disposition === 'answered'
    ? 'answered'
    : 'dismissed';
  const resolvedAt = a.disposition === 'answered' && b.disposition !== 'answered'
    ? a.resolvedAt
    : (b.disposition === 'answered' && a.disposition !== 'answered'
        ? b.resolvedAt
        : (a.disposition === 'answered' && b.disposition === 'answered'
            ? Math.min(a.resolvedAt, b.resolvedAt)
            : Math.max(a.resolvedAt, b.resolvedAt)));
  const toolUseId = b.toolUseId ?? a.toolUseId;
  const eventId = b.eventId ?? a.eventId;
  const questionEventIdHash = b.questionEventIdHash
    ?? a.questionEventIdHash
    ?? encodeAskQuestionEventIdFields(eventId).questionEventIdHash;
  const answer = (typeof b.answer === 'string' && b.answer.trim().length > 0) ? b.answer : a.answer;
  return {
    incognito: first.incognito || second.incognito,
    item: {
      sessionName: b.sessionName,
      ...(toolUseId ? { toolUseId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(questionEventIdHash ? { questionEventIdHash } : {}),
      ...(answer !== undefined ? { answer } : {}),
      disposition: mergedDisposition,
      resolvedAt,
    },
  };
}

/** Merge an existing in-memory entry with an incoming live update (preserving `'answered'` & fail-closed privacy). */
export function mergeAskQuestionResolutionEntry(
  existing: ResolvedAskQuestionMapEntry | undefined,
  incomingItem: AskAnswerResolvedItem,
  incomingIsPrivate: boolean,
): ResolvedAskQuestionMapEntry {
  if (!existing) {
    const encodedHash = incomingItem.questionEventIdHash
      ?? encodeAskQuestionEventIdFields(incomingItem.eventId).questionEventIdHash;
    return {
      incognito: incomingIsPrivate,
      item: {
        ...incomingItem,
        ...(encodedHash ? { questionEventIdHash: encodedHash } : {}),
      },
    };
  }
  return mergeTwoResolutionEntries(existing, { item: incomingItem, incognito: incomingIsPrivate });
}

/**
 * Merge DB-hydrated rows (oldest-to-newest) with current live in-memory entries
 * so pre-restart history is restored without clobbering newer live state,
 * collapsing distinct same-`toolUseId` questions, or downgrading `incognito` / `'answered'`.
 */
export function mergeHydratedAskQuestionResolutions(
  currentMap: Map<string, ResolvedAskQuestionMapEntry>,
  persistedRows: readonly PersistedAskQuestionResolution[],
  maxRows: number = ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER,
): boolean {
  if (persistedRows.length === 0) return false;

  const liveEntries = [...currentMap.entries()];
  const merged = new Map<string, ResolvedAskQuestionMapEntry>();

  // Insert normalized persisted rows first (merging ONLY strictly matching identities).
  for (const row of persistedRows) {
    const normalizedTrackKey = toBoundedAskResolutionTrackKey(row.trackKey, row.item);
    const cacheKey = `${row.item.sessionName}\0${normalizedTrackKey}`;
    const existingMatch = findMatchingAskResolutionEntry(merged, row.item.sessionName, row.item);
    if (existingMatch) {
      const nextEntry = mergeTwoResolutionEntries(existingMatch.entry, { item: row.item, incognito: row.incognito });
      const nextKey = `${nextEntry.item.sessionName}\0${toBoundedAskResolutionTrackKey(normalizedTrackKey, nextEntry.item)}`;
      if (existingMatch.cacheKey !== nextKey) merged.delete(existingMatch.cacheKey);
      merged.delete(nextKey);
      merged.set(nextKey, nextEntry);
    } else {
      merged.delete(cacheKey);
      merged.set(cacheKey, { item: row.item, incognito: row.incognito });
    }
  }

  // Overlay live entries last so newer live entries stay newest in LRU order.
  for (const [liveKey, liveEntry] of liveEntries) {
    const normalizedLiveKey = toBoundedAskResolutionTrackKey(
      liveKey.slice(liveKey.indexOf('\0') + 1),
      liveEntry.item,
    );
    const existingMatch = findMatchingAskResolutionEntry(merged, liveEntry.item.sessionName, liveEntry.item);
    if (existingMatch) {
      const nextEntry = mergeTwoResolutionEntries(existingMatch.entry, liveEntry);
      const nextKey = `${nextEntry.item.sessionName}\0${toBoundedAskResolutionTrackKey(normalizedLiveKey, nextEntry.item)}`;
      if (existingMatch.cacheKey !== nextKey) merged.delete(existingMatch.cacheKey);
      merged.delete(nextKey);
      merged.set(nextKey, nextEntry);
    } else {
      const nextKey = `${liveEntry.item.sessionName}\0${normalizedLiveKey}`;
      merged.delete(nextKey);
      merged.set(nextKey, liveEntry);
    }
  }

  while (merged.size > maxRows) {
    const oldest = merged.keys().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }

  currentMap.clear();
  for (const [k, v] of merged.entries()) {
    currentMap.set(k, v);
  }
  return true;
}

/**
 * Promote a single-ID resolution row to its canonical dual-ID `track_key` without
 * creating a gap: upsert the new canonical key first, then delete the superseded key.
 */
export async function replaceAskQuestionResolutionKey(
  db: Database,
  serverId: string,
  oldTrackKey: string,
  newTrackKey: string,
  item: AskAnswerResolvedItem,
  isPrivate: boolean,
  options?: UpsertAskQuestionResolutionOptions,
): Promise<void> {
  const boundedNewKey = toBoundedAskResolutionTrackKey(newTrackKey, item);
  await upsertAskQuestionResolution(db, serverId, boundedNewKey, item, isPrivate, options);
  const trimmedOldKey = oldTrackKey.trim();
  if (trimmedOldKey && trimmedOldKey !== boundedNewKey) {
    await db.execute(
      `DELETE FROM ask_question_resolutions
        WHERE server_id = $1
          AND session_name = $2
          AND track_key = $3`,
      [serverId.trim(), item.sessionName.trim(), trimmedOldKey],
    );
  }
}

/**
 * Idempotently persist a resolved interactive ask.question row.
 * Concurrent/stale writes preserve existing non-empty identifiers & answer text,
 * keep `'answered'` ahead of `'dismissed'`, and never downgrade `is_private` to false.
 */
export async function upsertAskQuestionResolution(
  db: Database,
  serverId: string,
  trackKey: string,
  item: AskAnswerResolvedItem,
  isPrivate: boolean,
  options?: UpsertAskQuestionResolutionOptions,
): Promise<void> {
  const trimmedServerId = serverId.trim();
  const trimmedSessionName = item.sessionName.trim();
  const boundedTrackKey = toBoundedAskResolutionTrackKey(trackKey, item);
  if (!trimmedServerId || !trimmedSessionName || !boundedTrackKey) return;

  const toolUseId = nonEmptyOrNull(item.toolUseId);
  const eventId = nonEmptyOrNull(item.eventId);
  const encodedEventId = encodeAskQuestionEventIdFields(eventId ?? undefined);
  const questionEventIdHash = nonEmptyOrNull(item.questionEventIdHash) ?? nonEmptyOrNull(encodedEventId.questionEventIdHash);
  const answer = typeof item.answer === 'string' && item.answer.trim().length > 0 ? item.answer : null;
  const disposition: AskQuestionResolvedDisposition = item.disposition === 'answered' ? 'answered' : 'dismissed';
  const nowMs = options?.nowMs ?? Date.now();
  const resolvedAt = toFiniteMs(item.resolvedAt, nowMs);

  await db.execute(
    `INSERT INTO ask_question_resolutions (
       server_id,
       session_name,
       track_key,
       tool_use_id,
       event_id,
       question_event_id_hash,
       answer,
       disposition,
       is_private,
       resolved_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (server_id, session_name, track_key) DO UPDATE SET
       tool_use_id = COALESCE(NULLIF(EXCLUDED.tool_use_id, ''), ask_question_resolutions.tool_use_id),
       event_id = COALESCE(NULLIF(EXCLUDED.event_id, ''), ask_question_resolutions.event_id),
       question_event_id_hash = COALESCE(NULLIF(EXCLUDED.question_event_id_hash, ''), ask_question_resolutions.question_event_id_hash),
       answer = COALESCE(NULLIF(EXCLUDED.answer, ''), ask_question_resolutions.answer),
       disposition = CASE
         WHEN ask_question_resolutions.disposition = 'answered' THEN 'answered'
         ELSE EXCLUDED.disposition
       END,
       is_private = (ask_question_resolutions.is_private OR EXCLUDED.is_private),
       resolved_at = CASE
         WHEN ask_question_resolutions.disposition = 'answered' AND EXCLUDED.disposition = 'answered'
           THEN LEAST(ask_question_resolutions.resolved_at, EXCLUDED.resolved_at)
         WHEN ask_question_resolutions.disposition = 'answered'
           THEN ask_question_resolutions.resolved_at
         ELSE EXCLUDED.resolved_at
       END,
       updated_at = GREATEST(ask_question_resolutions.updated_at, EXCLUDED.updated_at)`,
    [
      trimmedServerId,
      trimmedSessionName,
      boundedTrackKey,
      toolUseId,
      eventId,
      questionEventIdHash,
      answer,
      disposition,
      Boolean(isPrivate),
      resolvedAt,
      nowMs,
    ],
  );

  const pruneIntervalMs = Math.max(0, Math.trunc(options?.pruneIntervalMs ?? ASK_QUESTION_RESOLUTION_PRUNE_INTERVAL_MS));
  if (shouldPruneServer(trimmedServerId, nowMs, pruneIntervalMs, options?.forcePrune === true)) {
    await pruneAskQuestionResolutionsForServer(db, trimmedServerId, {
      nowMs,
      maxRows: options?.maxRows,
      maxAgeMs: options?.maxAgeMs,
    });
  }
}

/**
 * Load recent persisted resolutions for `serverId`, ordered oldest-to-newest so
 * callers can insert directly into an LRU-bounded `Map` preserving newest entries.
 */
export async function loadAskQuestionResolutionsForServer(
  db: Database,
  serverId: string,
  options?: LoadAskQuestionResolutionsOptions,
): Promise<PersistedAskQuestionResolution[]> {
  const trimmedServerId = serverId.trim();
  if (!trimmedServerId) return [];

  const nowMs = options?.nowMs ?? Date.now();
  const limit = Math.max(1, Math.trunc(options?.limit ?? ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER));
  const maxAgeMs = Math.max(1, Math.trunc(options?.maxAgeMs ?? ASK_QUESTION_RESOLUTION_MAX_AGE_MS));
  const cutoffMs = Math.max(0, nowMs - maxAgeMs);

  const rows = await db.query<AskQuestionResolutionRow>(
    `SELECT session_name,
            track_key,
            tool_use_id,
            event_id,
            question_event_id_hash,
            answer,
            disposition,
            is_private,
            resolved_at,
            updated_at
       FROM ask_question_resolutions
      WHERE server_id = $1
        AND resolved_at >= $2
      ORDER BY resolved_at DESC, updated_at DESC, session_name ASC, track_key ASC
      LIMIT $3`,
    [trimmedServerId, cutoffMs, limit],
  );

  const parsed: PersistedAskQuestionResolution[] = [];
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const sessionName = nonEmptyOrNull(row.session_name);
    const trackKey = nonEmptyOrNull(row.track_key);
    if (!sessionName || !trackKey) continue;
    const toolUseId = nonEmptyOrNull(row.tool_use_id) ?? undefined;
    const eventId = nonEmptyOrNull(row.event_id) ?? undefined;
    const encoded = encodeAskQuestionEventIdFields(eventId);
    const questionEventIdHash = nonEmptyOrNull(row.question_event_id_hash)
      ?? nonEmptyOrNull(encoded.questionEventIdHash)
      ?? undefined;
    if (!toolUseId && !eventId && !questionEventIdHash) continue;
    const answer = typeof row.answer === 'string' && row.answer.trim().length > 0 ? row.answer : undefined;
    const disposition: AskQuestionResolvedDisposition = row.disposition === 'answered' ? 'answered' : 'dismissed';
    parsed.push({
      trackKey,
      incognito: row.is_private === true,
      item: {
        sessionName,
        ...(toolUseId ? { toolUseId } : {}),
        ...(eventId ? { eventId } : {}),
        ...(questionEventIdHash ? { questionEventIdHash } : {}),
        ...(answer !== undefined ? { answer } : {}),
        disposition,
        resolvedAt: toFiniteMs(row.resolved_at, nowMs),
      },
    });
  }
  return parsed;
}
