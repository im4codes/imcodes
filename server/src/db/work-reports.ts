import { randomUUID } from 'node:crypto';
import {
  escapeLikePattern,
  type DeliverableItemKind,
  type DeliverableItem,
  type DeliverableMediaCategory,
  type DeliverableRecord,
  type DeliverableSource,
} from '../../../shared/deliverables.js';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_DONE_OUTCOMES,
  WORK_REPORT_ERRORS,
  WORK_REPORT_LIMITS,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_REVIEW_STATUSES,
  WORK_REPORT_SOURCE_KINDS,
  WORK_REPORT_VIEW_SCOPES,
  computeLocalDayStartMs,
  emptyWorkReportCategoryCounts,
  isWorkReportCategory,
  isWorkReportOutcome,
  isWorkReportReviewStatus,
  isWorkReportSourceKind,
  normalizeDeliverableIds,
  normalizeWorkReportStructuredBody,
  normalizeWorkReportTags,
  type BatchMarkWorkReportsReadInput,
  type SubmitWorkReportInput,
  type UpdateWorkReportInput,
  type WorkReportCategory,
  type WorkReportCounts,
  type WorkReportGroupInfo,
  type WorkReportListFilter,
  type WorkReportListResponse,
  type WorkReportOutcome,
  type WorkReportProjectCount,
  type WorkReportRecord,
  type WorkReportReviewStatus,
  type WorkReportSourceKind,
  type WorkReportStructuredBody,
} from '../../../shared/work-reports.js';
import type { WorkReportExtraAccessEntry } from '../enterprise-contract.js';
import { notifyEnterpriseWorkReportSaved } from '../enterprise-host.js';
import { appendWorkReportServerFilterClause, queryWorkReportServerCounts } from '../work-reports/server-counts.js';
import {
  buildUpsertOriginInput,
  resolveSessionOrigin,
  resolveSessionOriginsBatch,
  type ResolvedSessionOrigin,
} from '../work-reports/session-origin.js';
import {
  acquireWorkReportCoalesceLock,
  findCoalesceWorkReportCandidate,
  normalizeAutoCoalesceReportedAt,
  normalizeWorkReportTitleForCoalesce,
  shouldAttemptWorkReportCoalesce,
} from '../work-reports/submission-guard.js';
import type { Database } from './client.js';

interface WorkReportRow {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  session_label: string | null;
  project_name: string | null;
  project_dir: string | null;
  source_kind: string;
  source_ref: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  category: string;
  outcome: string;
  title: string;
  summary: string;
  structured_body_json: string;
  deliverable_ids_json: string;
  tags_json: string;
  dedup_key: string | null;
  review_status: string;
  starred: boolean | number;
  starred_at: string | number | null;
  user_note: string;
  reported_at: string | number;
  created_at: string | number;
  updated_at: string | number;
}

interface DeliverableRowSlim {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  project_name: string | null;
  project_dir: string | null;
  source_event_id: string | null;
  source_event_ts: string | number | null;
  title: string;
  summary: string;
  tags_json: string;
  dedup_key: string | null;
  source: string;
  pinned: boolean | number;
  pinned_at: string | number | null;
  created_at: string | number;
  updated_at: string | number;
}

interface DeliverableItemRowSlim {
  id: string;
  deliverable_id: string;
  sort_order: number;
  kind: string;
  name: string;
  note: string;
  server_id: string | null;
  server_name: string | null;
  target_path: string | null;
  cloud_doc_id: string | null;
  target_url: string | null;
  media_category: string;
  mime_type: string | null;
  size_bytes: string | number | null;
  created_at: string | number;
}

const WORK_REPORT_COLUMNS = `
  id, user_id, server_id, server_name, session_name, session_label,
  project_name, project_dir, source_kind, source_ref, subject_kind, subject_id,
  category, outcome, title, summary, structured_body_json, deliverable_ids_json,
  tags_json, dedup_key, review_status, starred, starred_at, user_note,
  reported_at, created_at, updated_at
`;

const DELIVERABLE_COLUMNS = `
  id, user_id, server_id, server_name, session_name, project_name, project_dir,
  source_event_id, source_event_ts, title, summary, tags_json, dedup_key,
  source, pinned, pinned_at, created_at, updated_at
`;

const DELIVERABLE_ITEM_COLUMNS = `
  id, deliverable_id, sort_order, kind, name, note, server_id, server_name,
  target_path, cloud_doc_id, target_url, media_category, mime_type, size_bytes, created_at
`;

const UNIQUE_VIOLATION_CODE = '23505';

function toNumber(raw: string | number | null | undefined, fallback = 0): number {
  if (raw === null || raw === undefined) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === 'string');
  } catch {
    return [];
  }
}

function parseStructuredBody(raw: string | null | undefined): WorkReportStructuredBody {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return normalizeWorkReportStructuredBody(parsed) ?? {};
  } catch {
    return {};
  }
}

function isPgUniqueViolation(err: unknown): boolean {
  return Boolean(
    err
    && typeof err === 'object'
    && (err as { code?: unknown }).code === UNIQUE_VIOLATION_CODE,
  );
}

interface IndexedExtraAccess {
  entries: WorkReportExtraAccessEntry[];
  byOwner: Map<string, WorkReportExtraAccessEntry[]>;
  byGroup: Map<string, WorkReportExtraAccessEntry[]>;
}

