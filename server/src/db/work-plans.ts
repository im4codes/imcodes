import { randomUUID } from 'node:crypto';
import {
  escapeLikePattern,
  type DeliverableItem,
  type DeliverableItemKind,
  type DeliverableMediaCategory,
  type DeliverableRecord,
  type DeliverableSource,
} from '../../../shared/deliverables.js';
import {
  WORK_PLAN_CADENCES,
  WORK_PLAN_LIMITS,
  WORK_PLAN_STATUSES,
  WORK_PLAN_STEP_STATUSES,
  WORK_PLAN_SUBJECT_KIND,
  buildWorkPlanExecutionPrompt,
  computeWorkPlanStepCounts,
  emptyWorkPlanFeedbackSummary,
  isWorkPlanCadence,
  isWorkPlanStatus,
  mergeWorkPlanSteps,
  normalizeWorkPlanStepInputs,
  normalizeWorkPlanStepPatch,
  normalizeWorkPlanSteps,
  type MarkWorkPlanExecutedInput,
  type SubmitWorkPlanInput,
  type UpdateWorkPlanInput,
  type WorkPlanCadence,
  type WorkPlanCounts,
  type WorkPlanDetailResponse,
  type WorkPlanFeedbackSummary,
  type WorkPlanListFilter,
  type WorkPlanListResponse,
  type WorkPlanProjectCount,
  type WorkPlanRecord,
  type WorkPlanStatus,
  type WorkPlanStep,
} from '../../../shared/work-plans.js';
import {
  WORK_REPORT_ACCESS_ROLES,
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_VIEW_SCOPES,
  isWorkReportOutcome,
  normalizeDeliverableIds,
  normalizeWorkReportTags,
  type WorkReportGroupInfo,
  type WorkReportOutcome,
  type WorkReportRecord,
} from '../../../shared/work-reports.js';
import type { WorkReportExtraAccessEntry } from '../enterprise-contract.js';
import {
  resolveSessionOrigin,
  resolveSessionOriginsBatch,
  type ResolvedSessionOrigin,
} from '../work-reports/session-origin.js';
import type { Database } from './client.js';
import {
  listWorkReports,
  verifyDeliverableIdsOwnedByUser,
  withWorkReportReadSnapshot,
} from './work-reports.js';

