import type { PushNotificationType } from './push-notifications.js';
import {
  ASK_ANSWER_RESOLVED_MSG,
  type AskQuestionResolvedDisposition,
} from './ask-answer.js';
import { QUICK_DATA_UPDATED_MSG, type QuickDataUpdatedMessage } from './quick-data.js';
import { RECENT_TOPICS_UPDATED_WS_TYPE, type RecentTopicsUpdatedWsMessage } from './recent-topics.js';
import { isUsableTaskPairTitle } from './supervision-task-identity.js';

export const GLOBAL_TASK_WS_PATH = '/api/global-tasks/ws' as const;
export const GLOBAL_TASK_SNAPSHOT_PATH = '/api/global-tasks' as const;
export const GLOBAL_TASK_TICKET_PATH = '/api/global-tasks/ws-ticket' as const;
export const GLOBAL_TASK_FLEET_SNAPSHOT_MSG = 'task_pair.fleet_snapshot' as const;
export const GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS = 1200 as const;
export const GLOBAL_TASK_AUDIT_SUMMARY_MAX_CHARS = 160 as const;
export const GLOBAL_TASK_COMPACT_SUMMARY_MAX_CHARS = 140 as const;
export const GLOBAL_TASK_CHECKLIST_MAX_ITEMS = 20 as const;
export const GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS = 60 as const;
export const GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS = 8 as const;
export const GLOBAL_TASK_SCHEDULING_MAX_DEPS = 32 as const;
export const GLOBAL_TASK_SCHEDULING_TITLE_MAX_CHARS = 80 as const;
export const GLOBAL_TASK_SCHEDULING_NOTE_MAX_CHARS = 160 as const;
export const GLOBAL_TASK_NOTIFY_CHANNEL = 'global_task_pair_updates' as const;
export const GLOBAL_TASK_WS_TICKET_TYPE = 'global-tasks-ws-ticket' as const;
export const GLOBAL_TASK_PG_NOTIFY_MAX_BYTES = 4000 as const;
export const GLOBAL_TASK_RECENT_FINISHED_LIMIT = 50 as const;
export const GLOBAL_TASK_TERMINAL_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;
export const GLOBAL_TASK_STATS_WINDOW_MS = {
  h24: 24 * 60 * 60 * 1000,
  h48: 48 * 60 * 60 * 1000,
  w1: 7 * 24 * 60 * 60 * 1000,
  m1: 30 * 24 * 60 * 60 * 1000,
} as const;
export const GLOBAL_TASK_STATS_MAX_WINDOW_MS = GLOBAL_TASK_STATS_WINDOW_MS.m1;
export const GLOBAL_TASK_STATS_FUTURE_SKEW_MS = 60 * 1000;

export const GLOBAL_TASK_ACCESS_SCOPES = ['owner', 'server_share', 'session_share', 'org_oversight'] as const;
export type GlobalTaskAccessScope = (typeof GLOBAL_TASK_ACCESS_SCOPES)[number];

export const GLOBAL_TASK_SHARE_ROLES = ['owner', 'participant', 'viewer'] as const;
export type GlobalTaskShareRole = (typeof GLOBAL_TASK_SHARE_ROLES)[number];

export const GLOBAL_TASK_SERVER_VISIBILITY_SCOPES = ['full', 'sessions'] as const;
export type GlobalTaskServerVisibilityScope = (typeof GLOBAL_TASK_SERVER_VISIBILITY_SCOPES)[number];

export interface GlobalTaskWindowStats {
  completedCount: number;
  avgDurationMs: number | null;
}

export interface GlobalTaskCompletionStats {
  h24: GlobalTaskWindowStats;
  h48: GlobalTaskWindowStats;
  w1: GlobalTaskWindowStats;
  m1: GlobalTaskWindowStats;
}

export const GLOBAL_TASK_MODE_MSG = {
  SET_FILTER: 'global_tasks.set_filter',
  REFRESH: 'global_tasks.refresh',
  PING: 'ping',
  DOC_SUBSCRIBE: 'cloud_doc.subscribe',
  DOC_UNSUBSCRIBE: 'cloud_doc.unsubscribe',
  DOC_SUBSCRIBE_ACK: 'cloud_doc.subscribe_ack',
  CLOUD_DOC_UPDATED: 'cloud_doc.updated',
  CLOUD_DOC_LIVE_OP: 'cloud_doc.live_op',
  CLOUD_DOC_LIVE_ACK: 'cloud_doc.live_ack',
  CLOUD_DOC_ACCESS_CHANGED: 'cloud_doc.access_changed',
  SERVER_DOC_UPDATED: 'server_doc.updated',
  DOC_RESYNC: 'doc.resync',
  DOC_WS_OPEN: 'doc_ws.open',
  QUICK_DATA_UPDATED: QUICK_DATA_UPDATED_MSG,
  RECENT_TOPICS_UPDATED: RECENT_TOPICS_UPDATED_WS_TYPE,
  SNAPSHOT: 'global_tasks.snapshot',
  UPSERT: 'global_tasks.upsert',
  BRAIN_TEXT: 'global_tasks.brain_text',
  BRAIN_STATE: 'global_tasks.brain_state',
  NOTIFICATION: 'global_tasks.notification',
  SERVER_STATE: 'global_tasks.server_state',
  ASK_ANSWER_RESOLVED: ASK_ANSWER_RESOLVED_MSG,
  PONG: 'pong',
} as const;

