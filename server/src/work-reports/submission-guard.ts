import {
  WORK_REPORT_CATEGORIES,
  WORK_REPORT_OUTCOMES,
  WORK_REPORT_SOURCE_KINDS,
  type SubmitWorkReportInput,
  type WorkReportStructuredBody,
} from '../../../shared/work-reports.js';
import type { Database } from '../db/client.js';

export const WORK_REPORT_COALESCE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const WORK_REPORT_COALESCE_CANDIDATE_LIMIT = 30;

export const INTERNAL_WORK_REPORT_NOISE_REASON =
  'Internal task-pair queue census, supervision heartbeat, and orchestration polling reports belong in Global Task Mode and must not be submitted to work reports.';

const UNCONDITIONAL_INTERNAL_DEDUP_KEY_PREFIXES: readonly string[] = [
  'task_pair:',
  'cron_exec:',
  'pair-census',
  'pair_census',
  'pair-queue',
  'pair_queue',
  'supervision_cron',
  'supervision-cron',
  'supervision_heartbeat',
  'supervision-heartbeat',
  'supervision_keepalive',
  'supervision-keepalive',
];

const AMBIGUOUS_SUPERVISION_PREFIXES: readonly string[] = [
  'supervision:',
  'supervision-',
];

// Strict known IM.codes supervision key shapes (date-stamped phase/census/hb keys
// and `supervision:<node>:<hb|heartbeat|keepalive|census|phase>`), never matching
// arbitrary business words like `-network-heartbeat` or `-migration-phase-2`.
const KNOWN_INTERNAL_SUPERVISION_KEY_RE =
  /^supervision(?:[-:]\d{4}-\d{2}-\d{2}(?:[-:](?:phase|census|heartbeat|keepalive|hb)(?:$|[-:_a-z0-9]))?|:[a-z0-9._-]+:(?:hb|heartbeat|keepalive|census|phase)(?:$|:))/i;

const PROTECTED_BUSINESS_CATEGORIES: ReadonlySet<string> = new Set([
  WORK_REPORT_CATEGORIES.INCIDENT_ALERT,
  WORK_REPORT_CATEGORIES.PUBLISH_REPORT,
  WORK_REPORT_CATEGORIES.DECISION_REQUEST,
]);

const INTERNAL_CHECK_CATEGORIES: ReadonlySet<string> = new Set([
  WORK_REPORT_CATEGORIES.CRON_REPORT,
  WORK_REPORT_CATEGORIES.DIGEST,
  WORK_REPORT_CATEGORIES.TASK_RESULT,
]);

const INTERNAL_ORCHESTRATION_SUBJECT_RE =
  /配对队列|配对运行普查|配对普查|任务对队列|任务对普查|任务监督|运行任务监督|监督心跳|监督巡检|pair[\s_-]*(?:census|queue)|pair_list|awaiting_brain_decision|workspace\s+preparation\s+failed|execution_pool|supervision[\s_-]*(?:cron|heartbeat|keepalive|census)/i;

const INTERNAL_ORCHESTRATION_STATE_RE =
  /\bqueued\b|排队|并发上限|普查|巡检|受阻|阻塞|运行中\s*0|\bheartbeat\b|\bkeepalive\b|心跳|workspace\s+preparation\s+failed|\bpair_list\b|\bawaiting_brain_decision\b/i;

const ALERT_OUTCOMES: ReadonlySet<string> = new Set([
  WORK_REPORT_OUTCOMES.BLOCKED,
  WORK_REPORT_OUTCOMES.ATTENTION,
  WORK_REPORT_OUTCOMES.FAILED,
]);

const PERIODIC_CATEGORIES: ReadonlySet<string> = new Set([
  WORK_REPORT_CATEGORIES.CRON_REPORT,
  WORK_REPORT_CATEGORIES.DIGEST,
]);

