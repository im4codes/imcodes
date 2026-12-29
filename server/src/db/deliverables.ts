import { randomUUID } from 'node:crypto';
import {
  DELIVERABLE_ERRORS,
  DELIVERABLE_FILTER_CATEGORIES,
  DELIVERABLE_FILTER_CATEGORY_LIST,
  DELIVERABLE_LIMITS,
  DELIVERABLE_SCOPES,
  DELIVERABLE_SOURCES,
  classifyDeliverableMediaCategory,
  computeDeliverableSingleDedupKey,
  deliverableItemIdentityKey,
  escapeLikePattern,
  isDeliverableMediaCategory,
  type DeliverableCategoryCounts,
  type DeliverableCounts,
  type DeliverableFilterCategory,
  type DeliverableItem,
  type DeliverableItemInput,
  type DeliverableItemKind,
  type DeliverableListResponse,
  type DeliverableMediaCategory,
  type DeliverableRecord,
  type DeliverableScope,
  type DeliverableSource,
  type RecordDeliverableInput,
  type UpdateDeliverableInput,
} from '../../../shared/deliverables.js';
import type { Database } from './client.js';
import { enrichDeliverablesMainSession } from './deliverable-main-session.js';

interface DeliverableRow {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  project_name: string | null;
  project_dir: string | null;
  source_event_id: string | null;
  source_event_ts: number | string | null;
  title: string;
  summary: string;
  tags_json: string;
  dedup_key: string | null;
  source: DeliverableSource;
  pinned: boolean;
  pinned_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface DeliverableItemRow {
  id: string;
  deliverable_id: string;
  sort_order: number | string;
  kind: DeliverableItemKind;
  name: string;
  note: string;
  server_id: string | null;
  server_name: string | null;
  target_path: string | null;
  cloud_doc_id: string | null;
  target_url: string | null;
  media_category: DeliverableMediaCategory;
  mime_type: string | null;
  size_bytes: number | string | null;
  created_at: number | string;
}

const DELIVERABLE_COLUMNS = `
  id, user_id, server_id, server_name, session_name, project_name, project_dir,
  source_event_id, source_event_ts, title, summary, tags_json, dedup_key,
  source, pinned, pinned_at, created_at, updated_at
`;

const DELIVERABLE_ITEM_COLUMNS = `
  id, deliverable_id, sort_order, kind, name, note, server_id, server_name,
  target_path, cloud_doc_id, target_url, media_category, mime_type, size_bytes, created_at
`;

function toNullableNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseTagsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

function toDeliverableItem(row: DeliverableItemRow): DeliverableItem {
  return {
    id: row.id,
    deliverableId: row.deliverable_id,
    sortOrder: Number(row.sort_order),
    kind: row.kind,
    name: row.name,
    note: row.note,
    serverId: row.server_id,
    serverName: row.server_name,
    targetPath: row.target_path,
    cloudDocId: row.cloud_doc_id,
    targetUrl: row.target_url,
    mediaCategory: row.media_category,
    mimeType: row.mime_type,
    sizeBytes: toNullableNumber(row.size_bytes),
    createdAt: Number(row.created_at),
  };
}

function toDeliverableRecord(row: DeliverableRow, items: DeliverableItem[]): DeliverableRecord {
  return {
    id: row.id,
    serverId: row.server_id,
    serverName: row.server_name,
    sessionName: row.session_name,
    projectName: row.project_name,
    projectDir: row.project_dir,
    sourceEventId: row.source_event_id,
    sourceEventTs: toNullableNumber(row.source_event_ts),
    title: row.title,
    summary: row.summary,
    tags: parseTagsJson(row.tags_json),
    dedupKey: row.dedup_key,
    source: row.source,
    pinned: Boolean(row.pinned),
    pinnedAt: toNullableNumber(row.pinned_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    items,
  };
}

/**
 * Execute multi-query reads under a single REPEATABLE READ READ ONLY MVCC
 * snapshot so parent rows, child items, total count, and badge counts are
 * always mutually consistent even under concurrent deletes or replacements.
 */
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

function resolveCohesiveEventCoordinates(
  existing: DeliverableRow,
  patch: {
    serverId?: string | null;
    sessionName?: string | null;
    sourceEventId?: string | null;
    sourceEventTs?: number | null;
  },
): {
  sourceEventId: string | null;
  sourceEventTs: number | null;
} {
  const originChanged = (
    (patch.serverId !== undefined && (patch.serverId ?? null) !== existing.server_id)
    || (patch.sessionName !== undefined && (patch.sessionName ?? null) !== existing.session_name)
  );
  if (patch.sourceEventId !== undefined) {
    const nextEventId = patch.sourceEventId ?? null;
    const sameEvent = nextEventId === existing.source_event_id;
    const nextEventTs = patch.sourceEventTs !== undefined
      ? (patch.sourceEventTs ?? null)
      : (nextEventId && sameEvent ? toNullableNumber(existing.source_event_ts) : null);
    return { sourceEventId: nextEventId, sourceEventTs: nextEventTs };
  }
  if (originChanged) {
    // Switching to another server/session without supplying a matching event clears stale link,
    // while preserving any independent timestamp explicitly supplied for the new origin.
    return {
      sourceEventId: null,
      sourceEventTs: patch.sourceEventTs !== undefined ? (patch.sourceEventTs ?? null) : null,
    };
  }
  if (patch.sourceEventTs !== undefined) {
    return {
      sourceEventId: existing.source_event_id,
      sourceEventTs: patch.sourceEventTs ?? null,
    };
  }
  return {
    sourceEventId: existing.source_event_id,
    sourceEventTs: toNullableNumber(existing.source_event_ts),
  };
}

export interface ListDeliverablesParams {
  userId: string;
  scope?: DeliverableScope;
  serverId?: string;
  projectDir?: string;
  sessionName?: string;
  category?: DeliverableFilterCategory;
  pinnedOnly?: boolean;
  query?: string;
  page?: number;
  pageSize?: number;
  /** Enforced server-side for participant_daemon tokens. */
  restrictServerId?: string;
  restrictSessionName?: string;
}

export type RecordDeliverableDbResult =
  | { status: 'ok'; deliverable: DeliverableRecord; created: boolean }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'invalid'; message: string };

export type UpdateDeliverableDbResult =
  | { status: 'ok'; deliverable: DeliverableRecord }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'invalid'; message: string };

