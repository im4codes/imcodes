import type { DeliverableRecord } from './deliverables.js';

export const WORK_REPORTS_SUBPATH = '/work-reports' as const;
export const WORK_REPORTS_API_PATH = '/api/work-reports' as const;

export const WORK_REPORT_MCP_TOOLS = {
  SUBMIT: 'submit_work_report',
  LIST: 'list_work_reports',
  DELETE: 'delete_work_report',
} as const;

export type WorkReportMcpToolName =
  (typeof WORK_REPORT_MCP_TOOLS)[keyof typeof WORK_REPORT_MCP_TOOLS];

export const WORK_REPORT_MCP_TOOL_NAME_LIST: readonly WorkReportMcpToolName[] = Object.freeze([
  WORK_REPORT_MCP_TOOLS.SUBMIT,
  WORK_REPORT_MCP_TOOLS.LIST,
  WORK_REPORT_MCP_TOOLS.DELETE,
]);

export const WORK_REPORT_CATEGORIES = {
  TASK_RESULT: 'task_result',
  CRON_REPORT: 'cron_report',
  PUBLISH_REPORT: 'publish_report',
  INCIDENT_ALERT: 'incident_alert',
  DECISION_REQUEST: 'decision_request',
  DIGEST: 'digest',
} as const;

export type WorkReportCategory =
  (typeof WORK_REPORT_CATEGORIES)[keyof typeof WORK_REPORT_CATEGORIES];

export const WORK_REPORT_CATEGORY_LIST: readonly WorkReportCategory[] = [
  WORK_REPORT_CATEGORIES.TASK_RESULT,
  WORK_REPORT_CATEGORIES.CRON_REPORT,
  WORK_REPORT_CATEGORIES.PUBLISH_REPORT,
  WORK_REPORT_CATEGORIES.INCIDENT_ALERT,
  WORK_REPORT_CATEGORIES.DECISION_REQUEST,
  WORK_REPORT_CATEGORIES.DIGEST,
];

export const WORK_REPORT_OUTCOMES = {
  SUCCESS: 'success',
  PARTIAL: 'partial',
  ATTENTION: 'attention',
  BLOCKED: 'blocked',
  FAILED: 'failed',
} as const;

export type WorkReportOutcome =
  (typeof WORK_REPORT_OUTCOMES)[keyof typeof WORK_REPORT_OUTCOMES];

export const WORK_REPORT_OUTCOME_LIST: readonly WorkReportOutcome[] = [
  WORK_REPORT_OUTCOMES.SUCCESS,
  WORK_REPORT_OUTCOMES.PARTIAL,
  WORK_REPORT_OUTCOMES.ATTENTION,
  WORK_REPORT_OUTCOMES.BLOCKED,
  WORK_REPORT_OUTCOMES.FAILED,
];

export const WORK_REPORT_DONE_OUTCOMES = [
  WORK_REPORT_OUTCOMES.SUCCESS,
  WORK_REPORT_OUTCOMES.PARTIAL,
] as const;

export const WORK_REPORT_REVIEW_STATUSES = {
  UNREAD: 'unread',
  READ: 'read',
  STARRED: 'starred',
  ARCHIVED: 'archived',
} as const;

export type WorkReportReviewStatus =
  (typeof WORK_REPORT_REVIEW_STATUSES)[keyof typeof WORK_REPORT_REVIEW_STATUSES];

export const WORK_REPORT_REVIEW_STATUS_LIST: readonly WorkReportReviewStatus[] = [
  WORK_REPORT_REVIEW_STATUSES.UNREAD,
  WORK_REPORT_REVIEW_STATUSES.READ,
  WORK_REPORT_REVIEW_STATUSES.STARRED,
  WORK_REPORT_REVIEW_STATUSES.ARCHIVED,
];

export const WORK_REPORT_SOURCE_KINDS = {
  MCP: 'mcp',
  TASK_PAIR: 'task_pair',
  CRON_JOB: 'cron_job',
  WEBHOOK: 'webhook',
  DIGEST: 'digest',
} as const;

export type WorkReportSourceKind =
  (typeof WORK_REPORT_SOURCE_KINDS)[keyof typeof WORK_REPORT_SOURCE_KINDS];

