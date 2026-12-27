import {
  MSG_COMMAND_ACK,
  MSG_COMMAND_FAILED,
} from '@shared/ack-protocol.js';
import {
  classifyPcAppTaskBucket,
  extractCleanMessagePreviewText,
  GLOBAL_VOICE_RECENT_MESSAGES_MAX,
  GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS,
  GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
  PC_APP_STATUS_LABEL_MAX_CHARS,
  PC_APP_STATUS_SERVER_NAME_MAX_CHARS,
  PC_APP_STATUS_TITLE_MAX_CHARS,
  truncateUnicodeSafe,
  type GlobalVoiceActiveSessionState,
  type GlobalVoiceActiveTarget,
  type GlobalVoiceRecentMessage,
  type GlobalVoiceSendResult,
  type PcAppActiveTaskStage,
  type PcAppActiveTaskSummary,
  type PcAppActiveTargetIpcPayload,
  type PcAppTaskCounts,
} from '@shared/pc-voice-global.js';
import {
  isGlobalTaskAttentionNeeded,
  isGlobalTaskTerminalStatus,
  isNoAuditorSentinel,
  type GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import { normalizeLiveActivityTaskState } from '@shared/live-activity.js';
import { pickReadableSessionDisplay } from '@shared/session-display.js';
import { isSubSessionName } from '@shared/session-scope.js';
import { TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION, TASK_PAIR_TERMINAL_STATUSES, type TaskPairStatus } from '@shared/task-pair.js';
import { taskPairDisplayTitle } from '@shared/task-pair-display.js';
import { isUserDeletedTimelineEvent } from '../../src/shared/timeline/merge.js';
import { projectAssistantTextForDisplay, type TimelineEvent } from '../../src/shared/timeline/types.js';
import { getPendingQuestionClosureDisposition, type AskQuestionDisposition } from './ask-question-dismiss.js';
import { findPendingAsyncQuestions, findTrailingAskQuestion } from './find-pending-question.js';
import { sendSessionViaHttpOptionalScope, type SessionSendClient } from './session-send-transport.js';
import { getApiBaseUrl, getExpectedUserId } from './api.js';
import { isExternalRelayUrl, normalizeRelayOrigin } from './multi-relay.js';
import { doesWsMatchTarget } from './ws-target-guard.js';
import type { WsClient } from './ws-client.js';
import { requestActiveTimelineRefreshAfterUserAction } from './hooks/useTimeline.js';
import type { SubSession } from './hooks/useSubSessions.js';
import { brainKey } from './global-task-mode-store.js';
import type { TaskPairConsoleSnapshotDetail } from './task-pair-panel-order.js';
import type { SessionInfo } from './types.js';

export function mapSessionStateToGlobalVoiceState(
  rawState: string | null | undefined,
  hasPendingQuestion: boolean,
): GlobalVoiceActiveSessionState {
  if (hasPendingQuestion && rawState !== 'stopped' && rawState !== 'error') return 'waiting';
  switch (rawState) {
    case 'error':
      return 'error';
    case 'stopped':
      return 'stopped';
    case 'running':
    case 'queued':
    case 'starting':
    case 'stopping':
      return 'running';
    default:
      return 'idle';
  }
}

function compactPreviewMessageText(rawText: string): string {
  return extractCleanMessagePreviewText(rawText, GLOBAL_VOICE_RECENT_MESSAGE_MAX_CHARS);
}

function isInlineQuestionClosed(
  closedQuestions: ReadonlyMap<string, AskQuestionDisposition> | undefined,
  sessionName: string,
  toolUseId: string,
  eventId?: string,
): boolean {
  const disp = getPendingQuestionClosureDisposition(closedQuestions, sessionName, toolUseId, eventId);
  return disp === 'answered' || disp === 'inline_dismissed';
}

export function hasOpenInlineAskQuestion(params: {
  sessionName: string;
  events: readonly TimelineEvent[];
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
}): boolean {
  const { sessionName, events, closedQuestions } = params;
  if (!sessionName || !Array.isArray(events) || events.length === 0) return false;

  const trailing = findTrailingAskQuestion(events);
  if (trailing && !isInlineQuestionClosed(closedQuestions, sessionName, trailing.toolUseId, trailing.eventId)) {
    return true;
  }

  const asyncQuestions = findPendingAsyncQuestions(events);
  for (const aq of asyncQuestions) {
    if (!isInlineQuestionClosed(closedQuestions, sessionName, aq.toolUseId, aq.eventId)) {
      return true;
    }
  }
  return false;
}

export function extractGlobalVoiceRecentMessages(
  events: readonly TimelineEvent[],
  maxCount = GLOBAL_VOICE_RECENT_MESSAGES_MAX,
): GlobalVoiceRecentMessage[] {
  if (!Array.isArray(events) || events.length === 0 || maxCount <= 0) return [];
  const collected: GlobalVoiceRecentMessage[] = [];
  for (let i = events.length - 1; i >= 0 && collected.length < maxCount; i -= 1) {
    const event = events[i];
    if (!event || event.hidden || isUserDeletedTimelineEvent(event)) continue;
    if (event.type === 'assistant.text') {
      const projected = projectAssistantTextForDisplay(event.payload?.text).text;
      const text = compactPreviewMessageText(projected);
      if (!text) continue;
      collected.push({
        role: 'assistant',
        text,
        ...(typeof event.ts === 'number' && Number.isFinite(event.ts) ? { ts: event.ts } : {}),
      });
      continue;
    }
    if (event.type === 'user.message') {
      if (event.payload?.automation === true) continue;
      const raw = typeof event.payload?.text === 'string' ? event.payload.text : '';
      const text = compactPreviewMessageText(raw);
      if (!text) continue;
      collected.push({
        role: 'user',
        text,
        ...(typeof event.ts === 'number' && Number.isFinite(event.ts) ? { ts: event.ts } : {}),
      });
    }
  }
  collected.reverse();
  return collected;
}

export interface ResolveGlobalVoiceActiveTargetParams {
  authenticated: boolean;
  relayOrigin?: string | null;
  accountUserId?: string | null;
  selectedServerId: string | null;
  serverName: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly SessionInfo[];
  subSessions: readonly SubSession[];
  pendingQuestions: ReadonlyArray<{ sessionName: string }>;
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
  getTimelineEvents: (serverId: string, sessionName: string) => readonly TimelineEvent[];
}

function buildSessionTarget(params: {
  relayOrigin?: string | null;
  accountUserId?: string | null;
  selectedServerId: string;
  serverName: string | null;
  sessionName: string;
  label: string;
  isSub: boolean;
  sessionState: string | null | undefined;
  pendingQuestions: ReadonlyArray<{ sessionName: string }>;
  closedQuestions?: ReadonlyMap<string, AskQuestionDisposition>;
  getTimelineEvents: (serverId: string, sessionName: string) => readonly TimelineEvent[];
}): GlobalVoiceActiveTarget {
  const {
    relayOrigin,
    accountUserId,
    selectedServerId,
    serverName,
    sessionName,
    label,
    isSub,
    sessionState,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents,
  } = params;
  const resolvedServerName = serverName?.trim() || selectedServerNameFallback(selectedServerId);
  const events = getTimelineEvents(selectedServerId, sessionName);
  const hasPendingQuestion = pendingQuestions.some((q) => q.sessionName === sessionName)
    || hasOpenInlineAskQuestion({ sessionName, events, closedQuestions });
  const state = mapSessionStateToGlobalVoiceState(sessionState, hasPendingQuestion);
  const recentMessages = extractGlobalVoiceRecentMessages(events);
  const cleanRelay = typeof relayOrigin === 'string' && relayOrigin.trim() ? relayOrigin.trim() : undefined;
  const cleanAccount = typeof accountUserId === 'string' && accountUserId.trim() ? accountUserId.trim() : undefined;
  return {
    ...(cleanRelay ? { relayOrigin: cleanRelay } : {}),
    ...(cleanAccount ? { accountUserId: cleanAccount } : {}),
    serverId: selectedServerId,
    serverName: resolvedServerName,
    sessionName,
    label,
    isSub,
    state,
    recentMessages,
  };
}

export function resolveActiveMainSessionTarget(
  params: ResolveGlobalVoiceActiveTargetParams,
): GlobalVoiceActiveTarget | null {
  const {
    authenticated,
    relayOrigin,
    accountUserId,
    selectedServerId,
    serverName,
    manualDashboard,
    activeSession,
    sessions,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents,
  } = params;
  if (!authenticated || !selectedServerId || manualDashboard || !activeSession) return null;
  const main = sessions.find((item) => item.name === activeSession);
  if (!main || isSubSessionName(main.name)) return null;
  const label = main.label?.trim() || main.project?.trim() || main.name;
  return buildSessionTarget({
    relayOrigin,
    accountUserId,
    selectedServerId,
    serverName,
    sessionName: main.name,
    label,
    isSub: false,
    sessionState: main.state,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents,
  });
}

export function resolveGlobalVoiceActiveTarget(
  params: ResolveGlobalVoiceActiveTargetParams,
): GlobalVoiceActiveTarget | null {
  const {
    authenticated,
    relayOrigin,
    accountUserId,
    selectedServerId,
    serverName,
    manualDashboard,
    focusedSubId,
    openSubIds,
    subSessions,
    pendingQuestions,
    closedQuestions,
    getTimelineEvents,
  } = params;
  if (!authenticated || !selectedServerId || manualDashboard) return null;

  if (focusedSubId && openSubIds.has(focusedSubId)) {
    const sub = subSessions.find((item) => item.id === focusedSubId);
    if (!sub) return null;
    const label = sub.label?.trim() || sub.type || sub.sessionName;
    return buildSessionTarget({
      relayOrigin,
      accountUserId,
      selectedServerId,
      serverName,
      sessionName: sub.sessionName,
      label,
      isSub: true,
      sessionState: sub.state,
      pendingQuestions,
      closedQuestions,
      getTimelineEvents,
    });
  }

  return resolveActiveMainSessionTarget(params);
}

function selectedServerNameFallback(serverId: string): string {
  return serverId;
}

const RAW_TASK_ID_TOKEN_RE = /\btsk_[A-Za-z0-9_-]+\b/gu;

function cleanTaskTickerField(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(RAW_TASK_ID_TOKEN_RE, '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return truncateUnicodeSafe(cleaned, maxChars, '…');
}

function resolveStageAndPriority(input: {
  status: string;
  flags?: readonly string[];
  needsAttention?: boolean;
  scheduling?: { manual?: boolean; dependsOn?: string[]; hiddenDependencyCount?: number };
}): { stage: PcAppActiveTaskStage; priority: number; needsAttention: boolean } {
  const normalizedStatus = input.status.trim().toLowerCase();
  const isQueuedOrPaused = normalizedStatus === 'queued'
    || normalizedStatus === 'paused'
    || Boolean(input.scheduling?.manual)
    || (input.scheduling?.dependsOn?.length ?? 0) > 0
    || (input.scheduling?.hiddenDependencyCount ?? 0) > 0;
  if (isQueuedOrPaused) {
    return { stage: 'queued', priority: 7, needsAttention: false };
  }
  const flags = Array.isArray(input.flags) ? input.flags : [];
  const hasInternalBlocker = normalizedStatus === 'blocked'
    || normalizedStatus === 'needs_input'
    || flags.some((flag) => {
      const normalizedFlag = typeof flag === 'string' ? flag.trim().toLowerCase() : '';
      return normalizedFlag === 'blocked' || normalizedFlag === 'needs_input';
    });
  if (hasInternalBlocker) {
    return { stage: 'blocked', priority: 1, needsAttention: true };
  }
  const computedAttention = Boolean(input.needsAttention)
    || isGlobalTaskAttentionNeeded(normalizedStatus, flags);
  if (normalizedStatus === TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION) {
    return { stage: TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION, priority: 2, needsAttention: true };
  }
  if (normalizedStatus === 'passed') {
    return { stage: 'passed', priority: 6, needsAttention: computedAttention };
  }
  const normalized = normalizeLiveActivityTaskState(input);
  switch (normalized.stage) {
    case 'rework':
      return { stage: 'rework', priority: 3, needsAttention: computedAttention };
    case 'auditing':
      return { stage: 'in_audit', priority: 4, needsAttention: computedAttention };
    case 'working':
      return { stage: 'working', priority: 5, needsAttention: computedAttention };
    case 'queued':
    default:
      return { stage: 'queued', priority: 7, needsAttention: computedAttention };
  }
}

export interface BuildPcAppStatusActiveTasksParams {
  globalTasks: readonly GlobalTaskSummaryRow[];
  localSnapshot?: TaskPairConsoleSnapshotDetail | null;
  selectedServerId?: string | null;
  userId?: string | null;
  localServerName?: string | null;
  serverNamesById?: Readonly<Record<string, string | undefined>>;
  sessions?: readonly SessionInfo[];
  terminalTombstones?: Map<string, number>;
  mutedServerIds?: ReadonlySet<string> | readonly string[];
  mutedProjectKeys?: ReadonlySet<string> | readonly string[];
}

const MAX_TERMINAL_TOMBSTONES = 500;

function toReadonlyStringSet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) return new Set<string>();
  return input instanceof Set ? input : new Set(input);
}

