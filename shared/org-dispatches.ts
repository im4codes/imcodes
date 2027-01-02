import { sha256HexSync } from './sha256.js';

/**
 * Shared contract for minimal durable cross-department dispatch attribution (`org_dispatches`).
 *
 * Only 3 durable statuses exist (`dispatched | completed | cancelled`). Fine-grained live
 * progress badges are derived purely from existing session / Task Pair / `ask_user` state
 * via `deriveOrgDispatchDisplayState` so there is no second complex state machine.
 */

export const ORG_DISPATCH_API_PATH = '/api/org-dispatches' as const;
export const ORG_DISPATCH_WS_MSG = 'org_dispatches.updated' as const;
export const ORG_DISPATCH_NOTIFY_CHANNEL = 'imcodes_org_dispatches_sync' as const;
export const ORG_DISPATCH_REPORT_ACTION = 'org_units_manage(action="report_dispatch")' as const;

export interface OrgDispatchNotifyPayload {
  userId: string;
  dispatchId: string;
  targetUnitId: string;
  originPodId?: string;
}

export const ORG_DISPATCH_STATUS = Object.freeze({
  DISPATCHED: 'dispatched',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const);

export type OrgDispatchStatus =
  (typeof ORG_DISPATCH_STATUS)[keyof typeof ORG_DISPATCH_STATUS];

export const ORG_DISPATCH_STATUS_LIST = Object.freeze([
  ORG_DISPATCH_STATUS.DISPATCHED,
  ORG_DISPATCH_STATUS.COMPLETED,
  ORG_DISPATCH_STATUS.CANCELLED,
] as const) as readonly OrgDispatchStatus[];

export const ORG_DISPATCH_DERIVED_BADGE = Object.freeze({
  PENDING_VERIFY: 'pending_verify',
  IN_PROGRESS: 'in_progress',
  NEEDS_DECISION: 'needs_decision',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
} as const);

export type OrgDispatchDerivedBadge =
  (typeof ORG_DISPATCH_DERIVED_BADGE)[keyof typeof ORG_DISPATCH_DERIVED_BADGE];

export const ORG_DISPATCH_MAX_ID_CHARS = 128;
export const ORG_DISPATCH_MAX_TITLE_CHARS = 120;
export const ORG_DISPATCH_MAX_SUMMARY_CHARS = 1_000;
export const ORG_DISPATCH_MAX_LIST_LIMIT = 200;
export const ORG_DISPATCH_DEFAULT_LIST_LIMIT = 50;

export const ORG_DISPATCH_ENVELOPE_START = '<!-- IMCODES_ORG_DISPATCH_START' as const;
export const ORG_DISPATCH_ENVELOPE_END = 'IMCODES_ORG_DISPATCH_END -->' as const;
export const ORG_DISPATCH_REPORT_PREFIX = '[OrgDispatchReport]' as const;
export const ORG_DISPATCH_REPORT_IDEMPOTENCY_PREFIX = 'odr_' as const;
export const ORG_DISPATCH_REPORT_FOOTER_LINE = 'This is an upward status report. Do not re-dispatch on this report; summarize or decide directly.' as const;
export const ORG_DISPATCH_RECEIPT_FOOTER_LINE = 'Never mark blockers or escalations as completed, and never re-dispatch on receipts.' as const;
export const ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE = 'Submitting report_dispatch automatically notifies the originating dispatcher; do not send a duplicate direct report when notified or queued (use direct messages only for follow-up).' as const;

export interface OrgDispatchRecord {
  id: string;
  userId: string;
  dispatchId: string;
  fromUnitId: string | null;
  fromUnitName?: string | null;
  fromServerId: string | null;
  fromSessionKey: string | null;
  targetUnitId: string;
  targetUnitName?: string | null;
  targetServerId: string | null;
  targetSessionKey: string | null;
  title: string;
  summary: string | null;
  resultSummary: string | null;
  taskId: string | null;
  status: OrgDispatchStatus;
  deliveredAt: number | null;
  completedAt: number | null;
  needsDecision?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface OrgDispatchLiveRuntime {
  /** Whether the target session exists and is currently running/active. */
  sessionOnline?: boolean;
  /** Whether the target session is actively executing a turn right now. */
  sessionBusy?: boolean;
  /** Active `ask_user` / owner-decision prompt waiting on this dispatch or session. */
  hasPendingAskUser?: boolean;
  /** Whether linked Task Pair / runtime reports active execution. */
  pairActive?: boolean;
  /** Whether the target department head is still unassigned or unstarted. */
  targetUnstarted?: boolean;
}

export interface OrgDispatchDisplayState {
  status: OrgDispatchStatus;
  badge: OrgDispatchDerivedBadge;
  isTerminal: boolean;
}

export interface OrgDispatchEnvelope {
  orgDispatchId: string;
  fromUnitId?: string | null;
  toUnitId: string;
  title: string;
  replyTo?: string | null;
  reportAction?: string | null;
}

export interface ParsedOrgDispatchDeliveryMessage {
  envelope: OrgDispatchEnvelope;
  title: string;
  details: string;
  receiptProtocol?: string;
  raw: string;
}

export type OrgDispatchReportStatus =
  | OrgDispatchStatus
  | typeof ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION;

export interface ParsedOrgDispatchReportMessage {
  status: OrgDispatchReportStatus;
  title: string;
  fromUnitName?: string;
  fromUnitId: string;
  dispatchId: string;
  taskId?: string;
  summary: string;
  raw: string;
}

const REPORT_HEADER_RE = /^\[OrgDispatchReport\]\s+(completed|cancelled|needs_decision|dispatched)\s+—\s*(.+)$/u;
const REPORT_FROM_UNIT_WITH_NAME_RE = /^(.+?)\s*\(([^()]+)\)$/u;

function isOrgDispatchReportStatus(raw: string): raw is OrgDispatchReportStatus {
  return raw === ORG_DISPATCH_STATUS.COMPLETED
    || raw === ORG_DISPATCH_STATUS.CANCELLED
    || raw === ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION
    || raw === ORG_DISPATCH_STATUS.DISPATCHED;
}

/**
 * Strictly parse an upward `[OrgDispatchReport]` notification anchored at the
 * trimmed start of `text`. Handles both real newlines and timeline-escaped `\n`
 * sequences, preserves multi-line markdown summaries, and strips only the exact
 * trailing `ORG_DISPATCH_REPORT_FOOTER_LINE`. Returns `null` for ordinary prose
 * or malformed reports.
 */
export function parseOrgDispatchReportMessage(
  text: string | null | undefined,
): ParsedOrgDispatchReportMessage | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(ORG_DISPATCH_REPORT_PREFIX)) return null;

  const normalized = trimmed.includes('\n')
    ? trimmed.replace(/\r\n?/gu, '\n')
    : trimmed.replace(/\\r\\n|\\n/gu, '\n');

  const lines = normalized.split('\n');
  // Require the exact trailing protocol footer line as the last non-empty line.
  let endIdx = lines.length;
  while (endIdx > 0 && !(lines[endIdx - 1] ?? '').trim()) endIdx -= 1;
  if (endIdx < 5 || (lines[endIdx - 1] ?? '').trim() !== ORG_DISPATCH_REPORT_FOOTER_LINE) {
    return null;
  }
  const bodyLines = lines.slice(0, endIdx - 1);

  const headerLine = (bodyLines[0] ?? '').trim();
  const headerMatch = REPORT_HEADER_RE.exec(headerLine);
  if (!headerMatch) return null;

  const headerStatus = headerMatch[1] ?? '';
  const title = (headerMatch[2] ?? '').trim();
  if (!isOrgDispatchReportStatus(headerStatus) || !title) return null;

  // Strictly validate required metadata lines in canonical formatter order,
  // rejecting missing, empty, duplicate, mismatched, or unknown metadata lines.
  const fromLine = (bodyLines[1] ?? '').trim();
  if (!fromLine.startsWith('From Unit:')) return null;
  const fromUnitRaw = fromLine.slice('From Unit:'.length).trim();
  if (!fromUnitRaw) return null;

  const dispatchLine = (bodyLines[2] ?? '').trim();
  if (!dispatchLine.startsWith('Dispatch ID:')) return null;
  const dispatchId = dispatchLine.slice('Dispatch ID:'.length).trim();
  if (!dispatchId) return null;

  const statusLine = (bodyLines[3] ?? '').trim();
  if (!statusLine.startsWith('Status:')) return null;
  const bodyStatus = statusLine.slice('Status:'.length).trim();
  if (!bodyStatus || bodyStatus !== headerStatus) return null;

  let nextIdx = 4;
  let taskId: string | undefined;
  const maybeTaskLine = (bodyLines[nextIdx] ?? '').trim();
  if (maybeTaskLine.startsWith('Task ID:')) {
    const parsedTaskId = maybeTaskLine.slice('Task ID:'.length).trim();
    if (!parsedTaskId) return null;
    taskId = parsedTaskId;
    nextIdx += 1;
  }

  let summary = '';
  if (nextIdx < bodyLines.length) {
    const rawSummaryStart = bodyLines[nextIdx] ?? '';
    if (!rawSummaryStart.startsWith('Summary:')) {
      return null;
    }
    const summaryLines = bodyLines.slice(nextIdx);
    summaryLines[0] = rawSummaryStart.slice('Summary:'.length).replace(/^[ \t]/u, '');
    summary = summaryLines.join('\n').trim();
    if (!summary) return null;
  }

  let fromUnitId = fromUnitRaw;
  let fromUnitName: string | undefined;
  const fromMatch = REPORT_FROM_UNIT_WITH_NAME_RE.exec(fromUnitRaw);
  if (fromMatch) {
    const candidateName = (fromMatch[1] ?? '').trim();
    const candidateId = (fromMatch[2] ?? '').trim();
    if (candidateId) {
      fromUnitId = candidateId;
      if (candidateName) fromUnitName = candidateName;
    }
  }

  return {
    status: headerStatus,
    title,
    ...(fromUnitName ? { fromUnitName } : {}),
    fromUnitId,
    dispatchId,
    ...(taskId ? { taskId } : {}),
    summary,
    raw: trimmed,
  };
}

