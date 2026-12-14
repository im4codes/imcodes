import {
  collapseAndTruncateGlobalText,
  GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS,
  GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS,
  GLOBAL_TASK_CHECKLIST_MAX_ITEMS,
  GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
  GLOBAL_TASK_RECENT_FINISHED_LIMIT,
  GLOBAL_TASK_TERMINAL_WINDOW_MS,
  isGlobalTaskTerminalStatus,
  isNoAuditorSentinel,
  normalizeGlobalAuditHistory,
  normalizeGlobalTaskSchedulingSummary,
  type GlobalTaskAuditHistoryEntry,
  type GlobalTaskChecklistItem,
  type GlobalTaskFleetSnapshotFrame,
  type GlobalTaskFleetSnapshotPair,
} from '../../../shared/global-task-mode.js';
import { buildGlobalTaskAuditSummary } from '../../../shared/task-pair-brief.js';
import { buildDependencyCompletedIds, buildDependencyTitleRecord } from '../../../shared/task-pair-display.js';
import { isTaskPairSuspended, projectPairScheduling } from '../../../shared/task-pair-suspension.js';
import { isAppliedVerdict, stripTaskPairMarkersForDisplay, TASK_PAIR_NO_AUDITOR, type TaskPairState } from '../../../shared/task-pair.js';
import { isInternalSessionDisplayValue } from '../../../shared/session-display.js';
import { parseTaskPairChecklist } from '../../../shared/task-pair-checklist.js';
import { isIncognitoSessionName } from '../../../shared/session-incognito-context.js';
import { isIncognitoSession } from '../../../shared/session-incognito-types.js';
import { getSession } from '../../store/session-store.js';
import { timelineEmitter } from '../timeline-emitter.js';
import { timelineStore } from '../timeline-store.js';
import type { TimelineEvent } from '../timeline-event.js';
import { getTaskPairStore, type StoredTaskPair } from './store.js';

const LIVE_SUMMARY_MAX_CHARS = 240;
const TIMELINE_TAIL_LIMIT = 20;
const TOOL_TARGET_MAX_CHARS = 80;
const DEFAULT_FLEET_PAIR_CHANGE_DEBOUNCE_MS = 300;
const DEFAULT_FLEET_ACTIVITY_THROTTLE_MS = 3_000;

const EXPLICIT_FILE_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'open_file',
  'edit',
  'edit_file',
  'write',
  'write_file',
  'write_to_file',
  'create_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'apply_patch',
  'patch',
  'notebook_edit',
  'list_dir',
  'find_by_name',
]);
const FILE_TOOL_PATH_KEYS = ['file_path', 'filePath', 'target_file', 'TargetFile', 'Path', 'path', 'filename'] as const;