export interface GlobalTaskChecklistProgress {
  total: number;
  implemented: number;
  audited: number;
}

export interface GlobalTaskChecklistItem {
  n: number;
  text: string;
  impl: boolean;
  aud: boolean;
}

export interface GlobalTaskAuditHistoryEntry {
  round: number;
  verb: 'PASS' | 'REWORK';
  p0: number;
  p1: number;
}

export interface GlobalTaskAuditCounts {
  p0: number;
  p1: number;
  p2: number;
  p3: number;
  p4: number;
}

export interface GlobalTaskAuditSummary {
  verb: 'PASS' | 'REWORK';
  round: number;
  counts: GlobalTaskAuditCounts;
  blocking: string[];
  blockingCount: number;
  findingsCount: number;
  summary?: string;
}

export interface GlobalTaskSchedulingSummary {
  manual?: boolean;
  dependsOn?: string[];
  dependencyTitles?: Record<string, string>;
  completedDepIds?: string[];
  hiddenDependencyCount?: number;
  note?: string;
}

export interface GlobalTaskGroupAncestor {
  id: string;
  name: string;
}

export const MAX_GLOBAL_TASK_GROUP_ANCESTORS = 16;

export interface GlobalTaskGroupMetadata {
  groupId?: string;
  groupName?: string;
  parentGroupId?: string;
  parentGroupName?: string;
  groupAncestors?: GlobalTaskGroupAncestor[];
  ownerLabel?: string;
}

function cleanGroupMetaStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function sanitizeGlobalTaskGroupAncestors(
  raw: unknown,
  selfGroupId?: string,
): GlobalTaskGroupAncestor[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: GlobalTaskGroupAncestor[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { id?: unknown; name?: unknown };
    const id = cleanGroupMetaStr(rec.id);
    if (!id || id === selfGroupId || seen.has(id)) continue;
    seen.add(id);
    const name = cleanGroupMetaStr(rec.name) ?? id;
    out.push({ id, name });
    if (out.length >= MAX_GLOBAL_TASK_GROUP_ANCESTORS) break;
  }
  return out.length > 0 ? out : undefined;
}

export function pickGlobalTaskGroupMetadata(meta: GlobalTaskGroupMetadata): GlobalTaskGroupMetadata {
  const groupId = cleanGroupMetaStr(meta.groupId);
  const groupName = cleanGroupMetaStr(meta.groupName);
  const parentGroupId = cleanGroupMetaStr(meta.parentGroupId);
  const parentGroupName = cleanGroupMetaStr(meta.parentGroupName);
  const groupAncestors = sanitizeGlobalTaskGroupAncestors(meta.groupAncestors, groupId);
  const ownerLabel = cleanGroupMetaStr(meta.ownerLabel);
  return {
    ...(groupId ? { groupId } : {}),
    ...(groupName ? { groupName } : {}),
    ...(parentGroupId ? { parentGroupId } : {}),
    ...(parentGroupName ? { parentGroupName } : {}),
    ...(groupAncestors ? { groupAncestors } : {}),
    ...(ownerLabel ? { ownerLabel } : {}),
  };
}

export function isGlobalTaskGroupMetadataEqual(
  a: GlobalTaskGroupMetadata,
  b: GlobalTaskGroupMetadata,
): boolean {
  const pa = pickGlobalTaskGroupMetadata(a);
  const pb = pickGlobalTaskGroupMetadata(b);
  if (
    pa.groupId !== pb.groupId
    || pa.groupName !== pb.groupName
    || pa.parentGroupId !== pb.parentGroupId
    || pa.parentGroupName !== pb.parentGroupName
    || pa.ownerLabel !== pb.ownerLabel
  ) {
    return false;
  }
  const aa = pa.groupAncestors ?? [];
  const ab = pb.groupAncestors ?? [];
  if (aa.length !== ab.length) return false;
  for (let i = 0; i < aa.length; i++) {
    if (aa[i]!.id !== ab[i]!.id || aa[i]!.name !== ab[i]!.name) return false;
  }
  return true;
}