/**
 * Format a parsed upward `[OrgDispatchReport]` as a concise single-line plain
 * summary suitable for pinned previews, quotes, and notifications.
 */
export function formatOrgDispatchReportPreviewText(
  parsed: ParsedOrgDispatchReportMessage,
  maxSummaryChars = 120,
): string {
  const cleanTitle = parsed.title.replace(/\s+/gu, ' ').trim();
  const unitPrefix = parsed.fromUnitName?.trim();
  const head = unitPrefix ? `${unitPrefix}: ${cleanTitle}` : cleanTitle;
  if (!parsed.summary) return head;
  const compactSummary = parsed.summary.replace(/\s+/gu, ' ').trim();
  if (!compactSummary) return head;
  const chars = [...compactSummary];
  const clipped = chars.length > maxSummaryChars
    ? `${chars.slice(0, Math.max(1, maxSummaryChars - 1)).join('')}…`
    : compactSummary;
  return `${head} — ${clipped}`;
}

const KNOWN_RECEIPT_BULLET_RE = /^-\s+(?:Completed|Blocked(?:\s*\(keep open\))?|Escalation\s*\/\s*decision needed(?:\s*\(keep open\))?):\s*dispatch=\{[\s\S]*\}\s*$/u;
const KNOWN_RECEIPT_FOOTER_LINE = ORG_DISPATCH_RECEIPT_FOOTER_LINE;

