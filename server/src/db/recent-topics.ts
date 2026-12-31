import { randomUUID } from 'node:crypto';
import {
  RECENT_TOPIC_LIMITS,
  RECENT_TOPIC_SCOPES,
  RECENT_TOPIC_STATUSES,
  escapeRecentTopicLikePattern,
  type RecentTopicCounts,
  type RecentTopicListResponse,
  type RecentTopicRecord,
  type RecentTopicScope,
  type RecentTopicStatus,
  type RecordRecentTopicInput,
  type UpdateRecentTopicInput,
} from '../../../shared/recent-topics.js';
import { isSubSessionName } from '../../../shared/session-scope.js';
import { rawSubSessionIdFromDisplayName } from '../../../shared/tab-sharing.js';
import type { Database } from './client.js';

interface RecentTopicRow {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  project_name: string | null;
  project_dir: string | null;
  topic_key: string | null;
  title: string;
  summary: string;
  status: RecentTopicStatus;
  start_event_id: string | null;
  start_event_ts: number | string | null;
  end_event_id: string | null;
  end_event_ts: number | string | null;
  turn_count: number | string;
  pinned: boolean;
  archived: boolean;
  created_at: number | string;
  updated_at: number | string;
}

const RECENT_TOPIC_COLUMNS = `
  id, user_id, server_id, server_name, session_name, project_name, project_dir,
  topic_key, title, summary, status, start_event_id, start_event_ts,
  end_event_id, end_event_ts, turn_count, pinned, archived, created_at, updated_at
`;

const RETENTION_THROTTLE_MS = 60 * 60 * 1000;
const MAX_RETENTION_THROTTLE_ENTRIES = 2048;
const lastRetentionRunByUser = new Map<string, number>();

export function resetRecentTopicRetentionThrottleForTests(): void {
  lastRetentionRunByUser.clear();
}

async function acquireRecentTopicUserLock(tx: Database, userId: string): Promise<void> {
  await tx.queryOne(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [`recent_topics_user:${userId}`],
  );
}

export async function enforceRecentTopicRetention(
  tx: Database,
  params: { userId: string; now?: number },
): Promise<void> {
  await acquireRecentTopicUserLock(tx, params.userId);
  const now = params.now ?? Date.now();
  const cutoffTs = now - RECENT_TOPIC_LIMITS.AUTO_ARCHIVE_MAX_AGE_MS;
  await tx.execute(
    `UPDATE recent_topics
        SET archived = TRUE
      WHERE user_id = $1
        AND archived = FALSE
        AND pinned = FALSE
        AND updated_at < $2`,
    [params.userId, cutoffTs],
  );
  await tx.execute(
    `UPDATE recent_topics
        SET archived = TRUE
      WHERE user_id = $1
        AND archived = FALSE
        AND pinned = FALSE
        AND id IN (
          SELECT id
            FROM recent_topics
           WHERE user_id = $1
             AND archived = FALSE
             AND pinned = FALSE
           ORDER BY updated_at DESC, id DESC
           OFFSET $2
        )`,
    [params.userId, RECENT_TOPIC_LIMITS.MAX_UNPINNED_ACTIVE],
  );
}

export async function pruneExpiredRecentTopicsIfDue(
  db: Database,
  userId: string,
  now = Date.now(),
): Promise<void> {
  const prev = lastRetentionRunByUser.get(userId);
  if (prev !== undefined && now >= prev && now - prev < RETENTION_THROTTLE_MS) {
    return;
  }
  lastRetentionRunByUser.delete(userId);
  lastRetentionRunByUser.set(userId, now);
  while (lastRetentionRunByUser.size > MAX_RETENTION_THROTTLE_ENTRIES) {
    const oldestKey = lastRetentionRunByUser.keys().next().value;
    if (oldestKey === undefined) break;
    lastRetentionRunByUser.delete(oldestKey);
  }
  try {
    await withWriteTransaction(db, async (tx) => {
      await enforceRecentTopicRetention(tx, { userId, now });
    });
  } catch {
    if (lastRetentionRunByUser.get(userId) === now) {
      lastRetentionRunByUser.delete(userId);
    }
  }
}

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function toTopicRecord(row: RecentTopicRow): RecentTopicRecord {
  return {
    id: row.id,
    userId: row.user_id,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionName: row.session_name,
    subSessionLabel: null,
    mainSessionName: row.session_name,
    mainSessionLabel: null,
    projectName: row.project_name,
    projectDir: row.project_dir,
    topicKey: row.topic_key,
    title: row.title,
    summary: row.summary,
    status: row.status,
    startEventId: row.start_event_id,
    startEventTs: toNullableNumber(row.start_event_ts),
    endEventId: row.end_event_id,
    endEventTs: toNullableNumber(row.end_event_ts),
    turnCount: Math.max(1, Number(row.turn_count ?? 1)),
    pinned: Boolean(row.pinned),
    archived: Boolean(row.archived),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  return rec.code === '23505' || rec.cause?.code === '23505';
}

async function withReadSnapshot<T>(db: Database, fn: (snap: Database) => Promise<T>): Promise<T> {
  if (typeof db.withConnection !== 'function') {
    return fn(db);
  }
  return db.withConnection(async (conn) => {
    await conn.execute('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const result = await fn(conn);
      await conn.execute('COMMIT');
      return result;
    } catch (err) {
      try {
        await conn.execute('ROLLBACK');
      } catch {
        // preserve original error
      }
      throw err;
    }
  });
}

async function withWriteTransaction<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  if (typeof db.transaction === 'function') {
    return db.transaction(fn);
  }
  return fn(db);
}

