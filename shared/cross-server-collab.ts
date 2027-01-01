import { neutralizeAgentDelegationEnvelopeMarkers } from './agent-delegation.js';
import {
  GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS,
  GLOBAL_TASK_CHECKLIST_MAX_ITEMS,
  GLOBAL_TASK_COMPACT_SUMMARY_MAX_CHARS,
  collapseAndTruncateGlobalText,
  normalizeGlobalAuditHistory,
  type GlobalTaskAuditCounts,
  type GlobalTaskAuditHistoryEntry,
  type GlobalTaskChecklistItem,
} from './global-task-mode.js';
import { isDiscoverableInterAgentSession } from './session-scope.js';
import {
  SESSION_HISTORY_KINDS,
  SESSION_TEXT_HISTORY_DEFAULT_LIMIT,
  SESSION_TEXT_HISTORY_MAX_LIMIT,
  type SessionHistoryKind,
  type SessionTextMessage,
} from './session-history.js';
import {
  PROVIDER_QUOTA_CYCLE_SEPARATION_SECS,
  PROVIDER_QUOTA_WINDOW_MINS,
  PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS,
  coerceProviderQuotaMeta,
  formatProviderQuotaLabel,
  pruneExpiredProviderQuotaMeta,
  sanitizeProviderQuotaText,
  type ProviderQuotaMeta,
  type ProviderQuotaWindow,
} from './provider-quota.js';
import type {
  GlobalTaskAuditDetail,
  TaskPairBriefDecisionSummary,
  TaskPairBriefEventSummary,
  TaskPairBriefWorkspaceSummary,
} from './task-pair-brief.js';
import type { SharedActorEnvelope } from './tab-sharing.js';
import { SHARED_MACHINE_AUTHORITY_FIELD } from './shared-machine-authority.js';
import { FILE_TRANSFER_LIMITS } from './transport/file-transfer.js';

export const COLLAB_API_PATH = '/api/collab' as const;

export const COLLAB_MCP_TOOLS = Object.freeze({
  LIST_TARGETS: 'collab_list_targets',
  LIST_TASKS: 'collab_list_tasks',
  GET_TASK: 'collab_get_task',
  SEND: 'collab_send',
  SESSION_HISTORY: 'collab_session_history',
} as const);

export type CollabMcpToolName = (typeof COLLAB_MCP_TOOLS)[keyof typeof COLLAB_MCP_TOOLS];

export const COLLAB_MCP_TOOL_NAME_LIST = Object.freeze([
  COLLAB_MCP_TOOLS.LIST_TARGETS,
  COLLAB_MCP_TOOLS.LIST_TASKS,
  COLLAB_MCP_TOOLS.GET_TASK,
  COLLAB_MCP_TOOLS.SEND,
  COLLAB_MCP_TOOLS.SESSION_HISTORY,
] as const);

export const COLLAB_WS_MSG = Object.freeze({
  DELIVER: 'collab.deliver',
  ACK: 'collab.ack',
  HISTORY_REQUEST: 'collab.history_request',
  HISTORY_RESPONSE: 'collab.history_response',
} as const);

export const COLLAB_NOTIFY_CHANNEL = 'imcodes_cross_server_collab' as const;
export const COLLAB_RPC_NOTIFY_CHANNEL = 'imcodes_collab_rpc' as const;
export const COLLAB_PARTICIPANT_INBOUND_CAPABILITY_V1 = 'collab_participant_inbound_v1' as const;

export const COLLAB_LIMITS = Object.freeze({
  MAX_BODY_BYTES: 32 * 1024,
  MAX_PROJECT_CHARS: 256,
  MAX_SERVER_CHARS: 128,
  MAX_SESSION_CHARS: 128,
  MAX_ID_CHARS: 128,
  DEFAULT_TASK_LIMIT: 25,
  MAX_TASK_LIMIT: 100,
  MAX_TASK_SUMMARY_CHARS: GLOBAL_TASK_COMPACT_SUMMARY_MAX_CHARS,
  MAX_TASK_CHECKLIST_ITEMS: GLOBAL_TASK_CHECKLIST_MAX_ITEMS,
  MAX_TASK_CHECKLIST_TEXT_CHARS: GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS,
  MAX_TASK_AUDIT_HISTORY: GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  TASK_DETAIL_RPC_TIMEOUT_MS: 10_000,
  MAX_TASK_DETAIL_BRIEF_CHARS: 32_000,
  MAX_TASK_DETAIL_EVENT_ITEMS: 10,
  DEFAULT_PENDING_LIMIT: 50,
  MAX_PENDING_LIMIT: 200,
  DEFAULT_HISTORY_LIMIT: SESSION_TEXT_HISTORY_DEFAULT_LIMIT,
  MAX_HISTORY_LIMIT: SESSION_TEXT_HISTORY_MAX_LIMIT,
  HISTORY_RPC_TIMEOUT_MS: 10_000,
  MAX_HISTORY_RESPONSE_BYTES: 192 * 1024,
  MAX_HISTORY_WIRE_BYTES: 256 * 1024,
  DEFAULT_MESSAGE_TTL_MS: 7 * 24 * 60 * 60 * 1000,
} as const);

export const COLLAB_ATTACHMENT_RELAY_LIMITS = Object.freeze({
  MAX_FILES_PER_MESSAGE: 10,
  MAX_CONCURRENCY: 3,
  SYNC_INLINE_MAX_BYTES: 25 * 1024 * 1024,
  SYNC_INLINE_TOTAL_MAX_BYTES: 50 * 1024 * 1024,
  ASYNC_MAX_FILE_BYTES: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE,
  ASYNC_MAX_INFLIGHT_JOBS: 16,
} as const);

