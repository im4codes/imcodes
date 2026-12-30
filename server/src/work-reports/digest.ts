import { createHash, randomUUID } from 'node:crypto';
import {
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_DIGEST_PERIODS,
  WORK_REPORT_ERRORS,
  WORK_REPORT_LIMITS,
  WORK_REPORT_METRIC_TONES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_SOURCE_KINDS,
  buildDigestReportDedupKey,
  formatWorkReportsMarkdown,
  parseHistoricalServerFilterKey,
  sanitizeWorkReportExportFilename,
  type ExportWorkReportsCloudDocInput,
  type ExportWorkReportsCloudDocResult,
  type GenerateWorkReportDigestInput,
  type WorkReportDigestPeriod,
  type WorkReportOutcome,
  type WorkReportRecord,
  type WorkReportStructuredBody,
} from '../../../shared/work-reports.js';
import type { Database } from '../db/client.js';
import { getCloudDocFolderById, insertCloudDoc, isDefinitelyUncommittedDbError } from '../db/cloud-docs.js';
import {
  buildWorkReportFilterWhere,
  createOrUpsertWorkReport,
  listWorkReportsForExport,
  withWorkReportReadSnapshot,
} from '../db/work-reports.js';
import type { WorkReportExtraAccessEntry } from '../enterprise-contract.js';
import { scheduleCloudDocVectorIndex } from '../cloud-docs/vector-index.js';
import { buildCloudDocStorageKey, type CloudDocStorage } from '../storage/cloud-doc-storage.js';
import { resolveReadableProjectLabel } from './session-origin.js';

const DIGEST_PROJECT_SOURCE_SQL = `COALESCE(NULLIF(BTRIM(wr.project_name), ''), NULLIF(BTRIM(wr.session_label), ''), NULLIF(BTRIM(wr.session_name), ''), 'General')`;

export type GenerateDigestResult =
  | { status: 'ok'; report: WorkReportRecord; created: boolean; sourceCount: number }
  | { status: 'invalid'; message: string };

function resolveDigestWindow(
  input: GenerateWorkReportDigestInput,
  nowMs: number,
): { ok: true; period: WorkReportDigestPeriod; fromTs: number; toTs: number } | { ok: false; message: string } {
  const period = input.period ?? WORK_REPORT_DIGEST_PERIODS.DAILY;
  const toTs = typeof input.toTs === 'number' && Number.isFinite(input.toTs)
    ? Math.trunc(input.toTs)
    : nowMs;

  let fromTs: number;
  if (typeof input.fromTs === 'number' && Number.isFinite(input.fromTs)) {
    fromTs = Math.trunc(input.fromTs);
  } else if (period === WORK_REPORT_DIGEST_PERIODS.WEEKLY) {
    fromTs = toTs - WORK_REPORT_LIMITS.WEEKLY_DIGEST_MS;
  } else if (period === WORK_REPORT_DIGEST_PERIODS.CUSTOM) {
    return { ok: false, message: 'fromTs is required for custom digest period' };
  } else {
    fromTs = toTs - WORK_REPORT_LIMITS.DAILY_DIGEST_MS;
  }

  if (fromTs >= toTs) {
    return { ok: false, message: 'fromTs must be earlier than toTs' };
  }
  if (toTs - fromTs > WORK_REPORT_LIMITS.MAX_DIGEST_RANGE_MS) {
    return { ok: false, message: 'digest range exceeds maximum of 90 days' };
  }
  return { ok: true, period, fromTs, toTs };
}