export interface RecentTopicEffectiveOriginCheck {
  tx: Database;
  serverIds: string[];
  linkedOrigin: { serverId: string; sessionName: string } | null;
}

export type RecentTopicWriteResult =
  | { status: 'ok'; topic: RecentTopicRecord; created: boolean }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'invalid'; message: string };

function isWithinParticipantScope(
  row: Pick<RecentTopicRow, 'server_id' | 'session_name'>,
  restrictServerId?: string,
  restrictSessionName?: string,
): boolean {
  if (restrictServerId && row.server_id !== restrictServerId) return false;
  if (restrictSessionName && row.session_name !== restrictSessionName) return false;
  return true;
}

const BARE_SUB_SESSION_ID_RE = /^[a-z0-9]{8}$/i;

function extractSubSessionId(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  const fromPrefixed = rawSubSessionIdFromDisplayName(trimmed);
  if (fromPrefixed) return fromPrefixed;
  if (BARE_SUB_SESSION_ID_RE.test(trimmed)) return trimmed;
  return null;
}

async function enrichRecentTopicsMetadata(
  db: Database,
  items: RecentTopicRecord[],
): Promise<RecentTopicRecord[]> {
  if (items.length === 0) return items;
  const serverIds = Array.from(new Set(items.map((it) => it.serverId).filter((s): s is string => Boolean(s))));
  if (serverIds.length === 0) return items;

  const serverNameById = new Map<string, string>();
  try {
    const serverRows = await db.query<{ id: string; name: string | null }>(
      'SELECT id, name FROM servers WHERE id = ANY($1::text[])',
      [serverIds],
    );
    for (const row of serverRows) {
      if (row.name?.trim()) serverNameById.set(row.id, row.name.trim());
    }
  } catch {
    // keep stored server_name fallback if servers lookup is unavailable in minimal mocks
  }

  const subIds = Array.from(new Set(
    items
      .map((it) => (it.sessionName ? extractSubSessionId(it.sessionName) : null))
      .filter((s): s is string => Boolean(s)),
  ));
  const parentBySubKey = new Map<string, string>();
  const subLabelByKey = new Map<string, string>();
  if (subIds.length > 0) {
    try {
      const subRows = await db.query<{ id: string; server_id: string; parent_session: string | null; label?: string | null }>(
        'SELECT id, server_id, parent_session, label FROM sub_sessions WHERE server_id = ANY($1::text[]) AND id = ANY($2::text[])',
        [serverIds, subIds],
      );
      for (const row of subRows) {
        if (row.parent_session?.trim()) {
          parentBySubKey.set(`${row.server_id}\u0000${row.id}`, row.parent_session.trim());
        }
        if (row.label?.trim()) {
          subLabelByKey.set(`${row.server_id}\u0000${row.id}`, row.label.trim());
        }
      }
    } catch {
      // graceful fallback
    }
  }

  const mainSessionNames = Array.from(new Set(
    items.flatMap((it) => {
      const names: string[] = [];
      if (it.sessionName) {
        names.push(it.sessionName);
        if (it.serverId) {
          const subId = extractSubSessionId(it.sessionName);
          const parent = subId ? parentBySubKey.get(`${it.serverId}\u0000${subId}`) : undefined;
          if (parent) names.push(parent);
        }
      }
      return names;
    }),
  ));

  const sessionLabelByKey = new Map<string, string>();
  if (mainSessionNames.length > 0) {
    try {
      const sessionRows = await db.query<{ server_id: string; name: string; label: string | null; project_name: string | null }>(
        'SELECT server_id, name, label, project_name FROM sessions WHERE server_id = ANY($1::text[]) AND name = ANY($2::text[])',
        [serverIds, mainSessionNames],
      );
      for (const row of sessionRows) {
        const display = row.label?.trim() || row.project_name?.trim();
        if (display) sessionLabelByKey.set(`${row.server_id}\u0000${row.name}`, display);
      }
    } catch {
      // graceful fallback
    }
  }

  return items.map((it) => {
    const serverName = (it.serverId ? serverNameById.get(it.serverId) : undefined) ?? it.serverName;
    let mainSessionName = it.sessionName;
    let subSessionLabel: string | null = null;
    if (it.serverId && it.sessionName && (isSubSessionName(it.sessionName) || BARE_SUB_SESSION_ID_RE.test(it.sessionName))) {
      const subId = extractSubSessionId(it.sessionName);
      if (subId) {
        const key = `${it.serverId}\u0000${subId}`;
        const parent = parentBySubKey.get(key);
        if (parent) mainSessionName = parent;
        subSessionLabel = subLabelByKey.get(key) ?? null;
      }
    }
    const mainSessionLabel = (it.serverId && mainSessionName)
      ? (sessionLabelByKey.get(`${it.serverId}\u0000${mainSessionName}`) ?? null)
      : null;
    return {
      ...it,
      serverName: serverName ?? null,
      subSessionLabel,
      mainSessionName: mainSessionName ?? null,
      mainSessionLabel,
    };
  });
}