function isReceiptInstructionTail(tail: string): boolean {
  const lines = tail.split('\n');
  let sawBullet = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (KNOWN_RECEIPT_BULLET_RE.test(line)) {
      sawBullet = true;
      continue;
    }
    if (line === KNOWN_RECEIPT_FOOTER_LINE || line === ORG_DISPATCH_RECEIPT_AUTO_NOTIFY_LINE) {
      continue;
    }
    return false;
  }
  return sawBullet;
}

function splitTrailingReceiptProtocol(body: string): { body: string; receiptProtocol?: string } {
  const header = `Receipt (${ORG_DISPATCH_REPORT_ACTION}):`;
  let searchFrom = body.length;
  while (searchFrom >= 0) {
    const idx = body.lastIndexOf(header, searchFrom);
    if (idx < 0) break;
    const atLineStart = idx === 0 || body[idx - 1] === '\n';
    if (atLineStart) {
      const candidate = body.slice(idx);
      const afterHeader = candidate.slice(header.length);
      if (afterHeader.startsWith('\n') && isReceiptInstructionTail(afterHeader.slice(1))) {
        const before = body.slice(0, idx).replace(/\s+$/u, '');
        return {
          body: before,
          receiptProtocol: candidate.trim(),
        };
      }
    }
    searchFrom = idx - 1;
  }
  return { body };
}