export const WORK_REPORT_SOURCE_KIND_LIST: readonly WorkReportSourceKind[] = [
  WORK_REPORT_SOURCE_KINDS.MCP,
  WORK_REPORT_SOURCE_KINDS.TASK_PAIR,
  WORK_REPORT_SOURCE_KINDS.CRON_JOB,
  WORK_REPORT_SOURCE_KINDS.WEBHOOK,
  WORK_REPORT_SOURCE_KINDS.DIGEST,
];

export const WORK_REPORT_VIEW_SCOPES = {
  MINE: 'mine',
  ALL: 'all',
  GROUP: 'group',
} as const;

export type WorkReportViewScope =
  (typeof WORK_REPORT_VIEW_SCOPES)[keyof typeof WORK_REPORT_VIEW_SCOPES];

export const WORK_REPORT_VIEW_SCOPE_LIST: readonly WorkReportViewScope[] = [
  WORK_REPORT_VIEW_SCOPES.MINE,
  WORK_REPORT_VIEW_SCOPES.ALL,
  WORK_REPORT_VIEW_SCOPES.GROUP,
];

export const WORK_REPORT_ACCESS_ROLES = {
  OWNER: 'owner',
  VIEWER: 'viewer',
} as const;

export type WorkReportAccessRole =
  (typeof WORK_REPORT_ACCESS_ROLES)[keyof typeof WORK_REPORT_ACCESS_ROLES];

export const WORK_REPORT_ACCESS_ROLE_LIST: readonly WorkReportAccessRole[] = [
  WORK_REPORT_ACCESS_ROLES.OWNER,
  WORK_REPORT_ACCESS_ROLES.VIEWER,
];

export const WORK_REPORT_DIGEST_PERIODS = {
  DAILY: 'daily',
  WEEKLY: 'weekly',
  CUSTOM: 'custom',
} as const;

export type WorkReportDigestPeriod =
  (typeof WORK_REPORT_DIGEST_PERIODS)[keyof typeof WORK_REPORT_DIGEST_PERIODS];

export const WORK_REPORT_DIGEST_PERIOD_LIST: readonly WorkReportDigestPeriod[] = [
  WORK_REPORT_DIGEST_PERIODS.DAILY,
  WORK_REPORT_DIGEST_PERIODS.WEEKLY,
  WORK_REPORT_DIGEST_PERIODS.CUSTOM,
];

export const WORK_REPORT_METRIC_TONES = {
  NEUTRAL: 'neutral',
  POSITIVE: 'positive',
  WARNING: 'warning',
  DANGER: 'danger',
} as const;

export type WorkReportMetricTone =
  (typeof WORK_REPORT_METRIC_TONES)[keyof typeof WORK_REPORT_METRIC_TONES];

export const WORK_REPORT_METRIC_TONE_LIST: readonly WorkReportMetricTone[] = [
  WORK_REPORT_METRIC_TONES.NEUTRAL,
  WORK_REPORT_METRIC_TONES.POSITIVE,
  WORK_REPORT_METRIC_TONES.WARNING,
  WORK_REPORT_METRIC_TONES.DANGER,
];

export const WORK_REPORT_EXPORT_FORMATS = {
  MARKDOWN: 'markdown',
} as const;

export type WorkReportExportFormat =
  (typeof WORK_REPORT_EXPORT_FORMATS)[keyof typeof WORK_REPORT_EXPORT_FORMATS];

export const WORK_REPORT_ERRORS = {
  INVALID_PAYLOAD: 'invalid_payload',
  NOT_FOUND: 'not_found',
  FORBIDDEN: 'forbidden',
  DELIVERABLE_NOT_FOUND: 'deliverable_not_found',
  DELIVERABLE_FORBIDDEN: 'deliverable_forbidden',
  EXPORT_FAILED: 'export_failed',
  CLOUD_DOC_STORAGE_ERROR: 'cloud_doc_storage_error',
  CLOUD_DOC_DB_ERROR: 'cloud_doc_db_error',
  DIGEST_FAILED: 'digest_failed',
} as const;

export type WorkReportErrorCode =
  (typeof WORK_REPORT_ERRORS)[keyof typeof WORK_REPORT_ERRORS];