function cleanParticipantAssistantText(raw: string, maxChars?: number): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const stripped = stripTaskPairMarkersForDisplay(raw)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/```[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return undefined;
  return maxChars !== undefined ? stripped.slice(0, maxChars) : stripped;
}

function shortenPathForSummary(rawPath: string): string {
  const parts = rawPath.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return parts.join('/') || rawPath;
  return parts.slice(-2).join('/');
}

function isExplicitFileTool(tool: string, detail: unknown): boolean {
  const normalized = tool.toLowerCase();
  if (EXPLICIT_FILE_TOOL_NAMES.has(normalized)) return true;
  if (detail && typeof detail === 'object') {
    const kind = typeof (detail as Record<string, unknown>).kind === 'string'
      ? (detail as Record<string, unknown>).kind!.toString().toLowerCase()
      : '';
    if (kind === 'file' || kind === 'filechange') return true;
  }
  return false;
}

function sanitizeFilePathTarget(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\s\u0000-\u001f]|^[a-z][a-z0-9+.-]*:\/\/|[?=&#@]/i.test(trimmed)) return undefined;
  const shortened = shortenPathForSummary(trimmed);
  if (!shortened || shortened.length <= TOOL_TARGET_MAX_CHARS) return shortened;
  return `${shortened.slice(0, TOOL_TARGET_MAX_CHARS - 1).trimEnd()}…`;
}

function extractTypedFileTarget(container: unknown): string | undefined {
  if (!container || typeof container !== 'object') return undefined;
  const rec = container as Record<string, unknown>;
  for (const key of FILE_TOOL_PATH_KEYS) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return sanitizeFilePathTarget(val);
    }
  }
  return undefined;
}

function formatParticipantToolCall(payload: Record<string, unknown>, maxChars?: number): string | undefined {
  const rawTool = typeof payload.tool === 'string' ? payload.tool.trim().replace(/\s+/g, ' ') : '';
  if (!rawTool) return undefined;
  const detailObj = payload.detail && typeof payload.detail === 'object'
    ? (payload.detail as Record<string, unknown>)
    : undefined;
  let safeTarget: string | undefined;
  if (isExplicitFileTool(rawTool, detailObj)) {
    safeTarget = extractTypedFileTarget(payload.input)
      ?? extractTypedFileTarget(detailObj?.input)
      ?? extractTypedFileTarget(detailObj?.meta);
  }
  const text = safeTarget ? `${rawTool}: ${safeTarget}` : rawTool;
  return maxChars !== undefined ? text.slice(0, maxChars) : text;
}

function readRecentParticipantEvents(sessionName: string, minTs: number): TimelineEvent[] {
  if (isIncognitoSessionName(sessionName) || isIncognitoSession(getSession(sessionName))) {
    return [];
  }
  const buffered = timelineEmitter.getBufferedEvents(sessionName).slice(-TIMELINE_TAIL_LIMIT);
  let disk: TimelineEvent[] = [];
  if (buffered.length < TIMELINE_TAIL_LIMIT) {
    try {
      disk = timelineStore.read(sessionName, {
        afterTs: minTs > 0 ? minTs - 1 : undefined,
        limit: TIMELINE_TAIL_LIMIT,
        maxRawLines: TIMELINE_TAIL_LIMIT,
      });
    } catch {
      disk = [];
    }
  }
  const byKey = new Map<string, TimelineEvent>();
  for (const event of [...disk, ...buffered]) {
    if (!event || event.hidden === true || isIncognitoSession(event.payload)) continue;
    if (typeof event.ts !== 'number' || !Number.isFinite(event.ts) || event.ts < minTs) continue;
    const key = event.eventId || `${event.epoch}:${event.seq}:${event.ts}`;
    byKey.set(key, event);
  }
  const merged = Array.from(byKey.values());
  merged.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
  return merged.slice(-TIMELINE_TAIL_LIMIT);
}

function validPositiveTs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function safeLegacyAssignedAt(
  project: string,
  state: TaskPairState,
): { executorAssignedAt?: number; auditorAssignedAt?: number } {
  try {
    return getTaskPairStore().getLegacyRoleAssignedAt(project, state);
  } catch {
    return {};
  }
}

function resolveParticipantProgressMinTs(
  state: TaskPairState,
  liveness: StoredTaskPair['liveness'] | undefined,
  startedAt: number | undefined,
  project?: string,
  allowStoreLookup = false,
): number {
  const pairFloorTs = Math.max(startedAt ?? 0, validPositiveTs(state.createdAt));
  if (state.status === 'in_audit') {
    const explicitAudAt = validPositiveTs(state.auditorAssignedAt);
    if (explicitAudAt > 0) {
      return Math.max(pairFloorTs, validPositiveTs(state.material?.at), explicitAudAt);
    }
    // Legacy active row persisted without auditorAssignedAt: recover from durable REASSIGN/DISPATCH events
    // first, or fall back conservatively to liveness instruction delivery / replacement updatedAt when no event exists.
    const eventAudAt = allowStoreLookup && project
      ? validPositiveTs(safeLegacyAssignedAt(project, state).auditorAssignedAt)
      : 0;
    const instructionAudAt = validPositiveTs(liveness?.lastInstructionAuditorAt);
    const replacedAudFallback = eventAudAt === 0 && state.previousAuditors.length > 0
      ? validPositiveTs(state.updatedAt)
      : 0;
    return Math.max(
      pairFloorTs,
      validPositiveTs(state.material?.at),
      eventAudAt,
      instructionAudAt,
      replacedAudFallback,
    );
  }
  const explicitExecAt = validPositiveTs(state.executorAssignedAt);
  if (explicitExecAt > 0) {
    return Math.max(pairFloorTs, explicitExecAt);
  }
  // Legacy active row persisted without executorAssignedAt: recover from durable REASSIGN/DISPATCH events
  // first, or fall back conservatively to instruction delivery / replacement updatedAt when no event exists.
  const eventExecAt = allowStoreLookup && project
    ? validPositiveTs(safeLegacyAssignedAt(project, state).executorAssignedAt)
    : 0;
  const instructionExecAt = validPositiveTs(liveness?.lastInstructionExecutorAt);
  const replacedExecFallback = eventExecAt === 0 && (state.previousExecutors?.length ?? 0) > 0
    ? validPositiveTs(state.updatedAt)
    : 0;
  return Math.max(
    pairFloorTs,
    eventExecAt,
    instructionExecAt,
    replacedExecFallback,
  );
}

/**
 * Extract the latest non-marker progress text or safe tool summary from the active participant
 * strictly after the current participant/round lower-bound timestamp, isolating reused sub-sessions.
 */
function extractActiveParticipantProgress(
  state: TaskPairState,
  liveness: StoredTaskPair['liveness'] | undefined,
  startedAt: number | undefined,
  project?: string,
  maxChars?: number,
): string | undefined {
  if (state.status !== 'working' && state.status !== 'rework' && state.status !== 'in_audit') {
    return undefined;
  }
  if (isTaskPairSuspended({ status: state.status, scheduling: state.scheduling })) {
    return undefined;
  }
  const participant = state.status === 'in_audit' ? state.auditor : state.executor;
  if (!participant || isNoAuditorSentinel(participant)) return undefined;
  const minTs = resolveParticipantProgressMinTs(state, liveness, startedAt, project, true);
  const events = readRecentParticipantEvents(participant, minTs);
  if (events.length === 0) return undefined;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== 'assistant.text') continue;
    if (event.payload?.streaming === true) continue;
    const raw = typeof event.payload?.text === 'string' ? event.payload.text : '';
    const cleaned = cleanParticipantAssistantText(raw, maxChars);
    if (cleaned) return cleaned;
  }

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.type !== 'tool.call') continue;
    const summary = formatParticipantToolCall(event.payload ?? {}, maxChars);
    if (summary) return summary;
  }

  return undefined;
}

function sessionLabel(sessionName: string | undefined): string | undefined {
  if (!sessionName || sessionName === TASK_PAIR_NO_AUDITOR) return undefined;
  const sess = getSession(sessionName);
  const label = sess?.label?.trim();
  if (label && !isInternalSessionDisplayValue(label, sessionName)) return label;
  const roleMatch = /^w(\d+)$/i.exec(sess?.role?.trim() ?? '') ?? /_w(\d+)$/i.exec(sessionName);
  if (roleMatch) return `W${roleMatch[1]}`;
  return undefined;
}

function sessionModel(sessionName: string | undefined, fallback?: string): string | undefined {
  if (!sessionName || isNoAuditorSentinel(sessionName)) return undefined;
  const sess = getSession(sessionName);
  const raw = sess?.modelDisplay?.trim()
    || sess?.activeModel?.trim()
    || sess?.requestedModel?.trim()
    || sess?.qwenModel?.trim()
    || fallback?.trim();
  if (!raw || isNoAuditorSentinel(raw)) return undefined;
  return raw;
}

function parseNonNegIntAttr(raw: string | undefined, fallback = 0): number {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function extractAuditProgressFromStore(
  project: string,
  state: TaskPairState,
): { reworkCount: number; auditHistory: GlobalTaskAuditHistoryEntry[] } {
  let storeHistory: GlobalTaskAuditHistoryEntry[] = [];
  let storeReworkCount = 0;
  try {
    const store = getTaskPairStore() as {
      getAuditProgress?: (p: string, id: string, limit?: number) => { reworkCount: number; auditHistory: GlobalTaskAuditHistoryEntry[] };
      listEvents?: (p: string, id: string, limit?: number) => Array<{ verb: string; effect: string; attrs?: Record<string, string> }>;
    };
    if (typeof store.getAuditProgress === 'function') {
      const progress = store.getAuditProgress(project, state.taskId, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS);
      storeReworkCount = Math.max(0, Math.floor(Number(progress.reworkCount) || 0));
      storeHistory = normalizeGlobalAuditHistory(progress.auditHistory, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
    } else if (typeof store.listEvents === 'function') {
      const events = store.listEvents(project, state.taskId, 10_000);
      const rawHistory: GlobalTaskAuditHistoryEntry[] = [];
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]!;
        if (ev.verb === 'REWORK' && (ev.effect === 'verdict' || ev.effect === 'reopened')) {
          storeReworkCount += 1;
        }
        if ((ev.verb === 'PASS' || ev.verb === 'REWORK') && ev.effect === 'verdict') {
          rawHistory.push({
            round: parseNonNegIntAttr(ev.attrs?.__round, 0),
            verb: ev.verb,
            p0: parseNonNegIntAttr(ev.attrs?.p0, 0),
            p1: parseNonNegIntAttr(ev.attrs?.p1, 0),
          });
        }
      }
      storeHistory = normalizeGlobalAuditHistory(rawHistory, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
    }
  } catch {
    // Graceful fallback when store is mocked/unavailable.
  }

  const stateReworkCount = typeof state.reworkCount === 'number' && Number.isFinite(state.reworkCount) && state.reworkCount >= 0
    ? Math.floor(state.reworkCount)
    : 0;
  let reworkCount = Math.max(storeReworkCount, stateReworkCount);

  const stateHistory = normalizeGlobalAuditHistory(state.auditHistory, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
  const history: GlobalTaskAuditHistoryEntry[] = storeHistory.length >= stateHistory.length
    ? [...storeHistory]
    : [...stateHistory];

  if (state.lastVerdict && isAppliedVerdict(state.lastVerdict.judgement)) {
    const last = history[history.length - 1];
    if (!last || last.round < state.lastVerdict.round || (last.round === state.lastVerdict.round && last.verb !== state.lastVerdict.verb)) {
      history.push({
        round: Math.max(0, Math.floor(Number(state.lastVerdict.round) || 0)),
        verb: state.lastVerdict.verb,
        p0: Math.max(0, Math.floor(Number(state.lastVerdict.counts.P0) || 0)),
        p1: Math.max(0, Math.floor(Number(state.lastVerdict.counts.P1) || 0)),
      });
      if (state.lastVerdict.verb === 'REWORK' && reworkCount === 0) {
        reworkCount = 1;
      }
    }
  }
  if (state.status === 'rework' && reworkCount === 0) {
    reworkCount = 1;
  }
  const boundedHistory = normalizeGlobalAuditHistory(history, GLOBAL_TASK_AUDIT_HISTORY_MAX_ITEMS) ?? [];
  return { reworkCount, auditHistory: boundedHistory };
}

function resolveTaskPairLiveSummary(
  stored: StoredTaskPair,
  options: { maxChars?: number; preferCompactAuditSummary: boolean },
): string | undefined {
  const { state, project } = stored;
  const startedAt = validPositiveTs(state.startedAt) || undefined;
  const verdictAppliesToLiveSummary = Boolean(
    state.lastVerdict
    && isAppliedVerdict(state.lastVerdict.judgement)
    && (
      state.status === 'passed'
      || state.status === 'done'
      || state.status === 'awaiting_audit'
      || (state.status === 'rework' && state.lastVerdict.round === state.round)
    ),
  );
  const blockedNote = state.blockedNote?.trim() || undefined;
  let resolved: string | undefined = blockedNote;

  if (!resolved && verdictAppliesToLiveSummary && state.lastVerdict) {
    if (options.preferCompactAuditSummary) {
      const compactAudit = buildGlobalTaskAuditSummary(state.lastVerdict, state.blocking);
      const noticeText = state.lastVerdict.noticeText?.trim() || undefined;
      resolved = compactAudit?.summary || noticeText;
    } else {
      const fullNotice = state.lastVerdict.fullNoticeText?.trim()
        || state.lastVerdict.noticeText?.trim()
        || undefined;
      const compactAudit = buildGlobalTaskAuditSummary(state.lastVerdict, state.blocking);
      resolved = fullNotice || compactAudit?.summary;
    }
  }

  if (!resolved) {
    resolved = extractActiveParticipantProgress(
      state,
      stored.liveness,
      startedAt,
      project,
      options.maxChars,
    );
  }

  if (!resolved) return undefined;
  return options.maxChars !== undefined ? resolved.slice(0, options.maxChars) : resolved;
}

/**
 * Extract the untruncated liveSummary for on-demand detail RPC (`collab_get_task` / `task_pair.brief_request`),
 * sharing participant/window/status/priority selection with the compact fleet snapshot.
 */
export function extractFullTaskPairLiveSummary(stored: StoredTaskPair): string | undefined {
  return resolveTaskPairLiveSummary(stored, { preferCompactAuditSummary: false });
}

export function toGlobalTaskFleetSnapshotPair(stored: StoredTaskPair): GlobalTaskFleetSnapshotPair {
  const { state, project } = stored;
  const parsedChecklist = state.brief ? parseTaskPairChecklist(state.brief) : [];
  const checklist = {
    total: parsedChecklist.length,
    implemented: parsedChecklist.filter((item) => item.implemented).length,
    audited: parsedChecklist.filter((item) => item.audited).length,
  };
  const checklistItems: GlobalTaskChecklistItem[] | undefined = state.brief !== undefined
    ? parsedChecklist.slice(0, GLOBAL_TASK_CHECKLIST_MAX_ITEMS).map((item) => ({
        n: item.index,
        text: collapseAndTruncateGlobalText(item.text, GLOBAL_TASK_CHECKLIST_ITEM_TEXT_MAX_CHARS),
        impl: item.implemented,
        aud: item.audited,
      }))
    : undefined;
  const executorLabel = sessionLabel(state.executor);
  const auditorLabel = sessionLabel(state.auditor);
  const executorModel = sessionModel(state.executor, state.executorModel);
  const auditorModel = sessionModel(state.auditor, state.auditorModel);
  const lastAudit = buildGlobalTaskAuditSummary(state.lastVerdict, state.blocking);
  const { reworkCount, auditHistory } = extractAuditProgressFromStore(project, state);
  const startedAt = validPositiveTs(state.startedAt) || undefined;
  const liveSummary = resolveTaskPairLiveSummary(stored, {
    maxChars: LIVE_SUMMARY_MAX_CHARS,
    preferCompactAuditSummary: true,
  });
  const rawEndedAt = state.workspace?.endedAt;
  const endedAt = typeof rawEndedAt === 'number' && Number.isFinite(rawEndedAt) && rawEndedAt > 0
    ? rawEndedAt
    : (isGlobalTaskTerminalStatus(state.status) ? (state.updatedAt || state.createdAt || undefined) : undefined);
  const scheduling = !isGlobalTaskTerminalStatus(state.status) && state.scheduling
    ? (() => {
        const store = getTaskPairStore();
        const lookup = (id: string) => store.getPair(project, id)?.state;
        const liveTitles = state.scheduling.dependsOn.length > 0
          ? buildDependencyTitleRecord(state.scheduling.dependsOn, lookup)
          : undefined;
        const completedDepIds = state.scheduling.dependsOn.length > 0
          ? buildDependencyCompletedIds(state.scheduling.dependsOn, lookup)
          : undefined;
        const mergedTitles = state.scheduling.dependencyTitles || liveTitles
          ? { ...state.scheduling.dependencyTitles, ...liveTitles }
          : undefined;
        return normalizeGlobalTaskSchedulingSummary(projectPairScheduling(state.scheduling, mergedTitles, completedDepIds));
      })()
    : undefined;
  return {
    taskId: state.taskId,
    brain: state.brain,
    projectName: project,
    title: state.title?.trim() ?? '',
    status: state.status,
    flags: [...state.flags],
    round: state.round,
    checklist,
    ...(checklistItems !== undefined ? { checklistItems } : {}),
    reworkCount,
    ...(auditHistory.length > 0 ? { auditHistory } : {}),
    ...(executorLabel ? { executorLabel } : {}),
    ...(auditorLabel ? { auditorLabel } : {}),
    ...(executorModel ? { executorModel } : {}),
    ...(auditorModel ? { auditorModel } : {}),
    ...(state.auditor ? { auditor: state.auditor } : {}),
    ...(liveSummary ? { liveSummary } : {}),
    ...(lastAudit ? { lastAudit } : {}),
    ...(scheduling ? { scheduling } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    createdAt: state.createdAt,
    updatedAt: state.updatedAt || state.createdAt || 0,
  };
}

export function buildGlobalTaskFleetSnapshotPayload(now: number = Date.now()): GlobalTaskFleetSnapshotFrame {
  const store = getTaskPairStore();
  const active = store.listActivePairs();
  const recentTerminal = store.listRecentTerminalPairs(
    now - GLOBAL_TASK_TERMINAL_WINDOW_MS,
    GLOBAL_TASK_RECENT_FINISHED_LIMIT,
  );
  const seen = new Set<string>();
  const pairs: GlobalTaskFleetSnapshotPair[] = [];
  for (const stored of [...active, ...recentTerminal]) {
    const key = `${stored.project}\u0000${stored.state.taskId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pairs.push(toGlobalTaskFleetSnapshotPair(stored));
  }
  return {
    type: GLOBAL_TASK_FLEET_SNAPSHOT_MSG,
    pairs,
  };
}