/**
 * Strictly parse an inbound org-dispatch delivery message anchored at the
 * trimmed start of `text`. Returns `null` for ordinary prose, mid-message
 * marker mentions, or malformed/incomplete envelopes.
 */
export function parseOrgDispatchDeliveryMessage(
  text: string | null | undefined,
): ParsedOrgDispatchDeliveryMessage | null {
  if (typeof text !== 'string') return null;
  const envelope = parseOrgDispatchEnvelope(text);
  if (!envelope) return null;

  const trimmed = text.trimStart();
  const endIdx = trimmed.indexOf(ORG_DISPATCH_ENVELOPE_END);
  if (endIdx < 0) return null;

  const afterRaw = trimmed.slice(endIdx + ORG_DISPATCH_ENVELOPE_END.length);
  const afterNormalized = afterRaw.includes('\n')
    ? afterRaw.replace(/\r\n/gu, '\n')
    : afterRaw.replace(/\\r\\n|\\n/gu, '\n');
  const strippedLeadingBreak = afterNormalized.replace(/^\n+/u, '');
  const { body: bodyWithoutReceipt, receiptProtocol } = splitTrailingReceiptProtocol(strippedLeadingBreak);

  let title = envelope.title;
  let details = '';
  const trimmedBody = bodyWithoutReceipt.trim();

  if (trimmedBody) {
    const taskMatch = /^Task:[ \t]*(.*)$/u.exec(trimmedBody.split('\n', 1)[0] ?? '');
    if (taskMatch) {
      const taskTitle = (taskMatch[1] ?? '').trim();
      if (taskTitle) title = taskTitle;
      const firstNewline = trimmedBody.indexOf('\n');
      const rest = firstNewline >= 0 ? trimmedBody.slice(firstNewline + 1) : '';
      const restTrimmedStart = rest.replace(/^\n+/u, '');
      const detailsMatch = /^Details:[ \t]?([\s\S]*)$/u.exec(restTrimmedStart);
      details = (detailsMatch ? (detailsMatch[1] ?? '') : restTrimmedStart).trim();
    } else {
      const detailsMatch = /^Details:[ \t]?([\s\S]*)$/u.exec(trimmedBody);
      details = (detailsMatch ? (detailsMatch[1] ?? '') : trimmedBody).trim();
    }
  }

  return {
    envelope,
    title,
    details,
    ...(receiptProtocol ? { receiptProtocol } : {}),
    raw: trimmed,
  };
}

/**
 * Format a parsed org-dispatch message as a concise single-line plain-text
 * summary suitable for pinned previews, quotes, and notifications.
 */