export const WORK_REPORT_LIMITS = {
  MAX_ID_CHARS: 128,
  MAX_TITLE_CHARS: 200,
  MAX_SUMMARY_CHARS: 2000,
  MAX_USER_NOTE_CHARS: 2000,
  MAX_DEDUP_KEY_CHARS: 255,
  MAX_QUERY_CHARS: 200,
  MAX_SOURCE_REF_CHARS: 255,
  MAX_SUBJECT_KIND_CHARS: 64,
  MAX_SUBJECT_ID_CHARS: 128,
  MAX_GROUP_ID_CHARS: 128,
  MAX_SERVER_NAME_CHARS: 255,
  MAX_SESSION_NAME_CHARS: 255,
  MAX_SESSION_LABEL_CHARS: 255,
  MAX_PROJECT_NAME_CHARS: 200,
  MAX_PROJECT_DIR_CHARS: 1024,
  MAX_TAGS: 20,
  MAX_TAG_CHARS: 40,
  MAX_METRICS: 12,
  MAX_METRIC_LABEL_CHARS: 48,
  MAX_METRIC_VALUE_CHARS: 64,
  MAX_BULLETS_PER_SECTION: 20,
  MAX_BULLET_CHARS: 400,
  MAX_DETAIL_MARKDOWN_CHARS: 16_000,
  MAX_DELIVERABLE_IDS: 20,
  DEFAULT_PAGE_SIZE: 20,
  MAX_PAGE_SIZE: 100,
  MAX_BATCH_READ_IDS: 200,
  MAX_EXPORT_REPORTS: 200,
  MAX_DIGEST_RANGE_MS: 90 * 24 * 60 * 60 * 1000,
  DAILY_DIGEST_MS: 24 * 60 * 60 * 1000,
  WEEKLY_DIGEST_MS: 7 * 24 * 60 * 60 * 1000,
  MAX_TZ_OFFSET_MINUTES: 840,
  MIN_TZ_OFFSET_MINUTES: -840,
} as const;

export const WORK_REPORT_DEDUP_PREFIX = {
  TASK_PAIR: 'task_pair',
  CRON_EXEC: 'cron_exec',
  DIGEST: 'digest',
} as const;

export interface WorkReportMetric {
  label: string;
  value: string;
  tone?: WorkReportMetricTone;
}

export interface WorkReportStructuredBody {
  metrics?: WorkReportMetric[];
  highlights?: string[];
  risksOrDecisions?: string[];
  nextSteps?: string[];
  detailsMarkdown?: string;
}

export interface WorkReportGroupInfo {
  groupId: string;
  groupName: string;
  parentGroupId?: string | null;
  groupPath?: string;
  count: number;
}

export interface WorkReportRecord {
  id: string;
  userId: string;
  ownerUserId: string;
  ownerDisplayName?: string | null;
  accessRole: WorkReportAccessRole;
  groupId?: string | null;
  groupName?: string | null;
  serverId: string | null;
  serverName: string | null;
  sessionName: string | null;
  sessionLabel: string | null;
  projectName: string | null;
  projectDir: string | null;
  sourceKind: WorkReportSourceKind;
  sourceRef: string | null;
  subjectKind: string | null;
  subjectId: string | null;
  category: WorkReportCategory;
  outcome: WorkReportOutcome;
  title: string;
  summary: string;
  structuredBody: WorkReportStructuredBody;
  deliverableIds: string[];
  linkedDeliverables: DeliverableRecord[];
  tags: string[];
  dedupKey: string | null;
  reviewStatus: WorkReportReviewStatus;
  starred: boolean;
  starredAt: number | null;
  userNote: string;
  reportedAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface WorkReportProjectCount {
  projectName: string;
  count: number;
}

export interface WorkReportServerCount {
  serverId: string;
  serverName: string;
  count: number;
}

export const WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX = '__historical_name__:' as const;

export function makeHistoricalServerFilterKey(serverName: string): string {
  return `${WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX}${serverName.trim()}`;
}

export function parseHistoricalServerFilterKey(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith(WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX)) return null;
  const name = raw.slice(WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX.length).trim();
  return name || null;
}

export function isValidWorkReportServerFilterKey(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith(WORK_REPORT_HISTORICAL_SERVER_KEY_PREFIX)) {
    const name = parseHistoricalServerFilterKey(trimmed);
    return Boolean(name && name.length <= WORK_REPORT_LIMITS.MAX_SERVER_NAME_CHARS);
  }
  return trimmed.length <= WORK_REPORT_LIMITS.MAX_ID_CHARS;
}