interface WorkPlanRow {
  id: string;
  user_id: string;
  server_id: string | null;
  server_name: string | null;
  session_name: string | null;
  session_label: string | null;
  project_name: string | null;
  project_dir: string | null;
  title: string;
  goal: string;
  cadence: string;
  status: string;
  steps_json: string;
  deliverable_ids_json: string;
  tags_json: string;
  subject_kind: string | null;
  subject_id: string | null;
  dedup_key: string | null;
  starred: boolean | number;
  starred_at: string | number | null;
  user_note: string;
  executed_at: string | number | null;
  completed_at: string | number | null;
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

const WORK_PLAN_COLUMNS = `
  id, user_id, server_id, server_name, session_name, session_label,
  project_name, project_dir, title, goal, cadence, status,
  steps_json, deliverable_ids_json, tags_json, subject_kind, subject_id,
  dedup_key, starred, starred_at, user_note, executed_at, completed_at,
  created_at, updated_at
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

function parseSteps(raw: string | null | undefined): WorkPlanStep[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return normalizeWorkPlanSteps(parsed) ?? [];
  } catch {
    return [];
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
  byOwner: Map<string, WorkReportExtraAccessEntry[]>;
  byGroup: Map<string, WorkReportExtraAccessEntry[]>;
}

function indexExtraAccess(
  callerUserId: string,
  extraAccess: readonly WorkReportExtraAccessEntry[] | undefined,
): IndexedExtraAccess {
  const byOwner = new Map<string, WorkReportExtraAccessEntry[]>();
  const byGroup = new Map<string, WorkReportExtraAccessEntry[]>();
  if (!extraAccess || extraAccess.length === 0) return { byOwner, byGroup };
  const seen = new Set<string>();
  for (const raw of extraAccess) {
    const ownerUserId = raw.ownerUserId?.trim();
    const groupId = raw.groupId?.trim();
    if (!ownerUserId || !groupId || ownerUserId === callerUserId) continue;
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
    const oList = byOwner.get(ownerUserId) ?? [];
    oList.push(entry);
    byOwner.set(ownerUserId, oList);
    const gList = byGroup.get(groupId) ?? [];
    gList.push(entry);
    byGroup.set(groupId, gList);
  }
  return { byOwner, byGroup };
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

async function fetchDeliverablesMapForPlans(
  tx: Database,
  rows: readonly WorkPlanRow[],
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

interface FeedbackRestrictions {
  restrictServerId?: string;
  restrictSessionName?: string;
}

/**
 * Aggregate linked work_reports feedback strictly keyed by `(plan.user_id, plan.id)`
 * so another user reporting with `subject_id = plan.id` can never inject forged feedback,
 * and participant callers only see feedback within their authorized server/session scope.
 */
async function fetchFeedbackSummariesForPlans(
  tx: Database,
  rows: readonly WorkPlanRow[],
  restrictions?: FeedbackRestrictions,
): Promise<Map<string, WorkPlanFeedbackSummary>> {
  const map = new Map<string, WorkPlanFeedbackSummary>();
  if (rows.length === 0) return map;
  const ownerIds = [...new Set(rows.map((r) => r.user_id))];
  const planIds = [...new Set(rows.map((r) => r.id))];
  const values: unknown[] = [WORK_PLAN_SUBJECT_KIND, ownerIds, planIds];
  const extraClauses: string[] = [];
  if (restrictions?.restrictServerId) {
    values.push(restrictions.restrictServerId);
    extraClauses.push(`AND r.server_id = $${values.length}`);
  }
  if (restrictions?.restrictSessionName) {
    values.push(restrictions.restrictSessionName);
    extraClauses.push(`AND r.session_name = $${values.length}`);
  }
  const aggRows = await tx.query<{
    user_id: string;
    subject_id: string;
    report_count: string | number;
    blocked_count: string | number;
    latest_id: string | null;
    latest_title: string | null;
    latest_outcome: string | null;
    latest_reported_at: string | number | null;
  }>(
    `SELECT
       r.user_id,
       r.subject_id,
       COUNT(*) AS report_count,
       COUNT(*) FILTER (WHERE r.outcome = '${WORK_REPORT_OUTCOMES.BLOCKED}' OR r.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}') AS blocked_count,
       (ARRAY_AGG(r.id ORDER BY r.reported_at DESC, r.id DESC))[1] AS latest_id,
       (ARRAY_AGG(r.title ORDER BY r.reported_at DESC, r.id DESC))[1] AS latest_title,
       (ARRAY_AGG(r.outcome ORDER BY r.reported_at DESC, r.id DESC))[1] AS latest_outcome,
       MAX(r.reported_at) AS latest_reported_at
     FROM work_reports r
     WHERE r.subject_kind = $1
       AND r.user_id = ANY($2::text[])
       AND r.subject_id = ANY($3::text[])
       ${extraClauses.join('\n       ')}
     GROUP BY r.user_id, r.subject_id`,
    values,
  );
  for (const agg of aggRows) {
    const rawOutcome = agg.latest_outcome;
    map.set(`${agg.user_id}\0${agg.subject_id}`, {
      reportCount: toNumber(agg.report_count),
      blockedReportCount: toNumber(agg.blocked_count),
      latestReportId: agg.latest_id ?? null,
      latestReportTitle: agg.latest_title ?? null,
      latestReportOutcome: rawOutcome && isWorkReportOutcome(rawOutcome) ? (rawOutcome as WorkReportOutcome) : null,
      latestReportedAt: toNullableNumber(agg.latest_reported_at),
    });
  }
  return map;
}

function toWorkPlanRecord(
  row: WorkPlanRow,
  deliverableMap: Map<string, DeliverableRecord>,
  feedbackMap: Map<string, WorkPlanFeedbackSummary>,
  callerUserId: string,
  indexedExtra: IndexedExtraAccess,
  preferredGroupId?: string,
  origin?: ResolvedSessionOrigin,
): WorkPlanRecord {
  const isOwner = row.user_id === callerUserId;
  const extraMeta = isOwner ? undefined : pickExtraMeta(indexedExtra, row.user_id, preferredGroupId);
  const steps = parseSteps(row.steps_json);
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
    title: row.title,
    goal: row.goal,
    cadence: (isWorkPlanCadence(row.cadence) ? row.cadence : WORK_PLAN_CADENCES.ONE_SHOT) as WorkPlanCadence,
    status: (isWorkPlanStatus(row.status) ? row.status : WORK_PLAN_STATUSES.DRAFT) as WorkPlanStatus,
    steps,
    stepCounts: computeWorkPlanStepCounts(steps),
    deliverableIds,
    linkedDeliverables,
    tags: parseJsonStringArray(row.tags_json),
    subjectKind: row.subject_kind,
    subjectId: row.subject_id,
    dedupKey: row.dedup_key,
    starred: isOwner ? Boolean(row.starred) : false,
    starredAt: isOwner ? toNullableNumber(row.starred_at) : null,
    userNote: isOwner ? row.user_note : '',
    feedbackSummary: feedbackMap.get(`${row.user_id}\0${row.id}`) ?? emptyWorkPlanFeedbackSummary(),
    executedAt: toNullableNumber(row.executed_at),
    completedAt: toNullableNumber(row.completed_at),
    createdAt: toNumber(row.created_at),
    updatedAt: toNumber(row.updated_at),
  };
}

async function hydrateRows(
  tx: Database,
  callerUserId: string,
  rows: readonly WorkPlanRow[],
  indexedExtra: IndexedExtraAccess,
  preferredGroupId?: string,
  restrictions?: FeedbackRestrictions,
): Promise<WorkPlanRecord[]> {
  if (rows.length === 0) return [];
  const [deliverableMap, feedbackMap, origins] = await Promise.all([
    fetchDeliverablesMapForPlans(tx, rows),
    fetchFeedbackSummariesForPlans(tx, rows, restrictions),
    resolveSessionOriginsBatch(tx, rows.map((r) => ({
      serverId: r.server_id,
      serverName: r.server_name,
      sessionName: r.session_name,
      sessionLabel: r.session_label,
      projectName: r.project_name,
      projectDir: r.project_dir,
    }))),
  ]);
  return rows.map((row, idx) =>
    toWorkPlanRecord(row, deliverableMap, feedbackMap, callerUserId, indexedExtra, preferredGroupId, origins[idx]),
  );
}

function buildVisibilityClause(
  callerUserId: string,
  indexedExtra: IndexedExtraAccess,
  options: {
    scope?: WorkPlanListFilter['scope'];
    groupId?: string;
    ownerUserId?: string;
  },
  push: (val: unknown) => string,
): string {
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
    if (!groupEntries || groupEntries.length === 0) return 'FALSE';
    groupOwnerIds = [...new Set(groupEntries.map((e) => e.ownerUserId))];
  }

  let scopeClause: string;
  if (effectiveScope === WORK_REPORT_VIEW_SCOPES.MINE) {
    scopeClause = `wp.user_id = ${push(callerUserId)}`;
  } else if (effectiveScope === WORK_REPORT_VIEW_SCOPES.GROUP) {
    scopeClause = `wp.user_id = ANY(${push(groupOwnerIds!)}::text[])`;
  } else {
    const allOwnerIds = [callerUserId, ...indexedExtra.byOwner.keys()];
    scopeClause = allOwnerIds.length === 1
      ? `wp.user_id = ${push(callerUserId)}`
      : `wp.user_id = ANY(${push(allOwnerIds)}::text[])`;
  }

  if (targetOwner) {
    return `(${scopeClause} AND wp.user_id = ${push(targetOwner)})`;
  }
  return scopeClause;
}

export async function listWorkPlans(
  db: Database,
  params: WorkPlanListFilter & {
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<WorkPlanListResponse> {
  const page = Math.max(1, Math.trunc(params.page ?? 1));
  const pageSize = Math.min(
    WORK_PLAN_LIMITS.MAX_PAGE_SIZE,
    Math.max(1, Math.trunc(params.pageSize ?? WORK_PLAN_LIMITS.DEFAULT_PAGE_SIZE)),
  );
  const offset = (page - 1) * pageSize;
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);

  return withWorkReportReadSnapshot(db, async (tx) => {
    const scopeValues: unknown[] = [];
    const pushScope = (val: unknown): string => {
      scopeValues.push(val);
      return `$${scopeValues.length}`;
    };
    const scopeClauses: string[] = [
      buildVisibilityClause(params.userId, indexedExtra, params, pushScope),
    ];
    if (params.restrictServerId) {
      scopeClauses.push(`wp.server_id = ${pushScope(params.restrictServerId)}`);
    }
    if (params.restrictSessionName) {
      scopeClauses.push(`wp.session_name = ${pushScope(params.restrictSessionName)}`);
    }
    const scopeWhereSql = scopeClauses.join(' AND ');

    const clauses: string[] = [...scopeClauses];
    const values: unknown[] = [...scopeValues];
    const push = (val: unknown): string => {
      values.push(val);
      return `$${values.length}`;
    };

    if (params.status) clauses.push(`wp.status = ${push(params.status)}`);
    if (params.cadence) clauses.push(`wp.cadence = ${push(params.cadence)}`);
    if (params.starredOnly) clauses.push(`(wp.user_id = ${push(params.userId)} AND wp.starred = TRUE)`);
    if (params.serverId && !params.restrictServerId) clauses.push(`wp.server_id = ${push(params.serverId)}`);
    if (params.projectName) clauses.push(`wp.project_name = ${push(params.projectName)}`);

    const trimmedQuery = params.q?.trim() ?? '';
    if (trimmedQuery) {
      const pattern = push(`%${escapeLikePattern(trimmedQuery)}%`);
      const callerParam = push(params.userId);
      clauses.push(`(
        wp.title ILIKE ${pattern} ESCAPE '\\'
        OR wp.goal ILIKE ${pattern} ESCAPE '\\'
        OR work_plan_steps_match_ilike(wp.steps_json, ${pattern})
        OR work_plan_tags_match_ilike(wp.tags_json, ${pattern})
        OR COALESCE(wp.project_name, '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE(wp.session_label, '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE(wp.session_name, '') ILIKE ${pattern} ESCAPE '\\'
        OR COALESCE(wp.server_name, '') ILIKE ${pattern} ESCAPE '\\'
        OR (wp.user_id = ${callerParam} AND wp.user_note ILIKE ${pattern} ESCAPE '\\')
      )`);
    }

    const whereSql = clauses.join(' AND ');
    const countRow = await tx.queryOne<{ cnt: string | number }>(
      `SELECT COUNT(*) AS cnt FROM work_plans wp WHERE ${whereSql}`,
      values,
    );
    const total = toNumber(countRow?.cnt);

    const orderBy = params.starredFirst
      ? 'wp.starred DESC, wp.starred_at DESC NULLS LAST, wp.updated_at DESC, wp.id DESC'
      : 'wp.updated_at DESC, wp.id DESC';
    const pagedValues = [...values, pageSize, offset];
    const rows = await tx.query<WorkPlanRow>(
      `SELECT ${WORK_PLAN_COLUMNS}
         FROM work_plans wp
        WHERE ${whereSql}
        ORDER BY ${orderBy}
        LIMIT $${pagedValues.length - 1} OFFSET $${pagedValues.length}`,
      pagedValues,
    );
    const items = await hydrateRows(
      tx,
      params.userId,
      rows,
      indexedExtra,
      params.groupId,
      { restrictServerId: params.restrictServerId, restrictSessionName: params.restrictSessionName },
    );

    const callerParam = scopeValues.length + 1;
    const kpiRow = await tx.queryOne<{
      total: string | number;
      draft: string | number;
      proposed: string | number;
      active: string | number;
      paused: string | number;
      completed: string | number;
      cancelled: string | number;
      starred: string | number;
    }>(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.DRAFT}') AS draft,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.PROPOSED}') AS proposed,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.ACTIVE}') AS active,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.PAUSED}') AS paused,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.COMPLETED}') AS completed,
         COUNT(*) FILTER (WHERE wp.status = '${WORK_PLAN_STATUSES.CANCELLED}') AS cancelled,
         COUNT(*) FILTER (WHERE wp.user_id = $${callerParam} AND wp.starred = TRUE) AS starred
       FROM work_plans wp
       WHERE ${scopeWhereSql}`,
      [...scopeValues, params.userId],
    );