function indexExtraAccess(
  callerUserId: string,
  extraAccess: readonly WorkReportExtraAccessEntry[] | undefined,
): IndexedExtraAccess {
  const byOwner = new Map<string, WorkReportExtraAccessEntry[]>();
  const byGroup = new Map<string, WorkReportExtraAccessEntry[]>();
  const entries: WorkReportExtraAccessEntry[] = [];
  if (!extraAccess || extraAccess.length === 0) {
    return { entries, byOwner, byGroup };
  }
  const seen = new Set<string>();
  for (const raw of extraAccess) {
    const ownerUserId = raw.ownerUserId?.trim();
    const groupId = raw.groupId?.trim();
    if (!ownerUserId || !groupId) continue;
    // Caller is always 'owner' of their own rows; never downgrade self to viewer.
    if (ownerUserId === callerUserId) continue;
    const dedup = `${ownerUserId}\0${groupId}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const entry: WorkReportExtraAccessEntry = {
      ...raw,
      ownerUserId,
      groupId,
      groupName: raw.groupName?.trim() || groupId,
      role: WORK_REPORT_ACCESS_ROLES.VIEWER,
    };
    entries.push(entry);
    const oList = byOwner.get(ownerUserId) ?? [];
    oList.push(entry);
    byOwner.set(ownerUserId, oList);
    const gList = byGroup.get(groupId) ?? [];
    gList.push(entry);
    byGroup.set(groupId, gList);
  }
  return { entries, byOwner, byGroup };
}

function pickExtraMeta(
  indexed: IndexedExtraAccess,
  ownerUserId: string,
  preferredGroupId?: string,
): WorkReportExtraAccessEntry | undefined {
  const list = indexed.byOwner.get(ownerUserId);
  if (!list || list.length === 0) return undefined;
  if (preferredGroupId) {
    const match = list.find((e) => e.groupId === preferredGroupId);
    if (match) return match;
  }
  return list[0];
}

export async function withWorkReportReadSnapshot<T>(db: Database, fn: (tx: Database) => Promise<T>): Promise<T> {
  return db.transaction(async (conn) => {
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

function toDeliverableItem(row: DeliverableItemRowSlim): DeliverableItem {
  return {
    id: row.id,
    deliverableId: row.deliverable_id,
    sortOrder: Number(row.sort_order) || 0,
    kind: row.kind as DeliverableItemKind,
    name: row.name,
    note: row.note,
    serverId: row.server_id,
    serverName: row.server_name,
    targetPath: row.target_path,
    cloudDocId: row.cloud_doc_id,
    targetUrl: row.target_url,
    mediaCategory: row.media_category as DeliverableMediaCategory,
    mimeType: row.mime_type,
    sizeBytes: toNullableNumber(row.size_bytes),
    createdAt: toNumber(row.created_at),
  };
}

/**
 * Hydrate linked deliverables strictly keyed by `(ownerUserId, deliverableId)` so
 * one report can never pull another user's deliverable record even in group/all views.
 */
async function fetchDeliverablesMapForRows(
  tx: Database,
  rows: readonly WorkReportRow[],
): Promise<Map<string, DeliverableRecord>> {
  const map = new Map<string, DeliverableRecord>();
  const ownerIds = new Set<string>();
  const deliverableIds = new Set<string>();
  for (const row of rows) {
    const ids = parseJsonStringArray(row.deliverable_ids_json);
    if (ids.length === 0) continue;
    ownerIds.add(row.user_id);
    for (const did of ids) {
      const trimmed = did.trim();
      if (trimmed) deliverableIds.add(trimmed);
    }
  }
  if (deliverableIds.size === 0 || ownerIds.size === 0) return map;

  const delRows = await tx.query<DeliverableRowSlim>(
    `SELECT ${DELIVERABLE_COLUMNS}
       FROM deliverables
      WHERE user_id = ANY($1::text[])
        AND id = ANY($2::text[])`,
    [[...ownerIds], [...deliverableIds]],
  );
  if (delRows.length === 0) return map;

  const foundIds = delRows.map((r) => r.id);
  const itemRows = await tx.query<DeliverableItemRowSlim>(
    `SELECT ${DELIVERABLE_ITEM_COLUMNS}
       FROM deliverable_items
      WHERE deliverable_id = ANY($1::text[])
      ORDER BY deliverable_id ASC, sort_order ASC, id ASC`,
    [foundIds],
  );
  const itemsByDeliverable = new Map<string, DeliverableItem[]>();
  for (const itemRow of itemRows) {
    const list = itemsByDeliverable.get(itemRow.deliverable_id) ?? [];
    list.push(toDeliverableItem(itemRow));
    itemsByDeliverable.set(itemRow.deliverable_id, list);
  }

  for (const row of delRows) {
    map.set(`${row.user_id}\0${row.id}`, {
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
      tags: parseJsonStringArray(row.tags_json),
      dedupKey: row.dedup_key,
      source: row.source as DeliverableSource,
      pinned: Boolean(row.pinned),
      pinnedAt: toNullableNumber(row.pinned_at),
      createdAt: toNumber(row.created_at),
      updatedAt: toNumber(row.updated_at),
      items: itemsByDeliverable.get(row.id) ?? [],
    });
  }
  return map;
}

function toWorkReportRecord(
  row: WorkReportRow,
  deliverableMap: Map<string, DeliverableRecord>,
  callerUserId: string,
  indexedExtra: IndexedExtraAccess,
  preferredGroupId?: string,
  origin?: ResolvedSessionOrigin,
): WorkReportRecord {
  const isOwner = row.user_id === callerUserId;
  const extraMeta = isOwner ? undefined : pickExtraMeta(indexedExtra, row.user_id, preferredGroupId);
  const deliverableIds = parseJsonStringArray(row.deliverable_ids_json);
  const linkedDeliverables: DeliverableRecord[] = [];
  for (const did of deliverableIds) {
    const found = deliverableMap.get(`${row.user_id}\0${did}`);
    if (found) linkedDeliverables.push(found);
  }
  return {
    id: row.id,
    userId: row.user_id,
    ownerUserId: row.user_id,
    ...(extraMeta?.ownerDisplayName !== undefined ? { ownerDisplayName: extraMeta.ownerDisplayName } : {}),
    accessRole: isOwner ? WORK_REPORT_ACCESS_ROLES.OWNER : WORK_REPORT_ACCESS_ROLES.VIEWER,
    ...(extraMeta ? { groupId: extraMeta.groupId, groupName: extraMeta.groupName } : {}),
    serverId: row.server_id,
    serverName: origin ? origin.serverName : row.server_name,
    sessionName: row.session_name,
    sessionLabel: origin ? origin.sessionLabel : row.session_label,
    projectName: origin ? origin.projectName : row.project_name,
    projectDir: origin ? origin.projectDir : row.project_dir,
    sourceKind: (isWorkReportSourceKind(row.source_kind) ? row.source_kind : WORK_REPORT_SOURCE_KINDS.MCP) as WorkReportSourceKind,
    sourceRef: row.source_ref,
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    category: (isWorkReportCategory(row.category) ? row.category : WORK_REPORT_CATEGORIES.TASK_RESULT) as WorkReportCategory,
    outcome: (isWorkReportOutcome(row.outcome) ? row.outcome : WORK_REPORT_OUTCOMES.SUCCESS) as WorkReportOutcome,
    title: row.title,
    summary: row.summary,
    structuredBody: parseStructuredBody(row.structured_body_json),
    deliverableIds,
    linkedDeliverables,
    tags: parseJsonStringArray(row.tags_json),
    dedupKey: row.dedup_key,
    reviewStatus: (isWorkReportReviewStatus(row.review_status) ? row.review_status : WORK_REPORT_REVIEW_STATUSES.UNREAD) as WorkReportReviewStatus,
    starred: isOwner ? Boolean(row.starred) : false,
    starredAt: isOwner ? toNullableNumber(row.starred_at) : null,
    // Strictly redact owner's private userNote on read-only viewer responses.
    userNote: isOwner ? row.user_note : '',
    reportedAt: toNumber(row.reported_at),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

async function hydrateRows(
  tx: Database,
  callerUserId: string,
  rows: readonly WorkReportRow[],
  indexedExtra: IndexedExtraAccess,
  preferredGroupId?: string,
): Promise<WorkReportRecord[]> {
  if (rows.length === 0) return [];
  const [deliverableMap, origins] = await Promise.all([
    fetchDeliverablesMapForRows(tx, rows),
    resolveSessionOriginsBatch(tx, rows.map((r) => ({
      serverId: r.server_id,
      serverName: r.server_name,
      sessionName: r.session_name,
      sessionLabel: r.session_label,
      projectName: r.project_name,
      projectDir: r.project_dir,
    }))),
  ]);
  return rows.map((row, idx) => toWorkReportRecord(row, deliverableMap, callerUserId, indexedExtra, preferredGroupId, origins[idx]));
}

export async function verifyDeliverableIdsOwnedByUser(
  tx: Database,
  userId: string,
  deliverableIds: readonly string[],
): Promise<{ ok: true } | { ok: false; reason: 'not_found' | 'forbidden' }> {
  const unique = [...new Set(deliverableIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return { ok: true };

  const rows = await tx.query<{ id: string; user_id: string }>(
    `SELECT id, user_id
       FROM deliverables
      WHERE id = ANY($1::text[])`,
    [unique],
  );
  const byId = new Map<string, string>();
  for (const row of rows) {
    byId.set(row.id, row.user_id);
  }
  for (const id of unique) {
    const owner = byId.get(id);
    if (!owner) return { ok: false, reason: 'not_found' };
    if (owner !== userId) return { ok: false, reason: 'forbidden' };
  }
  return { ok: true };
}

function buildVisibilityClause(
  callerUserId: string,
  indexedExtra: IndexedExtraAccess,
  options: {
    scope?: WorkReportListFilter['scope'];
    groupId?: string;
    ownerUserId?: string;
    ownerOnly?: boolean;
  },
  push: (val: unknown) => string,
): string {
  // Validate ownerUserId and groupId BEFORE pushing any SQL parameters so returning
  // 'FALSE' never leaves an unused parameter placeholder in the bound values array.
  const targetOwner = options.ownerUserId?.trim() || undefined;
  if (targetOwner && targetOwner !== callerUserId && !indexedExtra.byOwner.has(targetOwner)) {
    return 'FALSE';
  }

  const effectiveScope = options.scope
    ?? (options.groupId
      ? WORK_REPORT_VIEW_SCOPES.GROUP
      : (targetOwner && targetOwner !== callerUserId
        ? WORK_REPORT_VIEW_SCOPES.ALL
        : WORK_REPORT_VIEW_SCOPES.MINE));

  let groupOwnerIds: string[] | null = null;
  if (effectiveScope === WORK_REPORT_VIEW_SCOPES.GROUP) {
    const groupEntries = options.groupId ? indexedExtra.byGroup.get(options.groupId) : undefined;
    if (!groupEntries || groupEntries.length === 0) {
      return 'FALSE';
    }
    groupOwnerIds = [...new Set(groupEntries.map((e) => e.ownerUserId))];
  }

  let scopeClause: string;
  if (effectiveScope === WORK_REPORT_VIEW_SCOPES.MINE) {
    scopeClause = `wr.user_id = ${push(callerUserId)}`;
  } else if (effectiveScope === WORK_REPORT_VIEW_SCOPES.GROUP) {
    scopeClause = `wr.user_id = ANY(${push(groupOwnerIds!)}::text[])`;
  } else {
    const allOwnerIds = [callerUserId, ...indexedExtra.byOwner.keys()];
    scopeClause = allOwnerIds.length === 1
      ? `wr.user_id = ${push(callerUserId)}`
      : `wr.user_id = ANY(${push(allOwnerIds)}::text[])`;
  }

  let finalClause = scopeClause;
  if (targetOwner) {
    finalClause = `(${finalClause} AND wr.user_id = ${push(targetOwner)})`;
  }
  // Always intersect ownerOnly with the requested scope/groupId/ownerUserId filter
  // so an unauthorized owner/group filter never silently widens back to caller's rows.
  if (options.ownerOnly) {
    return `(${finalClause} AND wr.user_id = ${push(callerUserId)})`;
  }
  return finalClause;
}

export function buildWorkReportFilterWhere(
  callerUserId: string,
  filter: Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst' | 'tzOffsetMinutes'> & {
    restrictServerId?: string;
    restrictSessionName?: string;
    ownerOnly?: boolean;
  },
  extraAccess?: readonly WorkReportExtraAccessEntry[],
): { whereSql: string; values: unknown[]; scopeWhereSql: string; scopeValues: unknown[] } {
  const indexed = indexExtraAccess(callerUserId, extraAccess);
  const scopeValues: unknown[] = [];
  const pushScope = (val: unknown): string => {
    scopeValues.push(val);
    return `$${scopeValues.length}`;
  };

  const scopeClauses: string[] = [
    buildVisibilityClause(callerUserId, indexed, filter, pushScope),
  ];
  if (filter.restrictServerId) {
    scopeClauses.push(`wr.server_id = ${pushScope(filter.restrictServerId)}`);
  }
  if (filter.restrictSessionName) {
    scopeClauses.push(`wr.session_name = ${pushScope(filter.restrictSessionName)}`);
  }
  const scopeWhereSql = scopeClauses.join(' AND ');

  const clauses: string[] = [...scopeClauses];
  const values: unknown[] = [...scopeValues];
  const push = (val: unknown): string => {
    values.push(val);
    return `$${values.length}`;
  };

  if (filter.category) {
    clauses.push(`wr.category = ${push(filter.category)}`);
  }
  if (filter.outcome) {
    clauses.push(`wr.outcome = ${push(filter.outcome)}`);
  }
  if (filter.doneOnly) {
    clauses.push(`wr.outcome IN (${WORK_REPORT_DONE_OUTCOMES.map((o) => `'${o}'`).join(', ')})`);
  }
  if (filter.reviewStatus) {
    clauses.push(`wr.review_status = ${push(filter.reviewStatus)}`);
  }
  if (filter.starredOnly) {
    clauses.push(`(wr.user_id = ${push(callerUserId)} AND wr.starred = TRUE)`);
  }
  if (filter.needsDecisionOnly) {
    clauses.push(`(
      (wr.outcome = '${WORK_REPORT_OUTCOMES.BLOCKED}'
        OR wr.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}')
      AND wr.review_status <> '${WORK_REPORT_REVIEW_STATUSES.ARCHIVED}'
    )`);
  }
  if (filter.failedOrAttentionOnly) {
    clauses.push(
      `wr.outcome IN ('${WORK_REPORT_OUTCOMES.FAILED}', '${WORK_REPORT_OUTCOMES.ATTENTION}', '${WORK_REPORT_OUTCOMES.BLOCKED}')`,
    );
  }
  if (filter.serverId && !filter.restrictServerId) {
    appendWorkReportServerFilterClause(clauses, filter.serverId, push);
  }
  if (filter.projectName) {
    clauses.push(`wr.project_name = ${push(filter.projectName)}`);
  }
  if (filter.sourceKind) {
    clauses.push(`wr.source_kind = ${push(filter.sourceKind)}`);
  }
  if (filter.subjectKind) {
    clauses.push(`wr.subject_kind = ${push(filter.subjectKind)}`);
  }
  if (filter.subjectId) {
    clauses.push(`wr.subject_id = ${push(filter.subjectId)}`);
  }
  if (typeof filter.fromTs === 'number' && Number.isFinite(filter.fromTs)) {
    clauses.push(`wr.reported_at >= ${push(Math.trunc(filter.fromTs))}`);
  }
  if (typeof filter.toTs === 'number' && Number.isFinite(filter.toTs)) {
    clauses.push(`wr.reported_at <= ${push(Math.trunc(filter.toTs))}`);
  }

  const trimmedQuery = filter.q?.trim() ?? '';
  if (trimmedQuery) {
    const pattern = push(`%${escapeLikePattern(trimmedQuery)}%`);
    const callerParam = push(callerUserId);
    clauses.push(`(
      wr.title ILIKE ${pattern} ESCAPE '\\'
      OR wr.summary ILIKE ${pattern} ESCAPE '\\'
      OR wr.structured_body_json ILIKE ${pattern} ESCAPE '\\'
      OR work_report_text_json_match_ilike(wr.tags_json, ${pattern})
      OR COALESCE(wr.project_name, '') ILIKE ${pattern} ESCAPE '\\'
      OR COALESCE(wr.session_label, '') ILIKE ${pattern} ESCAPE '\\'
      OR COALESCE(wr.session_name, '') ILIKE ${pattern} ESCAPE '\\'
      OR COALESCE(wr.server_name, '') ILIKE ${pattern} ESCAPE '\\'
      OR (wr.user_id = ${callerParam} AND wr.user_note ILIKE ${pattern} ESCAPE '\\')
      OR EXISTS (
        SELECT 1
          FROM deliverables d
         WHERE d.user_id = wr.user_id
           AND d.id = ANY(work_report_extract_deliverable_ids(wr.deliverable_ids_json))
           AND (
             d.title ILIKE ${pattern} ESCAPE '\\'
             OR EXISTS (
               SELECT 1
                 FROM deliverable_items di
                WHERE di.deliverable_id = d.id
                  AND di.name ILIKE ${pattern} ESCAPE '\\'
             )
           )
      )
    )`);
  }

  return { whereSql: clauses.join(' AND '), values, scopeWhereSql, scopeValues };
}

export async function listWorkReports(
  db: Database,
  params: WorkReportListFilter & {
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
    nowMs?: number;
  },
): Promise<WorkReportListResponse> {
  const page = Math.max(1, Math.trunc(params.page ?? 1));
  const pageSize = Math.min(
    WORK_REPORT_LIMITS.MAX_PAGE_SIZE,
    Math.max(1, Math.trunc(params.pageSize ?? WORK_REPORT_LIMITS.DEFAULT_PAGE_SIZE)),
  );
  const offset = (page - 1) * pageSize;
  const dayStartMs = computeLocalDayStartMs(params.nowMs ?? Date.now(), params.tzOffsetMinutes);
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);

  return withWorkReportReadSnapshot(db, async (tx) => {
    const { whereSql, values, scopeWhereSql, scopeValues } = buildWorkReportFilterWhere(
      params.userId,
      params,
      params.extraAccess,
    );

    const countRow = await tx.queryOne<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM work_reports wr WHERE ${whereSql}`,
      values,
    );
    const total = toNumber(countRow?.cnt);

    const orderBy = params.starredFirst
      ? 'wr.starred DESC, wr.starred_at DESC NULLS LAST, wr.reported_at DESC, wr.id DESC'
      : 'wr.reported_at DESC, wr.id DESC';

    const pagedValues = [...values, pageSize, offset];
    const limitIdx = pagedValues.length - 1;
    const offsetIdx = pagedValues.length;
    const rows = await tx.query<WorkReportRow>(
      `SELECT ${WORK_REPORT_COLUMNS}
         FROM work_reports wr
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      pagedValues,
    );

    const items = await hydrateRows(tx, params.userId, rows, indexedExtra, params.groupId);

    const dayStartParam = scopeValues.length + 1;
    const callerParam = scopeValues.length + 2;
    const kpiRow = await tx.queryOne<{
      total: string | number;
      unread: string | number;
      needs_decision: string | number;
      today_done: string | number;
      failed_or_attention: string | number;
      starred: string | number;
    }>(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE wr.user_id = $${callerParam} AND wr.review_status = '${WORK_REPORT_REVIEW_STATUSES.UNREAD}') AS unread,
         COUNT(*) FILTER (WHERE
           (wr.outcome = '${WORK_REPORT_OUTCOMES.BLOCKED}'
             OR wr.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}')
           AND wr.review_status <> '${WORK_REPORT_REVIEW_STATUSES.ARCHIVED}'
         ) AS needs_decision,
         COUNT(*) FILTER (WHERE
           wr.outcome IN ('${WORK_REPORT_OUTCOMES.SUCCESS}', '${WORK_REPORT_OUTCOMES.PARTIAL}')
           AND wr.reported_at >= $${dayStartParam}
         ) AS today_done,
         COUNT(*) FILTER (WHERE
           wr.outcome IN ('${WORK_REPORT_OUTCOMES.FAILED}', '${WORK_REPORT_OUTCOMES.ATTENTION}', '${WORK_REPORT_OUTCOMES.BLOCKED}')
         ) AS failed_or_attention,
         COUNT(*) FILTER (WHERE wr.user_id = $${callerParam} AND wr.starred = TRUE) AS starred
       FROM work_reports wr
       WHERE ${scopeWhereSql}`,
      [...scopeValues, dayStartMs, params.userId],
    );

    const catRows = await tx.query<{ category: string; cnt: string | number }>(
      `SELECT wr.category, COUNT(*) AS cnt
         FROM work_reports wr
        WHERE ${scopeWhereSql}
        GROUP BY wr.category`,
      scopeValues,
    );
    const byCategory = emptyWorkReportCategoryCounts();
    for (const row of catRows) {
      if (isWorkReportCategory(row.category)) {
        byCategory[row.category] = toNumber(row.cnt);
      }
    }

    const projRows = await tx.query<{ project_name: string; cnt: string | number }>(
      `SELECT wr.project_name, COUNT(*) AS cnt
         FROM work_reports wr
        WHERE ${scopeWhereSql}
          AND wr.project_name IS NOT NULL
          AND wr.project_name <> ''
        GROUP BY wr.project_name
        ORDER BY cnt DESC, wr.project_name ASC
        LIMIT 100`,
      scopeValues,
    );
    const byProject: WorkReportProjectCount[] = projRows.map((row) => ({
      projectName: row.project_name,
      count: toNumber(row.cnt),
    }));
    const byServer = await queryWorkReportServerCounts(tx, scopeWhereSql, scopeValues);

    const groups: WorkReportGroupInfo[] = [];
    if (indexedExtra.byGroup.size > 0) {
      const accessibleOwnerIds = [...indexedExtra.byOwner.keys()];
      const ownerCountRows = accessibleOwnerIds.length > 0
        ? await tx.query<{ user_id: string; cnt: string | number }>(
            `SELECT user_id, COUNT(*) AS cnt
               FROM work_reports
              WHERE user_id = ANY($1::text[])
              GROUP BY user_id`,
            [accessibleOwnerIds],
          )
        : [];
      const countByOwner = new Map<string, number>();
      for (const r of ownerCountRows) {
        countByOwner.set(r.user_id, toNumber(r.cnt));
      }
      for (const [groupId, entries] of indexedExtra.byGroup.entries()) {
        const sample = entries[0]!;
        let groupCount = 0;
        for (const e of entries) {
          groupCount += countByOwner.get(e.ownerUserId) ?? 0;
        }
        groups.push({
          groupId,
          groupName: sample.groupName,
          ...(sample.parentGroupId !== undefined ? { parentGroupId: sample.parentGroupId } : {}),
          ...(sample.groupPath ? { groupPath: sample.groupPath } : {}),
          count: groupCount,
        });
      }
      groups.sort((a, b) => a.groupName.localeCompare(b.groupName));
    }

    const counts: WorkReportCounts = {
      total: toNumber(kpiRow?.total),
      unread: toNumber(kpiRow?.unread),
      needsDecision: toNumber(kpiRow?.needs_decision),
      todayDone: toNumber(kpiRow?.today_done),
      failedOrAttention: toNumber(kpiRow?.failed_or_attention),
      starred: toNumber(kpiRow?.starred),
      byCategory,
      byProject,
      byServer,
    };

    return { items, total, page, pageSize, counts, groups };
  });
}