export interface WorkReportCounts {
  total: number;
  unread: number;
  needsDecision: number;
  todayDone: number;
  failedOrAttention: number;
  starred: number;
  byCategory: Record<WorkReportCategory, number>;
  byProject: WorkReportProjectCount[];
  byServer?: WorkReportServerCount[];
}

export interface WorkReportListResponse {
  items: WorkReportRecord[];
  total: number;
  page: number;
  pageSize: number;
  counts: WorkReportCounts;
  groups: WorkReportGroupInfo[];
}

export interface WorkReportListFilter {
  scope?: WorkReportViewScope;
  groupId?: string;
  ownerUserId?: string;
  subjectKind?: string;
  subjectId?: string;
  q?: string;
  category?: WorkReportCategory;
  outcome?: WorkReportOutcome;
  doneOnly?: boolean;
  reviewStatus?: WorkReportReviewStatus;
  starredOnly?: boolean;
  needsDecisionOnly?: boolean;
  failedOrAttentionOnly?: boolean;
  serverId?: string;
  projectName?: string;
  sourceKind?: WorkReportSourceKind;
  fromTs?: number;
  toTs?: number;
  tzOffsetMinutes?: number;
  starredFirst?: boolean;
  page?: number;
  pageSize?: number;
}

export interface SubmitWorkReportInput {
  reportId?: string;
  dedupKey?: string;
  serverId?: string | null;
  serverName?: string | null;
  sessionName?: string | null;
  sessionLabel?: string | null;
  projectName?: string | null;
  projectDir?: string | null;
  sourceKind?: WorkReportSourceKind;
  sourceRef?: string | null;
  subjectKind?: string | null;
  subjectId?: string | null;
  category?: WorkReportCategory;
  outcome?: WorkReportOutcome;
  title?: string;
  summary?: string;
  structuredBody?: WorkReportStructuredBody;
  deliverableIds?: string[];
  tags?: string[];
  reportedAt?: number;
  starred?: boolean;
  userNote?: string;
  reviewStatus?: WorkReportReviewStatus;
}

export interface UpdateWorkReportInput {
  reviewStatus?: WorkReportReviewStatus;
  starred?: boolean;
  userNote?: string;
  title?: string;
  summary?: string;
  category?: WorkReportCategory;
  outcome?: WorkReportOutcome;
  subjectKind?: string | null;
  subjectId?: string | null;
  structuredBody?: WorkReportStructuredBody;
  tags?: string[];
  deliverableIds?: string[];
}

export interface BatchMarkWorkReportsReadInput {
  ids?: string[];
  beforeTs?: number;
  filter?: Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst'>;
}

export interface GenerateWorkReportDigestInput {
  period?: WorkReportDigestPeriod;
  fromTs?: number;
  toTs?: number;
  tzOffsetMinutes?: number;
  scope?: WorkReportViewScope;
  groupId?: string;
  ownerUserId?: string;
  projectName?: string;
  serverId?: string;
  title?: string;
  forceNew?: boolean;
}

export interface ExportWorkReportsCloudDocInput {
  reportIds?: string[];
  filter?: Omit<WorkReportListFilter, 'page' | 'pageSize' | 'starredFirst'>;
  name?: string;
  folderId?: string | null;
  title?: string;
}

export interface ExportWorkReportsCloudDocResult {
  docId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  reportCount: number;
}

export function isWorkReportCategory(value: unknown): value is WorkReportCategory {
  return typeof value === 'string' && (WORK_REPORT_CATEGORY_LIST as readonly string[]).includes(value);
}

export function isWorkReportOutcome(value: unknown): value is WorkReportOutcome {
  return typeof value === 'string' && (WORK_REPORT_OUTCOME_LIST as readonly string[]).includes(value);
}

export function isWorkReportReviewStatus(value: unknown): value is WorkReportReviewStatus {
  return typeof value === 'string' && (WORK_REPORT_REVIEW_STATUS_LIST as readonly string[]).includes(value);
}

export function isWorkReportSourceKind(value: unknown): value is WorkReportSourceKind {
  return typeof value === 'string' && (WORK_REPORT_SOURCE_KIND_LIST as readonly string[]).includes(value);
}