    const projRows = await tx.query<{ project_name: string; cnt: string | number }>(
      `SELECT wp.project_name, COUNT(*) AS cnt
         FROM work_plans wp
        WHERE ${scopeWhereSql}
          AND wp.project_name IS NOT NULL
          AND wp.project_name <> ''
        GROUP BY wp.project_name
        ORDER BY cnt DESC, wp.project_name ASC
        LIMIT 100`,
      scopeValues,
    );
    const byProject: WorkPlanProjectCount[] = projRows.map((r) => ({
      projectName: r.project_name,
      count: toNumber(r.cnt),
    }));

    const groups: WorkReportGroupInfo[] = [];
    if (indexedExtra.byGroup.size > 0) {
      const accessibleOwnerIds = [...indexedExtra.byOwner.keys()];
      const ownerCounts = accessibleOwnerIds.length > 0
        ? await tx.query<{ user_id: string; cnt: string | number }>(
            'SELECT user_id, COUNT(*) AS cnt FROM work_plans WHERE user_id = ANY($1::text[]) GROUP BY user_id',
            [accessibleOwnerIds],
          )
        : [];
      const countByOwner = new Map<string, number>();
      for (const r of ownerCounts) countByOwner.set(r.user_id, toNumber(r.cnt));
      for (const [groupId, entries] of indexedExtra.byGroup.entries()) {
        const sample = entries[0]!;
        let groupCount = 0;
        for (const e of entries) groupCount += countByOwner.get(e.ownerUserId) ?? 0;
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

    const counts: WorkPlanCounts = {
      total: toNumber(kpiRow?.total),
      draft: toNumber(kpiRow?.draft),
      proposed: toNumber(kpiRow?.proposed),
      active: toNumber(kpiRow?.active),
      paused: toNumber(kpiRow?.paused),
      completed: toNumber(kpiRow?.completed),
      cancelled: toNumber(kpiRow?.cancelled),
      starred: toNumber(kpiRow?.starred),
      byProject,
    };

    return { items, total, page, pageSize, counts, groups };
  });
}