export function formatOrgDispatchPreviewText(
  parsed: ParsedOrgDispatchDeliveryMessage,
  maxDetailsChars = 120,
): string {
  const cleanTitle = parsed.title.replace(/\s+/gu, ' ').trim();
  if (!parsed.details) return cleanTitle;
  const compactDetails = parsed.details.replace(/\s+/gu, ' ').trim();
  if (!compactDetails) return cleanTitle;
  const chars = [...compactDetails];
  const clipped = chars.length > maxDetailsChars
    ? `${chars.slice(0, Math.max(1, maxDetailsChars - 1)).join('')}…`
    : compactDetails;
  return `${cleanTitle} — ${clipped}`;
}

export function isOrgDispatchStatus(raw: unknown): raw is OrgDispatchStatus {
  return raw === ORG_DISPATCH_STATUS.DISPATCHED
    || raw === ORG_DISPATCH_STATUS.COMPLETED
    || raw === ORG_DISPATCH_STATUS.CANCELLED;
}

export function isOrgDispatchTerminalStatus(status: OrgDispatchStatus): boolean {
  return status === ORG_DISPATCH_STATUS.COMPLETED || status === ORG_DISPATCH_STATUS.CANCELLED;
}

/**
 * Purely derive live UI attribution badge from the minimal durable ledger status
 * plus existing authoritative runtime/session/pair/`ask_user` signals.
 */
export function deriveOrgDispatchDisplayState(
  dispatch: Pick<OrgDispatchRecord, 'status' | 'deliveredAt' | 'needsDecision' | 'targetSessionKey'>,
  liveRuntime: OrgDispatchLiveRuntime = {},
): OrgDispatchDisplayState {
  if (dispatch.status === ORG_DISPATCH_STATUS.COMPLETED) {
    return {
      status: ORG_DISPATCH_STATUS.COMPLETED,
      badge: ORG_DISPATCH_DERIVED_BADGE.COMPLETED,
      isTerminal: true,
    };
  }
  if (dispatch.status === ORG_DISPATCH_STATUS.CANCELLED) {
    return {
      status: ORG_DISPATCH_STATUS.CANCELLED,
      badge: ORG_DISPATCH_DERIVED_BADGE.CANCELLED,
      isTerminal: true,
    };
  }
  if (dispatch.needsDecision || liveRuntime.hasPendingAskUser) {
    return {
      status: ORG_DISPATCH_STATUS.DISPATCHED,
      badge: ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION,
      isTerminal: false,
    };
  }
  const hasTargetSession = Boolean(dispatch.targetSessionKey?.trim()) && !liveRuntime.targetUnstarted;
  const isDelivered = typeof dispatch.deliveredAt === 'number' && dispatch.deliveredAt > 0;
  if (!hasTargetSession || !isDelivered) {
    return {
      status: ORG_DISPATCH_STATUS.DISPATCHED,
      badge: ORG_DISPATCH_DERIVED_BADGE.PENDING_VERIFY,
      isTerminal: false,
    };
  }
  if (liveRuntime.sessionBusy || liveRuntime.pairActive || liveRuntime.sessionOnline === true) {
    return {
      status: ORG_DISPATCH_STATUS.DISPATCHED,
      badge: ORG_DISPATCH_DERIVED_BADGE.IN_PROGRESS,
      isTerminal: false,
    };
  }
  return {
    status: ORG_DISPATCH_STATUS.DISPATCHED,
    badge: ORG_DISPATCH_DERIVED_BADGE.PENDING_VERIFY,
    isTerminal: false,
  };
}

function sanitizeEnvelopeId(raw: string | null | undefined, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Preserve exact internal whitespace and characters (e.g. "release  42", "dev-->stage");
  // XML comment terminators are escaped reversibly during JSON serialization below.
  const cleaned = raw.replace(/[\r\n\0]/gu, '').trim();
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join('');
}

function sanitizeEnvelopeField(raw: string | null | undefined, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\r\n\0]+/gu, ' ').replace(/-->/gu, '').replace(/\s{2,}/gu, ' ').trim();
  if (!cleaned) return undefined;
  const chars = [...cleaned];
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join('');
}