export function isWorkReportViewScope(value: unknown): value is WorkReportViewScope {
  return typeof value === 'string' && (WORK_REPORT_VIEW_SCOPE_LIST as readonly string[]).includes(value);
}

export function isWorkReportAccessRole(value: unknown): value is WorkReportAccessRole {
  return typeof value === 'string' && (WORK_REPORT_ACCESS_ROLE_LIST as readonly string[]).includes(value);
}

export function isWorkReportDigestPeriod(value: unknown): value is WorkReportDigestPeriod {
  return typeof value === 'string' && (WORK_REPORT_DIGEST_PERIOD_LIST as readonly string[]).includes(value);
}

export function isWorkReportMetricTone(value: unknown): value is WorkReportMetricTone {
  return typeof value === 'string' && (WORK_REPORT_METRIC_TONE_LIST as readonly string[]).includes(value);
}

export function emptyWorkReportCategoryCounts(): Record<WorkReportCategory, number> {
  return {
    [WORK_REPORT_CATEGORIES.TASK_RESULT]: 0,
    [WORK_REPORT_CATEGORIES.CRON_REPORT]: 0,
    [WORK_REPORT_CATEGORIES.PUBLISH_REPORT]: 0,
    [WORK_REPORT_CATEGORIES.INCIDENT_ALERT]: 0,
    [WORK_REPORT_CATEGORIES.DECISION_REQUEST]: 0,
    [WORK_REPORT_CATEGORIES.DIGEST]: 0,
  };
}

/** Reject NUL bytes and unpaired UTF-16 surrogates that break PostgreSQL jsonb/text parsing. */
export function hasUnsafeJsonbCodeUnit(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0) return true;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function clampTzOffsetMinutes(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  const rounded = Math.trunc(raw);
  return Math.max(
    WORK_REPORT_LIMITS.MIN_TZ_OFFSET_MINUTES,
    Math.min(WORK_REPORT_LIMITS.MAX_TZ_OFFSET_MINUTES, rounded),
  );
}

export function computeLocalDayStartMs(nowMs: number, tzOffsetMinutes = 0): number {
  const offsetMs = clampTzOffsetMinutes(tzOffsetMinutes) * 60_000;
  const shifted = new Date(nowMs + offsetMs);
  shifted.setUTCHours(0, 0, 0, 0);
  return shifted.getTime() - offsetMs;
}

export function normalizeWorkReportTags(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    if (hasUnsafeJsonbCodeUnit(entry)) return null;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > WORK_REPORT_LIMITS.MAX_TAG_CHARS) return null;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length > WORK_REPORT_LIMITS.MAX_TAGS) return null;
  }
  return out;
}

export function normalizeDeliverableIds(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    if (hasUnsafeJsonbCodeUnit(entry)) return null;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > WORK_REPORT_LIMITS.MAX_ID_CHARS) return null;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > WORK_REPORT_LIMITS.MAX_DELIVERABLE_IDS) return null;
  }
  return out;
}

export function normalizeWorkReportMetrics(raw: unknown): WorkReportMetric[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > WORK_REPORT_LIMITS.MAX_METRICS) return null;
  const out: WorkReportMetric[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.label !== 'string' || typeof rec.value !== 'string') return null;
    if (hasUnsafeJsonbCodeUnit(rec.label) || hasUnsafeJsonbCodeUnit(rec.value)) return null;
    const label = rec.label.trim();
    const value = rec.value.trim();
    if (!label || label.length > WORK_REPORT_LIMITS.MAX_METRIC_LABEL_CHARS) return null;
    if (!value || value.length > WORK_REPORT_LIMITS.MAX_METRIC_VALUE_CHARS) return null;
    let tone: WorkReportMetricTone | undefined;
    if (rec.tone !== undefined) {
      if (!isWorkReportMetricTone(rec.tone)) return null;
      tone = rec.tone;
    }
    out.push({ label, value, ...(tone ? { tone } : {}) });
  }
  return out;
}

function normalizeBulletList(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  if (raw.length > WORK_REPORT_LIMITS.MAX_BULLETS_PER_SECTION) return null;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') return null;
    if (hasUnsafeJsonbCodeUnit(entry)) return null;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.length > WORK_REPORT_LIMITS.MAX_BULLET_CHARS) return null;
    out.push(trimmed);
  }
  return out;
}

