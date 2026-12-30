import { Hono } from 'hono';
import {
  WORK_REPORTS_SUBPATH,
  WORK_REPORT_ERRORS,
  WORK_REPORT_EXPORT_FORMATS,
  WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX,
  WORK_REPORT_LIMITS,
  WORK_REPORT_SOURCE_KINDS,
  clampTzOffsetMinutes,
  formatWorkReportsMarkdown,
  hasUnsafeJsonbCodeUnit,
  isValidWorkReportServerFilterKey,
  isWorkReportCategory,
  isWorkReportDigestPeriod,
  isWorkReportOutcome,
  isWorkReportReviewStatus,
  isWorkReportSourceKind,
  isWorkReportViewScope,
  normalizeDeliverableIds,
  normalizeWorkReportStructuredBody,
  normalizeWorkReportTags,
  parseHistoricalServerFilterKey,
  sanitizeWorkReportExportFilename,
  type BatchMarkWorkReportsReadInput,
  type ExportWorkReportsCloudDocInput,
  type GenerateWorkReportDigestInput,
  type SubmitWorkReportInput,
  type UpdateWorkReportInput,
  type WorkReportListFilter,
} from '../../../shared/work-reports.js';
import {
  batchMarkWorkReportsRead,
  createOrUpsertWorkReport,
  deleteWorkReport,
  getWorkReport,
  listWorkReports,
  listWorkReportsForExport,
  updateWorkReport,
} from '../db/work-reports.js';
import { resolveEnterpriseWorkReportExtraAccess } from '../enterprise-host.js';
import type { Env } from '../env.js';
import { requireAuth, resolveServerRole } from '../security/authorization.js';
import {
  daemonScopeFailure,
  resolveDaemonCallerAuthority,
  type DaemonCallerAuthority,
} from '../security/daemon-scope.js';
import type { CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { dispatchWorkReportToChannels } from '../channels/notifications.js';
import { exportWorkReportsToCloudDoc, generateWorkReportDigest } from '../work-reports/digest.js';
import { classifyInternalSupervisionReportNoise } from '../work-reports/submission-guard.js';
import { authorizeTimelineSession } from './timeline-session-access.js';

function readOptionalBoundedString(
  raw: unknown,
  maxLen: number,
  allowNull = false,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null) return allowNull ? { ok: true, value: null } : { ok: false };
  if (typeof raw !== 'string') return { ok: false };
  if (hasUnsafeJsonbCodeUnit(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) return { ok: false };
  return { ok: true, value: trimmed || (allowNull ? null : '') };
}

function readOptionalTimestamp(raw: unknown): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(num) || num < 0) return { ok: false };
  return { ok: true, value: num };
}

function readOptionalBooleanQuery(raw: string | undefined): { ok: true; value: boolean | undefined } | { ok: false } {
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined };
  const norm = raw.trim().toLowerCase();
  if (norm === 'true' || norm === '1') return { ok: true, value: true };
  if (norm === 'false' || norm === '0') return { ok: true, value: false };
  return { ok: false };
}

function readId(raw: string | undefined): string | null {
  const id = raw?.trim() ?? '';
  return id && id.length <= WORK_REPORT_LIMITS.MAX_ID_CHARS ? id : null;
}

const MAX_SERVER_FILTER_KEY_CHARS =
  WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX.length + WORK_REPORT_LIMITS.MAX_SERVER_NAME_CHARS;

function isParticipantServerFilterForbidden(
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverId: string | undefined,
): boolean {
  if (!serverId || authority.kind !== 'participant_daemon') return false;
  return serverId !== authority.sourceServerId;
}

async function authorizeReferencedServers(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverIds: Iterable<string | null | undefined>,
): Promise<boolean> {
  const unique = new Set<string>();
  for (const sid of serverIds) {
    const trimmed = sid?.trim();
    if (trimmed) unique.add(trimmed);
  }
  for (const serverId of unique) {
    if (authority.kind === 'participant_daemon') {
      if (serverId !== authority.sourceServerId) return false;
      continue;
    }
    const role = await resolveServerRole(db, serverId, authority.actorUserId);
    if (role === 'none') return false;
  }
  return true;
}

async function authorizeLinkedSession(
  db: Env['DB'],
  authority: Extract<DaemonCallerAuthority, { ok: true }>,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): Promise<boolean> {
  const sid = serverId?.trim();
  const sess = sessionName?.trim();
  if (!sid || !sess) return true;
  if (authority.kind === 'participant_daemon') {
    if (sid !== authority.sourceServerId) return false;
    if (authority.claims.shareTarget.kind !== 'server' && sess !== authority.claims.sessionName) {
      return false;
    }
  }
  const access = await authorizeTimelineSession(db, {
    serverId: sid,
    userId: authority.actorUserId,
    sessionName: sess,
  });
  return access.ok;
}

