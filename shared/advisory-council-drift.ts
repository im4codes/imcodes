/**
 * Shared contract for Advisory Council Phase 2: event-driven background drift watchdog.
 *
 * Pure constants, types, policy resolution, bounded UTF-8 digest builder, and
 * `SILENT_OK` vs structured drift alert parser shared across daemon, server, and web.
 * Keep user-facing text free of internal tier jargon (`L0`/`L1`/`L2`); only internal
 * source/protocol identifiers carry `council_l1`.
 */

import type { AdvisoryPendingCommitment } from './advisory-council-commitments.js';

export type { AdvisoryPendingCommitment };

export const ADVISORY_COUNCIL_DRIFT_TIMELINE_EVENT = 'advisory_council.drift_alert' as const;
export const ADVISORY_COUNCIL_L1_SOURCE = 'council_l1' as const;
export const ADVISORY_DRIFT_SILENT_OK = 'SILENT_OK' as const;

export const ADVISORY_DRIFT_WATCHDOG_MODES = Object.freeze({
  AUTO: 'auto',
  ON: 'on',
  OFF: 'off',
} as const);
export type AdvisoryDriftWatchdogMode =
  (typeof ADVISORY_DRIFT_WATCHDOG_MODES)[keyof typeof ADVISORY_DRIFT_WATCHDOG_MODES];
export const ADVISORY_DRIFT_WATCHDOG_MODE_LIST: readonly AdvisoryDriftWatchdogMode[] = Object.freeze([
  ADVISORY_DRIFT_WATCHDOG_MODES.AUTO,
  ADVISORY_DRIFT_WATCHDOG_MODES.ON,
  ADVISORY_DRIFT_WATCHDOG_MODES.OFF,
]);
export const ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE: AdvisoryDriftWatchdogMode =
  ADVISORY_DRIFT_WATCHDOG_MODES.AUTO;

export const ADVISORY_DRIFT_WATCHDOG_SOURCES = Object.freeze({
  EXPLICIT_ON: 'explicit_on',
  EXPLICIT_OFF: 'explicit_off',
  ORG_DEFAULT_ON: 'org_default_on',
  PERSONAL_DEFAULT_OFF: 'personal_default_off',
  NO_ADVISORS: 'no_advisors',
} as const);
export type AdvisoryDriftWatchdogSource =
  (typeof ADVISORY_DRIFT_WATCHDOG_SOURCES)[keyof typeof ADVISORY_DRIFT_WATCHDOG_SOURCES];

export interface EffectiveDriftWatchdogState {
  enabled: boolean;
  source: AdvisoryDriftWatchdogSource;
}

export const ADVISORY_DRIFT_CLASSES = Object.freeze({
  GOAL_DRIFT: 'goal_drift',
  REDLINE_VIOLATION: 'redline_violation',
  RETRY_LOOP: 'retry_loop',
  SCOPE_CREEP: 'scope_creep',
  MISSED_COMMITMENT: 'missed_commitment',
} as const);
export type AdvisoryDriftClass =
  (typeof ADVISORY_DRIFT_CLASSES)[keyof typeof ADVISORY_DRIFT_CLASSES];
export const ADVISORY_DRIFT_CLASS_LIST: readonly AdvisoryDriftClass[] = Object.freeze([
  ADVISORY_DRIFT_CLASSES.GOAL_DRIFT,
  ADVISORY_DRIFT_CLASSES.REDLINE_VIOLATION,
  ADVISORY_DRIFT_CLASSES.RETRY_LOOP,
  ADVISORY_DRIFT_CLASSES.SCOPE_CREEP,
  ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT,
]);

export const ADVISORY_DRIFT_TRIGGERS = Object.freeze({
  COMPACTION: 'compaction',
  MILESTONE: 'milestone',
  RETRY_LOOP: 'retry_loop',
  COMMITMENT_FOLLOWUP: 'commitment_followup',
} as const);
export type AdvisoryDriftTrigger =
  (typeof ADVISORY_DRIFT_TRIGGERS)[keyof typeof ADVISORY_DRIFT_TRIGGERS];

export const ADVISORY_DRIFT_DEFAULTS = Object.freeze({
  humanActiveSuppressMs: 15 * 60 * 1000,
  cooldownMs: 30 * 60 * 1000,
  minTurns: 6,
  maxInputBytes: 8192,
  maxRecentTurns: 8,
  retryThreshold: 3,
  maxPendingAlerts: 1,
  maxSummaryChars: 240,
} as const);