export type DeleteDeliverableDbResult =
  | { status: 'ok'; deleted: boolean }
  | { status: 'forbidden' };

async function lookupServerName(
  tx: Database,
  serverId: string | null | undefined,
  cache: Map<string, string | null>,
): Promise<string | null> {
  if (!serverId) return null;
  if (cache.has(serverId)) return cache.get(serverId) ?? null;
  const row = await tx.queryOne<{ name: string | null }>(
    'SELECT name FROM servers WHERE id = $1',
    [serverId],
  );
  const name = row?.name?.trim() || null;
  cache.set(serverId, name);
  return name;
}

async function fetchItemsForDeliverables(
  db: Database,
  deliverableIds: string[],
): Promise<Map<string, DeliverableItem[]>> {
  const byId = new Map<string, DeliverableItem[]>();
  if (deliverableIds.length === 0) return byId;
  const rows = await db.query<DeliverableItemRow>(`
    SELECT ${DELIVERABLE_ITEM_COLUMNS}
    FROM deliverable_items
    WHERE deliverable_id = ANY($1::text[])
    ORDER BY sort_order ASC, id ASC
  `, [deliverableIds]);
  for (const row of rows) {
    const item = toDeliverableItem(row);
    const list = byId.get(item.deliverableId);
    if (list) list.push(item);
    else byId.set(item.deliverableId, [item]);
  }
  return byId;
}

async function insertDeliverableItems(
  tx: Database,
  deliverableId: string,
  items: DeliverableItemInput[],
  defaultServerId: string | null,
  startOrder: number,
  now: number,
  serverNameCache: Map<string, string | null>,
): Promise<DeliverableItem[]> {
  const inserted: DeliverableItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i]!;
    const itemServerId = raw.serverId !== undefined ? (raw.serverId ?? null) : defaultServerId;
    const itemServerName = raw.serverName !== undefined
      ? (raw.serverName ?? null)
      : await lookupServerName(tx, itemServerId, serverNameCache);
    const targetPath = raw.targetPath?.trim() || null;
    const cloudDocId = raw.cloudDocId?.trim() || null;
    const targetUrl = raw.targetUrl?.trim() || null;
    const mediaCategory = raw.mediaCategory ?? classifyDeliverableMediaCategory(
      raw.kind,
      targetPath ?? raw.name,
    );
    const id = randomUUID();
    const sortOrder = startOrder + i;
    const row = await tx.queryOne<DeliverableItemRow>(`
      INSERT INTO deliverable_items (
        id, deliverable_id, sort_order, kind, name, note, server_id, server_name,
        target_path, cloud_doc_id, target_url, media_category, mime_type, size_bytes, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING ${DELIVERABLE_ITEM_COLUMNS}
    `, [
      id,
      deliverableId,
      sortOrder,
      raw.kind,
      raw.name,
      raw.note ?? '',
      itemServerId,
      itemServerName,
      targetPath,
      cloudDocId,
      targetUrl,
      mediaCategory,
      raw.mimeType ?? null,
      raw.sizeBytes ?? null,
      now,
    ]);
    if (!row) throw new Error('deliverable_item_insert_returned_no_row');
    inserted.push(toDeliverableItem(row));
  }
  return inserted;
}

