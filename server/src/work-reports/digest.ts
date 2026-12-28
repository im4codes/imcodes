import { randomUUID } from 'node:crypto';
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
  createOrUpsertWorkReport,
  listWorkReportsForExport,
} from '../db/work-reports.js';
import type { WorkReportExtraAccessEntry } from '../enterprise-contract.js';
import { buildCloudDocStorageKey, type CloudDocStorage } from '../storage/cloud-doc-storage.js';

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
    nowMs?: number;
  },
): Promise<GenerateDigestResult> {
  const nowMs = params.nowMs ?? Date.now();
  const win = resolveDigestWindow(params.input, nowMs);
  if (!win.ok) return { status: 'invalid', message: win.message };

  const allReports = await listWorkReportsForExport(db, {
    userId: params.userId,
    extraAccess: params.extraAccess,
    limit: WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS,
    filter: {
      fromTs: win.fromTs,
      toTs: win.toTs,
      ...(params.input.scope ? { scope: params.input.scope } : {}),
      ...(params.input.groupId ? { groupId: params.input.groupId } : {}),
      ...(params.input.ownerUserId ? { ownerUserId: params.input.ownerUserId } : {}),
      ...(params.input.projectName ? { projectName: params.input.projectName } : {}),
      ...(params.input.serverId ? { serverId: params.input.serverId } : {}),
    },
  });

  // Aggregate non-digest reports so regenerating a digest never recursively eats prior digests.
  const sources = allReports.filter((r) => r.category !== WORK_REPORT_CATEGORIES.DIGEST);

  let completed = 0;
  let pendingDecisions = 0;
  let failures = 0;
  const projectMap = new Map<string, { total: number; done: number; issues: number }>();
  const risksOrDecisions: string[] = [];
  const deliverableIdSet = new Set<string>();

  for (const r of sources) {
    const isCompleted = r.outcome === WORK_REPORT_OUTCOMES.SUCCESS || r.outcome === WORK_REPORT_OUTCOMES.PARTIAL;
    const isBlocked = r.outcome === WORK_REPORT_OUTCOMES.BLOCKED
      || r.category === WORK_REPORT_CATEGORIES.DECISION_REQUEST
      || (r.structuredBody.risksOrDecisions?.length ?? 0) > 0;
    const isFailed = r.outcome === WORK_REPORT_OUTCOMES.FAILED || r.outcome === WORK_REPORT_OUTCOMES.ATTENTION;

    if (isCompleted) completed += 1;
    if (isBlocked) pendingDecisions += 1;
    if (isFailed) failures += 1;

    const proj = r.projectName?.trim() || 'General';
    const entry = projectMap.get(proj) ?? { total: 0, done: 0, issues: 0 };
    entry.total += 1;
    if (isCompleted) entry.done += 1;
    if (isBlocked || isFailed) entry.issues += 1;
    projectMap.set(proj, entry);

    if ((r.outcome === WORK_REPORT_OUTCOMES.BLOCKED || r.outcome === WORK_REPORT_OUTCOMES.FAILED || r.category === WORK_REPORT_CATEGORIES.DECISION_REQUEST)
      && risksOrDecisions.length < WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION) {
      risksOrDecisions.push(`[${r.outcome}] ${r.title}`.slice(0, WORK_REPORT_LIMITS.MAX_BULLET_CHARS));
    }

    if (r.ownerUserId === params.userId) {
      for (const did of r.deliverableIds) {
        if (deliverableIdSet.size < WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS) {
          deliverableIdSet.add(did);
        }
      }
    }
  }

  const projectRollups = [...projectMap.entries()]
    .sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]))
    .slice(0, WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION)
    .map(([name, stats]) => `${name}: ${stats.total} reports (${stats.done} done${stats.issues > 0 ? `, ${stats.issues} attention` : ''})`);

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

  const summary = sources.length === 0
    ? `No work reports recorded between ${fromDay} and ${toDay}.`
    : `${sources.length} reports across ${projectMap.size} project(s): ${completed} completed, ${pendingDecisions} pending decisions, ${failures} failures/alerts.`;

  const structuredBody: WorkReportStructuredBody = {
    metrics: [
      { label: 'Total', value: String(sources.length), tone: WORK_REPORT_METRIC_TONES.NEUTRAL },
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
      { label: 'Projects', value: String(projectMap.size), tone: WORK_REPORT_METRIC_TONES.NEUTRAL },
    ],
    ...(projectRollups.length > 0 ? { highlights: projectRollups } : {}),
    ...(risksOrDecisions.length > 0 ? { risksOrDecisions } : {}),
    ...(nextSteps.length > 0 ? { nextSteps } : {}),
  };

  const scopeKey = [
    params.input.scope ?? '',
    params.input.groupId ?? '',
    params.input.ownerUserId ?? '',
    params.input.serverId ?? '',
    params.input.projectName ?? '',
  ].filter(Boolean).join(':');
  const dedupKey = params.input.forceNew
    ? undefined
    : buildDigestReportDedupKey(win.period, win.fromTs, win.toTs, scopeKey || undefined);

  const saved = await createOrUpsertWorkReport(db, {
    userId: params.userId,
    resetUnreadOnChange: true,
    input: {
      ...(dedupKey ? { dedupKey } : {}),
      serverId: params.input.serverId ?? null,
      projectName: params.input.projectName ?? null,
      sourceKind: WORK_REPORT_SOURCE_KINDS.DIGEST,
      sourceRef: `${win.period}:${fromDay}:${toDay}`,
      category: WORK_REPORT_CATEGORIES.DIGEST,
      outcome,
      title,
      summary,
      structuredBody,
      deliverableIds: [...deliverableIdSet],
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
    sourceCount: sources.length,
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
    // Delete the newly written blob on DB failure when uncommitted (or when error lacks a PG code,
    // e.g. unit-test/transient pre-commit errors before RETURNING).
    const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
    if (isDefinitelyUncommittedDbError(err) || typeof code !== 'string') {
      await cloudDocStorage.delete(storageKey).catch(() => {});
    }
    return { status: 'error', code: WORK_REPORT_ERRORS.CLOUD_DOC_DB_ERROR };
  }
}