/**
 * Build a fixed-length, collision-free idempotency/delivery key for a composite
 * `(dispatchId, targetUnitId)` pair, strictly bounded under 128 chars.
 */
export function buildOrgDispatchDeliveryKey(dispatchId: string, targetUnitId: string): string {
  const canonical = `${dispatchId.length}:${dispatchId}|${targetUnitId.length}:${targetUnitId}`;
  return `od_${sha256HexSync(canonical).slice(0, 32)}`;
}

/**
 * Build a deterministic, fixed-length idempotency and dedup key for an upward
 * dispatch report notification so identical retries never spam the origin.
 */
export function buildOrgDispatchReportDeliveryKey(
  dispatch: Pick<OrgDispatchRecord, 'dispatchId' | 'targetUnitId' | 'status' | 'needsDecision' | 'resultSummary'>,
): string {
  const parts = [
    dispatch.dispatchId,
    dispatch.targetUnitId,
    dispatch.status,
    dispatch.needsDecision ? '1' : '0',
    (dispatch.resultSummary ?? '').trim(),
  ];
  const canonical = parts.map((part) => `${part.length}:${part}`).join('|');
  return `${ORG_DISPATCH_REPORT_IDEMPOTENCY_PREFIX}${sha256HexSync(canonical).slice(0, 32)}`;
}

/**
 * Format a concise upward completion/cancellation/escalation report delivered
 * back to the originating dispatcher session when `report_dispatch` succeeds.
 * Intentionally does NOT use `ORG_DISPATCH_ENVELOPE_START` so receivers never
 * mistake a report for a new inbound task dispatch.
 */
export function formatOrgDispatchReportMessage(
  dispatch: Pick<
    OrgDispatchRecord,
    'dispatchId' | 'targetUnitId' | 'targetUnitName' | 'title' | 'status' | 'needsDecision' | 'resultSummary' | 'taskId'
  >,
): string {
  const statusLabel = dispatch.needsDecision ? ORG_DISPATCH_DERIVED_BADGE.NEEDS_DECISION : dispatch.status;
  const unitName = dispatch.targetUnitName?.trim();
  const unitLabel = unitName ? `${unitName} (${dispatch.targetUnitId})` : dispatch.targetUnitId;
  const summary = dispatch.resultSummary?.trim();
  const taskId = dispatch.taskId?.trim();
  return [
    `${ORG_DISPATCH_REPORT_PREFIX} ${statusLabel} — ${dispatch.title}`,
    `From Unit: ${unitLabel}`,
    `Dispatch ID: ${dispatch.dispatchId}`,
    `Status: ${statusLabel}`,
    ...(taskId ? [`Task ID: ${taskId}`] : []),
    ...(summary ? [`Summary: ${summary}`] : []),
    ORG_DISPATCH_REPORT_FOOTER_LINE,
  ].join('\n');
}

/** Format a compact, deterministic structured envelope header for inter-department dispatches. */
export function formatOrgDispatchEnvelope(envelope: OrgDispatchEnvelope): string {
  const payload: Record<string, string> = {
    orgDispatchId: sanitizeEnvelopeId(envelope.orgDispatchId, ORG_DISPATCH_MAX_ID_CHARS) ?? '',
    toUnitId: sanitizeEnvelopeId(envelope.toUnitId, ORG_DISPATCH_MAX_ID_CHARS) ?? '',
    title: sanitizeEnvelopeField(envelope.title, ORG_DISPATCH_MAX_TITLE_CHARS) ?? '',
  };
  const fromUnitId = sanitizeEnvelopeId(envelope.fromUnitId, ORG_DISPATCH_MAX_ID_CHARS);
  if (fromUnitId) payload.fromUnitId = fromUnitId;
  const replyTo = sanitizeEnvelopeId(envelope.replyTo, ORG_DISPATCH_MAX_ID_CHARS);
  if (replyTo) payload.replyTo = replyTo;
  const reportAction = sanitizeEnvelopeField(envelope.reportAction, ORG_DISPATCH_MAX_TITLE_CHARS);
  if (reportAction) payload.reportAction = reportAction;
  // Escape "-->" reversibly as JSON unicode escape so identifiers like "dev-->stage"
  // round-trip losslessly without injecting extra HTML comment terminators.
  const safeJson = JSON.stringify(payload).replace(/-->/gu, '--\\u003e');
  return `${ORG_DISPATCH_ENVELOPE_START} ${safeJson} ${ORG_DISPATCH_ENVELOPE_END}`;
}