export interface GlobalTaskSummaryRow extends GlobalTaskGroupMetadata {
  serverId: string;
  serverName: string;
  serverOnline: boolean;
  projectName: string;
  brainSession: string;
  brainLabel: string;
  taskId: string;
  title: string;
  status: string;
  flags: string[];
  round: number;
  checklist: GlobalTaskChecklistProgress;
  checklistItems?: GlobalTaskChecklistItem[];
  reworkCount?: number;
  auditHistory?: GlobalTaskAuditHistoryEntry[];
  executorLabel?: string;
  auditorLabel?: string;
  executorModel?: string;
  auditorModel?: string;
  auditor?: string;
  liveSummary?: string;
  lastAudit?: GlobalTaskAuditSummary;
  scheduling?: GlobalTaskSchedulingSummary;
  startedAt?: number;
  endedAt?: number;
  createdAt: number;
  updatedAt: number;
  isTerminal: boolean;
  needsAttention: boolean;
  accessScope?: GlobalTaskAccessScope;
  shareRole?: GlobalTaskShareRole;
}

export interface GlobalTaskBrainSummary extends GlobalTaskGroupMetadata {
  serverId: string;
  serverName: string;
  serverOnline: boolean;
  sessionName: string;
  projectName: string;
  label: string;
  state: string;
  agentType: string;
  accessScope?: GlobalTaskAccessScope;
  shareRole?: GlobalTaskShareRole;
}

export interface GlobalTaskServerSummary extends GlobalTaskGroupMetadata {
  id: string;
  name: string;
  online: boolean;
  scope?: GlobalTaskServerVisibilityScope;
  allowedBrainSessions?: string[];
  sessionRoles?: Record<string, GlobalTaskShareRole>;
  accessScope?: GlobalTaskAccessScope;
  shareRole?: GlobalTaskShareRole;
  hasDirectShare?: boolean;
  hasDirectServerShare?: boolean;
  directSharedBrainSessions?: string[];
  hasOrgOversight?: boolean;
}

export function hasDirectGlobalTaskSessionShare(
  server: Pick<
    GlobalTaskServerSummary,
    'accessScope' | 'hasDirectShare' | 'hasDirectServerShare' | 'directSharedBrainSessions' | 'hasOrgOversight' | 'sessionRoles'
  > | undefined,
  sessionName: string | undefined,
  effectiveScope?: GlobalTaskAccessScope,
): boolean {
  const scope = effectiveScope ?? server?.accessScope ?? 'owner';
  if (scope === 'owner' || server?.accessScope === 'owner') return true;
  const hasProvenance = Boolean(
    server
    && (server.hasDirectServerShare !== undefined
      || Array.isArray(server.directSharedBrainSessions)
      || server.hasOrgOversight !== undefined),
  );
  if (hasProvenance) {
    if (server?.hasDirectServerShare) return true;
    const trimmed = typeof sessionName === 'string' ? sessionName.trim() : '';
    return Boolean(trimmed && server?.directSharedBrainSessions?.includes(trimmed));
  }
  if (scope !== 'org_oversight') return true;
  const trimmed = typeof sessionName === 'string' ? sessionName.trim() : '';
  return Boolean(trimmed && server?.hasDirectShare && server.sessionRoles?.[trimmed]);
}

export interface GlobalTaskAppliedFilter {
  mutedServerIds: string[];
  mutedProjectKeys: string[];
}

export interface GlobalTaskBrainTextEvent {
  serverId: string;
  serverName: string;
  sessionName: string;
  projectName?: string;
  eventId: string;
  text: string;
  ts: number;
}

export interface GlobalTaskBrainStateEvent {
  serverId: string;
  sessionName: string;
  state: string;
  ts: number;
}

export interface GlobalTaskNotificationEvent {
  eventId: string;
  /** Original unhashed ask.question eventId (distinct from delivery dedup `eventId`). */
  questionEventId?: string;
  /** Bounded SHA-256 prefix hash (`qevt_<32hex>`) when the original ask.question eventId exceeds inline bounds. */
  questionEventIdHash?: string;
  title: string;
  body: string;
  notificationType?: PushNotificationType;
  serverId?: string;
  session?: string;
  toolUseId?: string;
  taskId?: string;
  eventType?: string;
  ts: number;
}

export interface GlobalTaskSnapshotResponse {
  tasks: GlobalTaskSummaryRow[];
  brains: GlobalTaskBrainSummary[];
  servers: GlobalTaskServerSummary[];
  stats?: GlobalTaskCompletionStats;
  filterConfirmed?: boolean;
  appliedFilter?: GlobalTaskAppliedFilter;
  ts: number;
}