export function normalizeWorkReportStructuredBody(raw: unknown): WorkReportStructuredBody | null {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: WorkReportStructuredBody = {};

  if (obj.metrics !== undefined) {
    const metrics = normalizeWorkReportMetrics(obj.metrics);
    if (!metrics) return null;
    if (metrics.length > 0) out.metrics = metrics;
  }
  if (obj.highlights !== undefined) {
    const highlights = normalizeBulletList(obj.highlights);
    if (!highlights) return null;
    if (highlights.length > 0) out.highlights = highlights;
  }
  if (obj.risksOrDecisions !== undefined) {
    const risksOrDecisions = normalizeBulletList(obj.risksOrDecisions);
    if (!risksOrDecisions) return null;
    if (risksOrDecisions.length > 0) out.risksOrDecisions = risksOrDecisions;
  }
  if (obj.nextSteps !== undefined) {
    const nextSteps = normalizeBulletList(obj.nextSteps);
    if (!nextSteps) return null;
    if (nextSteps.length > 0) out.nextSteps = nextSteps;
  }
  if (obj.detailsMarkdown !== undefined && obj.detailsMarkdown !== null) {
    if (typeof obj.detailsMarkdown !== 'string') return null;
    if (hasUnsafeJsonbCodeUnit(obj.detailsMarkdown)) return null;
    const trimmed = obj.detailsMarkdown.trim();
    if (trimmed.length > WORK_REPORT_LIMITS.MAX_DETAIL_MARKDOWN_CHARS) return null;
    if (trimmed) out.detailsMarkdown = trimmed;
  }
  return out;
}

export function buildTaskPairReportDedupKey(
  serverId: string,
  taskId: string,
  kind: 'done' | 'attention',
  round?: number,
): string {
  const base = kind === 'done'
    ? `${WORK_REPORT_DEDUP_PREFIX.TASK_PAIR}:${serverId}:${taskId}:done`
    : `${WORK_REPORT_DEDUP_PREFIX.TASK_PAIR}:${serverId}:${taskId}:attention:r${Math.max(0, Math.trunc(round ?? 0))}`;
  return base.slice(0, WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS);
}

export function buildCronExecReportDedupKey(executionId: string): string {
  return `${WORK_REPORT_DEDUP_PREFIX.CRON_EXEC}:${executionId}`.slice(0, WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS);
}