function parseFilterFromObject(
  raw: Record<string, unknown>,
): { ok: true; filter: Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst'> } | { ok: false; detail: string } {
  const qRes = readOptionalBoundedString(raw.q, WORK_REPORT_LIMITS.MAX_QUERY_CHARS);
  if (!qRes.ok) return { ok: false, detail: 'invalid q' };
  const serverIdRes = readOptionalBoundedString(raw.serverId, MAX_SERVER_FILTER_KEY_CHARS);
  if (!serverIdRes.ok || (serverIdRes.value && !isValidWorkReportServerFilterKey(serverIdRes.value))) {
    return { ok: false, detail: 'invalid serverId' };
  }
  const projectNameRes = readOptionalBoundedString(raw.projectName, WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS);
  if (!projectNameRes.ok) return { ok: false, detail: 'invalid projectName' };
  const groupIdRes = readOptionalBoundedString(raw.groupId, WORK_REPORT_LIMITS.MAX_GROUP_ID_CHARS);
  if (!groupIdRes.ok) return { ok: false, detail: 'invalid groupId' };
  const ownerUserIdRes = readOptionalBoundedString(raw.ownerUserId, WORK_REPORT_LIMITS.MAX_ID_CHARS);
  if (!ownerUserIdRes.ok) return { ok: false, detail: 'invalid ownerUserId' };
  const subjectKindRes = readOptionalBoundedString(raw.subjectKind, WORK_REPORT_LIMITS.MAX_SUBJECT_KIND_CHARS);
  if (!subjectKindRes.ok) return { ok: false, detail: 'invalid subjectKind' };
  const subjectIdRes = readOptionalBoundedString(raw.subjectId, WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS);
  if (!subjectIdRes.ok) return { ok: false, detail: 'invalid subjectId' };

  if (raw.scope !== undefined && raw.scope !== '' && !isWorkReportViewScope(raw.scope)) {
    return { ok: false, detail: 'invalid scope' };
  }
  if (raw.category !== undefined && raw.category !== '' && !isWorkReportCategory(raw.category)) {
    return { ok: false, detail: 'invalid category' };
  }
  if (raw.outcome !== undefined && raw.outcome !== '' && !isWorkReportOutcome(raw.outcome)) {
    return { ok: false, detail: 'invalid outcome' };
  }
  if (raw.reviewStatus !== undefined && raw.reviewStatus !== '' && !isWorkReportReviewStatus(raw.reviewStatus)) {
    return { ok: false, detail: 'invalid reviewStatus' };
  }
  if (raw.sourceKind !== undefined && raw.sourceKind !== '' && !isWorkReportSourceKind(raw.sourceKind)) {
    return { ok: false, detail: 'invalid sourceKind' };
  }
  for (const key of ['doneOnly', 'starredOnly', 'needsDecisionOnly', 'failedOrAttentionOnly'] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== 'boolean') {
      return { ok: false, detail: `invalid ${key}` };
    }
  }
  const fromRes = readOptionalTimestamp(raw.fromTs);
  if (!fromRes.ok) return { ok: false, detail: 'invalid fromTs' };
  const toRes = readOptionalTimestamp(raw.toTs);
  if (!toRes.ok) return { ok: false, detail: 'invalid toTs' };

  let tzOffsetMinutes: number | undefined;
  if (raw.tzOffsetMinutes !== undefined) {
    if (typeof raw.tzOffsetMinutes !== 'number' || !Number.isFinite(raw.tzOffsetMinutes)) {
      return { ok: false, detail: 'invalid tzOffsetMinutes' };
    }
    tzOffsetMinutes = clampTzOffsetMinutes(raw.tzOffsetMinutes);
  }

  return {
    ok: true,
    filter: {
      ...(raw.scope ? { scope: raw.scope as WorkReportListFilter['scope'] } : {}),
      ...(groupIdRes.value ? { groupId: groupIdRes.value } : {}),
      ...(ownerUserIdRes.value ? { ownerUserId: ownerUserIdRes.value } : {}),
      ...(subjectKindRes.value ? { subjectKind: subjectKindRes.value } : {}),
      ...(subjectIdRes.value ? { subjectId: subjectIdRes.value } : {}),
      ...(qRes.value ? { q: qRes.value } : {}),
      ...(raw.category ? { category: raw.category as WorkReportListFilter['category'] } : {}),
      ...(raw.outcome ? { outcome: raw.outcome as WorkReportListFilter['outcome'] } : {}),
      ...(raw.doneOnly ? { doneOnly: true } : {}),
      ...(raw.reviewStatus ? { reviewStatus: raw.reviewStatus as WorkReportListFilter['reviewStatus'] } : {}),
      ...(raw.starredOnly ? { starredOnly: true } : {}),
      ...(raw.needsDecisionOnly ? { needsDecisionOnly: true } : {}),
      ...(raw.failedOrAttentionOnly ? { failedOrAttentionOnly: true } : {}),
      ...(serverIdRes.value ? { serverId: serverIdRes.value } : {}),
      ...(projectNameRes.value ? { projectName: projectNameRes.value } : {}),
      ...(raw.sourceKind ? { sourceKind: raw.sourceKind as WorkReportListFilter['sourceKind'] } : {}),
      ...(fromRes.value !== undefined ? { fromTs: fromRes.value } : {}),
      ...(toRes.value !== undefined ? { toTs: toRes.value } : {}),
      ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
    },
  };
}