export interface GlobalTaskFleetSnapshotPair {
  taskId: string;
  brain: string;
  projectName: string;
  title: string;
  status: string;
  flags: string[];
  round: number;
  checklist: GlobalTaskChecklistProgress;
  checklistItems?: GlobalTaskChecklistItem[];
  reworkCount?: number;
  auditHistory?: GlobalTaskAuditHistoryEntry[];
  executorLabel?: string;
  auditorLabel?: string;
  executorModel?: string;
  auditorModel?: string;
  auditor?: string;
  liveSummary?: string;
  lastAudit?: GlobalTaskAuditSummary;
  scheduling?: GlobalTaskSchedulingSummary;
  startedAt?: number;
  endedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface GlobalTaskFleetSnapshotFrame {
  type: typeof GLOBAL_TASK_FLEET_SNAPSHOT_MSG;
  pairs: GlobalTaskFleetSnapshotPair[];
}

export type GlobalTaskClientFrame =
  | { type: typeof GLOBAL_TASK_MODE_MSG.SET_FILTER; mutedServerIds: string[]; mutedProjectKeys?: string[] }
  | { type: typeof GLOBAL_TASK_MODE_MSG.REFRESH }
  | {
      type: typeof GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE;
      docId: string;
      editorGeneration?: number;
      editorSessionKey?: string;
      editorSessionToken?: string;
      engine?: string;
      mode?: 'view' | 'edit';
    }
  | {
      type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_ACK;
      docId: string;
      opId: string;
      editorGeneration: number;
      applied: boolean;
      reason?: string;
    }
  | { type: typeof GLOBAL_TASK_MODE_MSG.DOC_UNSUBSCRIBE; docId: string; releaseSession?: true; editorSessionToken?: string; collaboraSaving?: true }
  | { type: typeof GLOBAL_TASK_MODE_MSG.PING };

export interface CloudDocLiveOpEvent {
  docId: string;
  opId: string;
  editorGeneration: number;
  editorSessionKey: string;
  editorRoomId?: string;
  sheetName: string;
  cellRef: string;
  value: string | number;
  ts: number;
}

export interface CloudDocUpdatedEvent {
  docId: string;
  docVersion: number;
  saveSeq: number;
  contentSha256: string;
  originEditorSessionKey?: string;
  ts: number;
}

export type CloudDocAccessChangedReason = 'share_revoked' | 'role_downgraded';

export interface CloudDocAccessChangedEvent {
  docId: string;
  allowed: boolean;
  role?: 'viewer' | 'editor';
  reason: CloudDocAccessChangedReason;
}

export interface ServerDocUpdatedEvent {
  serverId: string;
  path: string;
  originEditorSessionKey?: string;
  contentSha256?: string;
  ts: number;
}

export interface GlobalTaskAskAnswerResolvedFrame {
  type: typeof ASK_ANSWER_RESOLVED_MSG;
  serverId: string;
  sessionName: string;
  toolUseId?: string;
  eventId?: string;
  questionEventIdHash?: string;
  answer?: string;
  disposition: AskQuestionResolvedDisposition;
  resolvedAt: number;
}

export type GlobalTaskServerFrame =
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.SNAPSHOT } & GlobalTaskSnapshotResponse)
  | { type: typeof GLOBAL_TASK_MODE_MSG.UPSERT; task: GlobalTaskSummaryRow }
  | { type: typeof GLOBAL_TASK_MODE_MSG.BRAIN_TEXT; event: GlobalTaskBrainTextEvent }
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.BRAIN_STATE } & GlobalTaskBrainStateEvent)
  | { type: typeof GLOBAL_TASK_MODE_MSG.NOTIFICATION; event: GlobalTaskNotificationEvent }
  | { type: typeof GLOBAL_TASK_MODE_MSG.SERVER_STATE; serverId: string; online: boolean }
  | GlobalTaskAskAnswerResolvedFrame
  | { type: typeof GLOBAL_TASK_MODE_MSG.DOC_SUBSCRIBE_ACK; docId: string; docVersion: number; saveSeq: number; editorRoomId?: string }
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_UPDATED } & CloudDocUpdatedEvent)
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_LIVE_OP } & CloudDocLiveOpEvent)
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.CLOUD_DOC_ACCESS_CHANGED } & CloudDocAccessChangedEvent)
  | ({ type: typeof GLOBAL_TASK_MODE_MSG.SERVER_DOC_UPDATED } & ServerDocUpdatedEvent)
  | { type: typeof GLOBAL_TASK_MODE_MSG.DOC_RESYNC; ts: number }
  | { type: typeof GLOBAL_TASK_MODE_MSG.DOC_WS_OPEN; serverId: string; path: string; ts: number }
  | QuickDataUpdatedMessage
  | RecentTopicsUpdatedWsMessage
  | { type: typeof GLOBAL_TASK_MODE_MSG.PONG };

const TERMINAL_STATUSES = new Set(['done', 'cancelled']);
const ATTENTION_FLAGS = new Set(['blocked', 'needs_input', 'executor_silent', 'auditor_silent']);
const utf8Encoder = new TextEncoder();

