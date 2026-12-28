import {
  WORK_REPORTS_API_PATH,
  WORK_REPORT_EXPORT_FORMATS,
  WORK_REPORT_LIMITS,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_VIEW_SCOPES,
  computeLocalDayStartMs,
  sanitizeWorkReportExportFilename,
  type BatchMarkWorkReportsReadInput,
  type ExportWorkReportsCloudDocInput,
  type ExportWorkReportsCloudDocResult,
  type GenerateWorkReportDigestInput,
  type SubmitWorkReportInput,
  type UpdateWorkReportInput,
  type WorkReportListFilter,
  type WorkReportListResponse,
  type WorkReportRecord,
} from '@shared/work-reports.js';
import { SESSION_SEND_DELIVERY_MODES } from '@shared/session-send-delivery.js';
import { apiFetch, getApiBaseUrl, getApiKey, sendSessionViaHttp } from '../api.js';

export type WorkReportExportFilter = Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst'>;

export interface WorkReportExportUrlParams {
  filter?: WorkReportExportFilter;
  ids?: string[];
  title?: string;
  filename?: string;
}

export interface ReplyToWorkReportSessionResult {
  sentText: string;
  updatedReport: WorkReportRecord | null;
  noteError?: string;
}

function appendFilterParams(query: URLSearchParams, filter?: WorkReportListFilter): void {
  if (!filter) return;
  if (filter.scope) query.set('scope', filter.scope);
  if (filter.groupId) query.set('groupId', filter.groupId);
  if (filter.ownerUserId) query.set('ownerUserId', filter.ownerUserId);
  if (filter.subjectKind) query.set('subjectKind', filter.subjectKind);
  if (filter.subjectId) query.set('subjectId', filter.subjectId);
  const trimmedQ = filter.q?.trim();
  if (trimmedQ) query.set('q', trimmedQ);
  if (filter.category) query.set('category', filter.category);
  if (filter.outcome) query.set('outcome', filter.outcome);
  if (filter.reviewStatus) query.set('reviewStatus', filter.reviewStatus);
  if (filter.sourceKind) query.set('sourceKind', filter.sourceKind);
  if (filter.serverId) query.set('serverId', filter.serverId);
  if (filter.projectName) query.set('projectName', filter.projectName);
  if (filter.starredOnly) query.set('starredOnly', 'true');
  if (filter.needsDecisionOnly) query.set('needsDecisionOnly', 'true');
  if (filter.failedOrAttentionOnly) query.set('failedOrAttentionOnly', 'true');
  if (filter.starredFirst !== undefined) query.set('starredFirst', String(filter.starredFirst));
  if (typeof filter.fromTs === 'number' && Number.isFinite(filter.fromTs)) {
    query.set('fromTs', String(Math.trunc(filter.fromTs)));
  }
  if (typeof filter.toTs === 'number' && Number.isFinite(filter.toTs)) {
    query.set('toTs', String(Math.trunc(filter.toTs)));
  }
  if (typeof filter.tzOffsetMinutes === 'number' && Number.isFinite(filter.tzOffsetMinutes)) {
    query.set('tzOffsetMinutes', String(Math.trunc(filter.tzOffsetMinutes)));
  }
  if (typeof filter.page === 'number' && filter.page > 0) {
    query.set('page', String(Math.trunc(filter.page)));
  }
  if (typeof filter.pageSize === 'number' && filter.pageSize > 0) {
    query.set('pageSize', String(Math.trunc(filter.pageSize)));
  }
}

/** Local timezone offset in minutes east of UTC (e.g. UTC+8 -> +480). */
export function getLocalTzOffsetMinutes(): number {
  return -new Date().getTimezoneOffset();
}

export async function listWorkReports(filter: WorkReportListFilter = {}): Promise<WorkReportListResponse> {
  const query = new URLSearchParams();
  appendFilterParams(query, {
    ...filter,
    tzOffsetMinutes: filter.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
  });
  const qs = query.toString();
  return apiFetch<WorkReportListResponse>(qs ? `${WORK_REPORTS_API_PATH}?${qs}` : WORK_REPORTS_API_PATH);
}