export function resolvePcAppStatusTasksAndCounts(
  params: BuildPcAppStatusActiveTasksParams,
): { activeTasks: PcAppActiveTaskSummary[]; taskCounts: PcAppTaskCounts } {
  const {
    globalTasks,
    localSnapshot,
    selectedServerId,
    userId,
    localServerName,
    serverNamesById,
    sessions = [],
    terminalTombstones,
    mutedServerIds,
    mutedProjectKeys,
  } = params;

  const mutedServerSet = toReadonlyStringSet(mutedServerIds);
  const mutedProjectSet = toReadonlyStringSet(mutedProjectKeys);
  const normalizedUserScope = (typeof userId === 'string' ? userId.trim() : '') || '_anon';
  const tombstoneKeyFor = (dedupKey: string): string => `${normalizedUserScope}\u0000${dedupKey}`;

  type MergedTaskEntry = {
    terminal: boolean;
    countAsDone?: boolean;
    updatedAt: number;
    serverId: string;
    brainSession?: string;
    muted: boolean;
    summary?: PcAppActiveTaskSummary;
  };
  const mergedByKey = new Map<string, MergedTaskEntry>();

  const isEntryMuted = (serverId: string, brainSession?: string): boolean => (
    mutedServerSet.has(serverId)
    || Boolean(brainSession && mutedProjectSet.has(brainKey(serverId, brainSession)))
  );

  const putEntry = (dedupKey: string, next: MergedTaskEntry): void => {
    const tKey = tombstoneKeyFor(dedupKey);
    if (terminalTombstones) {
      if (next.terminal) {
        const prevTerm = terminalTombstones.get(tKey);
        if (prevTerm === undefined || next.updatedAt >= prevTerm) {
          terminalTombstones.delete(tKey);
          terminalTombstones.set(tKey, next.updatedAt);
        }
      } else {
        const prevTerm = terminalTombstones.get(tKey);
        if (prevTerm !== undefined) {
          if (next.updatedAt <= prevTerm) {
            const existing = mergedByKey.get(dedupKey);
            const effBrainSession = next.brainSession || existing?.brainSession;
            const effMuted = Boolean(existing?.muted || next.muted || isEntryMuted(next.serverId, effBrainSession));
            mergedByKey.set(dedupKey, {
              terminal: true,
              countAsDone: existing?.terminal ? existing.countAsDone : false,
              updatedAt: prevTerm,
              serverId: next.serverId,
              ...(effBrainSession ? { brainSession: effBrainSession } : {}),
              muted: effMuted,
            });
            return;
          }
          terminalTombstones.delete(tKey);
        }
      }
    }
    const prev = mergedByKey.get(dedupKey);
    const effectiveBrainSession = next.brainSession || prev?.brainSession;
    const effectiveMuted = isEntryMuted(next.serverId, effectiveBrainSession)
      || Boolean(!next.brainSession && prev?.muted)
      || next.muted;
    const shouldReplace = !prev
      || next.updatedAt > prev.updatedAt
      || (next.updatedAt === prev.updatedAt && next.terminal && !prev.terminal)
      || (next.updatedAt === prev.updatedAt && next.terminal === prev.terminal);
    if (!shouldReplace) {
      if (prev && (effectiveMuted !== prev.muted || (effectiveBrainSession && !prev.brainSession))) {
        mergedByKey.set(dedupKey, {
          ...prev,
          ...(effectiveBrainSession ? { brainSession: effectiveBrainSession } : {}),
          muted: effectiveMuted,
        });
      }
      return;
    }
    if (next.terminal || !next.summary) {
      const nextCountAsDone = next.countAsDone !== false;
      mergedByKey.set(dedupKey, {
        terminal: true,
        countAsDone: Boolean((prev?.terminal && prev.countAsDone) || nextCountAsDone),
        updatedAt: next.updatedAt,
        serverId: next.serverId,
        ...(effectiveBrainSession ? { brainSession: effectiveBrainSession } : {}),
        muted: effectiveMuted,
      });
      return;
    }
    const prevSummary = prev && !prev.terminal ? prev.summary : undefined;
    const equalTsAttention = Boolean(
      prevSummary && next.updatedAt === prev!.updatedAt
        ? (prevSummary.needsAttention || next.summary.needsAttention)
        : next.summary.needsAttention,
    );
    mergedByKey.set(dedupKey, {
      terminal: false,
      updatedAt: next.updatedAt,
      serverId: next.serverId,
      ...(effectiveBrainSession ? { brainSession: effectiveBrainSession } : {}),
      muted: effectiveMuted,
      summary: prevSummary
        ? {
            ...next.summary,
            serverName: next.summary.serverName || prevSummary.serverName,
            brainLabel: next.summary.brainLabel || prevSummary.brainLabel,
            title: next.summary.title || prevSummary.title,
            needsAttention: equalTsAttention,
          }
        : next.summary,
    });
  };

  for (const row of globalTasks) {
    if (!row || typeof row.taskId !== 'string' || !row.taskId) continue;
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    const serverId = typeof row.serverId === 'string' ? row.serverId.trim() : '';
    if (!serverId) continue;
    const rowBrainSession = typeof row.brainSession === 'string' ? row.brainSession.trim() : '';
    const rowMuted = isEntryMuted(serverId, rowBrainSession);
    const updatedAt = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
    if (
      row.isTerminal === true
      || isGlobalTaskTerminalStatus(status)
      || TASK_PAIR_TERMINAL_STATUSES.includes(status as TaskPairStatus)
    ) {
      putEntry(`${serverId}\u0000${row.taskId}`, {
        terminal: true,
        countAsDone: true,
        updatedAt,
        serverId,
        ...(rowBrainSession ? { brainSession: rowBrainSession } : {}),
        muted: rowMuted,
      });
      continue;
    }
    const serverName = cleanTaskTickerField(
      row.serverName || serverNamesById?.[serverId] || serverId,
      PC_APP_STATUS_SERVER_NAME_MAX_CHARS,
    ) || cleanTaskTickerField(serverId, PC_APP_STATUS_SERVER_NAME_MAX_CHARS);
    const matchingSession = sessions.find((s) => s.name === row.brainSession);
    const brainLabel = cleanTaskTickerField(
      row.brainLabel
      || matchingSession?.label
      || pickReadableSessionDisplay([row.brainSession], 'Brain'),
      PC_APP_STATUS_LABEL_MAX_CHARS,
    ) || 'Brain';
    const rawDisplayTitle = taskPairDisplayTitle(row.title, row.taskId);
    const title = cleanTaskTickerField(
      rawDisplayTitle || row.projectName || brainLabel,
      PC_APP_STATUS_TITLE_MAX_CHARS,
    ) || brainLabel;

    const { stage, priority, needsAttention } = resolveStageAndPriority({
      status,
      flags: row.flags,
      needsAttention: row.needsAttention,
      scheduling: row.scheduling,
    });
    const total = Math.max(0, Number(row.checklist?.total ?? 0) || 0);
    const implemented = Math.min(total, Math.max(0, Number(row.checklist?.implemented ?? 0) || 0));
    const audited = Math.min(total, Math.max(0, Number(row.checklist?.audited ?? 0) || 0));
    const round = Math.max(0, Number(row.round ?? 0) || 0);
    const reworkCount = Math.max(0, Number(row.reworkCount ?? 0) || 0);
    const rawAgent = stage === 'in_audit' && !isNoAuditorSentinel(row.auditor)
      ? (row.auditorLabel || row.executorLabel)
      : (row.executorLabel || (!isNoAuditorSentinel(row.auditor) ? row.auditorLabel : undefined));
    const agentLabel = cleanTaskTickerField(rawAgent, PC_APP_STATUS_LABEL_MAX_CHARS);

    putEntry(`${serverId}\u0000${row.taskId}`, {
      terminal: false,
      updatedAt,
      serverId,
      ...(rowBrainSession ? { brainSession: rowBrainSession } : {}),
      muted: rowMuted,
      summary: {
        serverId,
        serverName,
        brainLabel,
        title,
        status: status || 'working',
        stage,
        round,
        reworkCount,
        ...(agentLabel ? { agentLabel } : {}),
        checklistImplemented: implemented,
        checklistAudited: audited,
        checklistTotal: total,
        needsAttention,
        priority,
        updatedAt,
      },
    });
  }

  const normalizedSelectedServerId = typeof selectedServerId === 'string' ? selectedServerId.trim() : '';
  const normalizedUserId = typeof userId === 'string' ? userId.trim() : '';
  if (
    localSnapshot
    && localSnapshot.authoritative !== false
    && !localSnapshot.scopeReset
    && !localSnapshot.authorityUnavailable
    && Array.isArray(localSnapshot.tasks)
  ) {
    const snapServerId = typeof localSnapshot.serverId === 'string' ? localSnapshot.serverId.trim() : '';
    const rawAuthorityScope = typeof localSnapshot.authorityScopeKey === 'string'
      ? localSnapshot.authorityScopeKey.trim()
      : '';
    const authorityMatchesUser = !normalizedUserId
      || !rawAuthorityScope
      || rawAuthorityScope.startsWith(`${normalizedUserId}\u0000`);
    if (
      normalizedSelectedServerId
      && snapServerId === normalizedSelectedServerId
      && authorityMatchesUser
    ) {
      const snapServerName = cleanTaskTickerField(
        (snapServerId === selectedServerId ? localServerName : undefined)
        || serverNamesById?.[snapServerId]
        || snapServerId,
        PC_APP_STATUS_SERVER_NAME_MAX_CHARS,
      ) || cleanTaskTickerField(snapServerId, PC_APP_STATUS_SERVER_NAME_MAX_CHARS);

      const scopeParts = typeof localSnapshot.scopeKey === 'string' ? localSnapshot.scopeKey.split('\u0000') : [];
      const scopeProject = scopeParts[1] ?? '';
      const scopeCoordinator = scopeParts[2] ?? '';
      const scopeCoordinatorSession = sessions.find((s) => s.name === scopeCoordinator);

      const assignmentsByTask = new Map<string, Record<string, unknown>[]>();
      if (Array.isArray(localSnapshot.assignments)) {
        for (const a of localSnapshot.assignments) {
          const tid = typeof a?.taskId === 'string' ? a.taskId : '';
          if (tid) assignmentsByTask.set(tid, [...(assignmentsByTask.get(tid) ?? []), a]);
        }
      }

      for (const task of localSnapshot.tasks) {
        const taskId = typeof task?.taskId === 'string' ? task.taskId.trim() : '';
        if (!taskId) continue;
        const pair = (task.pair && typeof task.pair === 'object' ? task.pair : {}) as Record<string, unknown>;
        const taskBrainSession = (typeof pair.brainSession === 'string' ? pair.brainSession.trim() : '')
          || (typeof task.brainSession === 'string' ? task.brainSession.trim() : '')
          || scopeCoordinator;
        const taskMuted = isEntryMuted(snapServerId, taskBrainSession);
        const flags = Array.isArray(pair.flags) ? pair.flags.filter((f): f is string => typeof f === 'string') : [];
        const rawUpdatedAt = Number(pair.updatedAt ?? task.updatedAt ?? 0);
        const updatedAt = Number.isFinite(rawUpdatedAt) ? rawUpdatedAt : 0;
        const status = String(pair.status ?? task.status ?? '').trim().toLowerCase();
        if (isGlobalTaskTerminalStatus(status) || TASK_PAIR_TERMINAL_STATUSES.includes(status as TaskPairStatus)) {
          putEntry(`${snapServerId}\u0000${taskId}`, {
            terminal: true,
            countAsDone: true,
            updatedAt,
            serverId: snapServerId,
            ...(taskBrainSession ? { brainSession: taskBrainSession } : {}),
            muted: taskMuted,
          });
          continue;
        }
        const rawChecklist = (pair.checklist && typeof pair.checklist === 'object'
          ? pair.checklist
          : {}) as Record<string, unknown>;
        const total = Math.max(0, Number(rawChecklist.total ?? 0) || 0);
        const implemented = Math.min(total, Math.max(0, Number(rawChecklist.implemented ?? 0) || 0));
        const audited = Math.min(total, Math.max(0, Number(rawChecklist.audited ?? 0) || 0));
        const round = Math.max(0, Number(pair.round ?? 0) || 0);
        const reworkCount = Math.max(0, Number(pair.reworkCount ?? 0) || 0);
        const scheduling = (pair.scheduling && typeof pair.scheduling === 'object'
          ? pair.scheduling
          : undefined) as { manual?: boolean; dependsOn?: string[]; hiddenDependencyCount?: number } | undefined;
        const localNeedsAttention = pair.needsAttention === true
          || (task as { needsAttention?: unknown }).needsAttention === true;

        const { stage, priority, needsAttention } = resolveStageAndPriority({
          status,
          flags,
          needsAttention: localNeedsAttention,
          scheduling,
        });

        const brainLabel = cleanTaskTickerField(
          (typeof pair.brainLabel === 'string' ? pair.brainLabel : undefined)
          || (typeof task.brainLabel === 'string' ? task.brainLabel : undefined)
          || scopeCoordinatorSession?.label
          || pickReadableSessionDisplay([scopeCoordinator], 'Brain'),
          PC_APP_STATUS_LABEL_MAX_CHARS,
        ) || 'Brain';

        const snapTitle = localSnapshot.taskTitles?.[taskId] ?? task.title;
        const displayTitle = taskPairDisplayTitle(snapTitle, taskId, task.brief ?? pair.brief);
        const title = cleanTaskTickerField(
          displayTitle || scopeProject || brainLabel,
          PC_APP_STATUS_TITLE_MAX_CHARS,
        ) || brainLabel;

        const taskAssignments = assignmentsByTask.get(taskId) ?? [];
        const implRole = taskAssignments.find((r) => r.role === 'implementer');
        const audRole = taskAssignments.find((r) => r.role === 'auditor');
        const audStr = typeof pair.auditor === 'string' ? pair.auditor : undefined;
        const rawAgent = stage === 'in_audit' && !isNoAuditorSentinel(audStr)
          ? (audRole?.label ?? pair.auditorLabel ?? pair.executorLabel ?? implRole?.label)
          : (implRole?.label ?? pair.executorLabel ?? (!isNoAuditorSentinel(audStr) ? (audRole?.label ?? pair.auditorLabel) : undefined));
        const agentLabel = cleanTaskTickerField(rawAgent, PC_APP_STATUS_LABEL_MAX_CHARS);

        putEntry(`${snapServerId}\u0000${taskId}`, {
          terminal: false,
          updatedAt,
          serverId: snapServerId,
          ...(taskBrainSession ? { brainSession: taskBrainSession } : {}),
          muted: taskMuted,
          summary: {
            serverId: snapServerId,
            serverName: snapServerName,
            brainLabel,
            title,
            status: status || 'working',
            stage,
            round,
            reworkCount,
            ...(agentLabel ? { agentLabel } : {}),
            checklistImplemented: implemented,
            checklistAudited: audited,
            checklistTotal: total,
            needsAttention,
            priority,
            updatedAt,
          },
        });
      }
    }
  }

  if (terminalTombstones && terminalTombstones.size > MAX_TERMINAL_TOMBSTONES) {
    const protectedKeys = new Set<string>();
    const currentSnapServer = typeof localSnapshot?.serverId === 'string' ? localSnapshot.serverId.trim() : '';
    if (currentSnapServer && Array.isArray(localSnapshot?.tasks)) {
      for (const task of localSnapshot.tasks) {
        const tid = typeof task?.taskId === 'string' ? task.taskId.trim() : '';
        if (tid) protectedKeys.add(tombstoneKeyFor(`${currentSnapServer}\u0000${tid}`));
      }
    }
    for (const key of terminalTombstones.keys()) {
      if (terminalTombstones.size <= MAX_TERMINAL_TOMBSTONES) break;
      if (!protectedKeys.has(key)) {
        terminalTombstones.delete(key);
      }
    }
  }

  const activeEntries: PcAppActiveTaskSummary[] = [];
  let attention = 0;
  let working = 0;
  let audit = 0;
  let done = 0;
  for (const entry of mergedByKey.values()) {
    if (entry.muted) continue;
    if (entry.terminal || !entry.summary) {
      if (entry.terminal && entry.countAsDone !== false) {
        done += 1;
      }
      continue;
    }
    activeEntries.push(entry.summary);
    const bucket = classifyPcAppTaskBucket({
      isTerminal: false,
      needsAttention: entry.summary.needsAttention,
      status: entry.summary.status,
      stage: entry.summary.stage,
    });
    if (bucket === 'attention') attention += 1;
    else if (bucket === 'audit') audit += 1;
    else working += 1;
  }
  const activeTasks = activeEntries.sort((a, b) =>
    (a.priority - b.priority)
    || (b.updatedAt - a.updatedAt)
    || a.serverName.localeCompare(b.serverName)
    || a.title.localeCompare(b.title));
  return {
    activeTasks,
    taskCounts: {
      all: attention + working + audit + done,
      attention,
      working,
      audit,
      done,
    },
  };
}