export interface AdvisoryDriftAlertPayload {
  alertId: string;
  sessionName: string;
  driftClass: AdvisoryDriftClass;
  summary: string;
  trigger: AdvisoryDriftTrigger;
  advisorSessionName?: string;
  advisorLabel?: string;
  repeatCount?: number;
  eventSeq?: number;
  acknowledged?: boolean;
  acknowledgedAt?: number | null;
  createdAt: number;
}

export interface AdvisoryDriftWatchdogState {
  lastAuditedEventSeq: number;
  /** Persistent watchdog-owned monotonic cursor advancing on every real non-L1 event (turns, failures, compactions, milestones). */
  currentEventSeq?: number;
  lastAuditedAt: number;
  nonL1TurnsSinceLastAudit: number;
  consecutiveRetryCount: number;
  lastHumanMessageAt: number;
  pendingAlertId: string | null;
  pendingAlertClass: AdvisoryDriftClass | null;
  unresolvedRepeatCount: number;
  pendingAlertPayload?: AdvisoryDriftAlertPayload | null;
  recentFailureKeys?: string[];
  seenEventKeys?: string[];
  pendingCommitments?: AdvisoryPendingCommitment[];
}

export interface AdvisoryDriftTurnEntry {
  role: 'user' | 'assistant' | string;
  text: string;
  ts?: number;
}

export interface AdvisoryDriftDigestInput {
  sessionName: string;
  trigger: AdvisoryDriftTrigger;
  summary?: string | null;
  activeRules?: string | null;
  trackedCommitments?: string | null;
  recentTurns?: readonly AdvisoryDriftTurnEntry[];
  maxBytes?: number;
  maxRecentTurns?: number;
}

export type ParsedDriftWatchdogVerdict =
  | { kind: 'silent_ok' }
  | { kind: 'alert'; driftClass: AdvisoryDriftClass; summary: string };

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

/**
 * Truncate a string to at most `maxBytes` UTF-8 bytes without splitting any
 * multi-byte UTF-8 sequence or UTF-16 surrogate pair.
 */
export function truncateUtf8BytesSafe(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return '';
  if (utf8ByteLength(value) <= maxBytes) return value;

  let used = 0;
  let result = '';
  for (const ch of value) {
    const chBytes = utf8ByteLength(ch);
    if (used + chBytes > maxBytes) break;
    result += ch;
    used += chBytes;
  }
  return result;
}