/** Source pattern matching simple `#N:(path)` references without nested parentheses (legacy compatibility). */
export const TAGGED_ATTACHMENT_REFERENCE_SOURCE = '#(\\d+):\\(([^)\\r\\n]+)\\)' as const;
export const TAGGED_ATTACHMENT_REFERENCE_RE = new RegExp(TAGGED_ATTACHMENT_REFERENCE_SOURCE, 'g');

export interface TaggedAttachmentReferenceSpan {
  fullMatch: string;
  sequence: number;
  rawPath: string;
  start: number;
  end: number;
  reason?: 'unclosed' | 'ambiguous';
}

export interface ScannedTaggedAttachmentReferences {
  refs: TaggedAttachmentReferenceSpan[];
  unclosed: TaggedAttachmentReferenceSpan[];
}

export interface ScanTaggedAttachmentReferencesOptions {
  /** Trusted explicit full paths (e.g. `files[]`) matched longest-first before automatic scanning. */
  explicitPaths?: readonly string[];
}

const TAGGED_ATTACHMENT_OPEN_RE = /#(\d+):\(/g;

/**
 * Count unmatched `(` characters on the same line segment before `endOffset`.
 * Used to distinguish outer prose wrappers like `(see #1:(/tmp/a.png))` from
 * filenames containing stray `)` like `#1:(/tmp/shot) 1.png)`.
 */
function countUnmatchedOpenParensBefore(text: string, lineStart: number, endOffset: number): number {
  let balance = 0;
  for (let i = lineStart; i < endOffset; i += 1) {
    const ch = text[i];
    if (ch === '(') balance += 1;
    else if (ch === ')' && balance > 0) balance -= 1;
  }
  return balance;
}

/**
 * Inspect the entire remainder of the current line segment up to the next
 * `#N:(` tag (or EOL), NEVER stopping early at spaces or prose punctuation.
 * Balanced inner `(...)` prose notes are ignored; if more unmatched `)` remain
 * than unmatched `(` opened before this tag, return the outer-paren-adjusted
 * closing offset so callers never truncate `#1:(/dir/shot) 1.png)` or
 * `#1:(/dir/shot), v2.png)` down to `/dir/shot`.
 */
function findAmbiguousClosingEnd(text: string, lineStart: number, tagStart: number, firstCloseEnd: number): number | null {
  if (firstCloseEnd >= text.length) return null;

  const openBefore = countUnmatchedOpenParensBefore(text, lineStart, tagStart);
  const tailOpenRe = new RegExp(TAGGED_ATTACHMENT_OPEN_RE.source, 'g');
  tailOpenRe.lastIndex = firstCloseEnd;
  const nextTagMatch = tailOpenRe.exec(text);
  const nextTagStart = nextTagMatch ? nextTagMatch.index : text.length;

  let parenDepth = 0;
  const unmatchedCloseEnds: number[] = [];
  for (let i = firstCloseEnd; i < nextTagStart; i += 1) {
    const ch = text[i]!;
    if (ch === '\r' || ch === '\n') break;
    if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')') {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else {
        unmatchedCloseEnds.push(i + 1);
      }
    }
  }

  // Reserve the last `openBefore` closing parens for outer prose wrappers
  // such as `(see #1:(/dir/shot) 1.png))`.
  if (unmatchedCloseEnds.length <= openBefore) return null;
  return unmatchedCloseEnds[unmatchedCloseEnds.length - 1 - openBefore]!;
}

/**
 * Balanced-parenthesis scanner for `#N:(path)` attachment tags on a single line.
 * When `explicitPaths` are provided, matches the longest exact full explicit path
 * starting at the tag before falling back to automatic scanning. Handles balanced
 * parentheses (e.g. `#1:(/tmp/shot (1).png)`) and reports unclosed or ambiguous
 * stray-`)` tags (including spaces/punctuation after `)`) in `unclosed` so callers
 * never guess or upload a short prefix.
 */