export function buildPcAppStatusActiveTasks(
  params: BuildPcAppStatusActiveTasksParams,
): PcAppActiveTaskSummary[] {
  return resolvePcAppStatusTasksAndCounts(params).activeTasks;
}

export function computePcAppTaskCounts(
  params: BuildPcAppStatusActiveTasksParams,
): PcAppTaskCounts {
  return resolvePcAppStatusTasksAndCounts(params).taskCounts;
}

export interface ResolvePcAppDesktopStatusPayloadParams extends ResolveGlobalVoiceActiveTargetParams {
  globalTasks: readonly GlobalTaskSummaryRow[];
  localSnapshot?: TaskPairConsoleSnapshotDetail | null;
  userId?: string | null;
  serverNamesById?: Readonly<Record<string, string | undefined>>;
  terminalTombstones?: Map<string, number>;
  mutedServerIds?: ReadonlySet<string> | readonly string[];
  mutedProjectKeys?: ReadonlySet<string> | readonly string[];
}

export function resolvePcAppDesktopStatusPayload(
  params: ResolvePcAppDesktopStatusPayloadParams,
): PcAppActiveTargetIpcPayload {
  if (!params.authenticated) return null;
  const target = resolveGlobalVoiceActiveTarget(params);
  // Reuse main-session target directly when voice target already points to the main session.
  const statusTarget = target && !target.isSub ? target : resolveActiveMainSessionTarget(params);
  const { activeTasks, taskCounts } = resolvePcAppStatusTasksAndCounts({
    globalTasks: params.globalTasks,
    localSnapshot: params.localSnapshot,
    selectedServerId: params.selectedServerId,
    userId: params.userId,
    localServerName: params.serverName,
    serverNamesById: params.serverNamesById,
    sessions: params.sessions,
    terminalTombstones: params.terminalTombstones,
    mutedServerIds: params.mutedServerIds,
    mutedProjectKeys: params.mutedProjectKeys,
  });
  if (target) {
    return {
      ...target,
      statusTarget,
      activeTasks,
      taskCounts,
    };
  }
  if (statusTarget || activeTasks.length > 0 || taskCounts.all > 0) {
    return {
      statusTarget,
      activeTasks,
      taskCounts,
    };
  }
  return null;
}