export async function generateWorkReportDigest(
  db: Database,
  params: {
    userId: string;
    input: GenerateWorkReportDigestInput;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
    bindServerId?: boolean;
    nowMs?: number;
  },
): Promise<GenerateDigestResult> {
  const nowMs = params.nowMs ?? Date.now();
  const win = resolveDigestWindow(params.input, nowMs);
  if (!win.ok) return { status: 'invalid', message: win.message };

  // Aggregate ALL non-digest reports across the full window in one MVCC snapshot
  // so KPI counts never truncate at the export display cap.
  const agg = await withWorkReportReadSnapshot(db, async (tx) => {
    const { whereSql, values } = buildWorkReportFilterWhere(
      params.userId,
      {
        fromTs: win.fromTs,
        toTs: win.toTs,
        ...(params.input.scope ? { scope: params.input.scope } : {}),
        ...(params.input.groupId ? { groupId: params.input.groupId } : {}),
        ...(params.input.ownerUserId ? { ownerUserId: params.input.ownerUserId } : {}),
        ...(params.input.projectName ? { projectName: params.input.projectName } : {}),
        ...(params.input.serverId ? { serverId: params.input.serverId } : {}),
      },
      params.extraAccess,
    );
    const nonDigestWhere = `${whereSql} AND wr.category <> '${WORK_REPORT_CATEGORIES.DIGEST}'`;

    const kpiRow = await tx.queryOne<{
      total: string | number;
      completed: string | number;
      pending_decisions: string | number;
      failures: string | number;
      project_count: string | number;
    }>(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE wr.outcome IN ('${WORK_REPORT_OUTCOMES.SUCCESS}', '${WORK_REPORT_OUTCOMES.PARTIAL}')) AS completed,
         COUNT(*) FILTER (WHERE
           wr.outcome = '${WORK_REPORT_OUTCOMES.BLOCKED}'
           OR wr.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}'
         ) AS pending_decisions,
         COUNT(*) FILTER (WHERE wr.outcome IN ('${WORK_REPORT_OUTCOMES.FAILED}', '${WORK_REPORT_OUTCOMES.ATTENTION}')) AS failures,
         COUNT(DISTINCT ${DIGEST_PROJECT_SOURCE_SQL}) AS project_count
       FROM work_reports wr
       WHERE ${nonDigestWhere}`,
      values,
    );

    const projectRows = await tx.query<{
      proj: string;
      total: string | number;
      done: string | number;
      issues: string | number;
    }>(
      `SELECT
         ${DIGEST_PROJECT_SOURCE_SQL} AS proj,
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE wr.outcome IN ('${WORK_REPORT_OUTCOMES.SUCCESS}', '${WORK_REPORT_OUTCOMES.PARTIAL}')) AS done,
         COUNT(*) FILTER (WHERE
           wr.outcome IN ('${WORK_REPORT_OUTCOMES.BLOCKED}', '${WORK_REPORT_OUTCOMES.FAILED}', '${WORK_REPORT_OUTCOMES.ATTENTION}')
           OR wr.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}'
         ) AS issues
       FROM work_reports wr
       WHERE ${nonDigestWhere}
       GROUP BY proj
       ORDER BY total DESC, proj ASC
       LIMIT ${WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION}`,
      values,
    );

    const riskRows = await tx.query<{ outcome: string; title: string }>(
      `SELECT wr.outcome, wr.title
         FROM work_reports wr
        WHERE ${nonDigestWhere}
          AND (
            wr.outcome = '${WORK_REPORT_OUTCOMES.BLOCKED}'
            OR wr.category = '${WORK_REPORT_CATEGORIES.DECISION_REQUEST}'
          )
        ORDER BY wr.reported_at DESC, wr.id DESC
        LIMIT ${WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION}`,
      values,
    );

    const callerParam = values.length + 1;
    const delRows = await tx.query<{ deliverable_id: string }>(
      `SELECT deliverable_id
         FROM (
           SELECT DISTINCT ON (elem.val)
                  elem.val AS deliverable_id,
                  own_wr.reported_at,
                  own_wr.id AS report_id,
                  elem.ord
             FROM (
               SELECT wr.deliverable_ids_json, wr.reported_at, wr.id
                 FROM work_reports wr
                WHERE ${nonDigestWhere}
                  AND wr.user_id = $${callerParam}
             ) own_wr,
             LATERAL unnest(work_report_extract_deliverable_ids(own_wr.deliverable_ids_json)) WITH ORDINALITY AS elem(val, ord)
            ORDER BY elem.val, own_wr.reported_at DESC, own_wr.id DESC, elem.ord ASC
         ) deduped
        ORDER BY reported_at DESC, report_id DESC, ord ASC
        LIMIT ${WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS}`,
      [...values, params.userId],
    );

    return {
      total: Number(kpiRow?.total ?? 0),
      completed: Number(kpiRow?.completed ?? 0),
      pendingDecisions: Number(kpiRow?.pending_decisions ?? 0),
      failures: Number(kpiRow?.failures ?? 0),
      projectCount: Number(kpiRow?.project_count ?? 0),
      projectRollups: projectRows.map((p) => {
        const t = Number(p.total ?? 0);
        const d = Number(p.done ?? 0);
        const iss = Number(p.issues ?? 0);
        const label = resolveReadableProjectLabel(p.proj);
        return `${label}: ${t} reports (${d} done${iss > 0 ? `, ${iss} attention` : ''})`;
      }),
      risksOrDecisions: riskRows.map((r) => `[${r.outcome}] ${r.title}`.slice(0, WORK_REPORT_LIMITS.MAX_BULLET_CHARS)),
      deliverableIds: delRows.map((r) => r.deliverable_id).filter(Boolean).slice(0, WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS),
    };
  });

  const { total: sourceCount, completed, pendingDecisions, failures, projectCount, projectRollups, risksOrDecisions, deliverableIds } = agg;

  const nextSteps: string[] = [];
  if (pendingDecisions > 0) {
    nextSteps.push(`Review ${pendingDecisions} pending decision/blocked item(s).`);
  }
  if (failures > 0) {
    nextSteps.push(`Investigate ${failures} failed or attention-needed item(s).`);
  }

  const outcome: WorkReportOutcome = pendingDecisions > 0
    ? WORK_REPORT_OUTCOMES.BLOCKED
    : (failures > 0 ? WORK_REPORT_OUTCOMES.ATTENTION : WORK_REPORT_OUTCOMES.SUCCESS);

  const periodLabel = win.period === WORK_REPORT_DIGEST_PERIODS.WEEKLY
    ? 'Weekly Digest'
    : (win.period === WORK_REPORT_DIGEST_PERIODS.CUSTOM ? 'Custom Digest' : 'Daily Digest');
  const fromDay = new Date(win.fromTs).toISOString().slice(0, 10);
  const toDay = new Date(win.toTs).toISOString().slice(0, 10);
  const dateLabel = fromDay === toDay ? toDay : `${fromDay} – ${toDay}`;
  const title = (params.input.title?.trim() || `${periodLabel} (${dateLabel})`).slice(0, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);

  const summary = sourceCount === 0
    ? `No work reports recorded between ${fromDay} and ${toDay}.`
    : `${sourceCount} reports across ${projectCount} project(s): ${completed} completed, ${pendingDecisions} pending decisions, ${failures} failures/alerts.`;

  const structuredBody: WorkReportStructuredBody = {
    metrics: [
      { label: 'Total', value: String(sourceCount), tone: WORK_REPORT_METRIC_TONES.NEUTRAL },
      { label: 'Completed', value: String(completed), tone: WORK_REPORT_METRIC_TONES.POSITIVE },
      {
        label: 'Decisions',
        value: String(pendingDecisions),
        tone: pendingDecisions > 0 ? WORK_REPORT_METRIC_TONES.WARNING : WORK_REPORT_METRIC_TONES.NEUTRAL,
      },
      {
        label: 'Failures',
        value: String(failures),
        tone: failures > 0 ? WORK_REPORT_METRIC_TONES.DANGER : WORK_REPORT_METRIC_TONES.NEUTRAL,
      },
      { label: 'Projects', value: String(projectCount), tone: WORK_REPORT_METRIC_TONES.NEUTRAL },
    ],
    ...(projectRollups.length > 0 ? { highlights: projectRollups } : {}),
    ...(risksOrDecisions.length > 0 ? { risksOrDecisions } : {}),
    ...(nextSteps.length > 0 ? { nextSteps } : {}),
  };

  const canonicalScopeObj = {
    ...(params.input.scope ? { scope: params.input.scope } : {}),
    ...(params.input.groupId ? { groupId: params.input.groupId } : {}),
    ...(params.input.ownerUserId ? { ownerUserId: params.input.ownerUserId } : {}),
    ...(params.input.serverId ? { serverId: params.input.serverId } : {}),
    ...(params.input.projectName ? { projectName: params.input.projectName } : {}),
  };
  const hasScopeFields = Object.keys(canonicalScopeObj).length > 0;
  const scopeHash = hasScopeFields
    ? createHash('sha256')
        .update(JSON.stringify(Object.fromEntries(Object.entries(canonicalScopeObj).sort(([a], [b]) => a.localeCompare(b)))))
        .digest('hex')
        .slice(0, 24)
    : undefined;
  const dedupKey = params.input.forceNew
    ? undefined
    : buildDigestReportDedupKey(win.period, win.fromTs, win.toTs, scopeHash ? { scopeHash } : undefined);

  const historicalServerName = parseHistoricalServerFilterKey(params.input.serverId);
  const canBindServerId = !historicalServerName && params.bindServerId !== false;
  const saved = await createOrUpsertWorkReport(db, {
    userId: params.userId,
    resetUnreadOnChange: true,
    input: {
      ...(dedupKey ? { dedupKey } : {}),
      serverId: canBindServerId ? (params.input.serverId ?? null) : null,
      ...(historicalServerName ? { serverName: historicalServerName } : {}),
      projectName: params.input.projectName ?? null,
      sourceKind: WORK_REPORT_SOURCE_KINDS.DIGEST,
      sourceRef: `${win.period}:${fromDay}:${toDay}`,
      category: WORK_REPORT_CATEGORIES.DIGEST,
      outcome,
      title,
      summary,
      structuredBody,
      deliverableIds,
      tags: ['digest', win.period],
      reportedAt: win.toTs,
    },
  });

  if (saved.status !== 'ok') {
    return { status: 'invalid', message: saved.status };
  }
  return {
    status: 'ok',
    report: saved.report,
    created: saved.created,
    sourceCount,
  };
}

export type ExportCloudDocResult =
  | { status: 'ok'; result: ExportWorkReportsCloudDocResult }
  | { status: 'forbidden' }
  | { status: 'error'; code: typeof WORK_REPORT_ERRORS.CLOUD_DOC_STORAGE_ERROR | typeof WORK_REPORT_ERRORS.CLOUD_DOC_DB_ERROR };

export async function exportWorkReportsToCloudDoc(
  db: Database,
  cloudDocStorage: CloudDocStorage,
  params: {
    userId: string;
    input: ExportWorkReportsCloudDocInput;
    extraAccess?: readonly WorkReportExtraAccessEntry[];
    restrictServerId?: string;
    restrictSessionName?: string;
    nowMs?: number;
  },
): Promise<ExportCloudDocResult> {
  const folderId = params.input.folderId?.trim() || null;
  if (folderId) {
    const ownedFolder = await getCloudDocFolderById(db, params.userId, folderId);
    if (!ownedFolder) return { status: 'forbidden' };
  }

  const nowMs = params.nowMs ?? Date.now();
  const reports = await listWorkReportsForExport(db, {
    userId: params.userId,
    reportIds: params.input.reportIds,
    filter: params.input.filter,
    extraAccess: params.extraAccess,
    restrictServerId: params.restrictServerId,
    restrictSessionName: params.restrictSessionName,
    limit: WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS,
  });

  const dateTag = new Date(nowMs).toISOString().slice(0, 10);
  const title = params.input.title?.trim() || `Work Reports (${dateTag})`;
  const name = sanitizeWorkReportExportFilename(
    params.input.name?.trim() || `work-reports-${dateTag}.md`,
    `work-reports-${dateTag}.md`,
  );
  const markdown = formatWorkReportsMarkdown(reports, { title, generatedAt: nowMs });
  const bytes = Buffer.from(markdown, 'utf8');
  const mimeType = 'text/markdown';
  const docId = `cdoc_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const storageKey = buildCloudDocStorageKey(params.userId, docId, 1);

  let writeResult: { sizeBytes: number; sha256: string };
  try {
    writeResult = await cloudDocStorage.write(storageKey, bytes);
  } catch {
    return { status: 'error', code: WORK_REPORT_ERRORS.CLOUD_DOC_STORAGE_ERROR };
  }

  try {
    const summaryText = reports.length === 0
      ? 'Exported 0 work reports.'
      : `Exported ${reports.length} work report(s) on ${dateTag}.`;
    await insertCloudDoc(db, {
      id: docId,
      userId: params.userId,
      folderId,
      name,
      ext: 'md',
      mimeType,
      sizeBytes: writeResult.sizeBytes,
      contentSha256: writeResult.sha256,
      storageKey,
      aiSummary: summaryText,
      aiSummarySource: 'auto',
    });
    scheduleCloudDocVectorIndex({
      db,
      docId,
      ext: '.md',
      contentSha256: writeResult.sha256,
      bytes,
    });
    return {
      status: 'ok',
      result: {
        docId,
        name,
        mimeType,
        sizeBytes: writeResult.sizeBytes,
        reportCount: reports.length,
      },
    };
  } catch (err) {
    // Only delete the newly written blob when the DB error proves the INSERT never committed.
    // Unknown/connection-drop errors may follow a committed row, so keep the blob to prevent data loss.
    if (isDefinitelyUncommittedDbError(err)) {
      await cloudDocStorage.delete(storageKey).catch(() => {});
    }
    return { status: 'error', code: WORK_REPORT_ERRORS.CLOUD_DOC_DB_ERROR };
  }
}