/** Parse a structured dispatch envelope header if present at the start of a message. */
export function parseOrgDispatchEnvelope(text: string | null | undefined): OrgDispatchEnvelope | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(ORG_DISPATCH_ENVELOPE_START)) return null;
  const endIdx = trimmed.indexOf(ORG_DISPATCH_ENVELOPE_END);
  if (endIdx < 0) return null;
  const rawJson = trimmed.slice(ORG_DISPATCH_ENVELOPE_START.length, endIdx).trim();
  if (!rawJson) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const orgDispatchId = sanitizeEnvelopeId(rec.orgDispatchId as string | undefined, ORG_DISPATCH_MAX_ID_CHARS);
  const toUnitId = sanitizeEnvelopeId(rec.toUnitId as string | undefined, ORG_DISPATCH_MAX_ID_CHARS);
  const title = sanitizeEnvelopeField(rec.title as string | undefined, ORG_DISPATCH_MAX_TITLE_CHARS);
  if (!orgDispatchId || !toUnitId || !title) return null;
  const fromUnitId = sanitizeEnvelopeId(rec.fromUnitId as string | undefined, ORG_DISPATCH_MAX_ID_CHARS);
  const replyTo = sanitizeEnvelopeId(rec.replyTo as string | undefined, ORG_DISPATCH_MAX_ID_CHARS);
  const reportAction = sanitizeEnvelopeField(rec.reportAction as string | undefined, ORG_DISPATCH_MAX_TITLE_CHARS);
  return {
    orgDispatchId,
    ...(fromUnitId ? { fromUnitId } : {}),
    toUnitId,
    title,
    ...(replyTo ? { replyTo } : {}),
    ...(reportAction ? { reportAction } : {}),
  };
}

/**
 * Strictly validate a required dispatch identifier without lossy normalization or truncation.
 */
export function validateOrgDispatchId(
  raw: unknown,
  field: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') {
    return { ok: false, message: `${field} must be a non-empty string` };
  }
  if (/[\0\r\n]/u.test(raw)) {
    return { ok: false, message: `${field} must not contain control characters` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: `${field} is required` };
  }
  if ([...trimmed].length > ORG_DISPATCH_MAX_ID_CHARS) {
    return { ok: false, message: `${field} exceeds ${ORG_DISPATCH_MAX_ID_CHARS} characters` };
  }
  return { ok: true, value: trimmed };
}

/**
 * Strictly validate an optional dispatch identifier (undefined/null/blank -> null,
 * otherwise enforce the same lossless constraints as `validateOrgDispatchId`).
 */
export function validateOptionalOrgDispatchId(
  raw: unknown,
  field: string,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') {
    return { ok: false, message: `${field} must be a string` };
  }
  if (/[\0\r\n]/u.test(raw)) {
    return { ok: false, message: `${field} must not contain control characters` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  if ([...trimmed].length > ORG_DISPATCH_MAX_ID_CHARS) {
    return { ok: false, message: `${field} exceeds ${ORG_DISPATCH_MAX_ID_CHARS} characters` };
  }
  return { ok: true, value: trimmed };
}

export function truncateOrgDispatchText(raw: unknown, maxChars: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.replace(/\0/gu, '').trim();
  if (!trimmed) return null;
  const chars = [...trimmed];
  return chars.length <= maxChars ? trimmed : chars.slice(0, maxChars).join('');
}