export function isGlobalTaskTerminalStatus(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isNoAuditorSentinel(value: string | null | undefined): boolean {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === 'none' || trimmed === '__none__';
}

/**
 * Determine whether a server entry restricts visibility/actions to the sessions explicitly
 * present in the snapshot. Preserves full visibility for `org_oversight` with `scope === 'full'`
 * while remaining conservatively session-scoped for `sessions` or legacy servers omitting `scope`.
 */
export function isGlobalTaskServerSessionScoped(
  server: Pick<GlobalTaskServerSummary, 'scope' | 'accessScope'> | null | undefined,
): boolean {
  if (!server) return true;
  if (server.scope === 'sessions') return true;
  if (server.scope === 'full') return false;
  return server.accessScope === 'session_share' || server.accessScope === 'org_oversight';
}

/**
 * Returns true for active (non-terminal) tasks regardless of age, and for
 * terminal tasks updated within the global sync window (<= 2 days).
 */
export function isGlobalTaskWithinSyncWindow(
  task: { isTerminal?: boolean; status?: string; updatedAt?: number },
  now: number = Date.now(),
): boolean {
  const terminal = task.isTerminal === true
    || (typeof task.status === 'string' && isGlobalTaskTerminalStatus(task.status));
  if (!terminal) return true;
  const updatedAt = typeof task.updatedAt === 'number' && Number.isFinite(task.updatedAt) ? task.updatedAt : 0;
  return updatedAt >= now - GLOBAL_TASK_TERMINAL_WINDOW_MS;
}

export function emptyGlobalTaskCompletionStats(): GlobalTaskCompletionStats {
  return {
    h24: { completedCount: 0, avgDurationMs: null },
    h48: { completedCount: 0, avgDurationMs: null },
    w1: { completedCount: 0, avgDurationMs: null },
    m1: { completedCount: 0, avgDurationMs: null },
  };
}

export interface GlobalTaskStatsSample {
  status: string;
  startedAt?: number | null;
  endedAt?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
}

function validPositiveStatTs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Aggregate 24h / 48h / 1w / 1m completion counts and average durations
 * for finished (`status === 'done'`) tasks, using endedAt->updatedAt and
 * startedAt->createdAt fallbacks while ignoring cancelled and reversed rows.
 */
export function computeGlobalTaskCompletionStats(
  rows: readonly GlobalTaskStatsSample[],
  nowMs: number,
): GlobalTaskCompletionStats {
  if (!Number.isFinite(nowMs) || nowMs <= 0) {
    return emptyGlobalTaskCompletionStats();
  }
  const maxEndTs = nowMs + GLOBAL_TASK_STATS_FUTURE_SKEW_MS;
  const keys = ['h24', 'h48', 'w1', 'm1'] as const;
  const sums: Record<(typeof keys)[number], number> = { h24: 0, h48: 0, w1: 0, m1: 0 };
  const durCounts: Record<(typeof keys)[number], number> = { h24: 0, h48: 0, w1: 0, m1: 0 };
  const counts: Record<(typeof keys)[number], number> = { h24: 0, h48: 0, w1: 0, m1: 0 };

  for (const row of rows) {
    if (row.status !== 'done') continue;
    const endTs = validPositiveStatTs(row.endedAt) ?? validPositiveStatTs(row.updatedAt);
    if (endTs === null || endTs > maxEndTs || endTs < nowMs - GLOBAL_TASK_STATS_MAX_WINDOW_MS) continue;
    const startTs = validPositiveStatTs(row.startedAt) ?? validPositiveStatTs(row.createdAt);
    const duration = startTs !== null && endTs >= startTs ? endTs - startTs : null;

    for (const key of keys) {
      if (endTs >= nowMs - GLOBAL_TASK_STATS_WINDOW_MS[key]) {
        counts[key] += 1;
        if (duration !== null) {
          sums[key] += duration;
          durCounts[key] += 1;
        }
      }
    }
  }

  return {
    h24: {
      completedCount: counts.h24,
      avgDurationMs: durCounts.h24 > 0 ? Math.round(sums.h24 / durCounts.h24) : null,
    },
    h48: {
      completedCount: counts.h48,
      avgDurationMs: durCounts.h48 > 0 ? Math.round(sums.h48 / durCounts.h48) : null,
    },
    w1: {
      completedCount: counts.w1,
      avgDurationMs: durCounts.w1 > 0 ? Math.round(sums.w1 / durCounts.w1) : null,
    },
    m1: {
      completedCount: counts.m1,
      avgDurationMs: durCounts.m1 > 0 ? Math.round(sums.m1 / durCounts.m1) : null,
    },
  };
}

export function isGlobalTaskAttentionNeeded(status: string, flags: readonly string[]): boolean {
  if (status === 'awaiting_brain_decision') return true;
  for (const flag of flags) {
    if (ATTENTION_FLAGS.has(flag)) return true;
  }
  return false;
}

export function normalizeGlobalChecklist(
  checklist?: Partial<GlobalTaskChecklistProgress> | null,
): GlobalTaskChecklistProgress {
  const total = Math.max(0, Math.floor(Number(checklist?.total ?? 0) || 0));
  const implemented = Math.max(0, Math.floor(Number(checklist?.implemented ?? 0) || 0));
  const audited = Math.max(0, Math.floor(Number(checklist?.audited ?? 0) || 0));
  return { total, implemented, audited };
}

export function collapseAndTruncateGlobalText(
  text: string | null | undefined,
  maxChars: number,
): string {
  if (typeof text !== 'string') return '';
  const collapsed = text.replace(/\s+/gu, ' ').trim();
  if (!collapsed) return '';
  return truncateGlobalBrainText(collapsed, maxChars);
}

export function normalizeGlobalAuditHistory(
  raw: unknown,
  maxItems: number = GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
): GlobalTaskAuditHistoryEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const limit = Math.max(0, Math.floor(maxItems));
  const out: GlobalTaskAuditHistoryEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const verb = rec.verb === 'PASS' || rec.verb === 'REWORK' ? rec.verb : undefined;
    if (!verb) continue;
    const round = typeof rec.round === 'number' && Number.isFinite(rec.round) && rec.round >= 0
      ? Math.floor(rec.round)
      : 0;
    const p0 = typeof rec.p0 === 'number' && Number.isFinite(rec.p0) && rec.p0 >= 0
      ? Math.floor(rec.p0)
      : 0;
    const p1 = typeof rec.p1 === 'number' && Number.isFinite(rec.p1) && rec.p1 >= 0
      ? Math.floor(rec.p1)
      : 0;
    out.push({ round, verb, p0, p1 });
  }
  return limit > 0 && out.length > limit ? out.slice(-limit) : (limit === 0 ? [] : out);
}