export function scanTaggedAttachmentReferences(
  text: string,
  options: ScanTaggedAttachmentReferencesOptions = {},
): ScannedTaggedAttachmentReferences {
  const refs: TaggedAttachmentReferenceSpan[] = [];
  const unclosed: TaggedAttachmentReferenceSpan[] = [];
  if (!text || !text.includes('#')) return { refs, unclosed };

  const sortedExplicitPaths = options.explicitPaths
    ? [...new Set(options.explicitPaths.map((p) => p.trim()).filter(Boolean))].sort((a, b) => b.length - a.length)
    : [];

  const openRe = new RegExp(TAGGED_ATTACHMENT_OPEN_RE.source, 'g');
  let cursor = 0;
  while (cursor < text.length) {
    openRe.lastIndex = cursor;
    const match = openRe.exec(text);
    if (!match) break;
    const start = match.index;
    const lineStart = Math.max(text.lastIndexOf('\n', start - 1), text.lastIndexOf('\r', start - 1)) + 1;
    const seqRaw = match[1];
    const sequence = seqRaw ? Number.parseInt(seqRaw, 10) : NaN;
    const pathStart = start + match[0].length;
    if (!Number.isFinite(sequence) || sequence < 1) {
      cursor = pathStart;
      continue;
    }

    // Prefer the longest exact full explicit path anchored at this tag before
    // automatic parenthesis scanning so trusted `files[]` never split on stray `)`.
    let matchedExplicit: string | null = null;
    for (const candidate of sortedExplicitPaths) {
      if (text.startsWith(candidate, pathStart) && text[pathStart + candidate.length] === ')') {
        matchedExplicit = candidate;
        break;
      }
    }
    if (matchedExplicit !== null) {
      const end = pathStart + matchedExplicit.length + 1;
      refs.push({
        fullMatch: text.slice(start, end),
        sequence,
        rawPath: matchedExplicit,
        start,
        end,
      });
      cursor = end;
      continue;
    }

    let depth = 1;
    let i = pathStart;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\r' || ch === '\n') break;
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }

    if (depth === 0) {
      const firstCloseEnd = i + 1;
      const ambiguousEnd = findAmbiguousClosingEnd(text, lineStart, start, firstCloseEnd);
      if (ambiguousEnd !== null) {
        const rawPath = text.slice(pathStart, ambiguousEnd - 1);
        unclosed.push({
          fullMatch: text.slice(start, ambiguousEnd),
          sequence,
          rawPath,
          start,
          end: ambiguousEnd,
          reason: 'ambiguous',
        });
        cursor = ambiguousEnd;
        continue;
      }
      const rawPath = text.slice(pathStart, i);
      if (rawPath.length > 0) {
        refs.push({
          fullMatch: text.slice(start, firstCloseEnd),
          sequence,
          rawPath,
          start,
          end: firstCloseEnd,
        });
      }
      cursor = firstCloseEnd;
    } else {
      const rawPath = text.slice(pathStart, i);
      unclosed.push({
        fullMatch: text.slice(start, i),
        sequence,
        rawPath,
        start,
        end: i,
        reason: 'unclosed',
      });
      cursor = i < text.length ? i + 1 : text.length;
    }
  }

  return { refs, unclosed };
}

export interface CollabRelayedAttachment {
  sourcePath: string;
  remotePath: string;
  attachmentId: string;
  transport: string;
  size: number;
}

export interface CollabFailedAttachment {
  sourcePath: string;
  reason: string;
}

export interface CollabDeferredAttachment {
  sourcePath: string;
  size: number;
  mode: 'async';
  displayName?: string;
  reason?: 'size_limit' | 'total_size_limit';
}

export const COLLAB_MESSAGE_STATUS = Object.freeze({
  PENDING: 'pending',
  DELIVERED: 'delivered',
  EXPIRED: 'expired',
} as const);
export type CollabMessageStatus = (typeof COLLAB_MESSAGE_STATUS)[keyof typeof COLLAB_MESSAGE_STATUS];

export const COLLAB_SEND_OUTCOMES = Object.freeze({
  DISPATCHED: 'dispatched',
  QUEUED_OFFLINE: 'queued_offline',
} as const);
export type CollabSendOutcome = (typeof COLLAB_SEND_OUTCOMES)[keyof typeof COLLAB_SEND_OUTCOMES];

export const COLLAB_ERRORS = Object.freeze({
  PARTICIPANT_FORBIDDEN: 'collab_participant_forbidden',
  SOURCE_SHARED_BLOCKED: 'collab_source_shared_blocked',
  TARGET_SHARED_BLOCKED: 'collab_target_shared_blocked',
  CONTROLLED_BLOCKED: 'collab_controlled_node_blocked',
  TARGET_NOT_FOUND: 'collab_target_not_found',
  TARGET_AMBIGUOUS: 'collab_target_ambiguous',
  TARGET_OFFLINE: 'collab_target_offline',
  TIMEOUT: 'collab_timeout',
  SESSION_NOT_FOUND: 'collab_session_not_found',
  SESSION_AMBIGUOUS: 'collab_session_ambiguous',
  BODY_TOO_LARGE: 'collab_body_too_large',
  INVALID_REQUEST: 'collab_invalid_request',
  IDEMPOTENCY_CONFLICT: 'collab_idempotency_conflict',
  MESSAGE_NOT_FOUND: 'collab_message_not_found',
} as const);
export type CollabErrorCode = (typeof COLLAB_ERRORS)[keyof typeof COLLAB_ERRORS];

export interface CollabTargetSession {
  name: string;
  projectName: string;
  projectDir: string;
  role: string;
  agentType: string;
  label: string | null;
  state: string;
  matchesProject: boolean;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: ProviderQuotaMeta | null;
  quotaUpdatedAt?: number | null;
}

export interface CollabProviderQuotaEntry {
  agentType: string;
  groupId?: string | null;
  groupLabel?: string | null;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  fiveHourUsedPercent?: number | null;
  fiveHourResetsAt?: number | null;
  sevenDayUsedPercent?: number | null;
  sevenDayResetsAt?: number | null;
  updatedAt?: number | null;
}

export interface CollabServerQuotaSummary {
  providers: CollabProviderQuotaEntry[];
  updatedAt?: number | null;
}

export interface CollabSelfServerSummary {
  serverId: string;
  serverName: string;
  quotaSummary?: CollabServerQuotaSummary | null;
}

export interface CollabTargetServer {
  serverId: string;
  serverName: string;
  online: boolean;
  lastHeartbeatAt: number | null;
  matchesProject: boolean;
  quotaSummary?: CollabServerQuotaSummary | null;
  sessions: CollabTargetSession[];
}

export interface CollabQuotaObservationInput {
  agentType: string;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: unknown;
  quotaUpdatedAt?: number | string | null;
  sessionUpdatedAt?: number | string | null;
}

