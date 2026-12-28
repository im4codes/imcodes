import { CRON_COMPLETION_POLICY, CRON_EXECUTION_STATUS_SKIPPED_OK, CRON_RECEIPT_STATES } from '../../../shared/cron-types.js';
import {
  isGlobalTaskAttentionNeeded,
  type GlobalTaskSummaryRow,
} from '../../../shared/global-task-mode.js';
import {
  isKnownTestProjectName,
  isKnownTestSessionName,
} from '../../../shared/test-session-guard.js';
import {
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_LIMITS,
  WORK_REPORT_METRIC_TONES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_SOURCE_KINDS,
  buildCronExecReportDedupKey,
  buildTaskPairReportDedupKey,
  type WorkReportCategory,
  type WorkReportMetric,
  type WorkReportOutcome,
  type WorkReportStructuredBody,
} from '../../../shared/work-reports.js';
import type { Database } from '../db/client.js';
import { createOrUpsertWorkReport } from '../db/work-reports.js';
import logger from '../util/logger.js';
import { isRawSubSessionName } from './session-origin.js';

const CRON_SILENT_OR_TRANSIENT_STATUSES: ReadonlySet<string> = new Set([
  CRON_EXECUTION_STATUS_SKIPPED_OK,
  'skipped_busy',
  'skipped',
  'precheck_skipped',
  'cancelled',
  'cancelled_by_pause',
  'pending_dispatch',
  'dispatching',
  'sending',
  'awaiting_retry',
  'accepted',
]);

const CRON_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  'error',
  'failed',
  'timeout',
]);

const CRON_PARTIAL_STATUSES: ReadonlySet<string> = new Set([
  'partial',
]);

const CRON_SUCCESS_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'dispatched',
  'manual_trigger',
]);

const TASK_ATTENTION_STATUSES: ReadonlySet<string> = new Set([
  'blocked',
  'needs_input',
  'needs_attention',
  'awaiting_brain_decision',
]);