export async function listWorkReportsForExport(
  db: Database,
  params: {
    userId: string;
    reportIds?: readonly string[];
    filter?: Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst'>;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
    limit?: number;
  },
): Promise<WorkReportRecord[]> {
  const limit = Math.min(
    WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS,
    Math.max(1, Math.trunc(params.limit ?? WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS)),
  );
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  return withWorkReportReadSnapshot(db, async (tx) => {
    const { whereSql, values } = buildWorkReportFilterWhere(
      params.userId,
      {
        ...(params.filter ?? {}),
        restrictServerId: params.restrictServerId,
        restrictSessionName: params.restrictSessionName,
      },
      params.extraAccess,
    );
    const clauses = [whereSql];
    const queryValues = [...values];
    if (params.reportIds && params.reportIds.length > 0) {
      queryValues.push([...new Set(params.reportIds)]);
      clauses.push(`wr.id = ANY($${queryValues.length}::text[])`);
    }
    queryValues.push(limit);
    const rows = await tx.query<WorkReportRow>(
      `SELECT ${WORK_REPORT_COLUMNS}
         FROM work_reports wr
        WHERE ${clauses.join(' AND ')}
        ORDER BY wr.reported_at DESC, wr.id DESC
        LIMIT $${queryValues.length}`,
      queryValues,
    );
    return hydrateRows(tx, params.userId, rows, indexedExtra, params.filter?.groupId);
  });
}