const VOLATILE_DEDUP_SUFFIX_RE =
  /(?:[-:_]execution[-:_][0-9a-f-]{8,}|[-:_][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[-:_]run[-:_]\w+|[-:_][0-9a-f]{12,}|[-:_]\d{10,13})$/i;

export interface WorkReportNoiseInput {
  dedupKey?: string | null;
  sourceKind?: string | null;
  category?: string | null;
  outcome?: string | null;
  title?: string | null;
  summary?: string | null;
  tags?: readonly string[] | null;
  structuredBody?: WorkReportStructuredBody | null;
}

export type WorkReportNoiseClassification =
  | { blocked: true; reason: string }
  | { blocked: false };

function collectSearchableText(input: WorkReportNoiseInput): string {
  const parts: string[] = [];
  if (input.title) parts.push(input.title);
  if (input.summary) parts.push(input.summary);
  if (input.tags && input.tags.length > 0) parts.push(...input.tags);
  const body = input.structuredBody;
  if (body) {
    if (body.highlights && body.highlights.length > 0) parts.push(...body.highlights);
    if (body.risksOrDecisions && body.risksOrDecisions.length > 0) parts.push(...body.risksOrDecisions);
    if (body.nextSteps && body.nextSteps.length > 0) parts.push(...body.nextSteps);
  }
  return parts.join('\n');
}

/**
 * Precisely detects IM.codes internal task-pair queue census, supervision heartbeat,
 * and orchestration polling noise submitted via `submit_work_report`.
 * Never blocks legitimate `incident_alert`, `publish_report`, or `decision_request`
 * unless they carry an explicit internal orchestration `dedupKey` prefix.
 */
export function classifyInternalSupervisionReportNoise(
  input: WorkReportNoiseInput,
): WorkReportNoiseClassification {
  const rawDedup = input.dedupKey?.trim().toLowerCase() ?? '';
  if (rawDedup && UNCONDITIONAL_INTERNAL_DEDUP_KEY_PREFIXES.some((prefix) => rawDedup.startsWith(prefix))) {
    return { blocked: true, reason: INTERNAL_WORK_REPORT_NOISE_REASON };
  }

  const category = input.category ?? WORK_REPORT_CATEGORIES.TASK_RESULT;
  // Never misclassify explicit production incidents, releases, or owner decisions
  // unless they matched an unconditional internal orchestration dedupKey prefix above.
  if (PROTECTED_BUSINESS_CATEGORIES.has(category)) {
    return { blocked: false };
  }

  const text = collectSearchableText(input);
  if (rawDedup && AMBIGUOUS_SUPERVISION_PREFIXES.some((prefix) => rawDedup.startsWith(prefix))) {
    if (
      KNOWN_INTERNAL_SUPERVISION_KEY_RE.test(rawDedup)
      || (INTERNAL_ORCHESTRATION_SUBJECT_RE.test(text) && INTERNAL_ORCHESTRATION_STATE_RE.test(text))
    ) {
      return { blocked: true, reason: INTERNAL_WORK_REPORT_NOISE_REASON };
    }
    return { blocked: false };
  }

  const isCheckableSourceOrCategory =
    input.sourceKind === WORK_REPORT_SOURCE_KINDS.CRON_JOB
    || INTERNAL_CHECK_CATEGORIES.has(category);
  if (!isCheckableSourceOrCategory || !text) {
    return { blocked: false };
  }

  if (INTERNAL_ORCHESTRATION_SUBJECT_RE.test(text) && INTERNAL_ORCHESTRATION_STATE_RE.test(text)) {
    return { blocked: true, reason: INTERNAL_WORK_REPORT_NOISE_REASON };
  }
  return { blocked: false };
}

/**
 * Strips trailing volatile per-run execution IDs, UUIDs, 12+ char hex suffixes,
 * or 10-13 digit Unix timestamps from a dedupKey while leaving stable business keys
 * (such as `release-1.6.2`, `daily-2026-12-30`, `node-101`) intact.
 */
export function extractDedupKeyStem(dedupKey: string | null | undefined): string | null {
  const raw = dedupKey?.trim();
  if (!raw) return null;
  let current = raw;
  for (let i = 0; i < 3; i += 1) {
    const next = current.replace(VOLATILE_DEDUP_SUFFIX_RE, '').trim();
    if (!next || next === current) break;
    current = next;
  }
  return current.toLowerCase();
}

export function hasVolatileDedupKeySuffix(dedupKey: string | null | undefined): boolean {
  const raw = dedupKey?.trim();
  if (!raw) return false;
  const stem = extractDedupKeyStem(raw);
  return Boolean(stem && stem !== raw.toLowerCase());
}

export function normalizeWorkReportTitleForCoalesce(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[。！!？?.,，；;：:…]+$/g, '')
    .trim();
}