function parseFinitePositiveEpoch(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : null;
}

function matchesWindowDuration(durationMins: number | undefined, targetMins: number): boolean {
  return typeof durationMins === 'number'
    && Number.isFinite(durationMins)
    && Math.abs(durationMins - targetMins) <= PROVIDER_QUOTA_WINDOW_TOLERANCE_MINS;
}

function extractFiveHourAndSevenDayWindows(
  primary?: ProviderQuotaWindow | null,
  secondary?: ProviderQuotaWindow | null,
): {
  fiveHourUsedPercent: number | null;
  fiveHourResetsAt: number | null;
  sevenDayUsedPercent: number | null;
  sevenDayResetsAt: number | null;
} {
  let fiveHour: ProviderQuotaWindow | undefined;
  let sevenDay: ProviderQuotaWindow | undefined;

  for (const w of [primary, secondary]) {
    if (!w) continue;
    if (matchesWindowDuration(w.windowDurationMins, PROVIDER_QUOTA_WINDOW_MINS.FIVE_HOUR)) {
      fiveHour ??= w;
    } else if (matchesWindowDuration(w.windowDurationMins, PROVIDER_QUOTA_WINDOW_MINS.SEVEN_DAY)) {
      sevenDay ??= w;
    }
  }

  // Fallback only for windows that omit `windowDurationMins` completely; when
  // `windowDurationMins` is specified (e.g. Codex reporting 7d-only in `primary`),
  // duration is authoritative and never misclassified positionally.
  if (!fiveHour && primary && primary.windowDurationMins === undefined) {
    fiveHour = primary;
  }
  if (!sevenDay && secondary && secondary.windowDurationMins === undefined) {
    sevenDay = secondary;
  }

  return {
    fiveHourUsedPercent: typeof fiveHour?.usedPercent === 'number' ? fiveHour.usedPercent : null,
    fiveHourResetsAt: typeof fiveHour?.resetsAt === 'number' ? fiveHour.resetsAt : null,
    sevenDayUsedPercent: typeof sevenDay?.usedPercent === 'number' ? sevenDay.usedPercent : null,
    sevenDayResetsAt: typeof sevenDay?.resetsAt === 'number' ? sevenDay.resetsAt : null,
  };
}

function scoreCollabQuotaEntryRichness(entry: CollabProviderQuotaEntry): number {
  let score = 0;
  if (typeof entry.sevenDayUsedPercent === 'number') score += 4;
  if (typeof entry.fiveHourUsedPercent === 'number') score += 2;
  if (entry.quotaLabel) score += 1;
  if (entry.quotaUsageLabel) score += 1;
  return score;
}

/**
 * Aggregate per-(agentType, groupId) 5h / 7d usage summaries across a server's
 * main and sub sessions, deduplicating to the latest valid observation per bucket.
 *
 * Expired windows (`resetsAt * 1000 <= nowMs`) are pruned before aggregation so
 * dormant sessions never masquerade as live quota or overwrite newer cycles.
 */