export type GetWorkPlanAccessResult =
  | { status: 'ok'; detail: WorkPlanDetailResponse }
  | { status: 'not_found' }
  | { status: 'forbidden' };

export async function getWorkPlanAccessResult(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<GetWorkPlanAccessResult> {
  const restrictions: FeedbackRestrictions = {
    restrictServerId: params.restrictServerId,
    restrictSessionName: params.restrictSessionName,
  };
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  const lookup = await withWorkReportReadSnapshot(db, async (tx): Promise<
    | { status: 'ok'; plan: WorkPlanRecord }
    | { status: 'not_found' }
    | { status: 'forbidden' }
  > => {
    const allowedOwnerIds = [params.userId, ...indexedExtra.byOwner.keys()];
    const row = allowedOwnerIds.length === 1
      ? await tx.queryOne<WorkPlanRow>(
          `SELECT ${WORK_PLAN_COLUMNS} FROM work_plans WHERE id = $1 AND user_id = $2`,
          [params.id, params.userId],
        )
      : await tx.queryOne<WorkPlanRow>(
          `SELECT ${WORK_PLAN_COLUMNS} FROM work_plans WHERE id = $1 AND user_id = ANY($2::text[])`,
          [params.id, allowedOwnerIds],
        );
    if (!row) return { status: 'not_found' };
    if (params.restrictServerId && row.server_id !== params.restrictServerId) {
      return { status: 'forbidden' };
    }
    if (params.restrictSessionName && row.session_name !== params.restrictSessionName) {
      return { status: 'forbidden' };
    }
    const [hydrated] = await hydrateRows(tx, params.userId, [row], indexedExtra, undefined, restrictions);
    return hydrated ? { status: 'ok', plan: hydrated } : { status: 'not_found' };
  });
  if (lookup.status !== 'ok') return lookup;

  const isOwner = lookup.plan.ownerUserId === params.userId;
  const feedbackList = await listWorkReports(db, {
    userId: params.userId,
    scope: isOwner ? WORK_REPORT_VIEW_SCOPES.MINE : WORK_REPORT_VIEW_SCOPES.ALL,
    ownerUserId: lookup.plan.ownerUserId,
    subjectKind: WORK_PLAN_SUBJECT_KIND,
    subjectId: lookup.plan.id,
    restrictServerId: params.restrictServerId,
    restrictSessionName: params.restrictSessionName,
    page: 1,
    pageSize: WORK_PLAN_LIMITS.MAX_FEEDBACK_REPORTS,
    extraAccess: params.extraAccess,
  });
  return {
    status: 'ok',
    detail: {
      plan: lookup.plan,
      feedbackReports: feedbackList.items as WorkReportRecord[],
    },
  };
}

export async function getWorkPlan(
  db: Database,
  params: {
    id: string;
    userId: string;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<WorkPlanDetailResponse | null> {
  const res = await getWorkPlanAccessResult(db, params);
  return res.status === 'ok' ? res.detail : null;
}

export type CreateOrUpsertWorkPlanResult =
  | { status: 'ok'; plan: WorkPlanRecord; created: boolean; updated: boolean }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'deliverable_not_found' }
  | { status: 'deliverable_forbidden' }
  | { status: 'invalid'; message: string };

export async function createOrUpsertWorkPlan(
  db: Database,
  params: {
    userId: string;
    input: SubmitWorkPlanInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    authorizeEffectiveOrigin?: (ctx: {
      tx: Database;
      serverIds: string[];
      linkedOrigin: { serverId: string; sessionName: string } | null;
    }) => Promise<boolean>;
  },
): Promise<CreateOrUpsertWorkPlanResult> {
  const { userId, input } = params;
  const emptyExtra = indexExtraAccess(userId, undefined);

  const runOnce = async (): Promise<CreateOrUpsertWorkPlanResult> =>
    db.transaction(async (tx) => {
      let existing: WorkPlanRow | null = null;
      if (input.planId) {
        existing = await tx.queryOne<WorkPlanRow>(
          `SELECT ${WORK_PLAN_COLUMNS} FROM work_plans WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [input.planId, userId],
        );
        if (!existing) return { status: 'not_found' };
      } else if (input.dedupKey) {
        existing = await tx.queryOne<WorkPlanRow>(
          `SELECT ${WORK_PLAN_COLUMNS} FROM work_plans WHERE user_id = $1 AND dedup_key = $2 FOR UPDATE`,
          [userId, input.dedupKey],
        );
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
        if (!await params.authorizeEffectiveOrigin({ tx, serverIds, linkedOrigin })) {
          return { status: 'forbidden' };
        }
      }

      const nextDeliverableIds = input.deliverableIds !== undefined
        ? normalizeDeliverableIds(input.deliverableIds)
        : (existing ? parseJsonStringArray(existing.deliverable_ids_json) : []);
      if (!nextDeliverableIds) return { status: 'invalid', message: 'invalid deliverableIds' };
      const delCheck = await verifyDeliverableIdsOwnedByUser(tx, userId, nextDeliverableIds);
      if (!delCheck.ok) {
        return { status: delCheck.reason === 'forbidden' ? 'deliverable_forbidden' : 'deliverable_not_found' };
      }

      const nextTags = input.tags !== undefined
        ? normalizeWorkReportTags(input.tags)
        : (existing ? parseJsonStringArray(existing.tags_json) : []);
      if (!nextTags) return { status: 'invalid', message: 'invalid tags' };

      const existingSteps = existing ? parseSteps(existing.steps_json) : [];
      let nextSteps: WorkPlanStep[];
      if (input.steps !== undefined) {
        const parsedStepInputs = normalizeWorkPlanStepInputs(input.steps);
        if (!parsedStepInputs) return { status: 'invalid', message: 'invalid steps' };
        nextSteps = mergeWorkPlanSteps(existingSteps, parsedStepInputs);
      } else {
        nextSteps = existingSteps;
      }

      const nextTitle = input.title !== undefined ? input.title.trim() : (existing?.title ?? '');
      if (!nextTitle || nextTitle.length > WORK_PLAN_LIMITS.MAX_TITLE_CHARS) {
        return { status: 'invalid', message: 'title is required' };
      }
      const nextGoal = input.goal !== undefined ? input.goal.trim() : (existing?.goal ?? '');
      if (nextGoal.length > WORK_PLAN_LIMITS.MAX_GOAL_CHARS) {
        return { status: 'invalid', message: 'goal too long' };
      }

      const origin = await resolveSessionOrigin(tx, {
        serverId: nextServerId,
        serverName: input.serverName !== undefined ? (input.serverName?.trim() || null) : (existing?.server_name ?? null),
        sessionName: nextSessionName,
        sessionLabel: input.sessionLabel !== undefined ? (input.sessionLabel?.trim() || null) : (existing?.session_label ?? null),
        projectName: input.projectName !== undefined ? (input.projectName?.trim() || null) : (existing?.project_name ?? null),
        projectDir: input.projectDir !== undefined ? (input.projectDir?.trim() || null) : (existing?.project_dir ?? null),
      });
      const { serverName: nextServerName, sessionLabel: nextSessionLabel, projectName: nextProjectName, projectDir: nextProjectDir } = origin;
      const nextSubjectKind = input.subjectKind !== undefined
        ? (input.subjectKind?.trim() || null)
        : (existing?.subject_kind ?? null);
      const nextSubjectId = input.subjectId !== undefined
        ? (input.subjectId?.trim() || null)
        : (existing?.subject_id ?? null);
      const nextCadence = input.cadence ?? (
        existing && isWorkPlanCadence(existing.cadence) ? existing.cadence : WORK_PLAN_CADENCES.ONE_SHOT
      );
      const nextStatus = input.status ?? (
        existing && isWorkPlanStatus(existing.status) ? existing.status : WORK_PLAN_STATUSES.DRAFT
      );

      const stepsJson = JSON.stringify(nextSteps);
      const deliverableIdsJson = JSON.stringify(nextDeliverableIds);
      const tagsJson = JSON.stringify(nextTags);
      const now = Date.now();

      if (!existing) {
        const id = input.planId?.trim() || `wp_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        const starred = Boolean(input.starred);
        const starredAt = starred ? now : null;
        const userNote = input.userNote?.trim() ?? '';
        const executedAt = nextStatus === WORK_PLAN_STATUSES.ACTIVE ? now : null;
        const completedAt = nextStatus === WORK_PLAN_STATUSES.COMPLETED ? now : null;
        const inserted = await tx.queryOne<WorkPlanRow>(
          `INSERT INTO work_plans (
             id, user_id, server_id, server_name, session_name, session_label,
             project_name, project_dir, title, goal, cadence, status,
             steps_json, deliverable_ids_json, tags_json, subject_kind, subject_id,
             dedup_key, starred, starred_at, user_note, executed_at, completed_at,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11, $12,
             $13, $14, $15, $16, $17,
             $18, $19, $20, $21, $22, $23,
             $24, $25
           )
           RETURNING ${WORK_PLAN_COLUMNS}`,
          [
            id, userId, nextServerId, nextServerName, nextSessionName, nextSessionLabel,
            nextProjectName, nextProjectDir, nextTitle, nextGoal, nextCadence, nextStatus,
            stepsJson, deliverableIdsJson, tagsJson, nextSubjectKind, nextSubjectId,
            input.dedupKey ?? null, starred, starredAt, userNote, executedAt, completedAt,
            now, now,
          ],
        );
        if (!inserted) throw new Error('work_plan_insert_missing_row');
        const [hydrated] = await hydrateRows(tx, userId, [inserted], emptyExtra, undefined, {
          restrictServerId: params.restrictServerId,
          restrictSessionName: params.restrictSessionName,
        });
        return { status: 'ok', plan: hydrated!, created: true, updated: true };
      }

      const contentChanged = (
        existing.title !== nextTitle
        || existing.goal !== nextGoal
        || existing.cadence !== nextCadence
        || existing.status !== nextStatus
        || existing.steps_json !== stepsJson
        || existing.deliverable_ids_json !== deliverableIdsJson
        || existing.tags_json !== tagsJson
        || (existing.subject_kind ?? null) !== nextSubjectKind
        || (existing.subject_id ?? null) !== nextSubjectId
        || (existing.server_id ?? null) !== nextServerId
        || (existing.session_name ?? null) !== nextSessionName
        || (existing.session_label ?? null) !== nextSessionLabel
        || (existing.project_name ?? null) !== nextProjectName
        || (existing.project_dir ?? null) !== nextProjectDir
      );
      const nextStarred = input.starred !== undefined ? Boolean(input.starred) : Boolean(existing.starred);
      const nextStarredAt = input.starred !== undefined
        ? (input.starred ? (toNullableNumber(existing.starred_at) ?? now) : null)
        : toNullableNumber(existing.starred_at);
      const nextUserNote = input.userNote !== undefined ? input.userNote.trim() : existing.user_note;
      const metaChanged = nextStarred !== Boolean(existing.starred) || nextUserNote !== existing.user_note;

      if (!contentChanged && !metaChanged) {
        const [hydrated] = await hydrateRows(tx, userId, [existing], emptyExtra, undefined, {
          restrictServerId: params.restrictServerId,
          restrictSessionName: params.restrictSessionName,
        });
        return { status: 'ok', plan: hydrated!, created: false, updated: false };
      }

      const nextExecutedAt = nextStatus === WORK_PLAN_STATUSES.ACTIVE
        ? (toNullableNumber(existing.executed_at) ?? now)
        : toNullableNumber(existing.executed_at);
      const nextCompletedAt = nextStatus === WORK_PLAN_STATUSES.COMPLETED
        ? (toNullableNumber(existing.completed_at) ?? now)
        : (existing.status === WORK_PLAN_STATUSES.COMPLETED ? null : toNullableNumber(existing.completed_at));

      const updated = await tx.queryOne<WorkPlanRow>(
        `UPDATE work_plans
            SET server_id = $1,
                server_name = $2,
                session_name = $3,
                session_label = $4,
                project_name = $5,
                project_dir = $6,
                title = $7,
                goal = $8,
                cadence = $9,
                status = $10,
                steps_json = $11,
                deliverable_ids_json = $12,
                tags_json = $13,
                subject_kind = $14,
                subject_id = $15,
                starred = $16,
                starred_at = $17,
                user_note = $18,
                executed_at = $19,
                completed_at = $20,
                updated_at = $21
          WHERE id = $22 AND user_id = $23
          RETURNING ${WORK_PLAN_COLUMNS}`,
        [
          nextServerId, nextServerName, nextSessionName, nextSessionLabel,
          nextProjectName, nextProjectDir, nextTitle, nextGoal, nextCadence, nextStatus,
          stepsJson, deliverableIdsJson, tagsJson, nextSubjectKind, nextSubjectId,
          nextStarred, nextStarredAt, nextUserNote, nextExecutedAt, nextCompletedAt,
          now, existing.id, userId,
        ],
      );
      if (!updated) return { status: 'not_found' };
      const [hydrated] = await hydrateRows(tx, userId, [updated], emptyExtra, undefined, {
        restrictServerId: params.restrictServerId,
        restrictSessionName: params.restrictSessionName,
      });
      return { status: 'ok', plan: hydrated!, created: false, updated: true };
    });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await runOnce();
    } catch (err) {
      if (isPgUniqueViolation(err) && input.dedupKey && attempt < 2) continue;
      throw err;
    }
  }
  return runOnce();
}

export type UpdateWorkPlanResult =
  | { status: 'ok'; plan: WorkPlanRecord }
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | { status: 'deliverable_not_found' }
  | { status: 'deliverable_forbidden' }
  | { status: 'invalid'; message: string };

export async function updateWorkPlan(
  db: Database,
  params: {
    id: string;
    userId: string;
    patch: UpdateWorkPlanInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<UpdateWorkPlanResult> {
  const indexedExtra = indexExtraAccess(params.userId, params.extraAccess);
  const emptyExtra = indexExtraAccess(params.userId, undefined);
  return db.transaction(async (tx) => {
    const existing = await tx.queryOne<WorkPlanRow>(
      `SELECT ${WORK_PLAN_COLUMNS} FROM work_plans WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [params.id, params.userId],
    );
    if (!existing) {
      if (indexedExtra.byOwner.size > 0) {
        const viewerRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM work_plans WHERE id = $1 AND user_id = ANY($2::text[])',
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
    if (!nextDeliverableIds) return { status: 'invalid', message: 'invalid deliverableIds' };
    if (patch.deliverableIds !== undefined) {
      const delCheck = await verifyDeliverableIdsOwnedByUser(tx, params.userId, nextDeliverableIds);
      if (!delCheck.ok) {
        return { status: delCheck.reason === 'forbidden' ? 'deliverable_forbidden' : 'deliverable_not_found' };
      }
    }

    const nextTags = patch.tags !== undefined
      ? normalizeWorkReportTags(patch.tags)
      : parseJsonStringArray(existing.tags_json);
    if (!nextTags) return { status: 'invalid', message: 'invalid tags' };

    let nextSteps: WorkPlanStep[];
    const existingSteps = parseSteps(existing.steps_json);
    if (patch.steps !== undefined) {
      const parsedInputs = normalizeWorkPlanStepInputs(patch.steps);
      if (!parsedInputs) return { status: 'invalid', message: 'invalid steps' };
      nextSteps = mergeWorkPlanSteps(existingSteps, parsedInputs);
    } else {
      nextSteps = existingSteps;
    }

    if (patch.stepPatch !== undefined) {
      const sp = normalizeWorkPlanStepPatch(patch.stepPatch);
      if (!sp) return { status: 'invalid', message: 'invalid stepPatch' };
      const idx = nextSteps.findIndex((s) => s.id === sp.stepId);
      if (idx >= 0) {
        const current = nextSteps[idx]!;
        nextSteps[idx] = {
          ...current,
          ...(sp.title !== undefined ? { title: sp.title } : {}),
          ...(sp.detail !== undefined ? { detail: sp.detail } : {}),
          ...(sp.note !== undefined ? { note: sp.note } : {}),
          ...(sp.status !== undefined ? { status: sp.status } : {}),
        };
      } else {
        if (!sp.title) return { status: 'invalid', message: 'stepPatch.title is required for new step' };
        if (nextSteps.length >= WORK_PLAN_LIMITS.MAX_STEPS) {
          return { status: 'invalid', message: 'steps limit exceeded' };
        }
        nextSteps.push({
          id: sp.stepId,
          title: sp.title,
          status: sp.status ?? WORK_PLAN_STEP_STATUSES.PENDING,
          ...(sp.detail ? { detail: sp.detail } : {}),
          ...(sp.note ? { note: sp.note } : {}),
        });
      }
    }

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle || nextTitle.length > WORK_PLAN_LIMITS.MAX_TITLE_CHARS) {
      return { status: 'invalid', message: 'invalid title' };
    }
    const nextGoal = patch.goal !== undefined ? patch.goal.trim() : existing.goal;
    if (nextGoal.length > WORK_PLAN_LIMITS.MAX_GOAL_CHARS) {
      return { status: 'invalid', message: 'invalid goal' };
    }
    const nextUserNote = patch.userNote !== undefined ? patch.userNote.trim() : existing.user_note;
    if (nextUserNote.length > WORK_PLAN_LIMITS.MAX_USER_NOTE_CHARS) {
      return { status: 'invalid', message: 'invalid userNote' };
    }
    const nextSubjectKind = patch.subjectKind !== undefined
      ? (patch.subjectKind?.trim() || null)
      : existing.subject_kind;
    const nextSubjectId = patch.subjectId !== undefined
      ? (patch.subjectId?.trim() || null)
      : existing.subject_id;
    const now = Date.now();
    const nextStatus = patch.status ?? (isWorkPlanStatus(existing.status) ? existing.status : WORK_PLAN_STATUSES.DRAFT);
    const nextStarred = patch.starred !== undefined ? patch.starred : Boolean(existing.starred);
    const nextStarredAt = patch.starred !== undefined
      ? (patch.starred ? (toNullableNumber(existing.starred_at) ?? now) : null)
      : toNullableNumber(existing.starred_at);
    const nextExecutedAt = nextStatus === WORK_PLAN_STATUSES.ACTIVE
      ? (toNullableNumber(existing.executed_at) ?? now)
      : toNullableNumber(existing.executed_at);
    const nextCompletedAt = nextStatus === WORK_PLAN_STATUSES.COMPLETED
      ? (toNullableNumber(existing.completed_at) ?? now)
      : (existing.status === WORK_PLAN_STATUSES.COMPLETED
        ? null
        : toNullableNumber(existing.completed_at));

    const updated = await tx.queryOne<WorkPlanRow>(
      `UPDATE work_plans
          SET title = $1,
              goal = $2,
              cadence = $3,
              status = $4,
              steps_json = $5,
              deliverable_ids_json = $6,
              tags_json = $7,
              subject_kind = $8,
              subject_id = $9,
              starred = $10,
              starred_at = $11,
              user_note = $12,
              executed_at = $13,
              completed_at = $14,
              updated_at = $15
        WHERE id = $16 AND user_id = $17
        RETURNING ${WORK_PLAN_COLUMNS}`,
      [
        nextTitle, nextGoal, patch.cadence ?? existing.cadence, nextStatus,
        JSON.stringify(nextSteps), JSON.stringify(nextDeliverableIds), JSON.stringify(nextTags),
        nextSubjectKind, nextSubjectId, nextStarred, nextStarredAt, nextUserNote,
        nextExecutedAt, nextCompletedAt, now, params.id, params.userId,
      ],
    );
    if (!updated) return { status: 'not_found' };
    const [hydrated] = await hydrateRows(tx, params.userId, [updated], emptyExtra, undefined, {
      restrictServerId: params.restrictServerId,
      restrictSessionName: params.restrictSessionName,
    });
    return { status: 'ok', plan: hydrated! };
  });
}

export async function markWorkPlanExecuted(
  db: Database,
  params: {
    id: string;
    userId: string;
    input: MarkWorkPlanExecutedInput;
    restrictServerId?: string;
    restrictSessionName?: string;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
  },
): Promise<{ status: 'ok'; plan: WorkPlanRecord; executionPrompt: string } | { status: 'not_found' | 'forbidden' } | { status: 'invalid'; message: string }> {
  const stepPatch = params.input.stepId
    ? { stepId: params.input.stepId, status: WORK_PLAN_STEP_STATUSES.IN_PROGRESS }
    : undefined;
  const res = await updateWorkPlan(db, {
    id: params.id,
    userId: params.userId,
    patch: {
      status: WORK_PLAN_STATUSES.ACTIVE,
      ...(stepPatch ? { stepPatch } : {}),
    },
    restrictServerId: params.restrictServerId,
    restrictSessionName: params.restrictSessionName,
    extraAccess: params.extraAccess,
  });
  if (res.status === 'not_found' || res.status === 'forbidden') return res;
  if (res.status !== 'ok') return { status: 'invalid', message: res.status };
  return {
    status: 'ok',
    plan: res.plan,
    executionPrompt: buildWorkPlanExecutionPrompt(res.plan, params.input),
  };
}

export async function deleteWorkPlan(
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
      'SELECT id, server_id, session_name FROM work_plans WHERE id = $1 AND user_id = $2 FOR UPDATE',
      [params.id, params.userId],
    );
    if (!existing) {
      if (indexedExtra.byOwner.size > 0) {
        const viewerRow = await tx.queryOne<{ id: string }>(
          'SELECT id FROM work_plans WHERE id = $1 AND user_id = ANY($2::text[])',
          [params.id, [...indexedExtra.byOwner.keys()]],
        );
        if (viewerRow) return 'forbidden';
      }
      return 'not_found';
    }
    if (params.restrictServerId && existing.server_id !== params.restrictServerId) return 'forbidden';
    if (params.restrictSessionName && existing.session_name !== params.restrictSessionName) return 'forbidden';
    await tx.execute('DELETE FROM work_plans WHERE id = $1 AND user_id = $2', [params.id, params.userId]);
    return 'deleted';
  });
}