/**
 * Determines whether a submission without `reportId` (and without an exact `dedupKey` hit)
 * should look for a matching recent report in the 24h window to coalesce into.
 * Explicit stable non-volatile dedupKeys (e.g. `daily-2026-12-30`, `release-1.6.2`) are
 * never force-coalesced with other keys.
 */
export function shouldAttemptWorkReportCoalesce(input: SubmitWorkReportInput): boolean {
  if (input.reportId?.trim()) return false;
  const dedupKey = input.dedupKey?.trim();
  if (dedupKey && !hasVolatileDedupKeySuffix(dedupKey)) return false;

  const outcome = input.outcome ?? WORK_REPORT_OUTCOMES.SUCCESS;
  const category = input.category ?? WORK_REPORT_CATEGORIES.TASK_RESULT;
  return (
    input.sourceKind === WORK_REPORT_SOURCE_KINDS.CRON_JOB
    || category === WORK_REPORT_CATEGORIES.CRON_REPORT
    || ALERT_OUTCOMES.has(outcome)
  );
}

export interface CoalesceCandidateRow {
  dedup_key: string | null;
  title: string;
  category: string;
  outcome: string;
}

export function findCoalesceCandidate<T extends CoalesceCandidateRow>(
  candidates: readonly T[],
  input: SubmitWorkReportInput,
): T | null {
  if (candidates.length === 0) return null;
  const incomingRawDedup = input.dedupKey?.trim();
  const incomingRawStem = extractDedupKeyStem(incomingRawDedup);
  const incomingHasVolatile = hasVolatileDedupKeySuffix(incomingRawDedup);
  const incomingVolatileStem = incomingHasVolatile ? incomingRawStem : null;
  const normalizedTitle = normalizeWorkReportTitleForCoalesce(input.title ?? '');
  const nextCategory = input.category ?? WORK_REPORT_CATEGORIES.TASK_RESULT;
  const nextOutcome = input.outcome ?? WORK_REPORT_OUTCOMES.SUCCESS;

  if (incomingVolatileStem) {
    for (const row of candidates) {
      const rowStem = extractDedupKeyStem(row.dedup_key);
      if (rowStem && rowStem === incomingVolatileStem) {
        const categoryMatches =
          row.category === nextCategory
          || (PERIODIC_CATEGORIES.has(row.category) && PERIODIC_CATEGORIES.has(nextCategory));
        if (!categoryMatches) continue;
        const involvesCompletedMilestone =
          (!ALERT_OUTCOMES.has(row.outcome)
            && (row.category === WORK_REPORT_CATEGORIES.TASK_RESULT
              || row.category === WORK_REPORT_CATEGORIES.PUBLISH_REPORT))
          || (!ALERT_OUTCOMES.has(nextOutcome)
            && (nextCategory === WORK_REPORT_CATEGORIES.TASK_RESULT
              || nextCategory === WORK_REPORT_CATEGORIES.PUBLISH_REPORT));
        if (involvesCompletedMilestone) {
          const rowTitle = normalizeWorkReportTitleForCoalesce(row.title);
          if (!normalizedTitle || rowTitle !== normalizedTitle) continue;
        }
        return row;
      }
    }
  }

  if (!normalizedTitle) return null;

  for (const row of candidates) {
    // Never fall back to title matching when both sides carry explicit conflicting stems
    // (e.g. daily-2026-12-29 vs daily-2026-12-30).
    const rowStem = extractDedupKeyStem(row.dedup_key);
    if (incomingRawStem && rowStem && incomingRawStem !== rowStem) continue;
    if (normalizeWorkReportTitleForCoalesce(row.title) !== normalizedTitle) continue;
    const outcomeMatches =
      row.outcome === nextOutcome
      || (ALERT_OUTCOMES.has(row.outcome) && ALERT_OUTCOMES.has(nextOutcome));
    if (!outcomeMatches) continue;
    const categoryMatches =
      row.category === nextCategory
      || (PERIODIC_CATEGORIES.has(row.category) && PERIODIC_CATEGORIES.has(nextCategory));
    if (!categoryMatches) continue;
    return row;
  }

  return null;
}