export type GlobalTaskFleetRefreshReason = 'task_pair_changed' | 'session_activity_changed';

export interface GlobalTaskFleetSnapshotScheduler {
  schedule(reason: GlobalTaskFleetRefreshReason): void;
  dispose(): void;
}

/**
 * Check whether an incoming timeline event comes from the currently active non-suspended
 * participant (`executor` during working/rework, `auditor` during in_audit) of `stored`.
 */
export function isActiveTaskPairProgressEvent(
  stored: StoredTaskPair,
  event: Pick<TimelineEvent, 'sessionId' | 'type' | 'payload' | 'hidden'> & { ts?: number },
): boolean {
  if (event.hidden === true) return false;
  if (event.type === 'assistant.text') {
    if (event.payload?.streaming === true) return false;
  } else if (event.type !== 'tool.call') {
    return false;
  }
  const { state } = stored;
  if (state.status !== 'working' && state.status !== 'rework' && state.status !== 'in_audit') return false;
  if (isTaskPairSuspended({ status: state.status, scheduling: state.scheduling })) return false;
  const activeParticipant = state.status === 'in_audit' ? state.auditor : state.executor;
  if (!activeParticipant || isNoAuditorSentinel(activeParticipant) || activeParticipant !== event.sessionId) {
    return false;
  }
  if (typeof event.ts === 'number' && Number.isFinite(event.ts)) {
    const startedAt = validPositiveTs(state.startedAt) || undefined;
    if (event.ts < resolveParticipantProgressMinTs(state, stored.liveness, startedAt, stored.project, false)) return false;
  }
  return true;
}