export function buildDigestReportDedupKey(
  period: WorkReportDigestPeriod,
  fromTs: number,
  toTs: number,
  scopeKey?: string | {
    scope?: string;
    groupId?: string;
    ownerUserId?: string;
    serverId?: string;
    projectName?: string;
    scopeHash?: string;
  },
): string {
  const windowPart = period === WORK_REPORT_DIGEST_PERIODS.CUSTOM
    ? `${Math.trunc(fromTs)}-${Math.trunc(toTs)}`
    : `${new Date(fromTs).toISOString().slice(0, 10)}:${new Date(toTs).toISOString().slice(0, 10)}`;

  let scopePart = '';
  if (typeof scopeKey === 'string') {
    const trimmed = scopeKey.trim();
    if (trimmed) scopePart = `:${trimmed}`;
  } else if (scopeKey && typeof scopeKey === 'object') {
    if (scopeKey.scopeHash?.trim()) {
      scopePart = `:h=${scopeKey.scopeHash.trim()}`;
    } else {
      const pairs = Object.entries({
        groupId: scopeKey.groupId?.trim(),
        ownerUserId: scopeKey.ownerUserId?.trim(),
        projectName: scopeKey.projectName?.trim(),
        scope: scopeKey.scope?.trim(),
        serverId: scopeKey.serverId?.trim(),
      })
        .filter((entry): entry is [string, string] => Boolean(entry[1]))
        .sort(([a], [b]) => a.localeCompare(b));
      if (pairs.length > 0) {
        scopePart = `:${JSON.stringify(Object.fromEntries(pairs))}`;
      }
    }
  }
  const full = `${WORK_REPORT_DEDUP_PREFIX.DIGEST}:${period}:${windowPart}${scopePart}`;
  if (full.length <= WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS) return full;
  // Deterministic dual-lane FNV-1a hex suffix when unhashed direct callers exceed max length.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < full.length; i += 1) {
    const c = full.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  const suffix = `:overflow=${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
  return `${full.slice(0, WORK_REPORT_LIMITS.MAX_DEDUP_KEY_CHARS - suffix.length)}${suffix}`;
}

export function sanitizeWorkReportExportFilename(raw: string, fallback = 'work-reports.md'): string {
  const cleaned = raw
    .replace(/[\r\n\0-\x1f\x7f"\\/:*?<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .trim();
  const base = cleaned || fallback.replace(/\.md$/i, '');
  const withExt = base.toLowerCase().endsWith('.md') ? base : `${base}.md`;
  return withExt.slice(0, 120);
}

function escapeMdInline(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

export function formatWorkReportsMarkdown(
  reports: readonly WorkReportRecord[],
  options: { title?: string; generatedAt?: number } = {},
): string {
  const heading = escapeMdInline(options.title?.trim() || 'Work Reports');
  const generatedIso = new Date(options.generatedAt ?? Date.now()).toISOString();
  const lines: string[] = [
    `# ${heading}`,
    '',
    `Generated: ${generatedIso} | Total: ${reports.length}`,
    '',
  ];

  if (reports.length === 0) {
    lines.push('_No work reports matched the selected criteria._', '');
    return lines.join('\n');
  }

  for (const report of reports) {
    const reportedIso = new Date(report.reportedAt).toISOString();
    const metaParts: string[] = [
      `Category: \`${report.category}\``,
      `Outcome: \`${report.outcome}\``,
      `Source: \`${report.sourceKind}\``,
      `Status: \`${report.reviewStatus}\``,
    ];
    if (report.starred) metaParts.push('Starred');
    if (report.projectName) metaParts.push(`Project: ${escapeMdInline(report.projectName)}`);
    if (report.serverName) metaParts.push(`Server: ${escapeMdInline(report.serverName)}`);
    if (report.sessionLabel || report.sessionName) {
      metaParts.push(`Session: ${escapeMdInline(report.sessionLabel || report.sessionName || '')}`);
    }
    metaParts.push(`Reported: ${reportedIso}`);

    lines.push(`## ${escapeMdInline(report.title)}`);
    lines.push('');
    lines.push(`- ${metaParts.join(' | ')}`);
    if (report.tags.length > 0) {
      lines.push(`- Tags: ${report.tags.map((t) => `\`${escapeMdInline(t)}\``).join(' ')}`);
    }
    lines.push('');

    if (report.summary.trim()) {
      lines.push(report.summary.trim());
      lines.push('');
    }

    const body = report.structuredBody ?? {};
    if (body.metrics && body.metrics.length > 0) {
      lines.push('| Metric | Value |');
      lines.push('| --- | --- |');
      for (const m of body.metrics) {
        lines.push(`| ${escapeMdInline(m.label).replace(/\|/g, '\\|')} | ${escapeMdInline(m.value).replace(/\|/g, '\\|')} |`);
      }
      lines.push('');
    }
    if (body.highlights && body.highlights.length > 0) {
      lines.push('### Highlights');
      for (const item of body.highlights) lines.push(`- ${item.trim()}`);
      lines.push('');
    }
    if (body.risksOrDecisions && body.risksOrDecisions.length > 0) {
      lines.push('### Risks & Decisions');
      for (const item of body.risksOrDecisions) lines.push(`- ${item.trim()}`);
      lines.push('');
    }
    if (body.nextSteps && body.nextSteps.length > 0) {
      lines.push('### Next Steps');
      for (const item of body.nextSteps) lines.push(`- ${item.trim()}`);
      lines.push('');
    }
    if (body.detailsMarkdown?.trim()) {
      lines.push('### Details');
      lines.push(body.detailsMarkdown.trim());
      lines.push('');
    }
    if (report.linkedDeliverables.length > 0) {
      lines.push('### Linked Deliverables');
      for (const del of report.linkedDeliverables) {
        const itemSummary = del.items.map((it) => it.name).filter(Boolean).join(', ');
        lines.push(`- **${escapeMdInline(del.title)}**${itemSummary ? ` — ${escapeMdInline(itemSummary)}` : ''}`);
      }
      lines.push('');
    }
    if (report.userNote.trim()) {
      lines.push(`> Note: ${report.userNote.trim().replace(/\r?\n/g, '\n> ')}`);
      lines.push('');
    }
    lines.push('---', '');
  }

  return lines.join('\n');
}