export function buildCollabServerQuotaSummary(
  observations: readonly CollabQuotaObservationInput[],
  nowMs = Date.now(),
): CollabServerQuotaSummary {
  const bestByKey = new Map<string, { entry: CollabProviderQuotaEntry; rankTs: number }>();

  const hasActiveStructuredWindow = (entry: CollabProviderQuotaEntry): boolean =>
    typeof entry.sevenDayUsedPercent === 'number'
    || typeof entry.fiveHourUsedPercent === 'number'
    || typeof entry.sevenDayResetsAt === 'number'
    || typeof entry.fiveHourResetsAt === 'number';

  const consider = (entry: CollabProviderQuotaEntry, rankTs: number): void => {
    const key = `${entry.agentType}\0${entry.groupId ?? ''}`;
    const existing = bestByKey.get(key);
    if (!existing) {
      bestByKey.set(key, { entry, rankTs });
      return;
    }

    const entryStructured = hasActiveStructuredWindow(entry);
    const existingStructured = hasActiveStructuredWindow(existing.entry);
    if (entryStructured !== existingStructured) {
      if (entryStructured) bestByKey.set(key, { entry, rankTs });
      return;
    }

    // Prefer a strictly newer quota cycle (> 900s apart) regardless of rankTs,
    // while ignoring minor API reset-time jitter within the same cycle.
    const entry7dReset = typeof entry.sevenDayResetsAt === 'number' ? entry.sevenDayResetsAt : null;
    const existing7dReset = typeof existing.entry.sevenDayResetsAt === 'number' ? existing.entry.sevenDayResetsAt : null;
    if (
      entry7dReset !== null
      && existing7dReset !== null
      && Math.abs(entry7dReset - existing7dReset) > PROVIDER_QUOTA_CYCLE_SEPARATION_SECS
    ) {
      if (entry7dReset > existing7dReset) bestByKey.set(key, { entry, rankTs });
      return;
    }
    if (entry7dReset === null && existing7dReset === null) {
      const entry5hReset = typeof entry.fiveHourResetsAt === 'number' ? entry.fiveHourResetsAt : null;
      const existing5hReset = typeof existing.entry.fiveHourResetsAt === 'number' ? existing.entry.fiveHourResetsAt : null;
      if (
        entry5hReset !== null
        && existing5hReset !== null
        && Math.abs(entry5hReset - existing5hReset) > PROVIDER_QUOTA_CYCLE_SEPARATION_SECS
      ) {
        if (entry5hReset > existing5hReset) bestByKey.set(key, { entry, rankTs });
        return;
      }
    }

    if (rankTs > existing.rankTs) {
      bestByKey.set(key, { entry, rankTs });
      return;
    }
    if (rankTs === existing.rankTs
      && scoreCollabQuotaEntryRichness(entry) > scoreCollabQuotaEntryRichness(existing.entry)) {
      bestByKey.set(key, { entry, rankTs });
    }
  };

  for (const obs of observations) {
    if (!obs || typeof obs.agentType !== 'string') continue;
    const agentType = obs.agentType.trim();
    if (!agentType) continue;

    const rawQuotaLabel = sanitizeProviderQuotaText(obs.quotaLabel) ?? null;
    const quotaUsageLabel = sanitizeProviderQuotaText(obs.quotaUsageLabel) ?? null;
    const rawMeta = coerceProviderQuotaMeta(obs.quotaMeta);
    if (!rawMeta && !rawQuotaLabel && !quotaUsageLabel) continue;

    const pruned = pruneExpiredProviderQuotaMeta(rawMeta, nowMs);
    if (pruned.hadWindows && !pruned.meta) {
      // Every structured window has expired: never fall back to the stale quotaLabel.
      if (!quotaUsageLabel) continue;
      const updatedAt = parseFinitePositiveEpoch(obs.quotaUpdatedAt);
      const rankTs = updatedAt ?? (parseFinitePositiveEpoch(obs.sessionUpdatedAt) ?? 0);
      consider({
        agentType,
        quotaLabel: null,
        quotaUsageLabel,
        fiveHourUsedPercent: null,
        sevenDayUsedPercent: null,
        sevenDayResetsAt: null,
        updatedAt,
      }, rankTs);
      continue;
    }

    const meta = pruned.meta;
    const quotaLabel = pruned.hadExpiredWindows && meta
      ? (formatProviderQuotaLabel(meta, nowMs) ?? null)
      : rawQuotaLabel;

    const updatedAt = parseFinitePositiveEpoch(obs.quotaUpdatedAt);
    const rankTs = updatedAt ?? (parseFinitePositiveEpoch(obs.sessionUpdatedAt) ?? 0);

    if (meta?.groups && meta.groups.length > 0) {
      for (const group of meta.groups) {
        const windows = extractFiveHourAndSevenDayWindows(group.primary, group.secondary);
        consider({
          agentType,
          groupId: group.id,
          groupLabel: group.label,
          quotaLabel,
          ...(quotaUsageLabel ? { quotaUsageLabel } : {}),
          fiveHourUsedPercent: windows.fiveHourUsedPercent,
          ...(windows.fiveHourResetsAt !== null ? { fiveHourResetsAt: windows.fiveHourResetsAt } : {}),
          sevenDayUsedPercent: windows.sevenDayUsedPercent,
          sevenDayResetsAt: windows.sevenDayResetsAt,
          updatedAt,
        }, rankTs);
      }
      continue;
    }

    const windows = extractFiveHourAndSevenDayWindows(meta?.primary, meta?.secondary);
    consider({
      agentType,
      quotaLabel,
      ...(quotaUsageLabel ? { quotaUsageLabel } : {}),
      fiveHourUsedPercent: windows.fiveHourUsedPercent,
      ...(windows.fiveHourResetsAt !== null ? { fiveHourResetsAt: windows.fiveHourResetsAt } : {}),
      sevenDayUsedPercent: windows.sevenDayUsedPercent,
      sevenDayResetsAt: windows.sevenDayResetsAt,
      updatedAt,
    }, rankTs);
  }

  const providers = [...bestByKey.values()]
    .map((item) => item.entry)
    .sort((a, b) => {
      const agentCmp = a.agentType.localeCompare(b.agentType);
      if (agentCmp !== 0) return agentCmp;
      return (a.groupId ?? '').localeCompare(b.groupId ?? '');
    });

  let maxUpdatedAt: number | null = null;
  for (const entry of providers) {
    if (typeof entry.updatedAt === 'number' && (maxUpdatedAt === null || entry.updatedAt > maxUpdatedAt)) {
      maxUpdatedAt = entry.updatedAt;
    }
  }

  return {
    providers,
    updatedAt: maxUpdatedAt,
  };
}

export interface CollabTaskBlockedBy {
  manual?: boolean;
  dependsOn?: string[];
  dependencyTitles?: Record<string, string>;
  completedDepIds?: string[];
  hiddenDependencyCount?: number;
  note?: string;
}

export interface CollabTaskCompactAudit {
  verb: 'PASS' | 'REWORK';
  round: number;
  counts: GlobalTaskAuditCounts;
}

export interface CollabTaskP0Trend {
  current: number | null;
  previous: number | null;
  delta: number | null;
  history: GlobalTaskAuditHistoryEntry[];
}

export interface CollabTaskChecklistSummary {
  total: number;
  implemented: number;
  audited: number;
  items: GlobalTaskChecklistItem[];
}

export interface CollabTaskSummary {
  serverId: string;
  serverName: string;
  online: boolean;
  isSelf: boolean;
  taskId: string;
  projectName: string;
  brainSession: string;
  brainLabel: string;
  executorLabel: string | null;
  auditorLabel: string | null;
  executorModel: string | null;
  auditorModel: string | null;
  title: string;
  summary: string | null;
  status: string;
  round: number;
  reworkCount: number;
  flags: string[];
  blockedBy: CollabTaskBlockedBy | null;
  lastAudit: CollabTaskCompactAudit | null;
  p0Trend: CollabTaskP0Trend;
  checklist: CollabTaskChecklistSummary;
  checklistTotal: number;
  checklistImplemented: number;
  checklistAudited: number;
  liveSummary: string | null;
  needsAttention: boolean;
  isTerminal: boolean;
  updatedAt: number;
  matchesProject: boolean;
}