/**
 * Normalize compact checklist items carried in fleet snapshots and summary rows.
 * Enforces hard count (<=20) and single-line text length (<=60) bounds to protect
 * WS frames and PG NOTIFY payload budgets.
 */
export function normalizeGlobalChecklistItems(
  raw: unknown,
  opts?: { maxItems?: number; maxTextChars?: number },
): GlobalTaskChecklistItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const maxItems = Math.max(0, Math.floor(opts?.maxItems ?? GLOBAL_TASK_CHECKLIST_MAX_ITEMS));
  const maxTextChars = Math.max(1, Math.floor(opts?.maxTextChars ?? GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS));
  const out: GlobalTaskChecklistItem[] = [];
  for (let i = 0; i < raw.length && out.length < maxItems; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const rawN = rec.n ?? rec.index;
    const n = typeof rawN === 'number' && Number.isFinite(rawN) && rawN >= 1
      ? Math.floor(rawN)
      : (out.length + 1);
    const text = collapseAndTruncateGlobalText(
      typeof rec.text === 'string' ? rec.text : '',
      maxTextChars,
    );
    const impl = Boolean(rec.impl ?? rec.implemented);
    const aud = Boolean(rec.aud ?? rec.audited);
    out.push({ n, text, impl, aud });
  }
  return out;
}

const VALID_AUDIT_BLOCKING = new Set(['P0', 'P1', 'P2', 'P3', 'P4']);

export function normalizeGlobalTaskAuditSummary(raw: unknown): GlobalTaskAuditSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const verb = rec.verb === 'PASS' || rec.verb === 'REWORK' ? rec.verb : undefined;
  if (!verb) return undefined;
  const countsObj = rec.counts && typeof rec.counts === 'object' ? (rec.counts as Record<string, unknown>) : {};
  const counts: GlobalTaskAuditCounts = {
    p0: Math.max(0, Math.floor(Number(countsObj.p0 ?? 0) || 0)),
    p1: Math.max(0, Math.floor(Number(countsObj.p1 ?? 0) || 0)),
    p2: Math.max(0, Math.floor(Number(countsObj.p2 ?? 0) || 0)),
    p3: Math.max(0, Math.floor(Number(countsObj.p3 ?? 0) || 0)),
    p4: Math.max(0, Math.floor(Number(countsObj.p4 ?? 0) || 0)),
  };
  const blockingRaw = Array.isArray(rec.blocking)
    ? rec.blocking
        .map((item) => (typeof item === 'string' ? item.trim().toUpperCase() : ''))
        .filter((item) => VALID_AUDIT_BLOCKING.has(item))
    : [];
  const blocking = blockingRaw.length > 0 ? [...new Set(blockingRaw)] : ['P0'];
  const computedBlockingCount = blocking.reduce((sum, lvl) => {
    const key = lvl.toLowerCase() as keyof GlobalTaskAuditCounts;
    return sum + (counts[key] ?? 0);
  }, 0);
  const countSum = counts.p0 + counts.p1 + counts.p2 + counts.p3 + counts.p4;
  const rawBlockingCount = typeof rec.blockingCount === 'number' && Number.isFinite(rec.blockingCount) && rec.blockingCount >= 0
    ? Math.floor(rec.blockingCount)
    : computedBlockingCount;
  const rawFindingsCount = typeof rec.findingsCount === 'number' && Number.isFinite(rec.findingsCount) && rec.findingsCount >= 0
    ? Math.floor(rec.findingsCount)
    : countSum;
  const summary = typeof rec.summary === 'string' && rec.summary.trim()
    ? truncateGlobalBrainText(rec.summary.replace(/\s+/gu, ' ').trim(), GLOBAL_TASK_AUDIT_SUMMARY_MAX_CHARS)
    : '';
  return {
    verb,
    round: Math.max(0, Math.floor(Number(rec.round ?? 0) || 0)),
    counts,
    blocking,
    blockingCount: rawBlockingCount,
    findingsCount: Math.max(rawFindingsCount, countSum > 0 && rawFindingsCount === 0 ? countSum : rawFindingsCount),
    ...(summary ? { summary } : {}),
  };
}