export function truncateDriftSummary(value: string, maxChars = ADVISORY_DRIFT_DEFAULTS.maxSummaryChars): string {
  const collapsed = value.replace(/\s+/g, ' ').trim();
  const chars = [...collapsed];
  if (chars.length <= maxChars) return collapsed;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join('');
  return `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

export function isAdvisoryDriftWatchdogMode(value: unknown): value is AdvisoryDriftWatchdogMode {
  return typeof value === 'string' && (ADVISORY_DRIFT_WATCHDOG_MODE_LIST as readonly string[]).includes(value);
}

export function isAdvisoryDriftClass(value: unknown): value is AdvisoryDriftClass {
  return typeof value === 'string' && (ADVISORY_DRIFT_CLASS_LIST as readonly string[]).includes(value);
}

export function isAdvisoryDriftTrigger(value: unknown): value is AdvisoryDriftTrigger {
  return value === ADVISORY_DRIFT_TRIGGERS.COMPACTION
    || value === ADVISORY_DRIFT_TRIGGERS.MILESTONE
    || value === ADVISORY_DRIFT_TRIGGERS.RETRY_LOOP
    || value === ADVISORY_DRIFT_TRIGGERS.COMMITMENT_FOLLOWUP;
}

export function isAdvisoryCouncilL1Source(source: unknown): boolean {
  return source === ADVISORY_COUNCIL_L1_SOURCE;
}

export function resolveAdvisoryCouncilDriftWatchdogMode(raw: unknown):
  | { ok: true; driftWatchdogMode: AdvisoryDriftWatchdogMode }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, driftWatchdogMode: ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE };
  }
  if (isAdvisoryDriftWatchdogMode(raw)) {
    return { ok: true, driftWatchdogMode: raw };
  }
  return { ok: false, message: 'driftWatchdogMode must be "auto", "on", or "off"' };
}

/**
 * Resolve the effective enabled state and transparent default source for background drift checking.
 * Explicit `'on'` / `'off'` overrides always stay intact across org-unit bind/unbind; only `'auto'`
 * adapts to `isOrgBound`.
 */
export function resolveDriftWatchdogEffectiveState(params: {
  mode?: AdvisoryDriftWatchdogMode | null;
  isOrgBound?: boolean;
  advisorCount?: number;
}): EffectiveDriftWatchdogState {
  const mode: AdvisoryDriftWatchdogMode = isAdvisoryDriftWatchdogMode(params.mode)
    ? params.mode
    : ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const hasAdvisors = params.advisorCount === undefined ? true : params.advisorCount > 0;

  if (mode === ADVISORY_DRIFT_WATCHDOG_MODES.OFF) {
    return { enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.EXPLICIT_OFF };
  }
  if (mode === ADVISORY_DRIFT_WATCHDOG_MODES.ON) {
    if (!hasAdvisors) {
      return { enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.NO_ADVISORS };
    }
    return { enabled: true, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.EXPLICIT_ON };
  }
  // mode === 'auto'
  if (!params.isOrgBound) {
    return { enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.PERSONAL_DEFAULT_OFF };
  }
  if (!hasAdvisors) {
    return { enabled: false, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.NO_ADVISORS };
  }
  return { enabled: true, source: ADVISORY_DRIFT_WATCHDOG_SOURCES.ORG_DEFAULT_ON };
}

/**
 * Determine whether a specific watchdog trigger is permitted to run.
 * - `mode === 'off'` or `advisorCount === 0`: always disabled.
 * - `mode === 'on'` or (`mode === 'auto'` && `isOrgBound`): all triggers enabled.
 * - `mode === 'auto'` && `!isOrgBound` (personal): ONLY `commitment_followup` enabled
 *   when advisors exist, avoiding background LLM calls on ordinary turns.
 */
export function isDriftTriggerEnabledForState(params: {
  mode?: AdvisoryDriftWatchdogMode | null;
  isOrgBound?: boolean;
  advisorCount?: number;
  trigger: AdvisoryDriftTrigger;
}): boolean {
  const mode: AdvisoryDriftWatchdogMode = isAdvisoryDriftWatchdogMode(params.mode)
    ? params.mode
    : ADVISORY_DRIFT_WATCHDOG_DEFAULT_MODE;
  const hasAdvisors = params.advisorCount === undefined ? true : params.advisorCount > 0;
  if (mode === ADVISORY_DRIFT_WATCHDOG_MODES.OFF || !hasAdvisors) {
    return false;
  }
  if (mode === ADVISORY_DRIFT_WATCHDOG_MODES.ON || Boolean(params.isOrgBound)) {
    return true;
  }
  return params.trigger === ADVISORY_DRIFT_TRIGGERS.COMMITMENT_FOLLOWUP;
}

export function advisoryDriftAlertTimelineEventId(alertId: string): string {
  return `advisory-drift:${alertId.trim()}`;
}

export function createEmptyDriftWatchdogState(): AdvisoryDriftWatchdogState {
  return {
    lastAuditedEventSeq: 0,
    currentEventSeq: 0,
    lastAuditedAt: 0,
    nonL1TurnsSinceLastAudit: 0,
    consecutiveRetryCount: 0,
    lastHumanMessageAt: 0,
    pendingAlertId: null,
    pendingAlertClass: null,
    unresolvedRepeatCount: 0,
    pendingAlertPayload: null,
    recentFailureKeys: [],
    seenEventKeys: [],
    pendingCommitments: [],
  };
}

/**
 * Build a strictly bounded UTF-8 digest (`<= maxBytes`, default 8,192 bytes)
 * containing only session summary, active goal/identity rules, and the last
 * `<= maxRecentTurns` (default 8) text turns. Never splits surrogate pairs.
 */
export function buildBoundedDriftDigest(input: AdvisoryDriftDigestInput): string {
  const maxBytes = Math.max(256, Math.min(ADVISORY_DRIFT_DEFAULTS.maxInputBytes, input.maxBytes ?? ADVISORY_DRIFT_DEFAULTS.maxInputBytes));
  const maxTurns = Math.max(1, Math.min(ADVISORY_DRIFT_DEFAULTS.maxRecentTurns, input.maxRecentTurns ?? ADVISORY_DRIFT_DEFAULTS.maxRecentTurns));

  const header = `[session=${input.sessionName} trigger=${input.trigger}]\n`;
  const sections: string[] = [header];
  let remaining = Math.max(0, maxBytes - utf8ByteLength(header));

  const addSection = (title: string, body: string, budget: number) => {
    const clean = body.trim();
    if (!clean || remaining <= 0 || budget <= 0) return;
    const prefix = `## ${title}\n`;
    const suffix = '\n';
    const overhead = utf8ByteLength(prefix) + utf8ByteLength(suffix);
    if (remaining <= overhead) return;
    const allowedBody = Math.min(budget, remaining - overhead);
    if (allowedBody <= 0) return;
    const clipped = truncateUtf8BytesSafe(clean, allowedBody);
    if (!clipped) return;
    const block = `${prefix}${clipped}${suffix}`;
    sections.push(block);
    remaining = Math.max(0, remaining - utf8ByteLength(block));
  };

  // Reserve balanced budgets across rules, tracked commitments, summary, and recent text turns.
  const rulesBudget = Math.floor(maxBytes * 0.22);
  const commitmentsBudget = Math.floor(maxBytes * 0.2);
  const summaryBudget = Math.floor(maxBytes * 0.28);
  addSection('Active Rules', input.activeRules ?? '', rulesBudget);
  addSection('Tracked Commitments & Active Automation', input.trackedCommitments ?? '', commitmentsBudget);
  addSection('Session Summary', input.summary ?? '', summaryBudget);

  const turns = (input.recentTurns ?? []).slice(-maxTurns).filter((t) => typeof t.text === 'string' && t.text.trim().length > 0);
  if (turns.length > 0 && remaining > 32) {
    const prefix = '## Recent Turns\n';
    const prefixBytes = utf8ByteLength(prefix);
    if (remaining > prefixBytes) {
      const perTurnBudget = Math.max(48, Math.floor((remaining - prefixBytes) / turns.length));
      const lines: string[] = [];
      let turnRoom = remaining - prefixBytes;
      // Walk newest-first so the latest turns always survive tight byte caps.
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        const turn = turns[i]!;
        const label = `[${turn.role}] `;
        const lineOverhead = utf8ByteLength(label) + 1;
        if (turnRoom <= lineOverhead) break;
        const bodyBudget = Math.min(perTurnBudget - lineOverhead, turnRoom - lineOverhead);
        const clipped = bodyBudget > 0
          ? truncateUtf8BytesSafe(turn.text.replace(/\s+/g, ' ').trim(), bodyBudget)
          : '';
        if (!clipped) continue;
        const line = `${label}${clipped}\n`;
        lines.unshift(line);
        turnRoom = Math.max(0, turnRoom - utf8ByteLength(line));
      }
      if (lines.length > 0) {
        sections.push(prefix + lines.join(''));
      }
    }
  }

  return truncateUtf8BytesSafe(sections.join(''), maxBytes);
}