export type GlobalVoiceWsClient = SessionSendClient & Partial<Pick<WsClient, 'onMessage'>>;

export interface DispatchGlobalVoiceTextParams {
  ws: GlobalVoiceWsClient | null | undefined;
  serverId: string | null | undefined;
  liveTarget: GlobalVoiceActiveTarget | null;
  requestTarget?: GlobalVoiceActiveTarget | null;
  externalRelayOrigin?: string | null;
  text: string;
  uiLocale?: string;
  ackTimeoutMs?: number;
  onSent?: () => void;
}

function waitForWsSendSettlement(params: {
  ws: GlobalVoiceWsClient;
  commandId: string;
  sessionName: string;
  sessionLabel: string;
  timeoutMs: number;
  sendFn: () => void;
}): Promise<GlobalVoiceSendResult> {
  const { ws, commandId, sessionName, sessionLabel, timeoutMs, sendFn } = params;
  if (typeof ws.onMessage !== 'function') {
    return Promise.resolve({ ok: false, sessionLabel, error: 'ack_unavailable' });
  }
  return new Promise<GlobalVoiceSendResult>((resolveOut) => {
    let settled = false;
    let unsub: (() => void) | null = null;
    const timer = setTimeout(() => {
      finish({ ok: false, sessionLabel, error: 'send_timeout' });
    }, Math.max(100, timeoutMs));

    const finish = (result: GlobalVoiceSendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        unsub?.();
      } catch {
        // Ignore unsubscribe failures.
      }
      resolveOut(result);
    };

    unsub = ws.onMessage!((rawMsg) => {
      const msg = rawMsg as unknown as Record<string, unknown>;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === MSG_COMMAND_ACK && msg.commandId === commandId) {
        const status = typeof msg.status === 'string' ? msg.status : '';
        if (status === 'error' || status === 'conflict') {
          const error = typeof msg.error === 'string' && msg.error ? msg.error : status;
          finish({ ok: false, sessionLabel, error });
          return;
        }
        finish({ ok: true, sessionLabel });
        return;
      }
      if (msg.type === MSG_COMMAND_FAILED && msg.commandId === commandId) {
        const reason = typeof msg.reason === 'string' && msg.reason ? msg.reason : 'send_failed';
        finish({ ok: false, sessionLabel, error: reason });
        return;
      }
      if (msg.type === 'timeline.event') {
        const ev = msg.event as { type?: unknown; payload?: Record<string, unknown> } | undefined;
        if (ev?.type === 'user.message' && ev.payload?.clientMessageId === commandId) {
          finish({ ok: true, sessionLabel });
          return;
        }
      }
      if (
        msg.type === 'session.event'
        && msg.event === 'disconnected'
        && (!msg.session || msg.session === sessionName)
      ) {
        finish({ ok: false, sessionLabel, error: 'disconnected' });
      }
    });

    try {
      sendFn();
    } catch (err) {
      finish({
        ok: false,
        sessionLabel,
        error: err instanceof Error ? err.message : String(err || 'ws_send_failed'),
      });
    }
  });
}