function truncate(raw: string, maxLen: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

function isTaskRowAttention(row: Pick<GlobalTaskSummaryRow, 'status' | 'flags' | 'needsAttention'>): boolean {
  if (row.needsAttention) return true;
  if (TASK_ATTENTION_STATUSES.has(row.status)) return true;
  return isGlobalTaskAttentionNeeded(row.status, row.flags);
}

function buildTaskPairStructuredBody(
  row: GlobalTaskSummaryRow,
  kind: 'done' | 'attention',
): { body: WorkReportStructuredBody; outcome: WorkReportOutcome; category: WorkReportCategory; summary: string } {
  const metrics: WorkReportMetric[] = [];
  const { total, implemented, audited } = row.checklist;
  if (total > 0) {
    metrics.push({
      label: 'Implemented',
      value: `${implemented}/${total}`,
      tone: implemented >= total ? WORK_REPORT_METRIC_TONES.POSITIVE : WORK_REPORT_METRIC_TONES.WARNING,
    });
    if (audited > 0 || (row.auditor && row.auditor !== 'none' && row.auditor !== '__none__')) {
      metrics.push({
        label: 'Audited',
        value: `${audited}/${total}`,
        tone: audited >= total ? WORK_REPORT_METRIC_TONES.POSITIVE : WORK_REPORT_METRIC_TONES.WARNING,
      });
    }
  }
  if (row.round > 0) {
    metrics.push({
      label: 'Round',
      value: `R${row.round}`,
      tone: WORK_REPORT_METRIC_TONES.NEUTRAL,
    });
  }
  if (row.reworkCount && row.reworkCount > 0) {
    metrics.push({
      label: 'Rework',
      value: String(row.reworkCount),
      tone: WORK_REPORT_METRIC_TONES.WARNING,
    });
  }
  if (row.lastAudit?.verb) {
    metrics.push({
      label: 'Audit',
      value: row.lastAudit.verb,
      tone: row.lastAudit.verb === 'PASS' ? WORK_REPORT_METRIC_TONES.POSITIVE : WORK_REPORT_METRIC_TONES.DANGER,
    });
  }

  const highlights: string[] = [];
  const risksOrDecisions: string[] = [];
  const nextSteps: string[] = [];

  if (row.liveSummary?.trim()) {
    const clean = truncate(row.liveSummary, WORK_REPORT_LIMITS.MAX_BULLET_CHARS);
    if (kind === 'attention') {
      risksOrDecisions.push(clean);
    } else {
      highlights.push(clean);
    }
  }
  if (row.lastAudit?.summary?.trim()) {
    const clean = truncate(`Audit R${row.lastAudit.round}: ${row.lastAudit.summary}`, WORK_REPORT_LIMITS.MAX_BULLET_CHARS);
    // Keep completed task reports and internal REWORK audit notes out of `risksOrDecisions`.
    highlights.push(clean);
  }
  if (row.flags.length > 0 && kind === 'attention') {
    risksOrDecisions.push(truncate(`Flags: ${row.flags.join(', ')}`, WORK_REPORT_LIMITS.MAX_BULLET_CHARS));
  }

  const hasIncompleteChecklist = total > 0 && implemented < total;
  const isUnintegrated = row.flags.includes('unintegrated') || row.flags.includes('needs_merge');
  if (kind === 'done' && isUnintegrated) {
    nextSteps.push('Integrate or merge verified commits into target branch.');
  }
  if (kind === 'done' && hasIncompleteChecklist) {
    nextSteps.push(`Review remaining checklist items (${implemented}/${total} implemented).`);
  }
  if (kind === 'attention' && risksOrDecisions.length === 0) {
    risksOrDecisions.push(`Task status entered "${row.status}" and requires attention or decision.`);
  }

  const summarySource = row.liveSummary?.trim()
    || row.lastAudit?.summary?.trim()
    || (kind === 'done'
      ? `Task completed${total > 0 ? ` (${implemented}/${total} implemented)` : ''}.`
      : `Task requires attention (status: ${row.status}).`);

  const outcome: WorkReportOutcome = kind === 'attention'
    ? WORK_REPORT_OUTCOMES.BLOCKED
    : (hasIncompleteChecklist ? WORK_REPORT_OUTCOMES.PARTIAL : WORK_REPORT_OUTCOMES.SUCCESS);
  const category: WorkReportCategory = kind === 'attention'
    ? WORK_REPORT_CATEGORIES.DECISION_REQUEST
    : WORK_REPORT_CATEGORIES.TASK_RESULT;

  return {
    body: {
      ...(metrics.length > 0 ? { metrics } : {}),
      ...(highlights.length > 0 ? { highlights } : {}),
      ...(risksOrDecisions.length > 0 ? { risksOrDecisions } : {}),
      ...(nextSteps.length > 0 ? { nextSteps } : {}),
    },
    outcome,
    category,
    summary: truncate(summarySource, WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS),
  };
}

/**
 * Best-effort auto-ingest for meaningful task-pair transitions (`done` and
 * `blocked` / `needs_attention` / `needs_input`). Never throws and strictly
 * excludes test sessions/projects covered by `shared/test-session-guard.ts`.
 */
export async function maybeAutoIngestTaskPairReport(
  db: Database,
  params: {
    serverId: string;
    prevRow: GlobalTaskSummaryRow | null;
    nextRow: GlobalTaskSummaryRow;
  },
): Promise<{ ingested: boolean; reason?: string }> {
  try {
    const { serverId, prevRow, nextRow } = params;
    if (!serverId || !nextRow.taskId) return { ingested: false, reason: 'missing_ids' };

    if (
      (nextRow.brainSession && isKnownTestSessionName(nextRow.brainSession))
      || (nextRow.projectName && isKnownTestProjectName(nextRow.projectName))
    ) {
      return { ingested: false, reason: 'test_session' };
    }

    const becameDone = nextRow.status === 'done' && prevRow?.status !== 'done';
    const isAttentionNow = !becameDone && nextRow.status !== 'done' && nextRow.status !== 'cancelled' && isTaskRowAttention(nextRow);
    const wasAttentionBefore = prevRow ? isTaskRowAttention(prevRow) : false;
    const becameAttention = isAttentionNow && (
      !prevRow
      || !wasAttentionBefore
      || prevRow.round !== nextRow.round
      || prevRow.status !== nextRow.status
    );

    if (!becameDone && !becameAttention) {
      return { ingested: false, reason: 'no_meaningful_transition' };
    }

    const server = await db.queryOne<{ user_id: string | null; name: string | null }>(
      'SELECT user_id, name FROM servers WHERE id = $1',
      [serverId],
    );
    const ownerUserId = server?.user_id?.trim();
    if (!ownerUserId) return { ingested: false, reason: 'missing_owner' };

    const kind: 'done' | 'attention' = becameDone ? 'done' : 'attention';
    const { body, outcome, category, summary } = buildTaskPairStructuredBody(nextRow, kind);
    const titleBase = nextRow.title?.trim() || nextRow.taskId;
    const title = truncate(
      kind === 'attention' ? `[Attention] ${titleBase}` : titleBase,
      WORK_REPORT_LIMITS.MAX_TITLE_CHARS,
    );

    const tags = ['task-pair', kind];
    if (nextRow.projectName?.trim()) tags.push(truncate(nextRow.projectName, WORK_REPORT_LIMITS.MAX_TAG_CHARS));

    await createOrUpsertWorkReport(db, {
      userId: ownerUserId,
      resetUnreadOnChange: false,
      input: {
        dedupKey: buildTaskPairReportDedupKey(serverId, nextRow.taskId, kind, nextRow.round),
        serverId,
        serverName: server?.name ?? nextRow.serverName ?? null,
        sessionName: nextRow.brainSession || null,
        sessionLabel: nextRow.brainLabel || null,
        projectName: nextRow.projectName || null,
        sourceKind: WORK_REPORT_SOURCE_KINDS.TASK_PAIR,
        sourceRef: nextRow.taskId,
        category,
        outcome,
        title,
        summary,
        structuredBody: body,
        tags,
        reportedAt: nextRow.endedAt && nextRow.endedAt > 0 ? nextRow.endedAt : (nextRow.updatedAt || Date.now()),
      },
    });
    return { ingested: true };
  } catch (err) {
    logger.warn({ err, serverId: params.serverId, taskId: params.nextRow?.taskId }, 'work-reports task-pair auto-ingest failed');
    return { ingested: false, reason: 'error' };
  }
}

export function classifyCronExecutionForWorkReport(input: {
  status: string;
  receiptState?: string | null;
}): { category: WorkReportCategory; outcome: WorkReportOutcome } | null {
  const status = input.status.trim().toLowerCase();
  if (!status || CRON_SILENT_OR_TRANSIENT_STATUSES.has(status)) {
    return null;
  }
  if (CRON_FAILURE_STATUSES.has(status) || input.receiptState === CRON_RECEIPT_STATES.UNCERTAIN) {
    return null;
  }
  if (CRON_PARTIAL_STATUSES.has(status)) {
    return {
      category: WORK_REPORT_CATEGORIES.CRON_REPORT,
      outcome: WORK_REPORT_OUTCOMES.PARTIAL,
    };
  }
  if (CRON_SUCCESS_STATUSES.has(status)) {
    // Only treat `dispatched` / `manual_trigger` as reportable when actually confirmed delivered
    // (skip initial unconfirmed sends so we never report a message before the daemon executes it).
    if ((status === 'dispatched' || status === 'manual_trigger') && input.receiptState !== CRON_RECEIPT_STATES.CONFIRMED) {
      return null;
    }
    return {
      category: WORK_REPORT_CATEGORIES.CRON_REPORT,
      outcome: WORK_REPORT_OUTCOMES.SUCCESS,
    };
  }
  return null;
}

const INTERNAL_CRON_NAME_RE = /heartbeat|keepalive|watchdog/i;
const INTERNAL_CRON_CONTROL_RE = /imcodes-cron-control|supervision_cron_control/i;
const CRON_INFRA_DETAIL_RE = /cron target session not found|daemon.*offline|share_revoked|receipt_uncertain|manual_dispatch_expired|skipped_busy|^(?:error|failed|timeout)$/i;

interface ParsedCronActionMeta {
  sessionName: string | null;
  selfManaged: boolean;
}

function parseCronActionMeta(rawAction: string | null | undefined): ParsedCronActionMeta {
  if (!rawAction) return { sessionName: null, selfManaged: false };
  try {
    const parsed = JSON.parse(rawAction) as {
      sessionName?: unknown;
      selfManaged?: unknown;
      action?: { sessionName?: unknown; selfManaged?: unknown };
    };
    const direct = typeof parsed.sessionName === 'string' ? parsed.sessionName.trim() : '';
    const nested = typeof parsed.action?.sessionName === 'string' ? parsed.action.sessionName.trim() : '';
    return {
      sessionName: direct || nested || null,
      selfManaged: parsed.selfManaged === true || parsed.action?.selfManaged === true,
    };
  } catch {
    return { sessionName: null, selfManaged: false };
  }
}

/**
 * Legacy helper retained for direct callers, hardened to reject internal/self-managed/
 * heartbeat/sub-session cron jobs and scheduling infrastructure failures. Cron dispatchers
 * no longer auto-ingest execution results into `work_reports`.
 */
export async function maybeAutoIngestCronReport(
  db: Database,
  params: {
    serverId: string;
    jobId: string;
    executionId?: string | null;
    status: string;
    detail?: string | null;
    receiptState?: string | null;
    reportedAt?: number;
  },
): Promise<{ ingested: boolean; reason?: string }> {
  try {
    const classification = classifyCronExecutionForWorkReport({
      status: params.status,
      receiptState: params.receiptState,
    });
    if (!classification) {
      return { ingested: false, reason: 'silent_or_transient' };
    }
    const detailText = params.detail?.trim() ?? '';
    if (detailText && CRON_INFRA_DETAIL_RE.test(detailText)) {
      return { ingested: false, reason: 'infra_error' };
    }
    const executionId = params.executionId?.trim();
    if (!executionId || !params.serverId || !params.jobId) {
      return { ingested: false, reason: 'missing_ids' };
    }

    const job = await db.queryOne<{
      id: string;
      user_id: string | null;
      server_id: string;
      name: string | null;
      action: string | null;
      project_name?: string | null;
      target_session_name?: string | null;
      target_role?: string | null;
      completion_policy?: string | null;
    }>(
      'SELECT id, user_id, server_id, name, action, project_name, target_session_name, target_role, completion_policy FROM cron_jobs WHERE id = $1 AND server_id = $2',
      [params.jobId, params.serverId],
    );
    if (!job?.user_id) {
      return { ingested: false, reason: 'missing_job_owner' };
    }

    if (job.completion_policy === CRON_COMPLETION_POLICY.UNTIL_COMPLETE) {
      return { ingested: false, reason: 'internal_cron_policy' };
    }
    const jobName = job.name?.trim() || job.id;
    if (INTERNAL_CRON_NAME_RE.test(jobName)) {
      return { ingested: false, reason: 'heartbeat_cron' };
    }
    if (
      INTERNAL_CRON_CONTROL_RE.test(jobName)
      || (job.action && INTERNAL_CRON_CONTROL_RE.test(job.action))
    ) {
      return { ingested: false, reason: 'internal_cron_control' };
    }

    const actionMeta = parseCronActionMeta(job.action);
    if (actionMeta.selfManaged) {
      return { ingested: false, reason: 'self_managed_cron' };
    }
    // Follow dispatcher target precedence (`target_session_name` overrides `action.sessionName`
    // and `deck_<project_name>_<target_role>` fallback) — see `job-dispatch.ts`.
    const targetSessionName = job.target_session_name?.trim() || null;
    const sessionName = targetSessionName
      || actionMeta.sessionName
      || (job.project_name?.trim() ? `deck_${job.project_name.trim()}_${job.target_role?.trim() || 'brain'}` : null);
    if (isRawSubSessionName(sessionName) || isRawSubSessionName(targetSessionName)) {
      return { ingested: false, reason: 'sub_session_cron' };
    }
    if (
      (sessionName && isKnownTestSessionName(sessionName))
      || (actionMeta.sessionName && isKnownTestSessionName(actionMeta.sessionName))
      || (job.project_name && isKnownTestProjectName(job.project_name))
    ) {
      return { ingested: false, reason: 'test_session' };
    }

    const server = await db.queryOne<{ name: string | null }>(
      'SELECT name FROM servers WHERE id = $1',
      [params.serverId],
    );

    const title = truncate(jobName, WORK_REPORT_LIMITS.MAX_TITLE_CHARS);
    const summary = truncate(
      detailText || `Scheduled job completed (${params.status}).`,
      WORK_REPORT_LIMITS.MAX_SUMMARY_CHARS,
    );

    const body: WorkReportStructuredBody = {
      metrics: [
        {
          label: 'Status',
          value: truncate(params.status, WORK_REPORT_LIMITS.MAX_METRIC_VALUE_CHARS),
          tone: classification.outcome === WORK_REPORT_OUTCOMES.PARTIAL
            ? WORK_REPORT_METRIC_TONES.WARNING
            : WORK_REPORT_METRIC_TONES.POSITIVE,
        },
      ],
      highlights: [truncate(summary, WORK_REPORT_LIMITS.MAX_BULLET_CHARS)],
    };

    await createOrUpsertWorkReport(db, {
      userId: job.user_id,
      resetUnreadOnChange: false,
      input: {
        dedupKey: buildCronExecReportDedupKey(executionId),
        serverId: params.serverId,
        serverName: server?.name ?? null,
        sessionName,
        projectName: job.project_name?.trim() || null,
        sourceKind: WORK_REPORT_SOURCE_KINDS.CRON_JOB,
        sourceRef: `${job.id}:${executionId}`,
        category: classification.category,
        outcome: classification.outcome,
        title,
        summary,
        structuredBody: body,
        tags: ['cron', 'report'],
        reportedAt: params.reportedAt ?? Date.now(),
      },
    });
    return { ingested: true };
  } catch (err) {
    logger.warn(
      { err, serverId: params.serverId, jobId: params.jobId, executionId: params.executionId },
      'work-reports cron auto-ingest failed',
    );
    return { ingested: false, reason: 'error' };
  }
}