function tryParseJsonVerdict(candidate: string): ParsedDriftWatchdogVerdict | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const statusRaw = typeof obj.status === 'string'
    ? obj.status.trim().toUpperCase()
    : (typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '');
  if (statusRaw === ADVISORY_DRIFT_SILENT_OK || obj.alert === false) {
    return { kind: 'silent_ok' };
  }
  const driftClassRaw = obj.driftClass ?? obj.class ?? obj.category;
  const summaryRaw = typeof obj.summary === 'string'
    ? obj.summary
    : (typeof obj.reason === 'string' ? obj.reason : '');
  if (isAdvisoryDriftClass(driftClassRaw) && summaryRaw.trim()) {
    return {
      kind: 'alert',
      driftClass: driftClassRaw,
      summary: truncateDriftSummary(summaryRaw),
    };
  }
  return null;
}

/**
 * Parse an advisor drift-check reply into either `silent_ok` or a structured alert.
 * Fails closed to `silent_ok` on empty/unrecognized output so malformed replies never spam alerts.
 */
export function parseDriftWatchdogVerdict(raw: string | null | undefined): ParsedDriftWatchdogVerdict {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { kind: 'silent_ok' };

  const upper = trimmed.toUpperCase();
  if (upper === ADVISORY_DRIFT_SILENT_OK || upper.startsWith(`${ADVISORY_DRIFT_SILENT_OK}\n`) || upper.startsWith(`${ADVISORY_DRIFT_SILENT_OK}.`)) {
    return { kind: 'silent_ok' };
  }

  const directJson = tryParseJsonVerdict(trimmed);
  if (directJson) return directJson;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    const fencedJson = tryParseJsonVerdict(fenced[1].trim());
    if (fencedJson) return fencedJson;
  }

  const markerMatch = /DRIFT_ALERT\s+(goal_drift|redline_violation|retry_loop|scope_creep|missed_commitment)\s*[:\-]\s*(.+)/is.exec(trimmed);
  if (markerMatch && isAdvisoryDriftClass(markerMatch[1]) && markerMatch[2]?.trim()) {
    return {
      kind: 'alert',
      driftClass: markerMatch[1],
      summary: truncateDriftSummary(markerMatch[2]),
    };
  }

  return { kind: 'silent_ok' };
}