export function normalizeGlobalTaskSchedulingSummary(raw: unknown): GlobalTaskSchedulingSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const detailsObj = rec.details && typeof rec.details === 'object' ? (rec.details as Record<string, unknown>) : null;
  const briefObj = detailsObj?.brief && typeof detailsObj.brief === 'object' ? (detailsObj.brief as Record<string, unknown>) : null;
  const merged: Record<string, unknown> = briefObj ? { ...rec, ...briefObj } : rec;
  const manual = merged.manual === true;
  const dependsOn: string[] = [];
  const seenDeps = new Set<string>();
  if (Array.isArray(merged.dependsOn)) {
    for (const item of merged.dependsOn) {
      if (typeof item !== 'string') continue;
      const cleanId = item.trim();
      if (!cleanId || seenDeps.has(cleanId)) continue;
      seenDeps.add(cleanId);
      dependsOn.push(cleanId);
      if (dependsOn.length >= GLOBAL_TASK_SCHEDULING_MAX_DEPS) break;
    }
  }
  const dependencyTitles: Record<string, string> = {};
  const rawTitles = merged.dependencyTitles && typeof merged.dependencyTitles === 'object'
    ? (merged.dependencyTitles as Record<string, unknown>)
    : null;
  if (rawTitles && dependsOn.length > 0) {
    for (const id of dependsOn) {
      const candidate = rawTitles[id];
      if (!isUsableTaskPairTitle(candidate, id)) continue;
      const collapsed = candidate.replace(/\s+/gu, ' ').trim();
      const bounded = truncateGlobalBrainText(collapsed, GLOBAL_TASK_SCHEDULING_TITLE_MAX_CHARS);
      if (bounded) dependencyTitles[id] = bounded;
    }
  }
  const depSet = new Set(dependsOn);
  const completedDepIds: string[] = [];
  const seenCompleted = new Set<string>();
  if (Array.isArray(merged.completedDepIds) && depSet.size > 0) {
    for (const item of merged.completedDepIds) {
      if (typeof item !== 'string') continue;
      const cleanId = item.trim();
      if (!cleanId || !depSet.has(cleanId) || seenCompleted.has(cleanId)) continue;
      seenCompleted.add(cleanId);
      completedDepIds.push(cleanId);
    }
  }
  const note = typeof merged.note === 'string' && merged.note.trim()
    ? truncateGlobalBrainText(merged.note.replace(/\s+/gu, ' ').trim(), GLOBAL_TASK_SCHEDULING_NOTE_MAX_CHARS)
    : '';
  // An empty wait (`manual=false` and `dependsOn=[]`) must be cleared even if a stale note lingers.
  if (!manual && dependsOn.length === 0) return undefined;
  return {
    ...(manual ? { manual: true } : {}),
    ...(dependsOn.length > 0 ? { dependsOn } : {}),
    ...(Object.keys(dependencyTitles).length > 0 ? { dependencyTitles } : {}),
    ...(completedDepIds.length > 0 ? { completedDepIds } : {}),
    ...(note ? { note } : {}),
  };
}

/**
 * Truncate Brain assistant text by Unicode code points without splitting surrogate pairs.
 */
export function truncateGlobalBrainText(
  text: string,
  maxChars: number = GLOBAL_TASK_BRAIN_TEXT_MAX_CHARS,
): string {
  if (typeof text !== 'string') return '';
  if (!text.trim()) return '';
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) return '';
  const codePoints = Array.from(text);
  if (codePoints.length <= limit) return text;
  if (limit === 1) return '…';
  return `${codePoints.slice(0, limit - 1).join('')}…`;
}

/**
 * Serialize a PG NOTIFY payload while guaranteeing total UTF-8 byte length <= maxBytes.
 * Shrinks `payload[textField]` at code-point boundaries if multibyte characters exceed the budget.
 */