export async function getWorkReport(
  db: Database,
  params: {
    id: string;
    userId: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<WorkReportRecord | null> {
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  return withWorkReportReadSnapshot(db, async (tx) => {
    const allowedOwnerIds = [params.userId, ...indexedExtra.byOwner.keys()];
    const row = allowedOwnerIds.length === 1
      ? await tx.queryOne<WorkReportRow>(
          `SELECT ${WORK_REPORT_COLUMNS}
             FROM work_reports
            WHERE id = $1 AND user_id = $2`,
          [params.id, params.userId],
        )
      : await tx.queryOne<WorkReportRow>(
          `SELECT ${WORK_REPORT_COLUMNS}
             FROM work_reports
            WHERE id = $1 AND user_id = ANY($2::text[])`,
          [params.id, allowedOwnerIds],
        );
    if (!row) return null;
    const [hydrated] = await hydrateRows(tx, params.userId, [row], indexedExtra);
    return hydrated ?? null;
  });
}

export type CreateOrUpsertWorkReportResult =
  | { status: 'ok'; report: WorkReportRecord; created: boolean; updated: boolean }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'deliverable_not_found' }
  | { status: 'deliverable_forbidden' }
  | { status: 'invalid'; message: string };

export async function createOrUpsertWorkReport(
  db: Database,
  params: {
    userId: string;
    input: SubmitWorkReportInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    resetUnreadOnChange?: boolean;
    authorizeEffectiveOrigin?: (ctx: {
      tx: Database;
      serverIds: string[];
      linkedOrigin: { serverId: string; sessionName: string } | null;
    }) => Promise<boolean>;
  },
): Promise<CreateOrUpsertWorkReportResult> {
  const { userId, input } = params;
  const emptyExtra = indexExtraAccess(userId, undefined);

  const runOnce = async (): Promise<CreateOrUpsertWorkReportResult> =>
    db.transaction(async (tx) => {
      let existing: WorkReportRow | null = null;
      let coalesced = false;
      const autoCoalescable = shouldAttemptWorkReportCoalesce(input);
      const now = Date.now();
      await acquireWorkReportCoalesceLock(tx, { userId, input });
      if (input.reportId) {
        existing = await tx.queryOne<WorkReportRow>(
          `SELECT ${WORK_REPORT_COLUMNS}
             FROM work_reports
            WHERE id = $1 AND user_id = $2
            FOR UPDATE`,
          [input.reportId, userId],
        );
        if (!existing) return { status: 'not_found' };
      } else if (input.dedupKey) {
        existing = await tx.queryOne<WorkReportRow>(
          `SELECT ${WORK_REPORT_COLUMNS}
             FROM work_reports
            WHERE user_id = $1 AND dedup_key = $2
            FOR UPDATE`,
          [userId, input.dedupKey],
        );
      }

      if (!existing) {
        const matched = await findCoalesceWorkReportCandidate<WorkReportRow>(tx, {
          userId,
          input,
          columns: WORK_REPORT_COLUMNS,
          now,
        });
        if (matched) {
          existing = matched;
          coalesced = true;
        }
      }

      if (existing) {
        if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
          return { status: 'forbidden' };
        }
        if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
          return { status: 'forbidden' };
        }
      }

      const nextServerId = input.serverId !== undefined
        ? (input.serverId?.trim() || null)
        : (existing?.server_id ?? null);
      const nextSessionName = input.sessionName !== undefined
        ? (input.sessionName?.trim() || null)
        : (existing?.session_name ?? null);

      if (params.restrictServerId && nextServerId !== params.restrictServerId) {
        return { status: 'forbidden' };
      }
      if (params.restrictSessionName && nextSessionName !== params.restrictSessionName) {
        return { status: 'forbidden' };
      }

      if (params.authorizeEffectiveOrigin) {
        const serverIds = [nextServerId, existing?.server_id].filter((s): s is string => Boolean(s));
        const linkedOrigin = nextServerId && nextSessionName
          ? { serverId: nextServerId, sessionName: nextSessionName }
          : null;
        const allowed = await params.authorizeEffectiveOrigin({ tx, serverIds, linkedOrigin });
        if (!allowed) return { status: 'forbidden' };
      }

      const nextDeliverableIds = input.deliverableIds !== undefined
        ? normalizeDeliverableIds(input.deliverableIds)
        : (existing ? parseJsonStringArray(existing.deliverable_ids_json) : []);
      if (!nextDeliverableIds) {
        return { status: 'invalid', message: 'invalid deliverableIds' };
      }
      const delCheck = await verifyDeliverableIdsOwnedByUser(tx, userId, nextDeliverableIds);
      if (!delCheck.ok) {
        return {
          status: delCheck.reason === 'forbidden' ? 'deliverable_forbidden' : 'deliverable_not_found',
        };
      }

      const nextTags = input.tags !== undefined
        ? normalizeWorkReportTags(input.tags)
        : (existing ? parseJsonStringArray(existing.tags_json) : []);
      if (!nextTags) {
        return { status: 'invalid', message: 'invalid tags' };
      }

      const nextStructuredBody = input.structuredBody !== undefined
        ? normalizeWorkReportStructuredBody(input.structuredBody)
        : (existing ? parseStructuredBody(existing.structured_body_json) : {});
      if (!nextStructuredBody) {
        return { status: 'invalid', message: 'invalid structuredBody' };
      }

      const origin = await resolveSessionOrigin(
        tx,
        buildUpsertOriginInput(existing, input, nextServerId, nextSessionName),
      );
      const { serverName: nextServerName, sessionLabel: nextSessionLabel, projectName: nextProjectName, projectDir: nextProjectDir } = origin;
      const nextSourceKind = input.sourceKind ?? (
        existing && isWorkReportSourceKind(existing.source_kind)
          ? existing.source_kind
          : WORK_REPORT_SOURCE_KINDS.MCP
      );
      const nextSourceRef = input.sourceRef !== undefined
        ? (input.sourceRef?.trim() || null)
        : (existing?.source_ref ?? null);
      const nextSubjectKind = input.subjectKind !== undefined
        ? (input.subjectKind?.trim() || null)
        : (existing?.subject_kind ?? null);
      const nextSubjectId = input.subjectId !== undefined
        ? (input.subjectId?.trim() || null)
        : (existing?.subject_id ?? null);
      const nextCategory = input.category ?? (
        existing && isWorkReportCategory(existing.category)
          ? existing.category
          : WORK_REPORT_CATEGORIES.TASK_RESULT
      );
      const nextOutcome = input.outcome ?? (
        existing && isWorkReportOutcome(existing.outcome)
          ? existing.outcome
          : WORK_REPORT_OUTCOMES.SUCCESS
      );
      const nextTitle = input.title !== undefined
        ? input.title.trim()
        : (existing?.title ?? '');
      if (!nextTitle || nextTitle.length > WORK_REPORT_LIMITS.MAX_TITLE_CHARS) {
        return { status: 'invalid', message: 'title is required' };
      }
      const nextSummary = input.summary !== undefined
        ? input.summary.trim()
        : (existing?.summary ?? '');
      if (nextSummary.length > WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS) {
        return { status: 'invalid', message: 'summary too long' };
      }

      const structuredBodyJson = JSON.stringify(nextStructuredBody);
      const deliverableIdsJson = JSON.stringify(nextDeliverableIds);
      const tagsJson = JSON.stringify(nextTags);

      if (!existing) {
        const id = input.reportId?.trim() || `wr_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const starred = Boolean(input.starred);
        const starredAt = starred ? now : null;
        const reviewStatus = input.reviewStatus ?? (
          starred ? WORK_REPORT_REVIEW_STATUSES.STARRED : WORK_REPORT_REVIEW_STATUSES.UNREAD
        );
        const userNote = input.userNote?.trim() ?? '';
        const reportedAt = autoCoalescable
          ? normalizeAutoCoalesceReportedAt(input.reportedAt, now)
          : (typeof input.reportedAt === 'number' && Number.isFinite(input.reportedAt)
              ? Math.trunc(input.reportedAt)
              : now);
        const inserted = await tx.queryOne<WorkReportRow>(
          `INSERT INTO work_reports (
             id, user_id, server_id, server_name, session_name, session_label,
             project_name, project_dir, source_kind, source_ref, subject_kind, subject_id,
             category, outcome, title, summary, structured_body_json, deliverable_ids_json,
             tags_json, dedup_key, review_status, starred, starred_at, user_note,
             reported_at, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11, $12,
             $13, $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23, $24,
             $25, $26, $27
           )
           RETURNING ${WORK_REPORT_COLUMNS}`,
          [
            id,
            userId,
            nextServerId,
            nextServerName,
            nextSessionName,
            nextSessionLabel,
            nextProjectName,
            nextProjectDir,
            nextSourceKind,
            nextSourceRef,
            nextSubjectKind,
            nextSubjectId,
            nextCategory,
            nextOutcome,
            nextTitle,
            nextSummary,
            structuredBodyJson,
            deliverableIdsJson,
            tagsJson,
            input.dedupKey ?? null,
            reviewStatus,
            starred,
            starredAt,
            userNote,
            reportedAt,
            now,
            now,
          ],
        );
        if (!inserted) throw new Error('work_report_insert_missing_row');
        const [hydrated] = await hydrateRows(tx, userId, [inserted], emptyExtra);
        return { status: 'ok', report: hydrated!, created: true, updated: true };
      }

      const contentChanged = (
        existing.title !== nextTitle
        || existing.summary !== nextSummary
        || existing.category !== nextCategory
        || existing.outcome !== nextOutcome
        || existing.structured_body_json !== structuredBodyJson
        || existing.deliverable_ids_json !== deliverableIdsJson
        || existing.tags_json !== tagsJson
        || existing.source_kind !== nextSourceKind
        || (existing.source_ref ?? null) !== nextSourceRef
        || (existing.subject_kind ?? null) !== nextSubjectKind
        || (existing.subject_id ?? null) !== nextSubjectId
        || (existing.project_name ?? null) !== nextProjectName
        || (existing.project_dir ?? null) !== nextProjectDir
        || (existing.server_id ?? null) !== nextServerId
        || (existing.session_name ?? null) !== nextSessionName
        || (existing.session_label ?? null) !== nextSessionLabel
      );

      const nextStarred = input.starred !== undefined ? Boolean(input.starred) : Boolean(existing.starred);
      const nextStarredAt = input.starred !== undefined
        ? (input.starred ? (toNullableNumber(existing.starred_at) ?? now) : null)
        : toNullableNumber(existing.starred_at);
      const nextUserNote = input.userNote !== undefined ? input.userNote.trim() : existing.user_note;
      const metaChanged = nextStarred !== Boolean(existing.starred) || nextUserNote !== existing.user_note;

      let nextReviewStatus = (
        isWorkReportReviewStatus(existing.review_status)
          ? existing.review_status
          : WORK_REPORT_REVIEW_STATUSES.UNREAD
      ) as WorkReportReviewStatus;
      if (input.reviewStatus !== undefined) {
        nextReviewStatus = input.reviewStatus;
      } else if (coalesced) {
        const materialChange =
          existing.outcome !== nextOutcome
          || normalizeWorkReportTitleForCoalesce(existing.title) !== normalizeWorkReportTitleForCoalesce(nextTitle);
        if (materialChange && nextReviewStatus !== WORK_REPORT_REVIEW_STATUSES.STARRED) {
          nextReviewStatus = WORK_REPORT_REVIEW_STATUSES.UNREAD;
        }
      } else if (contentChanged && params.resetUnreadOnChange && nextReviewStatus !== WORK_REPORT_REVIEW_STATUSES.STARRED) {
        nextReviewStatus = WORK_REPORT_REVIEW_STATUSES.UNREAD;
      }
      const reviewChanged = nextReviewStatus !== existing.review_status;

      const incomingReportedAt = autoCoalescable
        ? normalizeAutoCoalesceReportedAt(input.reportedAt, now)
        : (typeof input.reportedAt === 'number' && Number.isFinite(input.reportedAt)
            ? Math.trunc(input.reportedAt)
            : now);
      // Ignore delayed out-of-order reports inside the 24h window so older payloads never overwrite newer cards.
      if (coalesced && incomingReportedAt < toNumber(existing.reported_at)) {
        const [hydrated] = await hydrateRows(tx, userId, [existing], emptyExtra);
        return { status: 'ok', report: hydrated!, created: false, updated: false };
      }

      const nextReportedAt = coalesced
        ? Math.max(toNumber(existing.reported_at), incomingReportedAt)
        : (contentChanged && typeof input.reportedAt === 'number' && Number.isFinite(input.reportedAt)
            ? incomingReportedAt
            : toNumber(existing.reported_at));
      const reportedAtChanged = nextReportedAt !== toNumber(existing.reported_at);

      if (!contentChanged && !metaChanged && !reviewChanged && !reportedAtChanged) {
        const [hydrated] = await hydrateRows(tx, userId, [existing], emptyExtra);
        return { status: 'ok', report: hydrated!, created: false, updated: false };
      }

      const updated = await tx.queryOne<WorkReportRow>(
        `UPDATE work_reports
            SET server_id = $1,
                server_name = $2,
                session_name = $3,
                session_label = $4,
                project_name = $5,
                project_dir = $6,
                source_kind = $7,
                source_ref = $8,
                subject_kind = $9,
                subject_id = $10,
                category = $11,
                outcome = $12,
                title = $13,
                summary = $14,
                structured_body_json = $15,
                deliverable_ids_json = $16,
                tags_json = $17,
                review_status = $18,
                starred = $19,
                starred_at = $20,
                user_note = $21,
                reported_at = $22,
                updated_at = $23
          WHERE id = $24 AND user_id = $25
          RETURNING ${WORK_REPORT_COLUMNS}`,
        [
          nextServerId,
          nextServerName,
          nextSessionName,
          nextSessionLabel,
          nextProjectName,
          nextProjectDir,
          nextSourceKind,
          nextSourceRef,
          nextSubjectKind,
          nextSubjectId,
          nextCategory,
          nextOutcome,
          nextTitle,
          nextSummary,
          structuredBodyJson,
          deliverableIdsJson,
          tagsJson,
          nextReviewStatus,
          nextStarred,
          nextStarredAt,
          nextUserNote,
          nextReportedAt,
          now,
          existing.id,
          userId,
        ],
      );
      if (!updated) return { status: 'not_found' };
      const [hydrated] = await hydrateRows(tx, userId, [updated], emptyExtra);
      return { status: 'ok', report: hydrated!, created: false, updated: true };
    });

  let result: CreateOrUpsertWorkReportResult | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      result = await runOnce();
      break;
    } catch (err) {
      if (isPgUniqueViolation(err) && input.dedupKey && attempt < 2) {
        continue;
      }
      throw err;
    }
  }
  const finalResult = result ?? await runOnce();
  // Fire neutral optional plugin callback strictly AFTER transaction commit.
  if (finalResult.status === 'ok' && finalResult.updated) {
    await notifyEnterpriseWorkReportSaved(db, finalResult.report);
  }
  return finalResult;
}

export type UpdateWorkReportResult =
  | { status: 'ok'; report: WorkReportRecord }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'deliverable_not_found' }
  | { status: 'deliverable_forbidden' }
  | { status: 'invalid'; message: string };

export async function updateWorkReport(
  db: Database,
  params: {
    id: string;
    userId: string;
    patch: UpdateWorkReportInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<UpdateWorkReportResult> {
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  const emptyExtra = indexExtraAccess(params.userId, undefined);
  const txResult = await db.transaction(async (tx): Promise<UpdateWorkReportResult> => {
    const existing = await tx.queryOne<WorkReportRow>(
      `SELECT ${WORK_REPORT_COLUMNS}
         FROM work_reports
        WHERE id = $1 AND user_id = $2
        FOR UPDATE`,
      [params.id, params.userId],
    );
    if (!existing) {
      if (indexedExtra.byOwner.size > 0) {
        const viewerRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM work_reports WHERE id = $1 AND user_id = ANY($2::text[])',
          [params.id, [...indexedExtra.byOwner.keys()]],
        );
        if (viewerRow) return { status: 'forbidden' };
      }
      return { status: 'not_found' };
    }
    if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
      return { status: 'forbidden' };
    }
    if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
      return { status: 'forbidden' };
    }

    const { patch } = params;
    const nextDeliverableIds = patch.deliverableIds !== undefined
      ? normalizeDeliverableIds(patch.deliverableIds)
      : parseJsonStringArray(existing.deliverable_ids_json);
    if (!nextDeliverableIds) {
      return { status: 'invalid', message: 'invalid deliverableIds' };
    }
    if (patch.deliverableIds !== undefined) {
      const delCheck = await verifyDeliverableIdsOwnedByUser(tx, params.userId, nextDeliverableIds);
      if (!delCheck.ok) {
        return {
          status: delCheck.reason === 'forbidden' ? 'deliverable_forbidden' : 'deliverable_not_found',
        };
      }
    }

    const nextTags = patch.tags !== undefined
      ? normalizeWorkReportTags(patch.tags)
      : parseJsonStringArray(existing.tags_json);
    if (!nextTags) {
      return { status: 'invalid', message: 'invalid tags' };
    }

    const nextBody = patch.structuredBody !== undefined
      ? normalizeWorkReportStructuredBody(patch.structuredBody)
      : parseStructuredBody(existing.structured_body_json);
    if (!nextBody) {
      return { status: 'invalid', message: 'invalid structuredBody' };
    }

    const now = Date.now();
    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle || nextTitle.length > WORK_REPORT_LIMITS.MAX_TITLE_CHARS) {
      return { status: 'invalid', message: 'invalid title' };
    }
    const nextSummary = patch.summary !== undefined ? patch.summary.trim() : existing.summary;
    if (nextSummary.length > WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS) {
      return { status: 'invalid', message: 'invalid summary' };
    }
    const nextUserNote = patch.userNote !== undefined ? patch.userNote.trim() : existing.user_note;
    if (nextUserNote.length > WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS) {
      return { status: 'invalid', message: 'invalid userNote' };
    }
    const nextSubjectKind = patch.subjectKind !== undefined
      ? (patch.subjectKind?.trim() || null)
      : existing.subject_kind;
    const nextSubjectId = patch.subjectId !== undefined
      ? (patch.subjectId?.trim() || null)
      : existing.subject_id;
    const nextStarred = patch.starred !== undefined ? patch.starred : Boolean(existing.starred);
    const nextStarredAt = patch.starred !== undefined
      ? (patch.starred ? (toNullableNumber(existing.starred_at) ?? now) : null)
      : toNullableNumber(existing.starred_at);
    let nextReviewStatus = patch.reviewStatus ?? (
      isWorkReportReviewStatus(existing.review_status)
        ? existing.review_status
        : WORK_REPORT_REVIEW_STATUSES.UNREAD
    );
    if (patch.reviewStatus === undefined && patch.starred === true && nextReviewStatus === WORK_REPORT_REVIEW_STATUSES.UNREAD) {
      nextReviewStatus = WORK_REPORT_REVIEW_STATUSES.STARRED;
    } else if (patch.reviewStatus === undefined && patch.starred === false && nextReviewStatus === WORK_REPORT_REVIEW_STATUSES.STARRED) {
      nextReviewStatus = WORK_REPORT_REVIEW_STATUSES.READ;
    }

    const updated = await tx.queryOne<WorkReportRow>(
      `UPDATE work_reports
          SET title = $1,
              summary = $2,
              category = $3,
              outcome = $4,
              subject_kind = $5,
              subject_id = $6,
              structured_body_json = $7,
              deliverable_ids_json = $8,
              tags_json = $9,
              review_status = $10,
              starred = $11,
              starred_at = $12,
              user_note = $13,
              updated_at = $14
        WHERE id = $15 AND user_id = $16
        RETURNING ${WORK_REPORT_COLUMNS}`,
      [
        nextTitle,
        nextSummary,
        patch.category ?? existing.category,
        patch.outcome ?? existing.outcome,
        nextSubjectKind,
        nextSubjectId,
        JSON.stringify(nextBody),
        JSON.stringify(nextDeliverableIds),
        JSON.stringify(nextTags),
        nextReviewStatus,
        nextStarred,
        nextStarredAt,
        nextUserNote,
        now,
        params.id,
        params.userId,
      ],
    );
    if (!updated) return { status: 'not_found' };
    const [hydrated] = await hydrateRows(tx, params.userId, [updated], emptyExtra);
    return { status: 'ok', report: hydrated! };
  });
  if (txResult.status === 'ok') {
    await notifyEnterpriseWorkReportSaved(db, txResult.report);
  }
  return txResult;
}

export async function batchMarkWorkReportsRead(
  db: Database,
  params: {
    userId: string;
    input: BatchMarkWorkReportsReadInput;
    restrictServerId?: string;
    restrictSessionName?: string;
  },
): Promise<{ updatedCount: number }> {
  if (params.input.ids !== undefined && params.input.ids.length === 0) {
    return { updatedCount: 0 };
  }
  // Strictly owner-only: never allow a viewer or scope=all/group filter to mark another user's rows read.
  const { whereSql, values } = buildWorkReportFilterWhere(params.userId, {
    ...(params.input.filter ?? {}),
    ownerOnly: true,
    restrictServerId: params.restrictServerId,
    restrictSessionName: params.restrictSessionName,
  });
  const clauses: string[] = [
    whereSql,
    `wr.review_status = '${WORK_REPORT_REVIEW_STATUSES.UNREAD}'`,
  ];
  const queryValues = [...values];
  if (params.input.ids && params.input.ids.length > 0) {
    queryValues.push([...new Set(params.input.ids)].slice(0, WORK_REPORT_LIMITS.MAX_BATCH_READ_IDS));
    clauses.push(`wr.id = ANY($${queryValues.length}::text[])`);
  }
  if (typeof params.input.beforeTs === 'number' && Number.isFinite(params.input.beforeTs)) {
    queryValues.push(Math.trunc(params.input.beforeTs));
    clauses.push(`wr.reported_at <= $${queryValues.length}`);
  }
  queryValues.push(Date.now());
  const updatedAtIdx = queryValues.length;

  const res = await db.execute(
    `UPDATE work_reports wr
        SET review_status = '${WORK_REPORT_REVIEW_STATUSES.READ}',
            updated_at = $${updatedAtIdx}
      WHERE ${clauses.join(' AND ')}`,
    queryValues,
  );
  return { updatedCount: Number(res.changes ?? 0) };
}

export async function deleteWorkReport(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<'deleted' | 'not_found' | 'forbidden'> {
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  return db.transaction(async (tx) => {
    const existing = await tx.queryOne<{ id: string; server_id: string | null; session_name: string | null }>(
      'SELECT id, server_id, session_name FROM work_reports WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [params.id, params.userId],
    );
    if (!existing) {
      if (indexedExtra.byOwner.size > 0) {
        const viewerRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM work_reports WHERE id = $1 AND user_id = ANY($2::text[])',
          [params.id, [...indexedExtra.byOwner.keys()]],
        );
        if (viewerRow) return 'forbidden';
      }
      return 'not_found';
    }
    if (params.restrictServerId && existing.server_id !== params.restrictServerId) {
      return 'forbidden';
    }
    if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) {
      return 'forbidden';
    }
    await tx.execute('DELETE FROM work_reports WHERE id = $1 AND user_id = $2', [params.id, params.userId]);
    return 'deleted';
  });
}

export { WORK_REPORT_ERRORS };