async function fetchOutcomeUpTo(
  baseFilter: WorkReportListFilter,
  outcome: typeof WORK_REPORT_OUTCOMES.SUCCESS | typeof WORK_REPORT_OUTCOMES.PARTIAL,
  needed: number,
): Promise<{ items: WorkReportRecord[]; total: number; counts: WorkReportListResponse['counts']; groups: WorkReportListResponse['groups'] }> {
  const collected: WorkReportRecord[] = [];
  // Keep `pageSize` constant across every page so server-side OFFSET `(page - 1) * pageSize`
  // never overlaps or skips rows when `needed` is not a multiple of MAX_PAGE_SIZE (e.g. 120 -> p1:1..100, p2:101..200).
  const fixedPageSize = WORK_REPORT_LIMITS.MAX_PAGE_SIZE;
  let page = 1;
  let total = 0;
  let firstRes: WorkReportListResponse | null = null;
  while (collected.length < needed) {
    const res = await listWorkReports({
      ...baseFilter,
      outcome,
      page,
      pageSize: fixedPageSize,
    });
    if (!firstRes) firstRes = res;
    total = res.total;
    collected.push(...res.items);
    if (res.items.length < fixedPageSize || collected.length >= res.total) break;
    page += 1;
  }
  return {
    items: collected,
    total,
    counts: firstRes!.counts,
    groups: firstRes!.groups,
  };
}