export async function dispatchGlobalVoiceTextToActiveSession(
  params: DispatchGlobalVoiceTextParams,
): Promise<GlobalVoiceSendResult> {
  const {
    ws,
    serverId,
    liveTarget,
    requestTarget,
    text,
    uiLocale,
    ackTimeoutMs = GLOBAL_VOICE_SEND_ACK_TIMEOUT_MS,
    onSent,
  } = params;
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) {
    return { ok: false, error: 'empty_text' };
  }
  if (!liveTarget || !serverId || liveTarget.serverId !== serverId) {
    return { ok: false, error: 'no_active_session' };
  }
  if (
    requestTarget !== undefined
    && (
      !requestTarget
      || requestTarget.serverId !== liveTarget.serverId
      || requestTarget.sessionName !== liveTarget.sessionName
    )
  ) {
    return { ok: false, error: 'no_active_session' };
  }
  if (requestTarget) {
    const reqRelayRaw = requestTarget.relayOrigin ?? null;
    const liveRelayRaw = liveTarget.relayOrigin ?? null;
    if (reqRelayRaw || liveRelayRaw) {
      const reqRelayNorm = reqRelayRaw ? normalizeRelayOrigin(reqRelayRaw) : null;
      const liveRelayNorm = liveRelayRaw ? normalizeRelayOrigin(liveRelayRaw) : null;
      if (reqRelayRaw && !reqRelayNorm) {
        return { ok: false, error: 'no_active_session' };
      }
      if (liveRelayRaw && !liveRelayNorm) {
        return { ok: false, error: 'no_active_session' };
      }
      if (reqRelayNorm && liveRelayNorm) {
        if (reqRelayNorm !== liveRelayNorm) {
          return { ok: false, error: 'no_active_session' };
        }
        if (params.externalRelayOrigin && normalizeRelayOrigin(params.externalRelayOrigin) !== reqRelayNorm) {
          return { ok: false, error: 'no_active_session' };
        }
      } else {
        let fallbackLiveRelay: string | null = null;
        if (params.externalRelayOrigin) {
          fallbackLiveRelay = normalizeRelayOrigin(params.externalRelayOrigin);
        } else {
          try {
            fallbackLiveRelay = normalizeRelayOrigin(getApiBaseUrl());
          } catch {
            fallbackLiveRelay = null;
          }
        }
        const effectiveLiveRelay = liveRelayNorm ?? fallbackLiveRelay;
        if ((reqRelayNorm ?? '') !== (effectiveLiveRelay ?? '')) {
          return { ok: false, error: 'no_active_session' };
        }
      }
    }
    const reqAccount = requestTarget.accountUserId ?? null;
    const liveAccount = liveTarget.accountUserId ?? null;
    if (reqAccount || liveAccount) {
      if (reqAccount && liveAccount) {
        if (reqAccount !== liveAccount) {
          return { ok: false, error: 'no_active_session' };
        }
      } else {
        let fallbackLiveAccount: string | null = null;
        if (!params.externalRelayOrigin) {
          try {
            const uid = getExpectedUserId();
            fallbackLiveAccount = typeof uid === 'string' && uid.trim() ? uid.trim() : null;
          } catch {
            fallbackLiveAccount = null;
          }
        }
        const effectiveLiveAccount = liveAccount ?? fallbackLiveAccount;
        if ((reqAccount ?? '') !== (effectiveLiveAccount ?? '')) {
          return { ok: false, error: 'no_active_session' };
        }
      }
    }
  }

  const commandId = globalThis.crypto?.randomUUID?.()
    ?? `cmd-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const payload: Record<string, unknown> = {
    sessionName: liveTarget.sessionName,
    text: trimmed,
    ...(uiLocale ? { uiLocale } : {}),
    commandId,
  };

  const rawTargetRelayOrigin = requestTarget?.relayOrigin ?? liveTarget.relayOrigin ?? undefined;
  const targetRelayOrigin = params.externalRelayOrigin !== undefined
    ? params.externalRelayOrigin
    : (
      rawTargetRelayOrigin
        ? (isExternalRelayUrl(rawTargetRelayOrigin) ? rawTargetRelayOrigin : null)
        : undefined
    );
  if (ws && !doesWsMatchTarget(ws, serverId, targetRelayOrigin)) {
    return {
      ok: false,
      sessionLabel: liveTarget.label,
      error: 'ws_target_mismatch',
    };
  }
  const explicitTargetAccount = requestTarget?.accountUserId ?? liveTarget.accountUserId ?? undefined;
  const wsExplicitAccount = ws?.getExplicitAccountUserId?.();
  let effectiveWsAccount: string | null | undefined = wsExplicitAccount;
  if (wsExplicitAccount === null && !targetRelayOrigin) {
    try {
      const uid = getExpectedUserId();
      effectiveWsAccount = typeof uid === 'string' && uid.trim() ? uid.trim() : null;
    } catch {
      effectiveWsAccount = null;
    }
  }
  if (
    explicitTargetAccount
    && effectiveWsAccount !== undefined
    && (effectiveWsAccount ?? '') !== explicitTargetAccount
  ) {
    return {
      ok: false,
      sessionLabel: liveTarget.label,
      error: 'ws_target_mismatch',
    };
  }

  if (ws) {
    let wsSyncThrew = false;
    const wsResult = await waitForWsSendSettlement({
      ws,
      commandId,
      sessionName: liveTarget.sessionName,
      sessionLabel: liveTarget.label,
      timeoutMs: ackTimeoutMs,
      sendFn: () => {
        try {
          if (typeof ws.sendSessionCommandUrgent === 'function') {
            ws.sendSessionCommandUrgent('send', payload);
          } else {
            ws.sendSessionCommand('send', payload);
          }
        } catch (err) {
          wsSyncThrew = true;
          throw err;
        }
      },
    });
    if (!wsSyncThrew) {
      if (wsResult.ok) {
        (onSent ?? requestActiveTimelineRefreshAfterUserAction)();
      }
      return wsResult;
    }
    // Synchronous WS throw (e.g. socket closed/not connected) falls through to single HTTP fallback.
  }

  try {
    const effectiveRelayOrigin = params.externalRelayOrigin !== undefined
      ? params.externalRelayOrigin
      : (ws?.getExternalRelayOrigin?.() ?? null);
    await sendSessionViaHttpOptionalScope(
      serverId,
      payload,
      effectiveRelayOrigin ? undefined : (wsExplicitAccount !== undefined ? wsExplicitAccount : explicitTargetAccount),
      effectiveRelayOrigin,
    );
    (onSent ?? requestActiveTimelineRefreshAfterUserAction)();
    return { ok: true, sessionLabel: liveTarget.label };
  } catch (err) {
    return {
      ok: false,
      sessionLabel: liveTarget.label,
      error: err instanceof Error ? err.message : String(err || 'send_failed'),
    };
  }
}