const FUTURE_CLOCK_SKEW_SLACK_MS = 5 * 60 * 1000;

/**
 * Normalizes event timestamps on the auto-coalesce path: preserves historical timestamps
 * (`<= now`) for ordering and backfill detection while clamping future-skewed timestamps
 * (`> now`) to server `now` so a fast client clock can never push a card out of the 24h window.
 */
export function normalizeAutoCoalesceReportedAt(
  rawReportedAt: number | undefined,
  now: number,
): number {
  if (typeof rawReportedAt !== 'number' || !Number.isFinite(rawReportedAt)) return now;
  const truncated = Math.trunc(rawReportedAt);
  return truncated > now ? now : truncated;
}

export function buildWorkReportCoalesceLockKey(
  userId: string,
  input: SubmitWorkReportInput,
): string {
  const serverId = input.serverId !== undefined ? (input.serverId?.trim() || '') : '';
  const sessionName = input.sessionName !== undefined ? (input.sessionName?.trim() || '') : '';
  const projectName = !sessionName && input.projectName !== undefined ? (input.projectName?.trim() || '') : '';
  return JSON.stringify(['imcodes:work-report-coalesce:v1', userId, serverId, sessionName, projectName]);
}

/**
 * Serializes concurrent first-time coalescable submissions (both unkeyed and volatile-keyed)
 * per `(user, server, session | project)` using PostgreSQL transaction advisory locks.
 */
export async function acquireWorkReportCoalesceLock(
  tx: Database,
  params: {
    userId: string;
    input: SubmitWorkReportInput;
  },
): Promise<void> {
  if (!shouldAttemptWorkReportCoalesce(params.input)) return;
  const lockKey = buildWorkReportCoalesceLockKey(params.userId, params.input);
  await tx.queryOne('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
}

/**
 * Looks up and locks the newest matching report inside the server-anchored 24h
 * same-user/same-origin window for in-place coalescing when `reportId` and exact
 * `dedupKey` missed. Historical backfills older than 24h before server `now` are
 * never coalesced into current cards.
 */
export async function findCoalesceWorkReportCandidate<T extends CoalesceCandidateRow>(
  tx: Database,
  params: {
    userId: string;
    input: SubmitWorkReportInput;
    columns: string;
    now: number;
  },
): Promise<T | null> {
  const { userId, input, columns, now } = params;
  if (!shouldAttemptWorkReportCoalesce(input)) return null;

  const windowStart = now - WORK_REPORT_COALESCE_WINDOW_MS;
  const windowEnd = now + FUTURE_CLOCK_SKEW_SLACK_MS;
  if (typeof input.reportedAt === 'number' && Number.isFinite(input.reportedAt)) {
    const incomingTs = Math.trunc(input.reportedAt);
    if (incomingTs < windowStart) return null;
  }

  const serverId = input.serverId !== undefined ? (input.serverId?.trim() || null) : null;
  const sessionName = input.sessionName !== undefined ? (input.sessionName?.trim() || null) : null;
  const projectName = input.projectName !== undefined ? (input.projectName?.trim() || null) : null;

  const scopeValues: unknown[] = [userId, windowStart, windowEnd, serverId];
  const scopeClauses: string[] = [
    'user_id = $1',
    'reported_at >= $2',
    'reported_at <= $3',
    'server_id IS NOT DISTINCT FROM $4',
  ];
  if (sessionName) {
    scopeValues.push(sessionName);
    scopeClauses.push(`session_name = $${scopeValues.length}`);
  } else if (projectName) {
    scopeValues.push(projectName);
    scopeClauses.push(`session_name IS NULL AND project_name = $${scopeValues.length}`);
  } else {
    scopeClauses.push('session_name IS NULL AND project_name IS NULL');
  }
  scopeValues.push(WORK_REPORT_COALESCE_CANDIDATE_LIMIT);

  const candidates = await tx.query<T>(
    `SELECT ${columns}
       FROM work_reports
      WHERE ${scopeClauses.join(' AND ')}
      ORDER BY reported_at DESC, id DESC
      LIMIT $${scopeValues.length}
      FOR UPDATE`,
    scopeValues,
  );
  return findCoalesceCandidate(candidates, input);
}