async function fetchMergedTodayDone(
  filter: WorkReportExportFilter,
  needed: number,
): Promise<{
  merged: WorkReportRecord[];
  total: number;
  counts: WorkReportListResponse['counts'];
  groups: WorkReportListResponse['groups'];
}> {
  const tzOffsetMinutes = filter.tzOffsetMinutes ?? getLocalTzOffsetMinutes();
  const dayStartMs = computeLocalDayStartMs(Date.now(), tzOffsetMinutes);
  const baseFilter: WorkReportListFilter = {
    ...filter,
    fromTs: dayStartMs,
    tzOffsetMinutes,
  };
  delete baseFilter.outcome;

  const [successRes, partialRes] = await Promise.all([
    fetchOutcomeUpTo(baseFilter, WORK_REPORT_OUTCOMES.SUCCESS, needed),
    fetchOutcomeUpTo(baseFilter, WORK_REPORT_OUTCOMES.PARTIAL, needed),
  ]);

  const byId = new Map<string, WorkReportRecord>();
  for (const item of [...successRes.items, ...partialRes.items]) {
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  const merged = [...byId.values()].sort((a, b) => (
    b.reportedAt !== a.reportedAt ? b.reportedAt - a.reportedAt : b.id.localeCompare(a.id)
  ));
  return {
    merged,
    total: successRes.total + partialRes.total,
    counts: successRes.counts,
    groups: successRes.groups,
  };
}

/**
 * Matches server-side `counts.todayDone` semantics exactly:
 * `reportedAt >= localDayStart` AND `outcome IN ('success', 'partial')`,
 * sorted by `reportedAt DESC, id DESC` with accurate merged pagination.
 */
export async function listTodayDoneWorkReports(
  filter: WorkReportExportFilter,
  page: number,
  pageSize: number,
): Promise<WorkReportListResponse> {
  const safePage = Math.max(1, Math.trunc(page));
  const safePageSize = Math.min(WORK_REPORT_LIMITS.MAX_PAGE_SIZE, Math.max(1, Math.trunc(pageSize)));
  const needed = safePage * safePageSize;
  const { merged, total, counts, groups } = await fetchMergedTodayDone(filter, needed);
  const start = (safePage - 1) * safePageSize;
  return {
    items: merged.slice(start, start + safePageSize),
    total,
    page: safePage,
    pageSize: safePageSize,
    counts,
    groups,
  };
}

/**
 * Collect up to `MAX_EXPORT_REPORTS` (200) matching `todayDone` report IDs
 * without being capped at `MAX_PAGE_SIZE` (100).
 */
export async function listTodayDoneWorkReportIdsForExport(
  filter: WorkReportExportFilter,
  limit: number = WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS,
): Promise<string[]> {
  const safeLimit = Math.min(WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS, Math.max(1, Math.trunc(limit)));
  const { merged } = await fetchMergedTodayDone(filter, safeLimit);
  return merged.slice(0, safeLimit).map((it) => it.id);
}

export async function getWorkReport(id: string): Promise<WorkReportRecord> {
  const response = await apiFetch<{ report: WorkReportRecord }>(
    `${WORK_REPORTS_API_PATH}/${encodeURIComponent(id)}`,
  );
  return response.report;
}

export async function submitWorkReport(
  input: SubmitWorkReportInput,
): Promise<{ report: WorkReportRecord; created: boolean; updated: boolean }> {
  const routingServerId = input.serverId?.trim();
  const path = routingServerId
    ? `${WORK_REPORTS_API_PATH}?serverId=${encodeURIComponent(routingServerId)}`
    : WORK_REPORTS_API_PATH;
  return apiFetch<{ report: WorkReportRecord; created: boolean; updated: boolean }>(path, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateWorkReport(
  id: string,
  patch: UpdateWorkReportInput,
): Promise<WorkReportRecord> {
  const response = await apiFetch<{ report: WorkReportRecord }>(
    `${WORK_REPORTS_API_PATH}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
  );
  return response.report;
}

export async function batchMarkWorkReportsRead(
  input: BatchMarkWorkReportsReadInput = {},
): Promise<{ updatedCount: number }> {
  return apiFetch<{ updatedCount: number }>(`${WORK_REPORTS_API_PATH}/batch-read`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function deleteWorkReport(id: string): Promise<boolean> {
  const response = await apiFetch<{ ok?: boolean; deleted?: boolean }>(
    `${WORK_REPORTS_API_PATH}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return Boolean(response.deleted ?? response.ok);
}

export async function generateWorkReportDigest(
  input: GenerateWorkReportDigestInput = {},
): Promise<{ report: WorkReportRecord; created: boolean; sourceCount: number }> {
  const routingServerId = input.serverId?.trim();
  const path = routingServerId
    ? `${WORK_REPORTS_API_PATH}/digest?serverId=${encodeURIComponent(routingServerId)}`
    : `${WORK_REPORTS_API_PATH}/digest`;
  return apiFetch<{ report: WorkReportRecord; created: boolean; sourceCount: number }>(path, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      tzOffsetMinutes: input.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
    }),
  });
}

export function buildWorkReportsExportUrl(params: WorkReportExportUrlParams = {}): string {
  const query = new URLSearchParams();
  query.set('format', WORK_REPORT_EXPORT_FORMATS.MARKDOWN);
  const hasExplicitIds = Boolean(params.ids && params.ids.length > 0);
  const effectiveFilter: WorkReportExportFilter = {
    ...(params.filter ?? {}),
    // Explicit id exports (including single-report viewer exports) must query `scope=all`
    // because the server defaults to `scope=mine` and would otherwise drop viewer rows.
    scope: params.filter?.scope ?? (hasExplicitIds ? WORK_REPORT_VIEW_SCOPES.ALL : undefined),
    tzOffsetMinutes: params.filter?.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
  };
  appendFilterParams(query, effectiveFilter);
  if (hasExplicitIds) {
    query.set('ids', params.ids!.slice(0, WORK_REPORT_LIMITS.MAX_EXPORT_REPORTS).join(','));
  }
  const title = params.title?.trim();
  if (title) query.set('title', title);
  const filename = params.filename?.trim();
  if (filename) query.set('filename', filename);
  const base = getApiBaseUrl();
  return `${base}${WORK_REPORTS_API_PATH}/export?${query.toString()}`;
}

function parseFilenameFromDisposition(header: string | null): string | null {
  if (!header) return null;
  const match = /filename="([^"]+)"|filename=([^;\s]+)/i.exec(header);
  const raw = (match?.[1] ?? match?.[2] ?? '').trim();
  return raw || null;
}