function buildUpdateAnchorFields(
  existing: RecentTopicRow,
  input: {
    startEventId?: string | null;
    startEventTs?: number | null;
    endEventId?: string | null;
    endEventTs?: number | null;
    defaultStartEventId?: string | null;
    defaultStartEventTs?: number | null;
    defaultEndEventId?: string | null;
    defaultEndEventTs?: number | null;
  },
  sameOrigin: boolean,
): {
  startEventId: string | null;
  startEventTs: number | null;
  endEventId: string | null;
  endEventTs: number | null;
} {
  // On incremental update, preserve original start anchor by default unless explicitly supplied
  // or currently missing (same-origin candidate only). Treat (eventId, eventTs) as an atomic
  // anchor pair: never pair a new/explicit eventId with an old event's timestamp, never pair an
  // explicit timestamp-only anchor with a stale unrelated eventId, and never replace an existing
  // eventId's timestamp with a bare defaultEndEventTs when no candidate eventId is available.
  let startEventId = existing.start_event_id;
  let startEventTs = toNullableNumber(existing.start_event_ts);
  if (input.startEventId !== undefined) {
    const nextStart = input.startEventId?.trim() || null;
    if (nextStart) {
      const idChanged = nextStart !== existing.start_event_id;
      startEventId = nextStart;
      if (input.startEventTs !== undefined) {
        startEventTs = input.startEventTs;
      } else if (idChanged) {
        startEventTs = null;
      }
    } else if (input.startEventTs !== undefined || input.startEventId === null) {
      startEventId = null;
      startEventTs = input.startEventTs ?? null;
    }
  } else if (input.startEventTs !== undefined) {
    startEventId = null;
    startEventTs = input.startEventTs;
  } else if (!startEventId && startEventTs === null && sameOrigin) {
    const candidateStart = input.defaultStartEventId?.trim() || null;
    if (candidateStart) {
      startEventId = candidateStart;
      startEventTs = input.defaultStartEventTs ?? null;
    } else if (input.defaultStartEventTs !== undefined) {
      startEventTs = input.defaultStartEventTs ?? null;
    }
  }

  let endEventId = existing.end_event_id;
  let endEventTs = toNullableNumber(existing.end_event_ts);
  if (input.endEventId !== undefined) {
    const nextEnd = input.endEventId?.trim() || null;
    const idChanged = nextEnd !== existing.end_event_id;
    endEventId = nextEnd;
    if (input.endEventTs !== undefined) {
      endEventTs = input.endEventTs;
    } else if (idChanged) {
      endEventTs = null;
    }
  } else if (input.endEventTs !== undefined) {
    endEventId = null;
    endEventTs = input.endEventTs;
  } else if (sameOrigin) {
    const candidateEnd = input.defaultEndEventId?.trim() || null;
    if (candidateEnd) {
      const idChanged = candidateEnd !== existing.end_event_id;
      endEventId = candidateEnd;
      if (input.defaultEndEventTs !== undefined) {
        endEventTs = input.defaultEndEventTs;
      } else if (idChanged) {
        endEventTs = null;
      }
    } else if (!endEventId && endEventTs === null && input.defaultEndEventTs !== undefined) {
      endEventTs = input.defaultEndEventTs ?? null;
    }
  }

  return { startEventId, startEventTs, endEventId, endEventTs };
}

