/**
 * Durable PostgreSQL store for resolved interactive `ask.question` cards.
 * Keeps cross-device / post-restart / cross-pod `ask.answer.resolved_snapshot`
 * consistent without retaining unbounded history per server.
 */
import type { AskAnswerResolvedItem, AskQuestionResolvedDisposition } from '../../../shared/ask-answer.js';
import { matchesAskQuestionIdentity } from '../../../shared/ask-answer.js';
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
 * Derive a bounded PostgreSQL PK `track_key` so multi-KB incompressible
 * `eventId`-only identifiers never exceed btree index limits, while keeping the
 * full `event_id` / `tool_use_id` / `question_event_id_hash` columns intact.
 */
export function toBoundedAskResolutionTrackKey(
  rawTrackKey: string,
  item: Pick<AskAnswerResolvedItem, 'toolUseId' | 'eventId' | 'questionEventIdHash'>,
): string {
  const trimmedKey = rawTrackKey.trim();
  const toolUseId = nonEmptyOrNull(item.toolUseId);
  const eventId = nonEmptyOrNull(item.eventId);
  const explicitHash = nonEmptyOrNull(item.questionEventIdHash);
  if (!toolUseId && eventId && Buffer.byteLength(eventId, 'utf8') > ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return `eventHash:${explicitHash ?? hashAskQuestionEventId(eventId)}`;
  }
  if (!toolUseId && !eventId && explicitHash) {
    return `eventHash:${explicitHash}`;
  }
  if (trimmedKey && Buffer.byteLength(trimmedKey, 'utf8') > ASK_QUESTION_EVENT_ID_MAX_BYTES) {
    return `keyHash:${hashAskQuestionEventId(trimmedKey)}`;
  }
  return trimmedKey;
}

/** Merge an existing in-memory entry with an incoming live update (preserving `'answered'` & fail-closed privacy). */
export function mergeAskQuestionResolutionEntry(
  existing: ResolvedAskQuestionMapEntry | undefined,
  incomingItem: AskAnswerResolvedItem,
  incomingIsPrivate: boolean,
): ResolvedAskQuestionMapEntry {
  const mergedDisposition: AskQuestionResolvedDisposition = existing?.item.disposition === 'answered'
    ? 'answered'
    : incomingItem.disposition;
  const mergedIncognito = incomingIsPrivate || existing?.incognito === true;
  const mergedToolUseId = incomingItem.toolUseId ?? existing?.item.toolUseId;
  const mergedEventId = incomingItem.eventId ?? existing?.item.eventId;
  const mergedHash = incomingItem.questionEventIdHash
    ?? existing?.item.questionEventIdHash
    ?? encodeAskQuestionEventIdFields(mergedEventId).questionEventIdHash;
  const mergedAnswer = incomingItem.answer !== undefined
    ? incomingItem.answer
    : existing?.item.answer;
  return {
    incognito: mergedIncognito,
    item: {
      sessionName: incomingItem.sessionName,
      ...(mergedToolUseId ? { toolUseId: mergedToolUseId } : {}),
      ...(mergedEventId ? { eventId: mergedEventId } : {}),
      ...(mergedHash ? { questionEventIdHash: mergedHash } : {}),
      ...(mergedAnswer !== undefined ? { answer: mergedAnswer } : {}),
      disposition: mergedDisposition,
      resolvedAt: incomingItem.resolvedAt,
    },
  };
}

/**
 * Merge DB-hydrated rows (oldest-to-newest) with current live in-memory entries
 * so pre-restart history is restored without clobbering newer live state or
 * downgrading `incognito` / `'answered'` invariants.
 */
export function mergeHydratedAskQuestionResolutions(
  currentMap: Map<string, ResolvedAskQuestionMapEntry>,
  persistedRows: readonly PersistedAskQuestionResolution[],
  maxRows: number = ASK_QUESTION_RESOLUTION_MAX_ROWS_PER_SERVER,
): boolean {
  if (persistedRows.length === 0) return false;

  const liveEntries = [...currentMap.entries()];
  const merged = new Map<string, ResolvedAskQuestionMapEntry>();
  const mergedLiveByKey = new Map<string, ResolvedAskQuestionMapEntry>(liveEntries);

  for (const row of persistedRows) {
    const cacheKey = `${row.item.sessionName}\0${row.trackKey}`;
    let matchedKey: string | undefined;
    if (mergedLiveByKey.has(cacheKey)) {
      matchedKey = cacheKey;
    } else {
      const prefix = `${row.item.sessionName}\0`;
      for (const [liveKey, liveEntry] of mergedLiveByKey.entries()) {
        if (!liveKey.startsWith(prefix)) continue;
        if (matchesAskQuestionIdentity(row.item, liveEntry.item)) {
          matchedKey = liveKey;
          break;
        }
      }
    }
    if (matchedKey) {
      const liveEntry = mergedLiveByKey.get(matchedKey)!;
      const p = row.item;
      const l = liveEntry.item;
      const mergedDisposition: AskQuestionResolvedDisposition = p.disposition === 'answered' || l.disposition === 'answered'
        ? 'answered'
        : 'dismissed';
      const resolvedAt = p.disposition === 'answered' && l.disposition !== 'answered'
        ? p.resolvedAt
        : (l.disposition === 'answered' && p.disposition !== 'answered'
            ? l.resolvedAt
            : (p.disposition === 'answered' && l.disposition === 'answered'
                ? Math.min(p.resolvedAt, l.resolvedAt)
                : Math.max(p.resolvedAt, l.resolvedAt)));
      const toolUseId = l.toolUseId ?? p.toolUseId;
      const eventId = l.eventId ?? p.eventId;
      const questionEventIdHash = l.questionEventIdHash ?? p.questionEventIdHash;
      const answer = (typeof l.answer === 'string' && l.answer.trim().length > 0) ? l.answer : p.answer;
      mergedLiveByKey.set(matchedKey, {
        incognito: row.incognito || liveEntry.incognito,
        item: {
          sessionName: l.sessionName,
          ...(toolUseId ? { toolUseId } : {}),
          ...(eventId ? { eventId } : {}),
          ...(questionEventIdHash ? { questionEventIdHash } : {}),
          ...(answer !== undefined ? { answer } : {}),
          disposition: mergedDisposition,
          resolvedAt,
        },
      });
    } else {
      merged.delete(cacheKey);
      merged.set(cacheKey, { item: row.item, incognito: row.incognito });
    }
  }

  for (const [liveKey] of liveEntries) {
    const value = mergedLiveByKey.get(liveKey)!;
    merged.delete(liveKey);
    merged.set(liveKey, value);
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