function parseListQueryParams(
  query: (key: string) => string | undefined,
): { ok: true; filter: WorkReportListFilter } | { ok: false; detail: string } {
  const q = query('q')?.trim() ?? '';
  if (q.length > WORK_REPORT_LIMITS.MAX_QUERY_CHARS) {
    return { ok: false, detail: 'invalid q' };
  }
  const rawScope = query('scope')?.trim() || undefined;
  if (rawScope && !isWorkReportViewScope(rawScope)) return { ok: false, detail: 'invalid scope' };
  const scope = rawScope && isWorkReportViewScope(rawScope) ? rawScope : undefined;
  const groupId = query('groupId')?.trim() || undefined;
  if (groupId && groupId.length > WORK_REPORT_LIMITS.MAX_GROUP_ID_CHARS) return { ok: false, detail: 'invalid groupId' };
  const ownerUserId = query('ownerUserId')?.trim() || undefined;
  if (ownerUserId && ownerUserId.length > WORK_REPORT_LIMITS.MAX_ID_CHARS) return { ok: false, detail: 'invalid ownerUserId' };
  const subjectKind = query('subjectKind')?.trim() || undefined;
  if (subjectKind && subjectKind.length > WORK_REPORT_LIMITS.MAX_SUBJECT_KIND_CHARS) {
    return { ok: false, detail: 'invalid subjectKind' };
  }
  const subjectId = query('subjectId')?.trim() || undefined;
  if (subjectId && subjectId.length > WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS) {
    return { ok: false, detail: 'invalid subjectId' };
  }
  const rawCategory = query('category')?.trim() || undefined;
  if (rawCategory && !isWorkReportCategory(rawCategory)) return { ok: false, detail: 'invalid category' };
  const category = rawCategory && isWorkReportCategory(rawCategory) ? rawCategory : undefined;
  const rawOutcome = query('outcome')?.trim() || undefined;
  if (rawOutcome && !isWorkReportOutcome(rawOutcome)) return { ok: false, detail: 'invalid outcome' };
  const outcome = rawOutcome && isWorkReportOutcome(rawOutcome) ? rawOutcome : undefined;
  const rawReviewStatus = query('reviewStatus')?.trim() || undefined;
  if (rawReviewStatus && !isWorkReportReviewStatus(rawReviewStatus)) return { ok: false, detail: 'invalid reviewStatus' };
  const reviewStatus = rawReviewStatus && isWorkReportReviewStatus(rawReviewStatus) ? rawReviewStatus : undefined;
  const rawSourceKind = query('sourceKind')?.trim() || undefined;
  if (rawSourceKind && !isWorkReportSourceKind(rawSourceKind)) return { ok: false, detail: 'invalid sourceKind' };
  const sourceKind = rawSourceKind && isWorkReportSourceKind(rawSourceKind) ? rawSourceKind : undefined;

  const serverId = query('serverId')?.trim() || undefined;
  if (serverId && !isValidWorkReportServerFilterKey(serverId)) return { ok: false, detail: 'invalid serverId' };
  const projectName = query('projectName')?.trim() || undefined;
  if (projectName && projectName.length > WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS) {
    return { ok: false, detail: 'invalid projectName' };
  }

  const doneOnly = readOptionalBooleanQuery(query('doneOnly'));
  if (!doneOnly.ok) return { ok: false, detail: 'invalid doneOnly' };
  const starredOnly = readOptionalBooleanQuery(query('starredOnly'));
  if (!starredOnly.ok) return { ok: false, detail: 'invalid starredOnly' };
  const needsDecisionOnly = readOptionalBooleanQuery(query('needsDecisionOnly'));
  if (!needsDecisionOnly.ok) return { ok: false, detail: 'invalid needsDecisionOnly' };
  const failedOrAttentionOnly = readOptionalBooleanQuery(query('failedOrAttentionOnly'));
  if (!failedOrAttentionOnly.ok) return { ok: false, detail: 'invalid failedOrAttentionOnly' };
  const starredFirst = readOptionalBooleanQuery(query('starredFirst'));
  if (!starredFirst.ok) return { ok: false, detail: 'invalid starredFirst' };

  const fromRes = readOptionalTimestamp(query('fromTs'));
  if (!fromRes.ok) return { ok: false, detail: 'invalid fromTs' };
  const toRes = readOptionalTimestamp(query('toTs'));
  if (!toRes.ok) return { ok: false, detail: 'invalid toTs' };

  const rawTz = query('tzOffsetMinutes')?.trim();
  let tzOffsetMinutes: number | undefined;
  if (rawTz) {
    const parsedTz = Number(rawTz);
    if (!Number.isFinite(parsedTz)) return { ok: false, detail: 'invalid tzOffsetMinutes' };
    tzOffsetMinutes = clampTzOffsetMinutes(parsedTz);
  }

  const rawPage = query('page')?.trim();
  const page = rawPage ? Number(rawPage) : 1;
  const rawPageSize = query('pageSize')?.trim();
  const pageSize = rawPageSize ? Number(rawPageSize) : WORK_REPORT_LIMITS.DEFAULT_PAGE_SIZE;
  if (
    !Number.isSafeInteger(page) || page < 1
    || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > WORK_REPORT_LIMITS.MAX_PAGE_SIZE
  ) {
    return { ok: false, detail: 'invalid pagination' };
  }

  return {
    ok: true,
    filter: {
      ...(scope ? { scope } : {}),
      ...(groupId ? { groupId } : {}),
      ...(ownerUserId ? { ownerUserId } : {}),
      ...(subjectKind ? { subjectKind } : {}),
      ...(subjectId ? { subjectId } : {}),
      ...(q ? { q } : {}),
      ...(category ? { category } : {}),
      ...(outcome ? { outcome } : {}),
      ...(doneOnly.value ? { doneOnly: true } : {}),
      ...(reviewStatus ? { reviewStatus } : {}),
      ...(sourceKind ? { sourceKind } : {}),
      ...(serverId ? { serverId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(starredOnly.value ? { starredOnly: true } : {}),
      ...(needsDecisionOnly.value ? { needsDecisionOnly: true } : {}),
      ...(failedOrAttentionOnly.value ? { failedOrAttentionOnly: true } : {}),
      ...(starredFirst.value !== undefined ? { starredFirst: starredFirst.value } : {}),
      ...(fromRes.value !== undefined ? { fromTs: fromRes.value } : {}),
      ...(toRes.value !== undefined ? { toTs: toRes.value } : {}),
      ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
      page,
      pageSize,
    },
  };
}

function getParticipantRestrictions(authority: Extract<DaemonCallerAuthority, { ok: true }>): {
  restrictServerId?: string;
  restrictSessionName?: string;
  isSessionScoped: boolean;
} {
  if (authority.kind !== 'participant_daemon') {
    return { isSessionScoped: false };
  }
  const isSessionScoped = authority.claims.shareTarget.kind !== 'server';
  return {
    restrictServerId: authority.sourceServerId,
    restrictSessionName: isSessionScoped ? authority.claims.sessionName : undefined,
    isSessionScoped,
  };
}

export function createWorkReportsRoutes(cloudDocStorage: CloudDocStorage) {
  const routes = new Hono<{ Bindings: Env; Variables: { userId: string; role: string } }>();

  routes.get(WORK_REPORTS_SUBPATH, requireAuth(), async (c) => {
    const parsed = parseListQueryParams((k) => c.req.query(k));
    if (!parsed.ok) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: parsed.detail }, 400);
    }

    const authority = await resolveDaemonCallerAuthority(c, {
      targetServerId: parsed.filter.serverId,
      allowOwnerCrossServer: true,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    if (isParticipantServerFilterForbidden(authority, parsed.filter.serverId)) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    // Plugin extra-access oversight is strictly for interactive/user callers, never participant daemons.
    const extraAccess = authority.kind === 'participant_daemon'
      ? []
      : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const result = await listWorkReports(c.env.DB, {
      ...parsed.filter,
      userId: authority.actorUserId,
      restrictServerId,
      restrictSessionName,
      extraAccess,
    });
    return c.json(result);
  });

  routes.get(`${WORK_REPORTS_SUBPATH}/export`, requireAuth(), async (c) => {
    const format = c.req.query('format')?.trim() || WORK_REPORT_EXPORT_FORMATS.MARKDOWN;
    if (format !== WORK_REPORT_EXPORT_FORMATS.MARKDOWN) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'unsupported export format' }, 400);
    }
    const parsed = parseListQueryParams((k) => c.req.query(k));
    if (!parsed.ok) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: parsed.detail }, 400);
    }

    const authority = await resolveDaemonCallerAuthority(c, {
      targetServerId: parsed.filter.serverId,
      allowOwnerCrossServer: true,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    if (isParticipantServerFilterForbidden(authority, parsed.filter.serverId)) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    const rawIds = c.req.query('ids')?.trim();
    const reportIds = rawIds
      ? rawIds.split(',').map((s) => s.trim()).filter(Boolean).slice(0, WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS)
      : undefined;
    const rawTitle = c.req.query('title')?.trim();
    const rawFilename = c.req.query('filename')?.trim();
    const dateTag = new Date().toISOString().slice(0, 10);
    const filename = sanitizeWorkReportExportFilename(rawFilename || `work-reports-${dateTag}.md`);

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    const extraAccess = authority.kind === 'participant_daemon'
      ? []
      : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const reports = await listWorkReportsForExport(c.env.DB, {
      userId: authority.actorUserId,
      reportIds,
      filter: parsed.filter,
      restrictServerId,
      restrictSessionName,
      extraAccess,
      limit: WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS,
    });

    const markdown = formatWorkReportsMarkdown(reports, {
      title: rawTitle || `Work Reports (${dateTag})`,
    });
    return new Response(markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  });

  routes.get(`${WORK_REPORTS_SUBPATH}/:id`, requireAuth(), async (c) => {
    const id = readId(c.req.param('id'));
    if (!id) return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    const extraAccess = authority.kind === 'participant_daemon'
      ? []
      : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const record = await getWorkReport(c.env.DB, {
      id,
      userId: authority.actorUserId,
      extraAccess,
    });
    if (!record) return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    if (restrictServerId && record.serverId !== restrictServerId) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }
    if (restrictSessionName && record.sessionName !== restrictSessionName) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }
    return c.json({ report: record });
  });

  routes.post(WORK_REPORTS_SUBPATH, requireAuth(), async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD }, 400);
    }

    const routingServerId = c.req.query('serverId')?.trim() || undefined;
    if (routingServerId && routingServerId.length > WORK_REPORT_LIMITS.MAX_ID_CHARS) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);
    }
    const serverIdRes = readOptionalBoundedString(body.serverId, WORK_REPORT_LIMITS.MAX_ID_CHARS, true);
    if (!serverIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);

    const authority = await resolveDaemonCallerAuthority(c, {
      targetServerId: serverIdRes.value ?? routingServerId,
      allowOwnerCrossServer: true,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    const reportIdRes = readOptionalBoundedString(body.reportId, WORK_REPORT_LIMITS.MAX_ID_CHARS);
    if (!reportIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reportId' }, 400);
    const dedupRes = readOptionalBoundedString(body.dedupKey, WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS);
    if (!dedupRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid dedupKey' }, 400);
    const hasExistingTarget = Boolean(reportIdRes.value || dedupRes.value);

    const titleRes = readOptionalBoundedString(body.title, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);
    if (!titleRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    if (!hasExistingTarget && !titleRes.value) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'title is required' }, 400);
    }

    const summaryRes = readOptionalBoundedString(body.summary, WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS);
    if (!summaryRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);
    const serverNameRes = readOptionalBoundedString(body.serverName, WORK_REPORT_LIMITS.MAX_SERVER_NAME_CHARS, true);
    if (!serverNameRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverName' }, 400);
    const sessionNameRes = readOptionalBoundedString(body.sessionName, WORK_REPORT_LIMITS.MAX_SESSION_NAME_CHARS, true);
    if (!sessionNameRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid sessionName' }, 400);
    const sessionLabelRes = readOptionalBoundedString(body.sessionLabel, WORK_REPORT_LIMITS.MAX_SESSION_LABEL_CHARS, true);
    if (!sessionLabelRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid sessionLabel' }, 400);
    const projectNameRes = readOptionalBoundedString(body.projectName, WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS, true);
    if (!projectNameRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectName' }, 400);
    const projectDirRes = readOptionalBoundedString(body.projectDir, WORK_REPORT_LIMITS.MAX_PROJECT_DIR_CHARS, true);
    if (!projectDirRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectDir' }, 400);
    const sourceRefRes = readOptionalBoundedString(body.sourceRef, WORK_REPORT_LIMITS.MAX_SOURCE_REF_CHARS, true);
    if (!sourceRefRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceRef' }, 400);
    const subjectKindRes = readOptionalBoundedString(body.subjectKind, WORK_REPORT_LIMITS.MAX_SUBJECT_KIND_CHARS, true);
    if (!subjectKindRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectKind' }, 400);
    const subjectIdRes = readOptionalBoundedString(body.subjectId, WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS, true);
    if (!subjectIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectId' }, 400);
    const userNoteRes = readOptionalBoundedString(body.userNote, WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS);
    if (!userNoteRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid userNote' }, 400);
    const reportedAtRes = readOptionalTimestamp(body.reportedAt);
    if (!reportedAtRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reportedAt' }, 400);

    if (body.category !== undefined && !isWorkReportCategory(body.category)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid category' }, 400);
    }
    if (body.outcome !== undefined && !isWorkReportOutcome(body.outcome)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid outcome' }, 400);
    }
    if (body.sourceKind !== undefined && !isWorkReportSourceKind(body.sourceKind)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid sourceKind' }, 400);
    }
    if (body.reviewStatus !== undefined && !isWorkReportReviewStatus(body.reviewStatus)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reviewStatus' }, 400);
    }
    if (body.starred !== undefined && typeof body.starred !== 'boolean') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid starred' }, 400);
    }

    const tags = body.tags !== undefined ? normalizeWorkReportTags(body.tags) : undefined;
    if (body.tags !== undefined && !tags) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
    }
    const deliverableIds = body.deliverableIds !== undefined ? normalizeDeliverableIds(body.deliverableIds) : undefined;
    if (body.deliverableIds !== undefined && !deliverableIds) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid deliverableIds' }, 400);
    }
    const structuredBody = body.structuredBody !== undefined ? normalizeWorkReportStructuredBody(body.structuredBody) : undefined;
    if (body.structuredBody !== undefined && !structuredBody) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid structuredBody' }, 400);
    }

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    if (restrictServerId && serverIdRes.value && serverIdRes.value !== restrictServerId) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }
    if (restrictSessionName && sessionNameRes.value && sessionNameRes.value !== restrictSessionName) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }
    if (serverIdRes.value && !await authorizeReferencedServers(c.env.DB, authority, [serverIdRes.value])) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    const input: SubmitWorkReportInput = {
      ...(reportIdRes.value ? { reportId: reportIdRes.value } : {}),
      ...(dedupRes.value ? { dedupKey: dedupRes.value } : {}),
      ...(serverIdRes.value !== undefined ? { serverId: serverIdRes.value } : {}),
      ...(serverNameRes.value !== undefined ? { serverName: serverNameRes.value } : {}),
      ...(sessionNameRes.value !== undefined ? { sessionName: sessionNameRes.value } : {}),
      ...(sessionLabelRes.value !== undefined ? { sessionLabel: sessionLabelRes.value } : {}),
      ...(projectNameRes.value !== undefined ? { projectName: projectNameRes.value } : {}),
      ...(projectDirRes.value !== undefined ? { projectDir: projectDirRes.value } : {}),
      sourceKind: (body.sourceKind as SubmitWorkReportInput['sourceKind']) ?? WORK_REPORT_SOURCE_KINDS.MCP,
      ...(sourceRefRes.value !== undefined ? { sourceRef: sourceRefRes.value } : {}),
      ...(subjectKindRes.value !== undefined ? { subjectKind: subjectKindRes.value } : {}),
      ...(subjectIdRes.value !== undefined ? { subjectId: subjectIdRes.value } : {}),
      ...(body.category !== undefined ? { category: body.category as SubmitWorkReportInput['category'] } : {}),
      ...(body.outcome !== undefined ? { outcome: body.outcome as SubmitWorkReportInput['outcome'] } : {}),
      ...(titleRes.value !== undefined ? { title: titleRes.value ?? '' } : {}),
      ...(summaryRes.value !== undefined ? { summary: summaryRes.value ?? '' } : {}),
      ...(structuredBody ? { structuredBody } : {}),
      ...(deliverableIds ? { deliverableIds } : {}),
      ...(tags ? { tags } : {}),
      ...(reportedAtRes.value !== undefined ? { reportedAt: reportedAtRes.value } : {}),
      ...(body.starred !== undefined ? { starred: body.starred } : {}),
      ...(userNoteRes.value !== undefined ? { userNote: userNoteRes.value ?? '' } : {}),
      ...(body.reviewStatus !== undefined ? { reviewStatus: body.reviewStatus as SubmitWorkReportInput['reviewStatus'] } : {}),
    };

    const noiseCheck = classifyInternalSupervisionReportNoise(input);
    if (noiseCheck.blocked) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: noiseCheck.reason }, 400);
    }

    const result = await createOrUpsertWorkReport(c.env.DB, {
      userId: authority.actorUserId,
      input,
      restrictServerId,
      restrictSessionName,
      authorizeEffectiveOrigin: async ({ tx, serverIds, linkedOrigin }) => {
        if (serverIds.length > 0 && !await authorizeReferencedServers(tx, authority, serverIds)) {
          return false;
        }
        if (linkedOrigin && !await authorizeLinkedSession(tx, authority, linkedOrigin.serverId, linkedOrigin.sessionName)) {
          return false;
        }
        return true;
      },
    });
    if (result.status === 'not_found') return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    if (result.status === 'forbidden') return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    if (result.status === 'deliverable_not_found') {
      return c.json({ error: WORK_REPORT_ERRORS.DELIVERABLE_NOT_FOUND }, 404);
    }
    if (result.status === 'deliverable_forbidden') {
      return c.json({ error: WORK_REPORT_ERRORS.DELIVERABLE_FORBIDDEN }, 403);
    }
    if (result.status === 'invalid') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
    }
    if (result.created) {
      void dispatchWorkReportToChannels(c.env.DB, c.env, {
        userId: authority.actorUserId,
        serverId: result.report.serverId ?? null,
        title: result.report.title,
        summary: result.report.summary,
        category: result.report.category,
        outcome: result.report.outcome,
      }).catch(() => {});
    }
    return c.json({ report: result.report, created: result.created, updated: result.updated }, result.created ? 201 : 200);
  });

  routes.post(`${WORK_REPORTS_SUBPATH}/batch-read`, requireAuth(), async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD }, 400);
    }
    const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    let ids: string[] | undefined;
    if (body.ids !== undefined) {
      if (!Array.isArray(body.ids) || body.ids.length > WORK_REPORT_LIMITS.MAX_BATCH_READ_IDS) {
        return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid ids' }, 400);
      }
      ids = [];
      for (const id of body.ids) {
        if (typeof id !== 'string' || !id.trim() || id.length > WORK_REPORT_LIMITS.MAX_ID_CHARS) {
          return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid ids' }, 400);
        }
        ids.push(id.trim());
      }
    }
    const beforeRes = readOptionalTimestamp(body.beforeTs);
    if (!beforeRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid beforeTs' }, 400);

    let filter: BatchMarkWorkReportsReadInput['filter'];
    if (body.filter !== undefined) {
      if (!body.filter || typeof body.filter !== 'object' || Array.isArray(body.filter)) {
        return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid filter' }, 400);
      }
      const parsed = parseFilterFromObject(body.filter as Record<string, unknown>);
      if (!parsed.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: parsed.detail }, 400);
      filter = parsed.filter;
    }

    if (isParticipantServerFilterForbidden(authority, filter?.serverId)) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    if (ids !== undefined && ids.length === 0) {
      return c.json({ updatedCount: 0 });
    }
    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    const res = await batchMarkWorkReportsRead(c.env.DB, {
      userId: authority.actorUserId,
      input: { ids, beforeTs: beforeRes.value, filter },
      restrictServerId,
      restrictSessionName,
    });
    return c.json(res);
  });

  routes.post(`${WORK_REPORTS_SUBPATH}/digest`, requireAuth(), async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD }, 400);
    }
    const serverIdRes = readOptionalBoundedString(body.serverId, MAX_SERVER_FILTER_KEY_CHARS);
    if (!serverIdRes.ok || (serverIdRes.value && !isValidWorkReportServerFilterKey(serverIdRes.value))) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid serverId' }, 400);
    }
    const projectNameRes = readOptionalBoundedString(body.projectName, WORK_REPORT_LIMITS.MAX_PROJECT_NAME_CHARS);
    if (!projectNameRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid projectName' }, 400);
    const groupIdRes = readOptionalBoundedString(body.groupId, WORK_REPORT_LIMITS.MAX_GROUP_ID_CHARS);
    if (!groupIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid groupId' }, 400);
    const ownerUserIdRes = readOptionalBoundedString(body.ownerUserId, WORK_REPORT_LIMITS.MAX_ID_CHARS);
    if (!ownerUserIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid ownerUserId' }, 400);
    const titleRes = readOptionalBoundedString(body.title, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);
    if (!titleRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const fromRes = readOptionalTimestamp(body.fromTs);
    if (!fromRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid fromTs' }, 400);
    const toRes = readOptionalTimestamp(body.toTs);
    if (!toRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid toTs' }, 400);

    if (body.scope !== undefined && !isWorkReportViewScope(body.scope)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid scope' }, 400);
    }
    if (body.period !== undefined && !isWorkReportDigestPeriod(body.period)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid period' }, 400);
    }
    if (body.forceNew !== undefined && typeof body.forceNew !== 'boolean') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid forceNew' }, 400);
    }

    const authority = await resolveDaemonCallerAuthority(c, {
      targetServerId: serverIdRes.value ?? undefined,
      allowOwnerCrossServer: true,
    });
    if (!authority.ok) return daemonScopeFailure(c, authority);
    if (authority.kind === 'participant_daemon') {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }
    const serverFilterId = serverIdRes.value || undefined;
    const isHistoricalServer = Boolean(parseHistoricalServerFilterKey(serverFilterId));
    const bindServerId = serverFilterId && !isHistoricalServer
      ? (await resolveServerRole(c.env.DB, serverFilterId, authority.actorUserId)) !== 'none'
      : false;

    const input: GenerateWorkReportDigestInput = {
      ...(body.period !== undefined ? { period: body.period as GenerateWorkReportDigestInput['period'] } : {}),
      ...(body.scope !== undefined ? { scope: body.scope as GenerateWorkReportDigestInput['scope'] } : {}),
      ...(groupIdRes.value ? { groupId: groupIdRes.value } : {}),
      ...(ownerUserIdRes.value ? { ownerUserId: ownerUserIdRes.value } : {}),
      ...(fromRes.value !== undefined ? { fromTs: fromRes.value } : {}),
      ...(toRes.value !== undefined ? { toTs: toRes.value } : {}),
      ...(typeof body.tzOffsetMinutes === 'number' ? { tzOffsetMinutes: clampTzOffsetMinutes(body.tzOffsetMinutes) } : {}),
      ...(projectNameRes.value ? { projectName: projectNameRes.value } : {}),
      ...(serverFilterId ? { serverId: serverFilterId } : {}),
      ...(titleRes.value ? { title: titleRes.value } : {}),
      ...(body.forceNew !== undefined ? { forceNew: body.forceNew } : {}),
    };

    const extraAccess = await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const res = await generateWorkReportDigest(c.env.DB, {
      userId: authority.actorUserId,
      input,
      extraAccess,
      bindServerId,
    });
    if (res.status === 'invalid') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: res.message }, 400);
    }
    return c.json({ report: res.report, created: res.created, sourceCount: res.sourceCount }, res.created ? 201 : 200);
  });

  routes.post(`${WORK_REPORTS_SUBPATH}/export-cloud-doc`, requireAuth(), async (c) => {
    const body = await c.req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD }, 400);
    }
    const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
    if (!authority.ok) return daemonScopeFailure(c, authority);
    if (authority.kind === 'participant_daemon') {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    let reportIds: string[] | undefined;
    if (body.reportIds !== undefined) {
      if (!Array.isArray(body.reportIds) || body.reportIds.length > WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS) {
        return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reportIds' }, 400);
      }
      reportIds = [];
      for (const id of body.reportIds) {
        if (typeof id !== 'string' || !id.trim() || id.length > WORK_REPORT_LIMITS.MAX_ID_CHARS) {
          return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reportIds' }, 400);
        }
        reportIds.push(id.trim());
      }
    }

    let filter: ExportWorkReportsCloudDocInput['filter'];
    if (body.filter !== undefined) {
      if (!body.filter || typeof body.filter !== 'object' || Array.isArray(body.filter)) {
        return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid filter' }, 400);
      }
      const parsed = parseFilterFromObject(body.filter as Record<string, unknown>);
      if (!parsed.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: parsed.detail }, 400);
      filter = parsed.filter;
    }

    const nameRes = readOptionalBoundedString(body.name, 200);
    if (!nameRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid name' }, 400);
    const titleRes = readOptionalBoundedString(body.title, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);
    if (!titleRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const folderIdRes = readOptionalBoundedString(body.folderId, WORK_REPORT_LIMITS.MAX_ID_CHARS, true);
    if (!folderIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid folderId' }, 400);

    if (isParticipantServerFilterForbidden(authority, filter?.serverId)) {
      return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    }

    const extraAccess = await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const res = await exportWorkReportsToCloudDoc(c.env.DB, cloudDocStorage, {
      userId: authority.actorUserId,
      extraAccess,
      input: {
        reportIds,
        filter,
        ...(nameRes.value ? { name: nameRes.value } : {}),
        ...(titleRes.value ? { title: titleRes.value } : {}),
        ...(folderIdRes.value !== undefined ? { folderId: folderIdRes.value } : {}),
      },
    });
    if (res.status === 'forbidden') return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    if (res.status === 'error') return c.json({ error: res.code }, 500);
    return c.json(res.result, 201);
  });

  routes.patch(`${WORK_REPORTS_SUBPATH}/:id`, requireAuth(), async (c) => {
    const id = readId(c.req.param('id'));
    if (!id) return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    const body = await c.req.json<Record<string, unknown>>().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD }, 400);
    }
    const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    if (body.reviewStatus !== undefined && !isWorkReportReviewStatus(body.reviewStatus)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid reviewStatus' }, 400);
    }
    if (body.starred !== undefined && typeof body.starred !== 'boolean') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid starred' }, 400);
    }
    if (body.category !== undefined && !isWorkReportCategory(body.category)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid category' }, 400);
    }
    if (body.outcome !== undefined && !isWorkReportOutcome(body.outcome)) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid outcome' }, 400);
    }
    const titleRes = readOptionalBoundedString(body.title, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);
    if (!titleRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid title' }, 400);
    const summaryRes = readOptionalBoundedString(body.summary, WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS);
    if (!summaryRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid summary' }, 400);
    const userNoteRes = readOptionalBoundedString(body.userNote, WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS);
    if (!userNoteRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid userNote' }, 400);
    const subjectKindRes = readOptionalBoundedString(body.subjectKind, WORK_REPORT_LIMITS.MAX_SUBJECT_KIND_CHARS, true);
    if (!subjectKindRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectKind' }, 400);
    const subjectIdRes = readOptionalBoundedString(body.subjectId, WORK_REPORT_LIMITS.MAX_SUBJECT_ID_CHARS, true);
    if (!subjectIdRes.ok) return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid subjectId' }, 400);

    const tags = body.tags !== undefined ? normalizeWorkReportTags(body.tags) : undefined;
    if (body.tags !== undefined && !tags) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid tags' }, 400);
    }
    const deliverableIds = body.deliverableIds !== undefined ? normalizeDeliverableIds(body.deliverableIds) : undefined;
    if (body.deliverableIds !== undefined && !deliverableIds) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid deliverableIds' }, 400);
    }
    const structuredBody = body.structuredBody !== undefined ? normalizeWorkReportStructuredBody(body.structuredBody) : undefined;
    if (body.structuredBody !== undefined && !structuredBody) {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: 'invalid structuredBody' }, 400);
    }

    const patch: UpdateWorkReportInput = {
      ...(body.reviewStatus !== undefined ? { reviewStatus: body.reviewStatus as UpdateWorkReportInput['reviewStatus'] } : {}),
      ...(body.starred !== undefined ? { starred: body.starred } : {}),
      ...(userNoteRes.value !== undefined ? { userNote: userNoteRes.value ?? '' } : {}),
      ...(titleRes.value !== undefined ? { title: titleRes.value ?? '' } : {}),
      ...(summaryRes.value !== undefined ? { summary: summaryRes.value ?? '' } : {}),
      ...(body.category !== undefined ? { category: body.category as UpdateWorkReportInput['category'] } : {}),
      ...(body.outcome !== undefined ? { outcome: body.outcome as UpdateWorkReportInput['outcome'] } : {}),
      ...(subjectKindRes.value !== undefined ? { subjectKind: subjectKindRes.value } : {}),
      ...(subjectIdRes.value !== undefined ? { subjectId: subjectIdRes.value } : {}),
      ...(structuredBody ? { structuredBody } : {}),
      ...(tags ? { tags } : {}),
      ...(deliverableIds ? { deliverableIds } : {}),
    };

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    const extraAccess = authority.kind === 'participant_daemon'
      ? []
      : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const result = await updateWorkReport(c.env.DB, {
      id,
      userId: authority.actorUserId,
      patch,
      restrictServerId,
      restrictSessionName,
      extraAccess,
    });
    if (result.status === 'not_found') return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    if (result.status === 'forbidden') return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    if (result.status === 'deliverable_not_found') {
      return c.json({ error: WORK_REPORT_ERRORS.DELIVERABLE_NOT_FOUND }, 404);
    }
    if (result.status === 'deliverable_forbidden') {
      return c.json({ error: WORK_REPORT_ERRORS.DELIVERABLE_FORBIDDEN }, 403);
    }
    if (result.status === 'invalid') {
      return c.json({ error: WORK_REPORT_ERRORS.INVALID_PAYLOAD, detail: result.message }, 400);
    }
    return c.json({ report: result.report });
  });

  routes.delete(`${WORK_REPORTS_SUBPATH}/:id`, requireAuth(), async (c) => {
    const id = readId(c.req.param('id'));
    if (!id) return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    const authority = await resolveDaemonCallerAuthority(c, { allowOwnerCrossServer: true });
    if (!authority.ok) return daemonScopeFailure(c, authority);

    const { restrictServerId, restrictSessionName } = getParticipantRestrictions(authority);
    const extraAccess = authority.kind === 'participant_daemon'
      ? []
      : await resolveEnterpriseWorkReportExtraAccess(c.env.DB, authority.actorUserId);
    const res = await deleteWorkReport(c.env.DB, {
      id,
      userId: authority.actorUserId,
      restrictServerId,
      restrictSessionName,
      extraAccess,
    });
    if (res === 'not_found') return c.json({ error: WORK_REPORT_ERRORS.NOT_FOUND }, 404);
    if (res === 'forbidden') return c.json({ error: WORK_REPORT_ERRORS.FORBIDDEN }, 403);
    return c.json({ ok: true, deleted: true });
  });

  return routes;
}