export interface CollabRoutingHint {
  serverId: string;
  serverName?: string;
}

export interface CollabTaskDetail {
  serverId: string;
  serverName: string;
  online: boolean;
  isSelf: boolean;
  taskId: string;
  projectName: string;
  brainSession: string;
  brainLabel: string;
  executorLabel: string | null;
  auditorLabel: string | null;
  executorModel: string | null;
  auditorModel: string | null;
  title: string;
  status: string;
  round: number;
  reworkCount: number;
  flags: string[];
  needsAttention: boolean;
  isTerminal: boolean;
  offlineFallback: boolean;
  fallbackReason?: string;
  brief: string | null;
  briefRevision?: string;
  truncated?: boolean;
  liveSummary: string | null;
  blockedBy: CollabTaskBlockedBy | null;
  lastAudit: GlobalTaskAuditDetail | CollabTaskCompactAudit | null;
  p0Trend: CollabTaskP0Trend;
  checklist: CollabTaskChecklistSummary;
  workspace: TaskPairBriefWorkspaceSummary | null;
  recentEvents?: TaskPairBriefEventSummary[];
  decisionsSummary?: TaskPairBriefDecisionSummary[];
  startedAt: number | null;
  endedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export function buildCollabTaskP0Trend(input: {
  auditHistory?: readonly GlobalTaskAuditHistoryEntry[] | null;
  lastAudit?: { verb: 'PASS' | 'REWORK'; round: number; counts: { p0: number; p1: number } } | null;
}): CollabTaskP0Trend {
  const normalized = normalizeGlobalAuditHistory(input.auditHistory, COLLAB_LIMITS.MAX_TASK_AUDIT_HISTORY) ?? [];
  const history = [...normalized];
  if (input.lastAudit) {
    const last = history[history.length - 1];
    if (!last || last.round < input.lastAudit.round || (last.round === input.lastAudit.round && last.verb !== input.lastAudit.verb)) {
      history.push({
        round: Math.max(0, Math.floor(Number(input.lastAudit.round) || 0)),
        verb: input.lastAudit.verb,
        p0: Math.max(0, Math.floor(Number(input.lastAudit.counts.p0) || 0)),
        p1: Math.max(0, Math.floor(Number(input.lastAudit.counts.p1) || 0)),
      });
    }
  }
  const bounded = history.slice(-COLLAB_LIMITS.MAX_TASK_AUDIT_HISTORY);
  const current = bounded.length >= 1 ? bounded[bounded.length - 1]!.p0 : null;
  const previous = bounded.length >= 2 ? bounded[bounded.length - 2]!.p0 : null;
  const delta = current !== null && previous !== null ? current - previous : null;
  return { current, previous, delta, history: bounded };
}

export function resolveCollabTaskReworkCount(input: {
  reworkCount?: number | null;
  auditHistory?: readonly GlobalTaskAuditHistoryEntry[] | null;
  lastAudit?: { verb: 'PASS' | 'REWORK' } | null;
}): number {
  const explicit = typeof input.reworkCount === 'number' && Number.isFinite(input.reworkCount) && input.reworkCount >= 0
    ? Math.floor(input.reworkCount)
    : null;
  const historyReworks = Array.isArray(input.auditHistory)
    ? input.auditHistory.filter((entry) => entry.verb === 'REWORK').length
    : 0;
  if (explicit !== null && explicit > 0) return Math.max(explicit, historyReworks);
  if (historyReworks > 0) return historyReworks;
  if (input.auditHistory == null && input.lastAudit?.verb === 'REWORK') return 1;
  return explicit ?? 0;
}

export function formatCollabTaskShortSummary(
  raw: string | null | undefined,
  maxChars: number = COLLAB_LIMITS.MAX_TASK_SUMMARY_CHARS,
): string | null {
  const formatted = collapseAndTruncateGlobalText(raw, maxChars);
  return formatted || null;
}

export interface CollabDeliverPayload {
  messageId: string;
  correlationId: string;
  replyToMessageId: string | null;
  replyToSession?: string | null;
  fromServerId: string;
  fromServerName: string;
  fromSession: string;
  fromProject: string;
  toServerId: string;
  toSession: string;
  toProject: string;
  body: string;
  createdAt: number;
  expiresAt: number;
  /** Attached when the sender is a cross-account owner/participant/team-member relative to target server owner. */
  sharedActor?: SharedActorEnvelope;
  /** Signals the upgraded daemon must redeem a fresh participant turn-authority token right before turn start. */
  requiresParticipantTurn?: boolean;
  /** Per-turn runtime authority token minted for cross-account inbound execution; never persisted in DB. */
  [SHARED_MACHINE_AUTHORITY_FIELD]?: string;
}

export interface CollabRpcNotifyPayload {
  kind: 'req' | 'res';
  originPodId: string;
  ts: number;
  requestId: string;
  targetServerId?: string;
}

export interface CollabPendingCursor {
  createdAt: number;
  id: string;
}

export interface CollabDeliverFrame {
  type: typeof COLLAB_WS_MSG.DELIVER;
  message: CollabDeliverPayload;
}

export interface CollabAckFrame {
  type: typeof COLLAB_WS_MSG.ACK;
  messageId: string;
}

export interface CollabPgNotifyPayload {
  originPodId: string;
  ts: number;
  messageId: string;
  toServerId: string;
}

export interface CollabHistorySummaryItem {
  id: string;
  summary: string;
  updatedAt: number;
  truncated: boolean;
  sourceLookup: {
    kind: 'projection';
    projectionId: string;
  };
}

export interface CollabHistoryToolEvent {
  eventId: string;
  type: string;
  ts: number;
  toolCallId: string | null;
  payload: string;
  truncated: boolean;
}

export interface CollabHistoryRequestFrame {
  type: typeof COLLAB_WS_MSG.HISTORY_REQUEST;
  correlationId: string;
  sessionName: string;
  kind: SessionHistoryKind;
  limit: number;
  userId?: string;
  /** Authorized by server exclusively for `collab_session_history` reads of `deck_sub_*` sub-sessions. */
  includeSubSessions?: boolean;
}

export interface CollabHistoryResponseFrame {
  type: typeof COLLAB_WS_MSG.HISTORY_RESPONSE;
  correlationId: string;
  ok: boolean;
  error?: string;
  message?: string;
  kind?: SessionHistoryKind;
  sessionName?: string;
  requested?: number;
  count?: number;
  truncated?: boolean;
  messages?: SessionTextMessage[];
  items?: CollabHistorySummaryItem[];
  events?: CollabHistoryToolEvent[];
}

export function isValidCollabHistoryKind(value: unknown): value is SessionHistoryKind {
  return typeof value === 'string' && (SESSION_HISTORY_KINDS as readonly string[]).includes(value);
}

/**
 * Bound a history entries array to `maxBytes` UTF-8 JSON bytes.
 * For `summary` (sorted newest-first), trims trailing older items; for chronological tail
 * (`text`/`tool`), trims leading older items so newest entries survive. If a single entry
 * exceeds the budget on its own, its text/summary/payload string is sliced to fit.
 */
export function boundCollabHistoryEntries<T extends { truncated: boolean }>(
  kind: SessionHistoryKind,
  entries: readonly T[],
  maxBytes: number = COLLAB_LIMITS.MAX_HISTORY_RESPONSE_BYTES,
): { entries: T[]; truncated: boolean } {
  const cloned = entries.map((item) => ({ ...item }));
  let dropped = false;
  const serializedBytes = (list: readonly T[]): number => collabUtf8ByteLength(JSON.stringify(list));

  while (cloned.length > 1 && serializedBytes(cloned) > maxBytes) {
    if (kind === 'summary') {
      cloned.pop();
    } else {
      cloned.shift();
    }
    dropped = true;
  }

  if (cloned.length === 1 && serializedBytes(cloned) > maxBytes) {
    const single = cloned[0] as T & { text?: string; summary?: string; payload?: string };
    const textKey: 'text' | 'summary' | 'payload' | null =
      kind === 'text' && typeof single.text === 'string'
        ? 'text'
        : kind === 'summary' && typeof single.summary === 'string'
          ? 'summary'
          : kind === 'tool' && typeof single.payload === 'string'
            ? 'payload'
            : null;
    if (textKey) {
      let lo = 0;
      let hi = single[textKey]!.length;
      const original = single[textKey]!;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        single[textKey] = original.slice(0, mid);
        single.truncated = true;
        if (serializedBytes(cloned) <= maxBytes) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      single[textKey] = original.slice(0, lo);
      single.truncated = true;
      dropped = true;
    }
  }

  return {
    entries: cloned,
    truncated: dropped || cloned.some((item) => Boolean(item.truncated)),
  };
}

const utf8Encoder = new TextEncoder();

export function collabUtf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Extract lowercased final path segment from POSIX or Windows projectDir strings. */
export function extractProjectBasename(projectDir: string | null | undefined): string | null {
  if (typeof projectDir !== 'string') return null;
  const trimmed = projectDir.trim().replace(/[\\/]+$/u, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/u).filter(Boolean);
  const last = parts[parts.length - 1];
  return last ? last.toLowerCase() : null;
}

export function normalizeCollabProjectName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

/** Return normalized project identifiers for a session/task (explicit project_name and dir basename). */
export function resolveSessionProjectKeys(input: {
  projectName?: string | null;
  projectDir?: string | null;
}): string[] {
  const keys = new Set<string>();
  const nameKey = normalizeCollabProjectName(input.projectName);
  if (nameKey) keys.add(nameKey);
  const baseKey = extractProjectBasename(input.projectDir);
  if (baseKey) keys.add(baseKey);
  return [...keys];
}

/** Build normalized project matching keys from caller projectName and checkout projectRoot. */
export function buildCollabCallerProjectKeys(input: {
  projectName?: string | null;
  projectRoot?: string | null;
}): string[] {
  return resolveSessionProjectKeys({ projectName: input.projectName, projectDir: input.projectRoot });
}

/**
 * Determine whether a remote session or task matches one or more project filter values.
 * Matches trimmed lowercased `projectName` OR `basename(projectDir)` against
 * normalized values and their path basenames.
 */
export function doesSessionMatchProject(
  input: { projectName?: string | null; projectDir?: string | null },
  filterProject: string | readonly (string | null | undefined)[] | null | undefined,
): boolean {
  const filters = Array.isArray(filterProject) ? filterProject : [filterProject];
  const candidateKeys = new Set<string>();
  for (const rawFilter of filters) {
    const directFilter = normalizeCollabProjectName(rawFilter);
    if (directFilter) candidateKeys.add(directFilter);
    const baseFilter = extractProjectBasename(rawFilter);
    if (baseFilter) candidateKeys.add(baseFilter);
  }
  if (candidateKeys.size === 0) return false;
  for (const key of resolveSessionProjectKeys(input)) {
    if (candidateKeys.has(key)) return true;
  }
  return false;
}

/**
 * Main/Brain/discoverable sessions eligible as remote collaboration endpoints.
 * Excludes sub-sessions (`deck_sub_*`) and internal unlabelled `wN` workers.
 */
export function isEligibleCollabTargetSession(session: {
  name: string;
  role?: string | null;
  label?: string | null;
}): boolean {
  if (typeof session.name !== 'string' || !session.name.trim()) return false;
  if (session.name.startsWith('deck_sub_')) return false;
  return isDiscoverableInterAgentSession({
    name: session.name,
    role: session.role ?? null,
    label: session.label ?? null,
  });
}

export function sanitizeCollabBannerField(value: string | null | undefined, fallback: string, maxChars: number = COLLAB_LIMITS.MAX_ID_CHARS): string {
  const raw = typeof value === 'string' ? value : '';
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/gu, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

function preserveProtocolArg(value: string | null | undefined, maxChars: number = COLLAB_LIMITS.MAX_ID_CHARS): string | null {
  if (typeof value !== 'string') return null;
  if (value.trim().length === 0) return null;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

/** Build the inbound text dispatched into a target daemon session, preserving provenance & reply hints. */
export function buildCollabInboundMessageText(payload: CollabDeliverPayload): string {
  const safeFromServerName = sanitizeCollabBannerField(payload.fromServerName, payload.fromServerId, COLLAB_LIMITS.MAX_SERVER_CHARS);
  const safeFromServerId = sanitizeCollabBannerField(payload.fromServerId, 'unknown-server', COLLAB_LIMITS.MAX_SERVER_CHARS);
  const safeFromSession = sanitizeCollabBannerField(payload.fromSession, 'unknown-session', COLLAB_LIMITS.MAX_SESSION_CHARS);
  const safeFromProject = sanitizeCollabBannerField(payload.fromProject, 'unknown-project', COLLAB_LIMITS.MAX_PROJECT_CHARS);
  const safeMessageId = sanitizeCollabBannerField(payload.messageId, 'unknown-msg', COLLAB_LIMITS.MAX_ID_CHARS);
  const safeCorrelationId = sanitizeCollabBannerField(payload.correlationId, 'unknown-corr', COLLAB_LIMITS.MAX_ID_CHARS);

  // Preserve exact validated protocol strings inside JSON-escaped reply parameters so legal
  // internal characters (e.g. tabs in correlationId) survive copy/paste without altering threads.
  const exactFromServerId = preserveProtocolArg(payload.fromServerId, COLLAB_LIMITS.MAX_SERVER_CHARS) ?? 'unknown-server';
  const exactFromSession = preserveProtocolArg(payload.fromSession, COLLAB_LIMITS.MAX_SESSION_CHARS) ?? 'unknown-session';
  const exactMessageId = preserveProtocolArg(payload.messageId, COLLAB_LIMITS.MAX_ID_CHARS) ?? 'unknown-msg';
  const exactCorrelationId = preserveProtocolArg(payload.correlationId, COLLAB_LIMITS.MAX_ID_CHARS) ?? 'unknown-corr';
  const explicitReplySession = preserveProtocolArg(payload.replyToSession, COLLAB_LIMITS.MAX_SESSION_CHARS);
  const routableReplySession = explicitReplySession && isEligibleCollabTargetSession({ name: explicitReplySession })
    ? explicitReplySession
    : (payload.replyToSession === undefined && isEligibleCollabTargetSession({ name: exactFromSession }))
      ? exactFromSession
      : null;

  const header = `[From machine: ${safeFromServerName} (${safeFromServerId}) · session: ${safeFromSession} · project: ${safeFromProject} | messageId=${safeMessageId} correlationId=${safeCorrelationId}]`;
  const replyArgs: string[] = [
    `targetServer=${JSON.stringify(exactFromServerId)}`,
    ...(routableReplySession ? [`targetSession=${JSON.stringify(routableReplySession)}`] : []),
    ...(!routableReplySession && payload.fromProject?.trim() ? [`project=${JSON.stringify(payload.fromProject.trim())}`] : []),
    `correlationId=${JSON.stringify(exactCorrelationId)}`,
    `replyToMessageId=${JSON.stringify(exactMessageId)}`,
    'message=...',
  ];
  const replyNote = !routableReplySession
    ? ` (originated in non-routable session ${safeFromSession}; omit targetSession to auto-route to project Brain or use collab_list_targets if ambiguous)`
    : explicitReplySession && explicitReplySession !== exactFromSession
      ? ` (routed back to parent/Brain session for ${safeFromSession})`
      : '';
  const replyLine = `Reply via ${COLLAB_MCP_TOOLS.SEND}(${replyArgs.join(', ')})${replyNote}`;
  const cleanBody = neutralizeAgentDelegationEnvelopeMarkers(payload.body)
    .replace(/^(\s*)\[From machine:/gmu, '$1[From machine (quoted):')
    .replace(/<!--(\s*)IMCODES_TASK/giu, '<!--$1[quoted] IMCODES_TASK');
  return `${header}\n${replyLine}\n\n${cleanBody}`;
}