export function normalizeDriftAlertPayload(raw: unknown): AdvisoryDriftAlertPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const alertId = typeof obj.alertId === 'string' ? obj.alertId.trim() : '';
  const sessionName = typeof obj.sessionName === 'string' ? obj.sessionName.trim() : '';
  const summary = typeof obj.summary === 'string' ? truncateDriftSummary(obj.summary) : '';
  if (!alertId || !sessionName || !summary) return null;
  if (!isAdvisoryDriftClass(obj.driftClass)) return null;
  const trigger: AdvisoryDriftTrigger = isAdvisoryDriftTrigger(obj.trigger)
    ? obj.trigger
    : ADVISORY_DRIFT_TRIGGERS.MILESTONE;
  const createdAt = typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt >= 0
    ? Math.floor(obj.createdAt)
    : 0;
  const acknowledgedAt = typeof obj.acknowledgedAt === 'number' && Number.isFinite(obj.acknowledgedAt) && obj.acknowledgedAt >= 0
    ? Math.floor(obj.acknowledgedAt)
    : (obj.acknowledgedAt === null ? null : undefined);
  const repeatCount = typeof obj.repeatCount === 'number' && Number.isFinite(obj.repeatCount) && obj.repeatCount >= 1
    ? Math.floor(obj.repeatCount)
    : undefined;
  const eventSeq = typeof obj.eventSeq === 'number' && Number.isFinite(obj.eventSeq) && obj.eventSeq >= 0
    ? Math.floor(obj.eventSeq)
    : undefined;
  const advisorSessionName = typeof obj.advisorSessionName === 'string' && obj.advisorSessionName.trim()
    ? obj.advisorSessionName.trim()
    : undefined;
  const advisorLabel = typeof obj.advisorLabel === 'string' && obj.advisorLabel.trim()
    ? obj.advisorLabel.trim()
    : undefined;

  return {
    alertId,
    sessionName,
    driftClass: obj.driftClass,
    summary,
    trigger,
    ...(advisorSessionName ? { advisorSessionName } : {}),
    ...(advisorLabel ? { advisorLabel } : {}),
    ...(repeatCount !== undefined ? { repeatCount } : {}),
    ...(eventSeq !== undefined ? { eventSeq } : {}),
    ...(typeof obj.acknowledged === 'boolean' ? { acknowledged: obj.acknowledged } : {}),
    ...(acknowledgedAt !== undefined ? { acknowledgedAt } : {}),
    createdAt,
  };
}

export function hasRenderableDriftAlertPayload(
  payload: unknown,
): payload is { alert: AdvisoryDriftAlertPayload } {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const alert = (payload as Record<string, unknown>).alert;
  return normalizeDriftAlertPayload(alert) !== null;
}

export function buildDriftWatchdogPrompt(digest: string): string {
  return [
    'You are performing a silent background drift check for a main session.',
    'Review the bounded digest below against the stated rules, tracked commitments, active automation, and recent progress.',
    `If everything is aligned and no material issue exists, reply with the exact single token: ${ADVISORY_DRIFT_SILENT_OK}`,
    `For deferred commitments in "Tracked Commitments & Active Automation": if the promised action is already completed, already tracked by an open task pair (including dependsOn) or an active scheduled cron/timer, or still legitimately within its stated waiting window, reply ${ADVISORY_DRIFT_SILENT_OK}. Only report missed_commitment when genuinely forgotten and untracked.`,
    'Only if there is concrete, substantive drift (goal_drift, redline_violation, retry_loop, scope_creep, or missed_commitment), reply with strict JSON ONLY:',
    '{"driftClass":"goal_drift|redline_violation|retry_loop|scope_creep|missed_commitment","summary":"concise <=240 char reason"}',
    'Do not edit files, do not run destructive actions, and do not add commentary.',
    '',
    digest,
  ].join('\n');
}

export function buildDriftBrainInterruptMessage(alert: AdvisoryDriftAlertPayload): string {
  if (alert.driftClass === ADVISORY_DRIFT_CLASSES.MISSED_COMMITMENT) {
    return `[Background Reminder · ${alert.driftClass}] ${alert.summary} Verify whether this deferred commitment is already done; if not, execute it now or track it explicitly via pair_create(dependsOn) or cron_create_self so it is not dropped again.`;
  }
  return `[Background Drift Check · ${alert.driftClass}] ${alert.summary}`;
}