/**
 * Coalesced and throttled emitter for `task_pair.fleet_snapshot` so active task progress
 * reaches Global Task Mode promptly without flooding WS on rapid tool/text bursts.
 */
export function createGlobalTaskFleetSnapshotScheduler(deps: {
  send: (frame: GlobalTaskFleetSnapshotFrame) => void;
  build?: () => GlobalTaskFleetSnapshotFrame;
  pairChangedDelayMs?: number;
  activityMinIntervalMs?: number;
  now?: () => number;
}): GlobalTaskFleetSnapshotScheduler {
  const pairDelay = deps.pairChangedDelayMs ?? DEFAULT_FLEET_PAIR_CHANGE_DEBOUNCE_MS;
  const activityInterval = deps.activityMinIntervalMs ?? DEFAULT_FLEET_ACTIVITY_THROTTLE_MS;
  const nowFn = deps.now ?? (() => Date.now());
  const buildFn = deps.build ?? (() => buildGlobalTaskFleetSnapshotPayload(nowFn()));

  let timer: NodeJS.Timeout | undefined;
  let scheduledAt = Infinity;
  let lastSentAt = 0;
  let lastSerialized = '';
  let disposed = false;

  const flush = () => {
    timer = undefined;
    scheduledAt = Infinity;
    if (disposed) return;
    let frame: GlobalTaskFleetSnapshotFrame;
    try {
      frame = buildFn();
    } catch {
      return;
    }
    const serialized = JSON.stringify(frame);
    if (serialized === lastSerialized) return;
    try {
      deps.send(frame);
      lastSerialized = serialized;
      lastSentAt = nowFn();
    } catch {
      // Transport disconnected or temporarily unavailable; allow future retry.
    }
  };

  return {
    schedule(reason) {
      if (disposed) return;
      const now = nowFn();
      const targetAt = reason === 'task_pair_changed'
        ? now + pairDelay
        : Math.max(now + pairDelay, lastSentAt > 0 ? lastSentAt + activityInterval : now + pairDelay);
      if (timer && targetAt >= scheduledAt) return;
      if (timer) clearTimeout(timer);
      scheduledAt = targetAt;
      timer = setTimeout(flush, Math.max(0, targetAt - now));
      timer.unref?.();
    },
    dispose() {
      disposed = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      scheduledAt = Infinity;
    },
  };
}