function normalizeMergeTopicIds(raw: readonly string[] | undefined):
  | { ok: true; ids: string[] }
  | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, ids: [] };
  if (!Array.isArray(raw)) return { ok: false, message: 'mergeTopicIds must be an array' };
  if (raw.length > RECENT_TOPIC_LIMITS.MAX_MERGE_IDS) {
    return { ok: false, message: `mergeTopicIds cannot exceed ${RECENT_TOPIC_LIMITS.MAX_MERGE_IDS} entries` };
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') return { ok: false, message: 'mergeTopicIds entries must be strings' };
    const trimmed = item.trim();
    if (!trimmed || trimmed.length > RECENT_TOPIC_LIMITS.MAX_ID_CHARS) {
      return { ok: false, message: 'invalid mergeTopicIds entry' };
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return { ok: true, ids };
}

async function lockAndValidateMergeRows(
  tx: Database,
  params: {
    candidateIds: readonly string[];
    excludeId?: string;
    userId: string;
    targetServerId: string | null;
    targetSessionName: string | null;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<{ ok: true; rows: RecentTopicRow[] } | { ok: false; status: 'forbidden' }> {
  const filtered = params.candidateIds
    .filter((id) => id !== params.excludeId)
    .sort();
  if (filtered.length === 0) return { ok: true, rows: [] };
  const rows = await tx.query<RecentTopicRow>(
    `SELECT ${RECENT_TOPIC_COLUMNS}
       FROM recent_topics
      WHERE id = ANY($1::text[])
      ORDER BY id ASC
      FOR UPDATE`,
    [filtered],
  );
  for (const row of rows) {
    if (row.user_id !== params.userId) return { ok: false, status: 'forbidden' };
    if (!isWithinParticipantScope(row, params.restrictServerId, params.restrictSessionName)) {
      return { ok: false, status: 'forbidden' };
    }
    if (
      (row.server_id ?? null) !== (params.targetServerId ?? null)
      || (row.session_name ?? null) !== (params.targetSessionName ?? null)
    ) {
      return { ok: false, status: 'forbidden' };
    }
  }
  return { ok: true, rows };
}

function pickEarliestStartAnchor(
  base: { startEventId: string | null; startEventTs: number | null },
  mergedRows: readonly RecentTopicRow[],
): { startEventId: string | null; startEventTs: number | null } {
  let bestId = base.startEventId;
  let bestTs = base.startEventTs;
  for (const row of mergedRows) {
    const candId = row.start_event_id;
    const candTs = toNullableNumber(row.start_event_ts);
    if (candTs !== null && (bestTs === null || candTs < bestTs)) {
      bestTs = candTs;
      bestId = candId;
    } else if (bestTs === null && !bestId && candId) {
      bestId = candId;
    }
  }
  return { startEventId: bestId, startEventTs: bestTs };
}

async function closePriorActiveTopicsInSession(
  tx: Database,
  params: {
    userId: string;
    serverId: string | null;
    sessionName: string | null;
    excludeId: string;
  },
): Promise<void> {
  if (!params.serverId || !params.sessionName) return;
  await tx.execute(
    `UPDATE recent_topics
        SET status = $5
      WHERE user_id = $1
        AND server_id = $2
        AND session_name = $3
        AND status = $6
        AND archived = FALSE
        AND id <> $4`,
    [
      params.userId,
      params.serverId,
      params.sessionName,
      params.excludeId,
      RECENT_TOPIC_STATUSES.DONE,
      RECENT_TOPIC_STATUSES.ACTIVE,
    ],
  );
}

export async function recordRecentTopic(
  db: Database,
  params: {
    userId: string;
    input: RecordRecentTopicInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    now?: number;
    authorizeEffectiveOrigin?: (ctx: RecentTopicEffectiveOriginCheck) => Promise<boolean>;
  },
): Promise<RecentTopicWriteResult> {
  const { userId, input, restrictServerId, restrictSessionName, authorizeEffectiveOrigin } = params;
  const now = params.now ?? Date.now();
  const topicId = input.topicId?.trim() || undefined;
  const topicKey = input.topicKey?.trim() || undefined;
  const mergeValidation = normalizeMergeTopicIds(input.mergeTopicIds);
  if (!mergeValidation.ok) {
    return { status: 'invalid', message: mergeValidation.message };
  }
  const mergeCandidateIds = mergeValidation.ids;
  const closePreviousActive = input.closePreviousActive === true;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await withWriteTransaction(db, async (tx) => {
        await acquireRecentTopicUserLock(tx, userId);
        let existing: RecentTopicRow | null = null;
        if (topicId) {
          existing = await tx.queryOne<RecentTopicRow>(
            `SELECT ${RECENT_TOPIC_COLUMNS} FROM recent_topics WHERE id = $1 AND user_id = $2 FOR UPDATE`,
            [topicId, userId],
          );
          if (!existing) return { status: 'not_found' };
        } else if (topicKey) {
          const scopeServerId = input.serverId ?? null;
          const scopeSessionName = input.sessionName ?? null;
          existing = await tx.queryOne<RecentTopicRow>(
            `SELECT ${RECENT_TOPIC_COLUMNS}
               FROM recent_topics
              WHERE user_id = $1
                AND server_id IS NOT DISTINCT FROM $2
                AND session_name IS NOT DISTINCT FROM $3
                AND topic_key = $4
              FOR UPDATE`,
            [userId, scopeServerId, scopeSessionName, topicKey],
          );
        }

        if (existing) {
          if (!isWithinParticipantScope(existing, restrictServerId, restrictSessionName)) {
            return { status: 'forbidden' };
          }
          const serverIds = Array.from(new Set(
            [existing.server_id, input.serverId].filter((s): s is string => typeof s === 'string' && s.trim().length > 0),
          ));
          const linkedServerId = existing.server_id ?? input.serverId ?? null;
          const linkedSessionName = existing.session_name ?? input.sessionName ?? null;
          if (authorizeEffectiveOrigin) {
            const ok = await authorizeEffectiveOrigin({
              tx,
              serverIds,
              linkedOrigin: linkedServerId && linkedSessionName
                ? { serverId: linkedServerId, sessionName: linkedSessionName }
                : null,
            });
            if (!ok) return { status: 'forbidden' };
          }

          const sameOrigin = (
            (input.serverId === undefined || (input.serverId ?? null) === existing.server_id)
            && (input.sessionName === undefined || (input.sessionName ?? null) === existing.session_name)
          );
          const hasExplicitAnchorMutation = (
            input.startEventId !== undefined
            || input.startEventTs !== undefined
            || input.endEventId !== undefined
            || input.endEventTs !== undefined
          );
          if (!sameOrigin && hasExplicitAnchorMutation) {
            return { status: 'invalid', message: 'cannot attach anchors from a different origin session' };
          }

          const mergeCheck = await lockAndValidateMergeRows(tx, {
            candidateIds: mergeCandidateIds,
            excludeId: existing.id,
            userId,
            targetServerId: existing.server_id,
            targetSessionName: existing.session_name,
            restrictServerId,
            restrictSessionName,
          });
          if (!mergeCheck.ok) return { status: mergeCheck.status };
          const mergedRows = mergeCheck.rows;

          const anchors = buildUpdateAnchorFields(existing, input, sameOrigin);
          const mergedStart = mergedRows.length > 0
            ? pickEarliestStartAnchor(anchors, [existing, ...mergedRows])
            : anchors;
          const mergedTurnSum = mergedRows.reduce((sum, r) => sum + Math.max(1, Number(r.turn_count ?? 1)), 0);
          const nextTitle = input.title?.trim() || existing.title;
          const nextSummary = input.summary !== undefined ? input.summary.trim() : existing.summary;
          const nextStatus = input.status ?? existing.status;
          const nextPinned = mergedRows.length > 0
            ? (Boolean(existing.pinned) || Boolean(input.pinned) || mergedRows.some((r) => Boolean(r.pinned)))
            : (input.pinned !== undefined ? input.pinned : Boolean(existing.pinned));
          const nextArchived = input.archived !== undefined ? input.archived : Boolean(existing.archived);
          const nextServerName = input.serverName !== undefined ? (input.serverName ?? null) : existing.server_name;
          const nextProjectName = input.projectName !== undefined ? (input.projectName ?? null) : existing.project_name;
          const nextProjectDir = input.projectDir !== undefined ? (input.projectDir ?? null) : existing.project_dir;

          const updated = await tx.queryOne<RecentTopicRow>(
            `UPDATE recent_topics
                SET title = $3,
                    summary = $4,
                    status = $5,
                    start_event_id = $6,
                    start_event_ts = $7,
                    end_event_id = $8,
                    end_event_ts = $9,
                    turn_count = turn_count + 1 + $16,
                    pinned = $10,
                    archived = $11,
                    server_name = $12,
                    project_name = $13,
                    project_dir = $14,
                    updated_at = $15
              WHERE id = $1 AND user_id = $2
              RETURNING ${RECENT_TOPIC_COLUMNS}`,
            [
              existing.id,
              userId,
              nextTitle,
              nextSummary,
              nextStatus,
              mergedStart.startEventId,
              mergedStart.startEventTs,
              anchors.endEventId,
              anchors.endEventTs,
              nextPinned,
              nextArchived,
              nextServerName,
              nextProjectName,
              nextProjectDir,
              now,
              mergedTurnSum,
            ],
          );
          if (!updated) return { status: 'not_found' };
          if (mergedRows.length > 0) {
            await tx.execute(
              'DELETE FROM recent_topics WHERE id = ANY($1::text[]) AND user_id = $2',
              [mergedRows.map((r) => r.id), userId],
            );
          }
          if (closePreviousActive) {
            await closePriorActiveTopicsInSession(tx, {
              userId,
              serverId: updated.server_id,
              sessionName: updated.session_name,
              excludeId: updated.id,
            });
          }
          if ((Boolean(existing.pinned) && !nextPinned) || (Boolean(existing.archived) && !nextArchived)) {
            await enforceRecentTopicRetention(tx, { userId, now });
          }
          const [enriched] = await enrichRecentTopicsMetadata(tx, [toTopicRecord(updated)]);
          return { status: 'ok', topic: enriched!, created: false };
        }

        const title = input.title?.trim() ?? '';
        if (!title) return { status: 'invalid', message: 'title is required when creating a topic' };

        const createServerId = input.serverId ?? null;
        const createSessionName = input.sessionName ?? null;
        if (restrictServerId && createServerId !== restrictServerId) {
          return { status: 'forbidden' };
        }
        if (restrictSessionName && createSessionName !== restrictSessionName) {
          return { status: 'forbidden' };
        }
        if (authorizeEffectiveOrigin) {
          const ok = await authorizeEffectiveOrigin({
            tx,
            serverIds: createServerId ? [createServerId] : [],
            linkedOrigin: createServerId && createSessionName
              ? { serverId: createServerId, sessionName: createSessionName }
              : null,
          });
          if (!ok) return { status: 'forbidden' };
        }

        const explicitStartId = input.startEventId?.trim() || null;
        const explicitEndId = input.endEventId?.trim() || null;
        const startEventId = explicitStartId
          ? explicitStartId
          : (input.startEventTs !== undefined ? null : (input.defaultStartEventId?.trim() || null));
        const startEventTs = explicitStartId
          ? (input.startEventTs ?? null)
          : (input.startEventTs !== undefined
            ? input.startEventTs
            : (input.defaultStartEventId?.trim() ? (input.defaultStartEventTs ?? null) : null));
        const endEventId = explicitEndId
          ? explicitEndId
          : (input.endEventTs !== undefined
            ? null
            : (input.defaultEndEventId?.trim() || (input.defaultEndEventTs !== undefined ? null : startEventId)));
        const endEventTs = explicitEndId
          ? (input.endEventTs ?? null)
          : (input.endEventTs !== undefined
            ? input.endEventTs
            : (input.defaultEndEventId?.trim()
              ? (input.defaultEndEventTs ?? null)
              : (input.defaultEndEventTs ?? startEventTs ?? now)));

        const id = `rtop_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const mergeCheck = await lockAndValidateMergeRows(tx, {
          candidateIds: mergeCandidateIds,
          excludeId: id,
          userId,
          targetServerId: createServerId,
          targetSessionName: createSessionName,
          restrictServerId,
          restrictSessionName,
        });
        if (!mergeCheck.ok) return { status: mergeCheck.status };
        const mergedRows = mergeCheck.rows;
        const mergedStart = pickEarliestStartAnchor({ startEventId, startEventTs }, mergedRows);
        const mergedTurnCount = 1 + mergedRows.reduce((sum, r) => sum + Math.max(1, Number(r.turn_count ?? 1)), 0);
        const mergedPinned = Boolean(input.pinned) || mergedRows.some((r) => Boolean(r.pinned));

        const inserted = await tx.queryOne<RecentTopicRow>(
          `INSERT INTO recent_topics (
             id, user_id, server_id, server_name, session_name, project_name, project_dir,
             topic_key, title, summary, status, start_event_id, start_event_ts,
             end_event_id, end_event_ts, turn_count, pinned, archived, created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, $12, $13,
             $14, $15, $19, $16, $17, $18, $18
           )
           RETURNING ${RECENT_TOPIC_COLUMNS}`,
          [
            id,
            userId,
            createServerId,
            input.serverName ?? null,
            createSessionName,
            input.projectName ?? null,
            input.projectDir ?? null,
            topicKey ?? null,
            title,
            input.summary?.trim() ?? '',
            input.status ?? RECENT_TOPIC_STATUSES.ACTIVE,
            mergedStart.startEventId,
            mergedStart.startEventTs,
            endEventId,
            endEventTs,
            mergedPinned,
            Boolean(input.archived),
            now,
            mergedTurnCount,
          ],
        );
        if (!inserted) return { status: 'invalid', message: 'failed to create topic' };
        if (mergedRows.length > 0) {
          await tx.execute(
            'DELETE FROM recent_topics WHERE id = ANY($1::text[]) AND user_id = $2',
            [mergedRows.map((r) => r.id), userId],
          );
        }
        if (closePreviousActive) {
          await closePriorActiveTopicsInSession(tx, {
            userId,
            serverId: inserted.server_id,
            sessionName: inserted.session_name,
            excludeId: inserted.id,
          });
        }
        await enforceRecentTopicRetention(tx, { userId, now });
        const [enriched] = await enrichRecentTopicsMetadata(tx, [toTopicRecord(inserted)]);
        return { status: 'ok', topic: enriched!, created: true };
      });
    } catch (err) {
      if (attempt === 0 && topicKey && isPgUniqueViolation(err)) {
        continue;
      }
      throw err;
    }
  }
  return { status: 'invalid', message: 'concurrent topic key conflict' };
}

export async function getRecentTopic(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<RecentTopicRecord | null> {
  const row = await db.queryOne<RecentTopicRow>(
    `SELECT ${RECENT_TOPIC_COLUMNS} FROM recent_topics WHERE id = $1 AND user_id = $2`,
    [params.id, params.userId],
  );
  if (!row) return null;
  if (!isWithinParticipantScope(row, params.restrictServerId, params.restrictSessionName)) {
    return null;
  }
  const [enriched] = await enrichRecentTopicsMetadata(db, [toTopicRecord(row)]);
  return enriched ?? null;
}

export async function listRecentTopicOriginSessions(
  db: Database,
  params: {
    userId: string;
    serverId: string;
    includeArchived?: boolean;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<string[]> {
  const clauses: string[] = ['user_id = $1', 'server_id = $2', 'session_name IS NOT NULL'];
  const values: unknown[] = [params.userId, params.serverId];
  if (params.restrictServerId && params.restrictServerId !== params.serverId) {
    return [];
  }
  if (!params.includeArchived) {
    clauses.push('archived = FALSE');
  }
  if (params.restrictSessionName) {
    values.push(params.restrictSessionName);
    clauses.push(`session_name = $${values.length}`);
  }
  const rows = await db.query<{ session_name: string }>(
    `SELECT DISTINCT session_name FROM recent_topics WHERE ${clauses.join(' AND ')}`,
    values,
  );
  return rows.map((r) => r.session_name).filter((s): s is string => typeof s === 'string' && s.length > 0);
}

export async function listRecentTopics(
  db: Database,
  params: {
    userId: string;
    scope: RecentTopicScope;
    serverId?: string;
    sessionName?: string;
    query?: string;
    includeArchived?: boolean;
    page?: number;
    pageSize?: number;
    restrictServerId?: string;
    restrictSessionName?: string;
    allowedSessionNames?: readonly string[];
  },
): Promise<RecentTopicListResponse> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(RECENT_TOPIC_LIMITS.MAX_PAGE_SIZE, Math.max(1, params.pageSize ?? RECENT_TOPIC_LIMITS.DEFAULT_PAGE_SIZE));
  const offset = (page - 1) * pageSize;

  if (params.allowedSessionNames !== undefined && params.allowedSessionNames.length === 0) {
    return {
      items: [],
      total: 0,
      page,
      pageSize,
      totalPages: 0,
      counts: { total: 0, pinned: 0, active: 0 },
    };
  }

  const baseClauses: string[] = ['user_id = $1'];
  const baseValues: unknown[] = [params.userId];
  const pushParam = (v: unknown): string => {
    baseValues.push(v);
    return `$${baseValues.length}`;
  };

  if (!params.includeArchived) {
    baseClauses.push('archived = FALSE');
  }
  if (params.restrictServerId) {
    baseClauses.push(`server_id = ${pushParam(params.restrictServerId)}`);
  }
  if (params.restrictSessionName) {
    baseClauses.push(`session_name = ${pushParam(params.restrictSessionName)}`);
  }
  if (params.allowedSessionNames !== undefined) {
    if (params.serverId && !params.restrictServerId) {
      baseClauses.push(`server_id = ${pushParam(params.serverId)}`);
    }
    baseClauses.push(`session_name = ANY(${pushParam(Array.from(new Set(params.allowedSessionNames)))}::text[])`);
  }
  if (params.scope === RECENT_TOPIC_SCOPES.SERVER && params.serverId) {
    baseClauses.push(`server_id = ${pushParam(params.serverId)}`);
  } else if (params.scope === RECENT_TOPIC_SCOPES.SESSION) {
    if (params.serverId) baseClauses.push(`server_id = ${pushParam(params.serverId)}`);
    if (params.sessionName) baseClauses.push(`session_name = ${pushParam(params.sessionName)}`);
  }

  const listClauses = [...baseClauses];
  const listValues = [...baseValues];
  const q = params.query?.trim() ?? '';
  if (q) {
    listValues.push(`%${escapeRecentTopicLikePattern(q)}%`);
    const ph = `$${listValues.length}`;
    listClauses.push(`(title ILIKE ${ph} ESCAPE '\\' OR summary ILIKE ${ph} ESCAPE '\\' OR COALESCE(topic_key, '') ILIKE ${ph} ESCAPE '\\')`);
  }

  const baseWhere = baseClauses.join(' AND ');
  const listWhere = listClauses.join(' AND ');

  return withReadSnapshot(db, async (snap) => {
    const countRow = await snap.queryOne<{ total: number | string; pinned: number | string; active: number | string }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE pinned)::int AS pinned,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active
         FROM recent_topics
        WHERE ${baseWhere}`,
      baseValues,
    );
    const filteredTotalRow = q
      ? await snap.queryOne<{ total: number | string }>(
          `SELECT COUNT(*)::int AS total FROM recent_topics WHERE ${listWhere}`,
          listValues,
        )
      : countRow;

    const counts: RecentTopicCounts = {
      total: Number(countRow?.total ?? 0),
      pinned: Number(countRow?.pinned ?? 0),
      active: Number(countRow?.active ?? 0),
    };
    const total = Number(filteredTotalRow?.total ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

    const limitPh = `$${listValues.length + 1}`;
    const offsetPh = `$${listValues.length + 2}`;
    const rows = await snap.query<RecentTopicRow>(
      `SELECT ${RECENT_TOPIC_COLUMNS}
         FROM recent_topics
        WHERE ${listWhere}
        ORDER BY pinned DESC, updated_at DESC, id DESC
        LIMIT ${limitPh} OFFSET ${offsetPh}`,
      [...listValues, pageSize, offset],
    );

    const items = await enrichRecentTopicsMetadata(snap, rows.map(toTopicRecord));
    return {
      items,
      total,
      page,
      pageSize,
      totalPages,
      counts,
    };
  });
}

export async function updateRecentTopic(
  db: Database,
  params: {
    id: string;
    userId: string;
    patch: UpdateRecentTopicInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    now?: number;
    authorizeEffectiveOrigin?: (ctx: RecentTopicEffectiveOriginCheck) => Promise<boolean>;
  },
): Promise<RecentTopicWriteResult> {
  const { id, userId, patch, restrictServerId, restrictSessionName, authorizeEffectiveOrigin } = params;
  const now = params.now ?? Date.now();
  return withWriteTransaction(db, async (tx) => {
    await acquireRecentTopicUserLock(tx, userId);
    const existing = await tx.queryOne<RecentTopicRow>(
      `SELECT ${RECENT_TOPIC_COLUMNS} FROM recent_topics WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [id, userId],
    );
    if (!existing) return { status: 'not_found' };
    if (!isWithinParticipantScope(existing, restrictServerId, restrictSessionName)) {
      return { status: 'forbidden' };
    }
    if (authorizeEffectiveOrigin) {
      const ok = await authorizeEffectiveOrigin({
        tx,
        serverIds: existing.server_id ? [existing.server_id] : [],
        linkedOrigin: existing.server_id && existing.session_name
          ? { serverId: existing.server_id, sessionName: existing.session_name }
          : null,
      });
      if (!ok) return { status: 'forbidden' };
    }

    const nextPinned = patch.pinned !== undefined ? patch.pinned : Boolean(existing.pinned);
    const nextArchived = patch.archived !== undefined ? patch.archived : Boolean(existing.archived);
    const anchors = buildUpdateAnchorFields(existing, patch, true);
    const updated = await tx.queryOne<RecentTopicRow>(
      `UPDATE recent_topics
          SET title = $3,
              summary = $4,
              status = $5,
              pinned = $6,
              archived = $7,
              start_event_id = $8,
              start_event_ts = $9,
              end_event_id = $10,
              end_event_ts = $11,
              updated_at = $12
        WHERE id = $1 AND user_id = $2
        RETURNING ${RECENT_TOPIC_COLUMNS}`,
      [
        id,
        userId,
        patch.title !== undefined ? patch.title.trim() : existing.title,
        patch.summary !== undefined ? patch.summary.trim() : existing.summary,
        patch.status ?? existing.status,
        nextPinned,
        nextArchived,
        anchors.startEventId,
        anchors.startEventTs,
        anchors.endEventId,
        anchors.endEventTs,
        now,
      ],
    );
    if (!updated) return { status: 'not_found' };
    if ((Boolean(existing.pinned) && !nextPinned) || (Boolean(existing.archived) && !nextArchived)) {
      await enforceRecentTopicRetention(tx, { userId, now });
    }
    const [enriched] = await enrichRecentTopicsMetadata(tx, [toTopicRecord(updated)]);
    return { status: 'ok', topic: enriched!, created: false };
  });
}

export async function deleteRecentTopic(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<{ status: 'ok'; deleted: boolean } | { status: 'forbidden' }> {
  return withWriteTransaction(db, async (tx) => {
    await acquireRecentTopicUserLock(tx, params.userId);
    const existing = await tx.queryOne<Pick<RecentTopicRow, 'id' | 'server_id' | 'session_name'>>(
      'SELECT id, server_id, session_name FROM recent_topics WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [params.id, params.userId],
    );
    if (!existing) return { status: 'ok', deleted: false };
    if (!isWithinParticipantScope(existing, params.restrictServerId, params.restrictSessionName)) {
      return { status: 'forbidden' };
    }
    const res = await tx.execute(
      'DELETE FROM recent_topics WHERE id = $1 AND user_id = $2',
      [params.id, params.userId],
    );
    return { status: 'ok', deleted: (res.changes ?? 0) > 0 };
  });
}