export function serializeBoundedPgNotifyPayload<T extends Record<string, unknown>>(
  payload: T,
  textField?: keyof T & string,
  maxBytes: number = GLOBAL_TASK_PG_NOTIFY_MAX_BYTES,
): string {
  const rawJson = JSON.stringify(payload);
  if (utf8Encoder.encode(rawJson).length <= maxBytes || !textField) {
    return rawJson;
  }

  const rawText = typeof payload[textField] === 'string' ? (payload[textField] as string) : '';
  if (!rawText) return rawJson;

  const codePoints = Array.from(rawText);
  let low = 0;
  let high = codePoints.length;
  let best = JSON.stringify({ ...payload, [textField]: '' });

  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidateText = mid === codePoints.length
      ? rawText
      : (mid <= 1 ? '' : `${codePoints.slice(0, mid - 1).join('')}…`);
    const candidateJson = JSON.stringify({ ...payload, [textField]: candidateText });
    if (utf8Encoder.encode(candidateJson).length <= maxBytes) {
      best = candidateJson;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

const CARD_SUMMARY_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Unwrap [RemoteDesktop: name | id=...] and [CloudDoc: name | id=...] citations to display name only.
  [/\[(?:RemoteDesktop|CloudDoc):\s*([^\]|]+?)\s*\|\s*id=[^\]]+\]/giu, '$1'],
  // Unwrap markdown links [label](https://...|file://...) -> label.
  [/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/giu, '$1'],
  // Strip explicit worktree=/head=/base= markers.
  [/(?:^|\s)(?:worktree|head|base)=\S+/giu, ' '],
  // Strip local/worktree/temp paths, UUIDs, and internal task/session IDs.
  [/(?:file:\/\/)?(?:\/Users|\/home|\/tmp|\/var\/root|\/private)\/[^\s,;，。)\]）"']+/giu, ' '],
  [/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4,}(?:-[0-9a-fA-F]{4,}){2,}\b/gu, ' '],
  [/\b(?:tsk|deck_sub|msg|call)_[A-Za-z0-9_-]+\b/gu, ' '],
  // Strip explicit round/audit/SHA clauses and standalone >=10-char mixed hex SHAs.
  [/(?:第\s*[0-9一二三四五六七八九十]+\s*轮\s*(?:审计|复审|审查|检查)?|Round\s*\d+(?:\s+(?:PASS|REWORK))?(?:\s+at\s+(?:exact\s+)?)?)\s*(?:固定\s*HEAD|exact\s+HEAD|fixed\s+HEAD|HEAD|base|commit)?\s*[:：]?\s*[0-9a-fA-F]{7,64}\b/giu, ' '],
  [/(?:核对\s*)?(?:固定\s*HEAD|exact\s+HEAD|fixed\s+HEAD|HEAD|base|commit|复审|审计)\s*[:：]?\s*[0-9a-fA-F]{7,64}\b/giu, ' '],
  [/\b(?=[0-9a-fA-F]*\d)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]{10,64}\b/gu, ' '],
  [/\b(?:vs\s+base|at\s+exact)\b/giu, ' '],
  // Strip markdown headings/formatting and audit boilerplate.
  [/(?:^|\s)#{1,6}\s+/gu, ' '],
  [/\*\*|__|`/gu, ''],
  [/(?:核对\s*)?(?:固定\s*HEAD|fixed\s+HEAD|exact-?HEAD(?:\s+validation)?|绑定\s*HEAD|Passes?\b(?=\s*[,，。:：]))[,，。:：;\s]*/giu, ' '],
  [/(?:^|[\s,，。.;；:：])(?:工作树干净|工作区干净|干净|Working tree(?:\s+is)?\s+clean|clean\s+worktree|clean\/diff\s*--check\s*正常|git\s+status\s+--short\s+empty)(?=$|[\s,，。.;；:：])/giu, ' '],
  [/(?:^\s*|[,，。.;；:：]\s*)clean(?=$|[,，。.;；:：])/giu, ' '],
];

/**
 * Deterministically strip git commit hashes, worktree paths, internal IDs,
 * and redundant audit boilerplate from Task Mode card summary text on all platforms.
 */
export function cleanGlobalTaskCardSummary(raw: string): string {
  if (typeof raw !== 'string') return '';
  const fallback = raw.replace(/\s+/gu, ' ').trim();
  if (!fallback) return '';
  let text = raw;
  for (const [pattern, replacement] of CARD_SUMMARY_RULES) {
    text = text.replace(pattern, replacement);
  }
  const cleaned = text
    .replace(/\s+/gu, ' ')
    .replace(/([,，。.;；])\s*(?:[,，。.;；]\s*)+/gu, '$1 ')
    .replace(/^[,，。.;；:：\-•\s]+/u, '')
    .replace(/[,，;；:：\-•\s]+$/u, '')
    .trim();
  return cleaned || fallback;
}