export async function listDeliverables(
  db: Database,
  params: ListDeliverablesParams,
): Promise<DeliverableListResponse> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(
    DELIVERABLE_LIMITS.MAX_PAGE_SIZE,
    Math.max(1, params.pageSize ?? DELIVERABLE_LIMITS.DEFAULT_PAGE_SIZE),
  );
  const offset = (page - 1) * pageSize;
  const scope = params.scope ?? DELIVERABLE_SCOPES.ALL;
  const effectiveServerId = params.restrictServerId ?? params.serverId;
  const effectiveSessionName = params.restrictSessionName ?? params.sessionName;

  // Fail closed: scoped queries must never silently widen to all deliverables.
  if (scope === DELIVERABLE_SCOPES.SERVER && !effectiveServerId) {
    throw new Error(DELIVERABLE_ERRORS.SCOPE_REQUIRED);
  }
  if (scope === DELIVERABLE_SCOPES.PROJECT && !params.projectDir) {
    throw new Error(DELIVERABLE_ERRORS.SCOPE_REQUIRED);
  }
  if (scope === DELIVERABLE_SCOPES.SESSION && !effectiveSessionName) {
    throw new Error(DELIVERABLE_ERRORS.SCOPE_REQUIRED);
  }

  const baseWhere: string[] = ['d.user_id = $1'];
  const baseValues: unknown[] = [params.userId];
  const pushBase = (val: unknown): string => {
    baseValues.push(val);
    return `$${baseValues.length}`;
  };

  if (params.restrictServerId) {
    baseWhere.push(`d.server_id = ${pushBase(params.restrictServerId)}`);
  }
  if (params.restrictSessionName) {
    baseWhere.push(`d.session_name = ${pushBase(params.restrictSessionName)}`);
  }

  if (scope === DELIVERABLE_SCOPES.SERVER && effectiveServerId) {
    if (!params.restrictServerId) baseWhere.push(`d.server_id = ${pushBase(effectiveServerId)}`);
  } else if (scope === DELIVERABLE_SCOPES.PROJECT && params.projectDir) {
    if (effectiveServerId && !params.restrictServerId) baseWhere.push(`d.server_id = ${pushBase(effectiveServerId)}`);
    baseWhere.push(`d.project_dir = ${pushBase(params.projectDir)}`);
  } else if (scope === DELIVERABLE_SCOPES.SESSION && effectiveSessionName) {
    if (effectiveServerId && !params.restrictServerId) baseWhere.push(`d.server_id = ${pushBase(effectiveServerId)}`);
    if (!params.restrictSessionName) baseWhere.push(`d.session_name = ${pushBase(effectiveSessionName)}`);
  }

  if (params.pinnedOnly) {
    baseWhere.push('d.pinned = TRUE');
  }

  const trimmedQuery = params.query?.trim() ?? '';
  if (trimmedQuery) {
    const patternParam = pushBase(`%${escapeLikePattern(trimmedQuery)}%`);
    baseWhere.push(`(
      d.title ILIKE ${patternParam} ESCAPE '\\'
      OR d.summary ILIKE ${patternParam} ESCAPE '\\'
      OR deliverable_tags_match_ilike(d.tags_json, ${patternParam})
      OR EXISTS (
        SELECT 1 FROM deliverable_items di
        WHERE di.deliverable_id = d.id
          AND (
            di.name ILIKE ${patternParam} ESCAPE '\\'
            OR di.note ILIKE ${patternParam} ESCAPE '\\'
            OR COALESCE(di.target_path, '') ILIKE ${patternParam} ESCAPE '\\'
            OR COALESCE(di.cloud_doc_id, '') ILIKE ${patternParam} ESCAPE '\\'
            OR COALESCE(di.target_url, '') ILIKE ${patternParam} ESCAPE '\\'
          )
      )
    )`);
  }

  const baseWhereSql = baseWhere.join(' AND ');
  const where: string[] = [...baseWhere];
  const values: unknown[] = [...baseValues];
  const push = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };

  if (params.category && params.category !== DELIVERABLE_FILTER_CATEGORIES.ALL) {
    if (params.category === DELIVERABLE_FILTER_CATEGORIES.BUNDLE) {
      where.push('(SELECT COUNT(*) FROM deliverable_items di WHERE di.deliverable_id = d.id) > 1');
    } else {
      const catParam = push(params.category);
      where.push(`EXISTS (SELECT 1 FROM deliverable_items di WHERE di.deliverable_id = d.id AND di.media_category = ${catParam})`);
    }
  }

  const whereSql = where.join(' AND ');

  return withReadSnapshot(db, async (snap) => {
    const countRow = await snap.queryOne<{ total: number | string }>(
      `SELECT COUNT(*)::int AS total FROM deliverables d WHERE ${whereSql}`,
      values,
    );
    const total = Number(countRow?.total ?? 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);

    const pageValues = [...values, pageSize, offset];
    const limitParam = `$${pageValues.length - 1}`;
    const offsetParam = `$${pageValues.length}`;
    const rows = await snap.query<DeliverableRow>(`
      SELECT ${DELIVERABLE_COLUMNS}
      FROM deliverables d
      WHERE ${whereSql}
      ORDER BY d.pinned DESC, d.pinned_at DESC NULLS LAST, d.updated_at DESC, d.id DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}
    `, pageValues);

    const itemsByDeliverable = await fetchItemsForDeliverables(
      snap,
      rows.map((r) => r.id),
    );
    const rawItems = rows.map((row) => toDeliverableRecord(row, itemsByDeliverable.get(row.id) ?? []));
    const items = await enrichDeliverablesMainSession(snap, rawItems, {
      userId: params.userId,
      restrictServerId: params.restrictServerId,
      restrictSessionName: params.restrictSessionName,
    });

    const countWhere: string[] = ['user_id = $1'];
    const countValues: unknown[] = [params.userId];
    if (params.restrictServerId) {
      countValues.push(params.restrictServerId);
      countWhere.push(`server_id = $${countValues.length}`);
    }
    if (params.restrictSessionName) {
      countValues.push(params.restrictSessionName);
      countWhere.push(`session_name = $${countValues.length}`);
    }
    const countsRow = await snap.queryOne<{ total: number | string; pinned: number | string }>(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE pinned = TRUE)::int AS pinned
      FROM deliverables
      WHERE ${countWhere.join(' AND ')}
    `, countValues);

    const categoryCountsRow = await snap.queryOne<{
      total_count: number | string;
      bundle_count: number | string;
      media_counts: Record<string, number | string> | null;
    }>(`
      WITH filtered AS (
        SELECT d.id
        FROM deliverables d
        WHERE ${baseWhereSql}
      ),
      item_counts AS (
        SELECT di.deliverable_id, COUNT(*)::int AS cnt
        FROM deliverable_items di
        INNER JOIN filtered f ON f.id = di.deliverable_id
        GROUP BY di.deliverable_id
      ),
      media_counts AS (
        SELECT di.media_category, COUNT(DISTINCT di.deliverable_id)::int AS cnt
        FROM deliverable_items di
        INNER JOIN filtered f ON f.id = di.deliverable_id
        GROUP BY di.media_category
      )
      SELECT
        (SELECT COUNT(*)::int FROM filtered) AS total_count,
        (SELECT COUNT(*)::int FROM item_counts WHERE cnt > 1) AS bundle_count,
        COALESCE(
          (SELECT json_object_agg(media_category, cnt) FROM media_counts),
          '{}'::json
        ) AS media_counts
    `, baseValues);

    const byCategory: DeliverableCategoryCounts = {};
    for (const cat of DELIVERABLE_FILTER_CATEGORY_LIST) {
      byCategory[cat] = 0;
    }
    byCategory[DELIVERABLE_FILTER_CATEGORIES.ALL] = Number(categoryCountsRow?.total_count ?? 0);
    byCategory[DELIVERABLE_FILTER_CATEGORIES.BUNDLE] = Number(categoryCountsRow?.bundle_count ?? 0);
    if (categoryCountsRow?.media_counts && typeof categoryCountsRow.media_counts === 'object') {
      for (const [key, rawCount] of Object.entries(categoryCountsRow.media_counts)) {
        if (!isDeliverableMediaCategory(key)) continue;
        const n = Number(rawCount);
        byCategory[key] = Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
      }
    }

    const counts: DeliverableCounts = {
      total: Number(countsRow?.total ?? 0),
      pinned: Number(countsRow?.pinned ?? 0),
      byCategory,
    };

    if (effectiveSessionName) {
      const sessWhere = [...countWhere];
      const sessValues = [...countValues];
      if (effectiveServerId && !params.restrictServerId) {
        sessValues.push(effectiveServerId);
        sessWhere.push(`server_id = $${sessValues.length}`);
      }
      if (!params.restrictSessionName) {
        sessValues.push(effectiveSessionName);
        sessWhere.push(`session_name = $${sessValues.length}`);
      }
      const sessRow = await snap.queryOne<{ cnt: number | string }>(
        `SELECT COUNT(*)::int AS cnt FROM deliverables WHERE ${sessWhere.join(' AND ')}`,
        sessValues,
      );
      counts.currentSession = Number(sessRow?.cnt ?? 0);
    }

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

export async function getDeliverable(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<DeliverableRecord | null> {
  return withReadSnapshot(db, async (snap) => {
    const row = await snap.queryOne<DeliverableRow>(`
      SELECT ${DELIVERABLE_COLUMNS}
      FROM deliverables
      WHERE id = $1 AND user_id = $2
    `, [params.id, params.userId]);
    if (!row) return null;
    const itemsByDeliverable = await fetchItemsForDeliverables(snap, [row.id]);
    const [enriched] = await enrichDeliverablesMainSession(
      snap,
      [toDeliverableRecord(row, itemsByDeliverable.get(row.id) ?? [])],
      {
        userId: params.userId,
        restrictServerId: params.restrictServerId,
        restrictSessionName: params.restrictSessionName,
      },
    );
    return enriched ?? null;
  });
}

export type AuthorizeEffectiveOriginFn = (args: {
  tx: Database;
  serverIds: string[];
  linkedOrigin: { serverId: string | null; sessionName: string | null } | null;
}) => Promise<boolean>;

export async function recordDeliverable(
  db: Database,
  params: {
    userId: string;
    input: RecordDeliverableInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    authorizeEffectiveOrigin?: AuthorizeEffectiveOriginFn;
    now?: number;
  },
): Promise<RecordDeliverableDbResult> {
  const now = params.now ?? Date.now();
  const { input } = params;
  const explicitDedupKey = input.dedupKey?.trim() || null;
  const autoDedupKey = !input.deliverableId && !explicitDedupKey && !input.appendItems && input.items?.length === 1
    ? computeDeliverableSingleDedupKey(input.items[0]!, input.serverId)
    : null;
  const dedupKey = explicitDedupKey ?? autoDedupKey;

  return db.transaction(async (tx) => {
    const serverNameCache = new Map<string, string | null>();
    if (dedupKey) {
      await tx.queryOne(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [JSON.stringify(['deliverable', params.userId, dedupKey])],
      );
    }

    let existing: DeliverableRow | null = null;
    if (input.deliverableId) {
      existing = await tx.queryOne<DeliverableRow>(`
        SELECT ${DELIVERABLE_COLUMNS}
        FROM deliverables
        WHERE id = $1 AND user_id = $2
        FOR UPDATE
      `, [input.deliverableId, params.userId]);
      if (!existing) return { status: 'not_found' };
    } else if (dedupKey) {
      existing = await tx.queryOne<DeliverableRow>(`
        SELECT ${DELIVERABLE_COLUMNS}
        FROM deliverables
        WHERE user_id = $1 AND dedup_key = $2
        FOR UPDATE
      `, [params.userId, dedupKey]);
    }

    if (existing) {
      if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
        return { status: 'forbidden' };
      }
      if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
        return { status: 'forbidden' };
      }

      const nextTitle = input.title !== undefined ? input.title : existing.title;
      const nextSummary = input.summary !== undefined ? input.summary : existing.summary;
      const nextTagsJson = input.tags !== undefined ? JSON.stringify(input.tags) : existing.tags_json;
      const nextPinned = input.pinned !== undefined ? input.pinned : Boolean(existing.pinned);
      const hasItemUpdate = Boolean(input.items && input.items.length > 0);
      const nextPinnedAt = nextPinned
        ? (hasItemUpdate
          ? now
          : (input.pinned !== undefined
            ? (existing.pinned ? toNullableNumber(existing.pinned_at) ?? now : now)
            : toNullableNumber(existing.pinned_at)))
        : null;
      const nextServerId = input.serverId !== undefined ? (input.serverId ?? null) : existing.server_id;
      const nextSessionName = input.sessionName !== undefined ? (input.sessionName ?? null) : existing.session_name;
      const nextProjectName = input.projectName !== undefined ? (input.projectName ?? null) : existing.project_name;
      const nextProjectDir = input.projectDir !== undefined ? (input.projectDir ?? null) : existing.project_dir;
      const replacingWithIndependentTimestamp = input.sourceEventId === undefined
        && input.sourceEventTs !== undefined
        && Boolean(input.items && input.items.length > 0)
        && (input.sourceEventTs ?? null) !== toNullableNumber(existing.source_event_ts);
      const { sourceEventId: nextSourceEventId, sourceEventTs: nextSourceEventTs } =
        resolveCohesiveEventCoordinates(existing, {
          serverId: input.serverId,
          sessionName: input.sessionName,
          sourceEventId: replacingWithIndependentTimestamp ? null : input.sourceEventId,
          sourceEventTs: input.sourceEventTs,
        });

      const settingEventLink =
        (input.sourceEventId !== undefined && input.sourceEventId !== null)
        || (input.sourceEventTs !== undefined && input.sourceEventTs !== null);
      if (settingEventLink && nextSourceEventId && (!nextServerId || !nextSessionName)) {
        return { status: 'invalid', message: 'sourceEventId requires serverId and sessionName' };
      }

      const serverIdsToAuth = new Set<string>();
      const serverChanged = input.serverId !== undefined && nextServerId !== existing.server_id;
      if (serverChanged && nextServerId) {
        serverIdsToAuth.add(nextServerId);
      }
      if (input.items && input.items.length > 0) {
        for (const candidate of input.items) {
          const effServer = candidate.serverId !== undefined ? (candidate.serverId ?? null) : nextServerId;
          if (effServer) serverIdsToAuth.add(effServer);
        }
      }
      const linkedOrigin = settingEventLink && nextSourceEventId
        ? { serverId: nextServerId, sessionName: nextSessionName }
        : null;
      if (params.authorizeEffectiveOrigin && (serverIdsToAuth.size > 0 || linkedOrigin)) {
        const ok = await params.authorizeEffectiveOrigin({
          tx,
          serverIds: [...serverIdsToAuth],
          linkedOrigin,
        });
        if (!ok) return { status: 'forbidden' };
      }

      const nextServerName = input.serverName !== undefined
        ? (input.serverName ?? null)
        : (serverChanged
          ? await lookupServerName(tx, nextServerId, serverNameCache)
          : (existing.server_name ?? (nextServerId && serverIdsToAuth.has(nextServerId)
            ? await lookupServerName(tx, nextServerId, serverNameCache)
            : null)));

      let resultItems: DeliverableItem[];
      if (input.items && input.items.length > 0) {
        if (input.appendItems) {
          const currentRows = await tx.query<DeliverableItemRow>(`
            SELECT ${DELIVERABLE_ITEM_COLUMNS}
            FROM deliverable_items
            WHERE deliverable_id = $1
            ORDER BY sort_order ASC, id ASC
          `, [existing.id]);
          const currentItems = currentRows.map(toDeliverableItem);
          const seen = new Set(currentItems.map((it) => deliverableItemIdentityKey(it)));
          const toAdd: DeliverableItemInput[] = [];
          for (const candidate of input.items) {
            const effectiveServer = candidate.serverId !== undefined ? (candidate.serverId ?? null) : nextServerId;
            const key = deliverableItemIdentityKey({ ...candidate, serverId: effectiveServer });
            if (seen.has(key)) continue;
            seen.add(key);
            toAdd.push(candidate);
          }
          if (currentItems.length + toAdd.length > DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE) {
            return {
              status: 'invalid',
              message: `deliverable cannot exceed ${DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE} items`,
            };
          }
          const maxOrder = currentItems.reduce((m, it) => Math.max(m, it.sortOrder), -1);
          const added = await insertDeliverableItems(
            tx,
            existing.id,
            toAdd,
            nextServerId,
            maxOrder + 1,
            now,
            serverNameCache,
          );
          resultItems = [...currentItems, ...added];
        } else {
          await tx.execute('DELETE FROM deliverable_items WHERE deliverable_id = $1', [existing.id]);
          resultItems = await insertDeliverableItems(
            tx,
            existing.id,
            input.items,
            nextServerId,
            0,
            now,
            serverNameCache,
          );
        }
      } else {
        const currentMap = await fetchItemsForDeliverables(tx, [existing.id]);
        resultItems = currentMap.get(existing.id) ?? [];
      }

      const updated = await tx.queryOne<DeliverableRow>(`
        UPDATE deliverables
        SET
          server_id = $3,
          server_name = $4,
          session_name = $5,
          project_name = $6,
          project_dir = $7,
          source_event_id = $8,
          source_event_ts = $9,
          title = $10,
          summary = $11,
          tags_json = $12,
          pinned = $13,
          pinned_at = $14,
          updated_at = $15
        WHERE id = $1 AND user_id = $2
        RETURNING ${DELIVERABLE_COLUMNS}
      `, [
        existing.id,
        params.userId,
        nextServerId,
        nextServerName,
        nextSessionName,
        nextProjectName,
        nextProjectDir,
        nextSourceEventId,
        nextSourceEventTs,
        nextTitle,
        nextSummary,
        nextTagsJson,
        nextPinned,
        nextPinnedAt,
        now,
      ]);
      if (!updated) throw new Error('deliverable_update_returned_no_row');
      const [enriched] = await enrichDeliverablesMainSession(
        tx,
        [toDeliverableRecord(updated, resultItems)],
        {
          userId: params.userId,
          restrictServerId: params.restrictServerId,
          restrictSessionName: params.restrictSessionName,
        },
      );
      return { status: 'ok', deliverable: enriched!, created: false };
    }

    if (!input.title || !input.items || input.items.length === 0) {
      return { status: 'invalid', message: 'title and at least one item are required' };
    }

    const id = randomUUID();
    const serverId = input.serverId ?? params.restrictServerId ?? null;
    const sessionName = input.sessionName ?? params.restrictSessionName ?? null;
    const pinned = Boolean(input.pinned);
    const pinnedAt = pinned ? now : null;
    const source: DeliverableSource = input.source ?? DELIVERABLE_SOURCES.MCP;
    const sourceEventId = input.sourceEventId ?? null;
    const sourceEventTs = input.sourceEventTs ?? null;

    if (sourceEventId && (!serverId || !sessionName)) {
      return { status: 'invalid', message: 'sourceEventId requires serverId and sessionName' };
    }

    const createServerIds = new Set<string>();
    if (serverId) createServerIds.add(serverId);
    for (const candidate of input.items) {
      const effServer = candidate.serverId !== undefined ? (candidate.serverId ?? null) : serverId;
      if (effServer) createServerIds.add(effServer);
    }
    const createLinkedOrigin = sourceEventId ? { serverId, sessionName } : null;
    if (params.authorizeEffectiveOrigin && (createServerIds.size > 0 || createLinkedOrigin)) {
      const ok = await params.authorizeEffectiveOrigin({
        tx,
        serverIds: [...createServerIds],
        linkedOrigin: createLinkedOrigin,
      });
      if (!ok) return { status: 'forbidden' };
    }

    const serverName = input.serverName !== undefined
      ? (input.serverName ?? null)
      : await lookupServerName(tx, serverId, serverNameCache);

    const inserted = await tx.queryOne<DeliverableRow>(`
      INSERT INTO deliverables (
        id, user_id, server_id, server_name, session_name, project_name, project_dir,
        source_event_id, source_event_ts, title, summary, tags_json, dedup_key,
        source, pinned, pinned_at, created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13,
        $14, $15, $16, $17, $17
      )
      RETURNING ${DELIVERABLE_COLUMNS}
    `, [
      id,
      params.userId,
      serverId,
      serverName,
      sessionName,
      input.projectName ?? null,
      input.projectDir ?? null,
      sourceEventId,
      sourceEventTs,
      input.title,
      input.summary ?? '',
      JSON.stringify(input.tags ?? []),
      dedupKey,
      source,
      pinned,
      pinnedAt,
      now,
    ]);
    if (!inserted) throw new Error('deliverable_insert_returned_no_row');
    const items = await insertDeliverableItems(
      tx,
      id,
      input.items,
      serverId,
      0,
      now,
      serverNameCache,
    );
    const [enriched] = await enrichDeliverablesMainSession(
      tx,
      [toDeliverableRecord(inserted, items)],
      {
        userId: params.userId,
        restrictServerId: params.restrictServerId,
        restrictSessionName: params.restrictSessionName,
      },
    );
    return { status: 'ok', deliverable: enriched!, created: true };
  });
}

export async function updateDeliverable(
  db: Database,
  params: {
    id: string;
    userId: string;
    patch: UpdateDeliverableInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    authorizeEffectiveOrigin?: AuthorizeEffectiveOriginFn;
    now?: number;
  },
): Promise<UpdateDeliverableDbResult> {
  const now = params.now ?? Date.now();
  const { patch } = params;
  if (patch.items !== undefined && patch.items.length === 0) {
    return { status: 'invalid', message: 'deliverable must contain at least one item' };
  }
  if (patch.items !== undefined && patch.items.length > DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE) {
    return { status: 'invalid', message: `deliverable cannot exceed ${DELIVERABLE_LIMITS.MAX_ITEMS_PER_DELIVERABLE} items` };
  }

  return db.transaction(async (tx) => {
    const existing = await tx.queryOne<DeliverableRow>(`
      SELECT ${DELIVERABLE_COLUMNS}
      FROM deliverables
      WHERE id = $1 AND user_id = $2
      FOR UPDATE
    `, [params.id, params.userId]);
    if (!existing) return { status: 'not_found' };
    if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
      return { status: 'forbidden' };
    }
    if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
      return { status: 'forbidden' };
    }

    const nextTitle = patch.title !== undefined ? patch.title : existing.title;
    const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary;
    const nextTagsJson = patch.tags !== undefined ? JSON.stringify(patch.tags) : existing.tags_json;
    const nextPinned = patch.pinned !== undefined ? patch.pinned : Boolean(existing.pinned);
    const nextPinnedAt = patch.pinned !== undefined
      ? (patch.pinned ? (existing.pinned ? toNullableNumber(existing.pinned_at) ?? now : now) : null)
      : toNullableNumber(existing.pinned_at);
    const { sourceEventId: nextSourceEventId, sourceEventTs: nextSourceEventTs } =
      resolveCohesiveEventCoordinates(existing, {
        sourceEventId: patch.sourceEventId,
        sourceEventTs: patch.sourceEventTs,
      });

    const settingEventLink =
      (patch.sourceEventId !== undefined && patch.sourceEventId !== null)
      || (patch.sourceEventTs !== undefined && patch.sourceEventTs !== null);
    if (settingEventLink && nextSourceEventId && (!existing.server_id || !existing.session_name)) {
      return { status: 'invalid', message: 'sourceEventId requires serverId and sessionName' };
    }

    const serverIdsToAuth = new Set<string>();
    if (patch.items !== undefined) {
      for (const candidate of patch.items) {
        const effServer = candidate.serverId !== undefined ? (candidate.serverId ?? null) : existing.server_id;
        if (effServer) serverIdsToAuth.add(effServer);
      }
    }
    const linkedOrigin = settingEventLink && nextSourceEventId
      ? { serverId: existing.server_id, sessionName: existing.session_name }
      : null;
    if (params.authorizeEffectiveOrigin && (serverIdsToAuth.size > 0 || linkedOrigin)) {
      const ok = await params.authorizeEffectiveOrigin({
        tx,
        serverIds: [...serverIdsToAuth],
        linkedOrigin,
      });
      if (!ok) return { status: 'forbidden' };
    }

    let items: DeliverableItem[];
    if (patch.items !== undefined) {
      const serverNameCache = new Map<string, string | null>();
      await tx.execute('DELETE FROM deliverable_items WHERE deliverable_id = $1', [existing.id]);
      items = await insertDeliverableItems(
        tx,
        existing.id,
        patch.items,
        existing.server_id,
        0,
        now,
        serverNameCache,
      );
    } else {
      const map = await fetchItemsForDeliverables(tx, [existing.id]);
      items = map.get(existing.id) ?? [];
    }

    const updated = await tx.queryOne<DeliverableRow>(`
      UPDATE deliverables
      SET
        title = $3,
        summary = $4,
        tags_json = $5,
        pinned = $6,
        pinned_at = $7,
        source_event_id = $8,
        source_event_ts = $9,
        updated_at = $10
      WHERE id = $1 AND user_id = $2
      RETURNING ${DELIVERABLE_COLUMNS}
    `, [
      existing.id,
      params.userId,
      nextTitle,
      nextSummary,
      nextTagsJson,
      nextPinned,
      nextPinnedAt,
      nextSourceEventId,
      nextSourceEventTs,
      now,
    ]);
    if (!updated) throw new Error('deliverable_update_returned_no_row');
    const [enriched] = await enrichDeliverablesMainSession(
      tx,
      [toDeliverableRecord(updated, items)],
      {
        userId: params.userId,
        restrictServerId: params.restrictServerId,
        restrictSessionName: params.restrictSessionName,
      },
    );
    return { status: 'ok', deliverable: enriched! };
  });
}

export async function deleteDeliverable(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<DeleteDeliverableDbResult> {
  if (!params.restrictServerId && !params.restrictSessionName) {
    const result = await db.execute(
      'DELETE FROM deliverables WHERE id = $1 AND user_id = $2',
      [params.id, params.userId],
    );
    return { status: 'ok', deleted: result.changes > 0 };
  }

  return db.transaction(async (tx) => {
    const existing = await tx.queryOne<{ server_id: string | null; session_name: string | null }>(`
      SELECT server_id, session_name
      FROM deliverables
      WHERE id = $1 AND user_id = $2
      FOR UPDATE
    `, [params.id, params.userId]);
    if (!existing) return { status: 'ok', deleted: false };
    if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
      return { status: 'forbidden' };
    }
    if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
      return { status: 'forbidden' };
    }
    const result = await tx.execute(
      'DELETE FROM deliverables WHERE id = $1 AND user_id = $2',
      [params.id, params.userId],
    );
    return { status: 'ok', deleted: result.changes > 0 };
  });
}