/**
 * Authenticated Markdown export download: carries Bearer auth on native/API-key
 * runtimes and session cookies on web, then triggers a Blob download.
 */
export async function downloadWorkReportsMarkdown(
  params: WorkReportExportUrlParams = {},
): Promise<{ filename: string; content: string }> {
  const url = buildWorkReportsExportUrl(params);
  const bearer = getApiKey()?.trim() || '';
  const headers = new Headers();
  if (bearer) {
    headers.set('Authorization', `Bearer ${bearer}`);
  }
  const response = await fetch(url, {
    method: 'GET',
    headers,
    credentials: bearer ? 'omit' : 'include',
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`work_reports_export_failed_${response.status}`);
  }
  const content = await response.text();
  const fallbackName = params.filename || params.title || 'work-reports.md';
  const filename = sanitizeWorkReportExportFilename(
    parseFilenameFromDisposition(response.headers.get('Content-Disposition')) || fallbackName,
  );
  if (
    typeof document !== 'undefined'
    && typeof URL !== 'undefined'
    && typeof URL.createObjectURL === 'function'
  ) {
    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener noreferrer';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } finally {
      if (typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl);
      }
    }
  }
  return { filename, content };
}

export async function exportWorkReportsToCloudDoc(
  input: ExportWorkReportsCloudDocInput = {},
): Promise<ExportWorkReportsCloudDocResult> {
  const routingServerId = input.filter?.serverId?.trim();
  const path = routingServerId
    ? `${WORK_REPORTS_API_PATH}/export-cloud-doc?serverId=${encodeURIComponent(routingServerId)}`
    : `${WORK_REPORTS_API_PATH}/export-cloud-doc`;
  return apiFetch<ExportWorkReportsCloudDocResult>(path, {
    method: 'POST',
    body: JSON.stringify({
      ...input,
      ...(input.filter
        ? {
            filter: {
              ...input.filter,
              tzOffsetMinutes: input.filter.tzOffsetMinutes ?? getLocalTzOffsetMinutes(),
            },
          }
        : {}),
    }),
  });
}

function appendTimestampedNote(existingNote: string, instruction: string, nowMs = Date.now()): string {
  const stamp = new Date(nowMs).toISOString().slice(0, 16).replace('T', ' ');
  const entry = `[${stamp}] → ${instruction.trim()}`;
  const combined = existingNote.trim() ? `${existingNote.trim()}\n${entry}` : entry;
  if (combined.length <= WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS) return combined;
  return combined.slice(combined.length - WORK_REPORT_LIMITS.MAX_USER_NOTE_CHARS);
}

export async function replyToWorkReportSession(params: {
  report: WorkReportRecord;
  instruction: string;
}): Promise<ReplyToWorkReportSessionResult> {
  const { report } = params;
  const instruction = params.instruction.trim();
  if (!report.serverId || !report.sessionName) {
    throw new Error('work_report_missing_origin_session');
  }
  if (!instruction) {
    throw new Error('work_report_empty_instruction');
  }
  const sentText = `[${report.title}]\n${instruction}`;
  await sendSessionViaHttp(report.serverId, {
    sessionName: report.sessionName,
    text: sentText,
    deliveryMode: SESSION_SEND_DELIVERY_MODES.APPEND,
  });

  // Best-effort note log after the instruction has already been delivered to avoid confusing double-sends.
  try {
    const nextNote = appendTimestampedNote(report.userNote ?? '', instruction);
    const updatedReport = await updateWorkReport(report.id, { userNote: nextNote });
    return { sentText, updatedReport };
  } catch (err) {
    return {
      sentText,
      updatedReport: null,
      noteError: err instanceof Error ? err.message : String(err),
    };
  }
}
