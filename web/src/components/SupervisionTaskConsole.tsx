import { TaskPairDecisionPanel } from './TaskPairDecisionPanel.js';
import { taskPairWaitKind } from '@shared/task-pair-suspension.js';
import { collectTaskPairTitles, taskPairDisplayTitle, taskPairDisplaySessionLabel, type TaskPairTitleLookup } from '@shared/task-pair-display.js';
import type { ComponentChildren, RefObject } from 'preact';
import { useMemo, useRef, useState, useEffect } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import {
  SUPERVISION_CONSOLE_TABS,
  supervisionConsoleStatusGroup,
  supervisionConsoleTabForTask,
  type SupervisionConsoleTab,
  type SupervisionConsolePairInfo,
  type SupervisionConsoleSessionState,
  type SupervisionTaskConsoleAssignmentRow,
  type SupervisionTaskConsoleTaskRow,
  supervisionConsoleCardActivity,
  supervisionConsoleAssignmentsForTask,
} from '@shared/supervision-task-console.js';
import { isSupervisionTaskLifecycleStatus } from '@shared/supervision-config.js';
import { AUDIT_SEVERITY_LEVELS } from '@shared/audit-convergence.js';
import type { WsClient } from '../ws-client.js';
import { useSupervisionTaskConsole } from '../hooks/useSupervisionTaskConsole.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { formatTaskDuration } from '../util/tool-duration.js';
import {
  loadSupervisionTaskConsolePreferences,
  saveSupervisionTaskConsolePreferences,
  type SupervisionTaskConsoleWidthBounds,
} from '../supervision-task-console-preferences.js';
import {
  SUPERVISION_TASK_CONSOLE_PHASE,
  SUPERVISION_TASK_CONSOLE_SYNC_STATE,
  type SupervisionTaskConsoleEventEvidence,
  type SupervisionTaskConsoleReducerState,
} from '../supervision-task-console-reducer.js';
import {
  readSupervisionTaskConsoleCache,
  type SupervisionTaskConsoleAuthority,
} from '../supervision-task-console-cache.js';
import {
  canViewSupervisionTaskConsole,
  type SupervisionTaskConsoleVisibilityInput,
} from '../supervision-task-console-visibility.js';
import { ExpandableTaskObjective } from './ExpandableTaskObjective.js';
import { filterVisibleTaskPairFlags, TASK_PAIR_OPEN_STATUSES, TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION, TASK_PAIR_TERMINAL_STATUSES, type TaskPairStatus } from '@shared/task-pair.js';
import { recentTaskPairTimestamp, TASK_PAIR_PANEL_MAX_RECENT_ROWS } from '../task-pair-panel-order.js';
import { TaskPairBrief } from './TaskPairBrief.js';

const DESKTOP_MIN_WIDTH = 720;
const DESKTOP_DEFAULT_WIDTH = 720;
const DESKTOP_MAX_WIDTH = 1440;
const DESKTOP_VIEWPORT_CAP = 0.92;
const HISTORY_PAGE_SIZE = 10;
const FOCUSABLE_SELECTOR = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled])',
  'select:not([disabled])', 'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const BRAIN_DECISION_FLAGS = new Set(['blocked', 'needs_input']);
const TASK_PAIR_PANEL_VISIBLE_STATUSES: readonly TaskPairStatus[] = [
  ...TASK_PAIR_OPEN_STATUSES,
  'queued',
];

function legacyPairStatus(task: SupervisionTaskConsoleTaskRow): TaskPairStatus {
  if (task.phase === 'audit') return 'in_audit';
  if (task.phase === 'rework') return 'rework';
  if (task.phase === 'final') return 'done';
  if (task.phase === 'integration') return 'working';
  return 'working';
}

/** Adapt the authoritative console projection for the compact chat panel. */
export function taskConsoleStateToPairSnapshot(state: SupervisionTaskConsoleReducerState) {
  type SnapshotTaskEntry = {
    taskId: string;
    title: string;
    brief?: string;
    updatedAt: number;
    pair: Omit<SupervisionConsolePairInfo, 'brief'>;
  };
  const openTasks: SnapshotTaskEntry[] = [];
  const terminalTasks: Array<{ entry: SnapshotTaskEntry; recencyTs: number }> = [];
  for (const task of Object.values(state.tasks)) {
    const pair = task.pair ?? {
      status: legacyPairStatus(task),
      flags: [],
      round: 0,
      blocking: [],
      createdAt: task.updatedAt,
      startedAt: task.updatedAt,
      updatedAt: task.updatedAt,
    };
    const isTerminal = TASK_PAIR_TERMINAL_STATUSES.includes(pair.status);
    const flags = filterVisibleTaskPairFlags(pair);
    // Historical terminal rows may retain the flags from the last open
    // transition (for example `blocked`/`needs_input`).  Those flags are
    // metadata, not a new lifecycle transition: never apply them to
    // resurrect a terminal pair as `awaiting_brain_decision`.
    const waitingForBrain = !isTerminal && flags.some((flag) => BRAIN_DECISION_FLAGS.has(flag));
    const normalizedPair: SupervisionConsolePairInfo = {
      ...pair,
      status: waitingForBrain ? TASK_PAIR_STATUS_AWAITING_BRAIN_DECISION : pair.status,
      flags,
    };
    if (!isTerminal && !TASK_PAIR_PANEL_VISIBLE_STATUSES.includes(normalizedPair.status)) continue;
    const { brief, ...snapshotPair } = normalizedPair;
    const entry: SnapshotTaskEntry = {
      taskId: task.taskId,
      title: task.title,
      ...(typeof brief === 'string' && brief.trim() ? { brief } : {}),
      updatedAt: task.updatedAt,
      pair: snapshotPair,
    };
    if (isTerminal) {
      terminalTasks.push({
        entry,
        recencyTs: recentTaskPairTimestamp(pair, task.updatedAt),
      });
    } else {
      openTasks.push(entry);
    }
  }
  terminalTasks.sort((a, b) => (b.recencyTs - a.recencyTs) || a.entry.taskId.localeCompare(b.entry.taskId));
  const tasks = [
    ...openTasks,
    ...terminalTasks.slice(0, TASK_PAIR_PANEL_MAX_RECENT_ROWS).map((item) => item.entry),
  ];
  const taskTitles: Record<string, string> = {};
  for (const taskId of Object.keys(state.tasks).sort()) {
    const task = state.tasks[taskId];
    if (!task) continue;
    const display = taskPairDisplayTitle(task.title, task.taskId, task.pair?.brief);
    if (display) taskTitles[task.taskId] = display;
  }
  return {
    tasks,
    taskTitles,
    assignments: Object.values(state.assignments),
    authoritative: true,
  };
}

/** Keeps the compact chat panel authoritative even when the full console is closed. */
export function SupervisionTaskPairSnapshotBridge(props: {
  ws: WsClient | null;
  connected: boolean;
  userId: string;
  serverId: string;
  projectName: string;
  coordinatorSessionName: string;
}) {
  const scopeKey = `${props.serverId}\u0000${props.projectName}\u0000${props.coordinatorSessionName}`;
  const authorityScopeKey = `${props.userId}\u0000${scopeKey}`;
  const latestAuthorityScopeRef = useRef(authorityScopeKey);
  latestAuthorityScopeRef.current = authorityScopeKey;
  const latestServerIdRef = useRef(props.serverId);
  latestServerIdRef.current = props.serverId;
  useEffect(() => () => {
    if (typeof window === 'undefined') return;
    const win = window as Window & { __imcodesTaskPairSnapshot?: { authorityScopeKey?: string } };
    if (win.__imcodesTaskPairSnapshot?.authorityScopeKey === latestAuthorityScopeRef.current) {
      win.__imcodesTaskPairSnapshot = undefined;
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
        detail: {
          scopeReset: true,
          authorityScopeKey: latestAuthorityScopeRef.current,
          serverId: latestServerIdRef.current,
        },
      }));
    }
  }, []);
  const authority = useMemo<SupervisionTaskConsoleAuthority>(() => ({
    userId: props.userId,
    serverId: props.serverId,
    projectName: props.projectName,
    coordinatorSessionName: props.coordinatorSessionName,
  }), [authorityScopeKey]);
  const { state } = useSupervisionTaskConsole({
    ws: props.ws,
    connected: props.connected,
    userId: props.userId,
    serverId: props.serverId,
    scope: { projectName: props.projectName, coordinatorSessionName: props.coordinatorSessionName },
  });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const scopeMatches = state.scope.projectName === props.projectName
      && state.scope.coordinatorSessionName === props.coordinatorSessionName;
    const hasCachedForTarget = (scopeMatches && state.hasAuthoritativeSnapshot)
      || Boolean(readSupervisionTaskConsoleCache(authority));
    if (hasCachedForTarget) return;
    // Invalidate rows from the previous server/project/session only when
    // the new scope has no warm cached projection to show immediately.
    (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = undefined;
    window.dispatchEvent(new CustomEvent('supervision:task-pairs', {
      detail: { scopeReset: true, scopeKey, authorityScopeKey, serverId: props.serverId },
    }));
  }, [authorityScopeKey]);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (state.scope.projectName !== props.projectName
      || state.scope.coordinatorSessionName !== props.coordinatorSessionName) return;
    if (state.phase === SUPERVISION_TASK_CONSOLE_PHASE.ERROR && !state.hasAuthoritativeSnapshot) {
      const detail = {
        authorityUnavailable: true,
        error: state.error ?? 'unsupported',
        serverId: props.serverId,
        scopeKey,
        authorityScopeKey,
      };
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = detail;
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail }));
      return;
    }
    const publishableState = state.hasAuthoritativeSnapshot
      ? state
      : readSupervisionTaskConsoleCache(authority);
    if (publishableState) {
      const detail = {
        ...taskConsoleStateToPairSnapshot(publishableState),
        serverId: props.serverId,
        scopeKey,
        authorityScopeKey,
        cached: publishableState.syncState !== SUPERVISION_TASK_CONSOLE_SYNC_STATE.SYNCED,
      };
      (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = detail;
      window.dispatchEvent(new CustomEvent('supervision:task-pairs', { detail }));
    }
  }, [state, authorityScopeKey]);
  return null;
}

export function supervisionConsoleMaxWidth(viewportWidth: number): number {
  return Math.max(320, Math.min(DESKTOP_MAX_WIDTH, Math.floor(viewportWidth * DESKTOP_VIEWPORT_CAP)));
}

export function supervisionTaskConsolePreferenceBounds(
  viewportWidth = Number.POSITIVE_INFINITY,
): SupervisionTaskConsoleWidthBounds {
  const maxWidth = supervisionConsoleMaxWidth(viewportWidth);
  return {
    minWidth: Math.min(DESKTOP_MIN_WIDTH, maxWidth),
    maxWidth,
    defaultWidth: Math.min(DESKTOP_DEFAULT_WIDTH, maxWidth),
  };
}

export function clampSupervisionConsoleWidth(next: number, viewportWidth: number): number {
  const bounds = supervisionTaskConsolePreferenceBounds(viewportWidth);
  return Math.max(bounds.minWidth, Math.min(bounds.maxWidth, Math.round(next)));
}

export function SupervisionTaskConsoleToggle(props: {
  visibility: SupervisionTaskConsoleVisibilityInput;
  open: boolean;
  onToggle: () => void;
  triggerRef?: RefObject<HTMLButtonElement>;
}) {
  const { t } = useTranslation();
  if (!canViewSupervisionTaskConsole(props.visibility)) return null;
  return (
    <button
      type="button"
      ref={props.triggerRef}
      class={`view-toggle supervision-task-console-toggle${props.open ? ' is-active' : ''}`}
      aria-pressed={props.open}
      aria-label={t('supervision_task_console.toggle')}
      title={t('supervision_task_console.toggle')}
      onClick={props.onToggle}
    >
      <span aria-hidden="true">▥</span>
    </button>
  );
}

/** Pair round, severity counts of the last verdict, and flags (`pairs` engine rows only). */
function TaskPairConsoleDetails({ pair, taskId }: { pair: SupervisionConsolePairInfo; taskId: string }) {
  const { t } = useTranslation();
  const counts = pair.severityCounts
    ? AUDIT_SEVERITY_LEVELS
      .filter((level) => (pair.severityCounts?.[level] ?? 0) > 0)
      .map((level) => t('taskPair.severity', { level, count: pair.severityCounts?.[level] }))
      .join(' · ')
    : '';
  return (
    <div class="supervision-task-console-pair">
      {pair.round > 0 && <span>{t('taskPair.round', { round: pair.round })}</span>}
      {pair.lastVerdict && <span>{t(`taskPair.verb.${pair.lastVerdict.toLowerCase()}`)}{counts ? ` · ${counts}` : ''}</span>}
      <span>{t('taskPair.blocking', { levels: pair.blocking.join(',') })}</span>
      {filterVisibleTaskPairFlags(pair).map((flag) => (
        <span key={flag} class={`supervision-task-console-pair-flag flag-${flag}`}>{t(`taskPair.flag.${flag}`)}</span>
      ))}
      {pair.checklist && <span class="supervision-task-console-checklist-progress">{t('taskPair.checklist_progress', { implemented: pair.checklist.implemented, audited: pair.checklist.audited, total: pair.checklist.total })}</span>}
      {pair.lastNudgedAt !== undefined && <span>{t('taskPair.last_nudged', { duration: Math.max(1, Math.round((Date.now() - pair.lastNudgedAt) / 60_000)) })}</span>}
      <TaskPairBrief brief={pair.brief} briefRevision={pair.briefRevision} checklist={pair.checklist} taskId={taskId} className="supervision-task-console-brief" />
    </div>
  );
}

function displayStatusKey(status: unknown, unknownStatus?: string): string {
  if (unknownStatus) return 'supervision_task_console.unknown_status';
  return isSupervisionTaskLifecycleStatus(status)
    ? `supervision_task_console.status.${status}`
    : 'supervision_task_console.unsupported';
}

function pairStatusLabel(t: (key: string, options?: Record<string, unknown>) => string, pair: SupervisionConsolePairInfo): string {
  const wait = taskPairWaitKind(pair);
  if (wait) return t(`taskPair.status.${wait}`);
  if (pair.status === 'rework') return t('taskPair.status.rework_round', { round: pair.round });
  return t(`taskPair.status.${pair.status}`);
}

/** One formatter per language: constructing Intl.DateTimeFormat per card dominated large console renders. */
const timestampFormatters = new Map<string, Intl.DateTimeFormat>();

function safeTimestamp(timestamp: number | undefined, language: string): string {
  if (timestamp === undefined || !Number.isFinite(timestamp)) return '—';
  try {
    let formatter = timestampFormatters.get(language);
    if (!formatter) {
      formatter = new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      timestampFormatters.set(language, formatter);
    }
    return formatter.format(new Date(timestamp));
  } catch {
    return '—';
  }
}

function valueOrDash(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

function Field(props: { label: string; value: string | number | null | undefined }) {
  return <div class="supervision-task-console-field"><dt>{props.label}</dt><dd>{valueOrDash(props.value)}</dd></div>;
}

function isAuditAssignment(assignment: SupervisionTaskConsoleAssignmentRow): boolean {
  return assignment.role === 'auditor';
}

function isImplementerAssignment(assignment: SupervisionTaskConsoleAssignmentRow): boolean {
  return assignment.role === 'implementer';
}

function taskRoleAssignments(
  assignments: readonly SupervisionTaskConsoleAssignmentRow[],
): SupervisionTaskConsoleAssignmentRow[] {
  return assignments.filter((assignment) => (
    isImplementerAssignment(assignment) || isAuditAssignment(assignment)
  ));
}

function stateRank(state: SupervisionConsoleSessionState | undefined): number {
  switch (state) {
    case 'needs_input': return 0;
    case 'running': return 1;
    case 'idle': return 4;
    case 'offline': return 6;
    default: return 5;
  }
}

function taskPriority(
  task: SupervisionTaskConsoleTaskRow,
  assignments: readonly SupervisionTaskConsoleAssignmentRow[],
): number {
  const roleAssignments = taskRoleAssignments(supervisionConsoleAssignmentsForTask(task, assignments));
  const tab = supervisionConsoleTabForTask(task, assignments);
  if (task.status === 'blocked' || task.blocker) return 0;
  if (tab !== 'active') {
    const group = supervisionConsoleStatusGroup(task.status);
    return group === 'audit' || group === 'rework' || group === 'integration' ? 3 : 5;
  }
  if (roleAssignments.some((assignment) => assignment.sessionState === 'needs_input')) return 0;
  if (roleAssignments.some((assignment) => isImplementerAssignment(assignment) && assignment.sessionState === 'running')) return 1;
  if (roleAssignments.some((assignment) => isAuditAssignment(assignment) && assignment.sessionState === 'running')) return 2;
  const group = supervisionConsoleStatusGroup(task.status);
  if (group === 'audit' || group === 'rework' || group === 'integration') return 3;
  const bestSession = roleAssignments.reduce((best, assignment) => Math.min(best, stateRank(assignment.sessionState)), 9);
  if (bestSession === 4) return 4;
  return 5;
}

function authoritativeActivityAt(
  task: SupervisionTaskConsoleTaskRow,
  assignments: readonly SupervisionTaskConsoleAssignmentRow[],
): number {
  if (supervisionConsoleTabForTask(task, assignments) !== 'active') return task.updatedAt;
  const roleAssignments = taskRoleAssignments(supervisionConsoleAssignmentsForTask(task, assignments));
  if (roleAssignments.length === 0) return task.updatedAt;
  return Math.max(...roleAssignments.map((assignment) => (
    assignment.sessionStateObservedAt ?? assignment.updatedAt
  )));
}

/** Stable product sort: authority state first, authoritative activity time second. */
export function sortSupervisionConsoleTasks(
  tasks: readonly SupervisionTaskConsoleTaskRow[],
  assignmentsByTask: ReadonlyMap<string, readonly SupervisionTaskConsoleAssignmentRow[]>,
): SupervisionTaskConsoleTaskRow[] {
  return [...tasks].sort((left, right) => {
    const leftAssignments = assignmentsByTask.get(left.taskId) ?? [];
    const rightAssignments = assignmentsByTask.get(right.taskId) ?? [];
    const priority = taskPriority(left, leftAssignments) - taskPriority(right, rightAssignments);
    return priority
      || authoritativeActivityAt(right, rightAssignments) - authoritativeActivityAt(left, leftAssignments)
      || left.taskId.localeCompare(right.taskId);
  });
}

function SessionButton(props: {
  assignment: SupervisionTaskConsoleAssignmentRow;
  taskStatus: SupervisionTaskConsoleTaskRow['status'];
  taskTab: SupervisionConsoleTab;
  lane: 'implementer' | 'auditor';
  onNavigateSession: (sessionName: string) => void;
}) {
  const { t } = useTranslation();
  const { assignment } = props;
  const name = assignment.ownerSessionName;
  const label = name ? taskPairDisplaySessionLabel(name, assignment.ownerSessionLabel) : undefined;
  const state = assignment.sessionState ?? 'unknown';
  // Four separate facts, never folded together:
  //  1. task lifecycle  -> rendered by the card's status pill
  //  2. assignment work state -> assignment.status, shown here in its own right
  //  3. execution health -> server-derived; the browser must not infer liveness
  //  4. external CI wait -> its own flag
  // Previously this slot printed the TASK status whenever the tab was not
  // active, which made a terminal assignment under a live task indistinguishable
  // from a running one.
  const showRuntimeState = props.taskTab === 'active';
  const workStateLabel = t(displayStatusKey(assignment.status, assignment.unknownStatus));
  const healthLabel = t(`supervision_task_console.execution_health.${assignment.executionHealth ?? 'unknown'}`);
  const stateLabel = showRuntimeState
    ? t(`supervision_task_console.session_state.${state}`)
    : workStateLabel;
  if (!name || name === 'none') return null;
  return (
    <button
      type="button"
      class={`supervision-task-console-session ${showRuntimeState ? `session-${state}` : `task-${props.taskTab}`} lane-${props.lane}`}
      data-session-state={showRuntimeState ? state : undefined}
      data-task-tab={props.taskTab}
      aria-label={`${t(`supervision_task_console.${props.lane}`)}: ${label || name}, ${stateLabel}`}
      onClick={(event) => { event.stopPropagation(); props.onNavigateSession(name); }}
    >
      <span class="supervision-task-console-session-icon" aria-hidden="true" />
      <span class="supervision-task-console-session-copy">
        <strong>{label || name}</strong>{label && <small> ({name})</small>}
        {assignment.observedModel && <small class="supervision-task-console-session-model">{assignment.observedModel}</small>}
      </span>
      <span class="supervision-task-console-session-state">{stateLabel}{showRuntimeState ? ` · ${assignment.sessionStateSource ?? 'registry'}` : ''}</span>
      <span
        class={`supervision-task-console-session-health health-${assignment.executionHealth ?? 'unknown'}`}
        data-execution-health={assignment.executionHealth ?? 'unknown'}
      >{t('supervision_task_console.work_state')}: {workStateLabel} · {healthLabel}</span>
      {assignment.awaitingExternalCi === true && (
        <span class="supervision-task-console-session-ci" data-awaiting-external-ci="true">
          {t('supervision_task_console.awaiting_external_ci')}
        </span>
      )}
    </button>
  );
}

function TaskCard(props: {
  task: SupervisionTaskConsoleTaskRow;
  assignments: readonly SupervisionTaskConsoleAssignmentRow[];
  events: readonly SupervisionTaskConsoleEventEvidence[];
  taskTitles?: TaskPairTitleLookup;
  expanded: boolean;
  onToggle: () => void;
  onNavigateSession: (sessionName: string) => void;
  language: string;
  now: number;
}) {
  const { t } = useTranslation();
  const currentAssignments = supervisionConsoleAssignmentsForTask(props.task, props.assignments);
  const implementer = currentAssignments.find(isImplementerAssignment);
  const auditor = currentAssignments.find(isAuditAssignment);
  const taskTab = supervisionConsoleTabForTask(props.task, props.assignments);
  // Derived by the shared canonical function, not locally: the browser renders
  // truth, it does not compute it. Blocker prose no longer masquerades as the
  // blocked status, and two assignments are no longer blended into one value.
  const dominantState = supervisionConsoleCardActivity({
    tab: taskTab,
    taskStatus: props.task.status,
    blocker: props.task.blocker,
    assignments: currentAssignments,
  });
  const durationUnits = {
    day: t('taskPair.panel_duration_day'),
    hour: t('taskPair.panel_duration_hour'),
    minute: t('taskPair.panel_duration_minute'),
    second: t('taskPair.panel_duration_second'),
    separator: t('taskPair.panel_duration_separator'),
  };
  const duration = props.task.pair
    ? formatTaskDuration({
      startedAt: props.task.pair.startedAt,
      endedAt: props.task.pair.endedAt,
      updatedAt: props.task.pair.updatedAt,
      now: props.now,
      terminal: TASK_PAIR_TERMINAL_STATUSES.includes(props.task.pair.status),
    }, durationUnits)
    : undefined;
  return (
    <article
      class={`supervision-task-console-task activity-${dominantState}`}
      data-status={props.task.status}
      data-task-tab={taskTab}
      data-activity-state={dominantState}
      data-event-id={props.task.lastEventId}
      data-testid={`task-card-${props.task.taskId}`}
    >
      <span key={props.task.lastEventId} class="supervision-task-console-transition" aria-hidden="true" />
      <div class="supervision-task-console-task-head">
        <div class="supervision-task-console-task-summary">
          <ExpandableTaskObjective
            className="supervision-task-console-task-title"
            text={taskPairDisplayTitle(props.task.title, props.task.taskId, (props.task.pair as { brief?: string } | undefined)?.brief) ?? t('taskPair.panel_untitled')}
            onActivate={props.onToggle}
            activateExpanded={props.expanded}
            activateControls={`task-console-details-${props.task.taskId}`}
          />
          <button
            type="button"
            class="supervision-task-console-details-toggle"
            aria-expanded={props.expanded}
            aria-controls={`task-console-details-${props.task.taskId}`}
            onClick={props.onToggle}
          >
          <span class={`supervision-task-console-status status-${props.task.status}`}>
            {props.task.unknownStatus
              ? t('supervision_task_console.unknown_status')
              : props.task.pair ? pairStatusLabel(t, props.task.pair) : t(displayStatusKey(props.task.status))}
          </span>
          <span aria-hidden="true" class="supervision-task-console-chevron">{props.expanded ? '⌃' : '⌄'}</span>
          </button>
          {duration !== undefined && <small class="supervision-task-console-task-duration">{t('taskPair.panel_elapsed', { duration })}</small>}
        </div>
        <div class="supervision-task-console-role-tracks">
          {implementer && <SessionButton assignment={implementer} taskStatus={props.task.status} taskTab={taskTab} lane="implementer" onNavigateSession={props.onNavigateSession} />}
          {auditor && <SessionButton assignment={auditor} taskStatus={props.task.status} taskTab={taskTab} lane="auditor" onNavigateSession={props.onNavigateSession} />}
        </div>
      </div>
      {props.task.pair && <TaskPairDecisionPanel taskId={props.task.taskId} pair={props.task.pair} taskTitles={props.taskTitles} />}
      {props.task.pair && <TaskPairConsoleDetails pair={props.task.pair} taskId={props.task.taskId} />}
      {!props.task.pair && (props.task.blocker || props.task.currentAction || props.task.nextAction) && <div class="supervision-task-console-task-meta">
        {props.task.blocker && <span class="is-blocker">{props.task.blocker}</span>}
        {props.task.currentAction && <span>{t('supervision_task_console.current_action')}: {props.task.currentAction}</span>}
        {props.task.nextAction && <span>{t('supervision_task_console.next_action')}: {props.task.nextAction}</span>}
      </div>}
      {props.expanded && (
        <div id={`task-console-details-${props.task.taskId}`} class="supervision-task-console-task-details">
          <dl class="supervision-task-console-fields">
            <Field label={t('supervision_task_console.current_action')} value={props.task.currentAction} />
            <Field label={t('supervision_task_console.next_action')} value={props.task.nextAction} />
            <Field label={t('supervision_task_console.validation')} value={t(`supervision_task_console.validation_state.${props.task.validationState}`)} />
            <Field label={t('supervision_task_console.audit_attempt')} value={props.task.auditAttemptId || auditor?.auditAttemptId} />
            <Field label={t('supervision_task_console.audit_verdict')} value={props.task.auditVerdict || auditor?.auditVerdict} />
            <Field label={t('supervision_task_console.blocker')} value={props.task.blocker} />
            <Field label={t('supervision_task_console.recovery')} value={props.task.recoveryState} />
            <Field label={t('supervision_task_console.updated')} value={safeTimestamp(props.task.updatedAt, props.language)} />
          </dl>
          {!props.task.pair && <section aria-label={t('supervision_task_console.events')}>
            <h4>{t('supervision_task_console.events')}</h4>
            {props.events.length ? <ol class="supervision-task-console-events">{props.events.map((event) => (
              <li key={`${event.projectionVersion}:${event.eventId}`}><span>{t(`supervision_task_console.event_op.${event.op}`)}</span><small>{t('supervision_task_console.event', { id: event.eventId })}</small></li>
            ))}</ol> : <p class="supervision-task-console-muted">{t('supervision_task_console.no_events')}</p>}
          </section>}
        </div>
      )}
    </article>
  );
}

export function SupervisionTaskConsoleView(props: {
  scopeKey?: string;
  state: SupervisionTaskConsoleReducerState;
  mobile: boolean;
  readOnly?: boolean;
  mutationControls?: ComponentChildren;
  now?: number;
  width?: number;
  maxWidth?: number;
  onResizeStart?: (event: PointerEvent) => void;
  onResizeKeyDown?: (event: KeyboardEvent) => void;
  onRetry?: () => void;
  onClose: () => void;
  onNavigateSession: (sessionName: string) => void;
  returnFocusRef?: RefObject<HTMLButtonElement>;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [activeTab, setActiveTab] = useState<SupervisionConsoleTab>('active');
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const activeTabRef = useRef<HTMLButtonElement>(null);
  const pendingTabRef = useRef<HTMLButtonElement>(null);
  const historyTabRef = useRef<HTMLButtonElement>(null);
  const language = i18n.resolvedLanguage || i18n.language || 'en';
  const assignmentsByTask = useMemo(() => {
    const grouped = new Map<string, SupervisionTaskConsoleAssignmentRow[]>();
    for (const assignment of Object.values(props.state.assignments)) {
      const values = grouped.get(assignment.taskId) ?? [];
      values.push(assignment);
      grouped.set(assignment.taskId, values);
    }
    for (const values of grouped.values()) values.sort((left, right) => right.updatedAt - left.updatedAt);
    return grouped;
  }, [props.state.assignments]);
  const allTasks = useMemo(() => Object.values(props.state.tasks), [props.state.tasks]);
  const taskTitles = useMemo(() => collectTaskPairTitles(allTasks), [allTasks]);
  const historyTasks = useMemo(() => allTasks
    .filter((task) => supervisionConsoleTabForTask(task, assignmentsByTask.get(task.taskId) ?? []) === 'history')
    .sort((left, right) => right.updatedAt - left.updatedAt || left.taskId.localeCompare(right.taskId)), [allTasks]);
  const activeTasks = useMemo(() => sortSupervisionConsoleTasks(
    allTasks.filter((task) => supervisionConsoleTabForTask(task, assignmentsByTask.get(task.taskId) ?? []) === 'active'),
    assignmentsByTask,
  ), [allTasks, assignmentsByTask]);
  const pendingTasks = useMemo(() => sortSupervisionConsoleTasks(
    allTasks.filter((task) => supervisionConsoleTabForTask(task, assignmentsByTask.get(task.taskId) ?? []) === 'pending'),
    assignmentsByTask,
  ), [allTasks, assignmentsByTask]);
  // Unknown rows remain visible in their neutral tab, but must not inflate
  // lifecycle counts (an unknown status is not evidence of active work).
  const activeTaskCount = activeTasks.filter((task) => !task.unknownStatus).length;
  const pendingTaskCount = pendingTasks.filter((task) => !task.unknownStatus).length;
  const historyTaskCount = historyTasks.filter((task) => !task.unknownStatus).length;
  const liveNow = useNowTicker(activeTasks.length > 0 || pendingTasks.length > 0);
  const now = props.now ?? liveNow;

  useEffect(() => { if (props.mobile) closeRef.current?.focus(); }, [props.mobile]);

  const closeAndReturnFocus = () => {
    props.onClose();
    if (props.mobile) queueMicrotask(() => props.returnFocusRef?.current?.focus());
  };
  const onPanelKeyDown = (event: KeyboardEvent) => {
    if (!props.mobile) return;
    if (event.key === 'Escape') { event.preventDefault(); closeAndReturnFocus(); return; }
    if (event.key !== 'Tab') return;
    const panel = panelRef.current;
    if (!panel) return;
    const focusable = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
      .filter((element) => element.tabIndex >= 0 && element.getAttribute('aria-hidden') !== 'true');
    if (!focusable.length) { event.preventDefault(); panel.focus(); return; }
    const [first] = focusable;
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !panel.contains(active))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || !panel.contains(active))) { event.preventDefault(); first.focus(); }
  };
  const tabRef = (tab: SupervisionConsoleTab) => (
    tab === 'active' ? activeTabRef : tab === 'pending' ? pendingTabRef : historyTabRef
  );
  const onTabKeyDown = (event: KeyboardEvent, current: SupervisionConsoleTab) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = SUPERVISION_CONSOLE_TABS.indexOf(current);
    const next = event.key === 'Home'
      ? SUPERVISION_CONSOLE_TABS[0]
      : event.key === 'End'
        ? SUPERVISION_CONSOLE_TABS[SUPERVISION_CONSOLE_TABS.length - 1]
        : SUPERVISION_CONSOLE_TABS[
          (currentIndex + (event.key === 'ArrowLeft' ? -1 : 1) + SUPERVISION_CONSOLE_TABS.length)
          % SUPERVISION_CONSOLE_TABS.length
        ];
    setActiveTab(next);
    tabRef(next).current?.focus();
  };
  const bodyState = props.state.phase === SUPERVISION_TASK_CONSOLE_PHASE.ERROR ? 'error'
    : props.state.phase === SUPERVISION_TASK_CONSOLE_PHASE.RESYNCING && props.state.resyncReason === 'status_contract_mismatch' ? 'unsupported'
      : props.state.phase === SUPERVISION_TASK_CONSOLE_PHASE.RESYNCING ? 'recovery'
        : props.state.phase !== SUPERVISION_TASK_CONSOLE_PHASE.READY ? 'loading'
          : allTasks.length === 0 ? 'empty' : 'ready';
  const visibleTasks = activeTab === 'active'
    ? activeTasks
    : activeTab === 'pending'
      ? pendingTasks
      : historyTasks.slice(0, historyLimit);

  return (
    <aside
      ref={panelRef}
      class={`supervision-task-console${props.mobile ? ' is-mobile' : ' is-desktop'}`}
      role={props.mobile ? 'dialog' : 'complementary'}
      aria-modal={props.mobile ? 'true' : undefined}
      aria-label={t('supervision_task_console.title')}
      data-read-only={props.readOnly ? 'true' : 'false'}
      onKeyDown={onPanelKeyDown}
      style={!props.mobile && props.width ? { width: `${props.width}px` } : undefined}
    >
      {!props.mobile && <div
        class="supervision-task-console-resize" role="separator" tabIndex={0} aria-orientation="vertical"
        aria-label={t('supervision_task_console.resize')}
        aria-valuemin={Math.min(DESKTOP_MIN_WIDTH, props.maxWidth ?? DESKTOP_MAX_WIDTH)}
        aria-valuemax={props.maxWidth ?? DESKTOP_MAX_WIDTH} aria-valuenow={props.width}
        onPointerDown={props.onResizeStart} onKeyDown={props.onResizeKeyDown}
      />}
      <header class="supervision-task-console-header">
        <div><span class="supervision-task-console-kicker">{t('supervision_task_console.kicker')}</span><h2>{t('supervision_task_console.title')}</h2></div>
        <button ref={closeRef} type="button" class="supervision-task-console-close" onClick={closeAndReturnFocus} aria-label={t('common.close')}>×</button>
      </header>
      {!props.readOnly && props.mutationControls}
      <div class="supervision-task-console-cursor" aria-live="polite" data-sync-state={props.state.syncState}>
        <span class="supervision-task-console-sync" role={props.state.syncState === 'error' ? 'alert' : 'status'}>
          {props.state.syncState === 'synced' && props.state.lastSyncedAt !== null
            ? t('supervision_task_console.sync_synced', { time: safeTimestamp(props.state.lastSyncedAt, language) })
            : t(`supervision_task_console.sync_${props.state.syncState}`)}
        </span>
        {(props.state.syncState === 'stale' || props.state.syncState === 'error') && props.onRetry
          && <button type="button" class="supervision-task-console-retry" onClick={props.onRetry}>{t('supervision_task_console.retry')}</button>}
      </div>
      {bodyState === 'ready' && <div class="supervision-task-console-tabs" role="tablist" aria-label={t('supervision_task_console.tabs_label')}>
        <button ref={activeTabRef} type="button" role="tab" id="task-console-tab-active" aria-selected={activeTab === 'active'} aria-controls="task-console-panel-active" tabIndex={activeTab === 'active' ? 0 : -1} onKeyDown={(event) => onTabKeyDown(event, 'active')} onClick={() => setActiveTab('active')}>{t('supervision_task_console.tab_active')} <span>{activeTaskCount}</span></button>
        <button ref={pendingTabRef} type="button" role="tab" id="task-console-tab-pending" aria-selected={activeTab === 'pending'} aria-controls="task-console-panel-pending" tabIndex={activeTab === 'pending' ? 0 : -1} onKeyDown={(event) => onTabKeyDown(event, 'pending')} onClick={() => setActiveTab('pending')}>{t('supervision_task_console.tab_pending')} <span>{pendingTaskCount}</span></button>
        <button ref={historyTabRef} type="button" role="tab" id="task-console-tab-history" aria-selected={activeTab === 'history'} aria-controls="task-console-panel-history" tabIndex={activeTab === 'history' ? 0 : -1} onKeyDown={(event) => onTabKeyDown(event, 'history')} onClick={() => setActiveTab('history')}>{t('supervision_task_console.tab_history')} <span>{historyTaskCount}</span></button>
      </div>}
      <div class="supervision-task-console-body" data-state={bodyState}>
        {bodyState === 'loading' && <div class="supervision-task-console-state"><span class="spinner" />{t('supervision_task_console.loading')}</div>}
        {bodyState === 'recovery' && <div class="supervision-task-console-state is-recovery" role="status">{t('supervision_task_console.recovering')}</div>}
        {bodyState === 'unsupported' && <div class="supervision-task-console-state is-error" role="alert">{t('supervision_task_console.unsupported')}</div>}
        {bodyState === 'error' && <div class="supervision-task-console-state is-error" role="alert">{t('supervision_task_console.error')}</div>}
        {bodyState === 'empty' && (props.state.inertPairs > 0
          ? <div class="supervision-task-console-state is-inert" role="status">{t('supervision_task_console.inert_pairs', { count: props.state.inertPairs })}</div>
          : <div class="supervision-task-console-state">{t('supervision_task_console.empty')}</div>)}
        {bodyState === 'ready' && <section
          id={`task-console-panel-${activeTab}`} role="tabpanel" aria-labelledby={`task-console-tab-${activeTab}`}
          class="supervision-task-console-grid" data-tab={activeTab} tabIndex={0}
        >
          {visibleTasks.map((task) => <TaskCard
            key={JSON.stringify([props.scopeKey, props.state.scope, task.taskId])} task={task} assignments={assignmentsByTask.get(task.taskId) ?? []}
            events={props.state.eventsByTask[task.taskId] ?? []} taskTitles={taskTitles} expanded={expanded.has(task.taskId)}
            onToggle={() => setExpanded((previous) => { const next = new Set(previous); if (next.has(task.taskId)) next.delete(task.taskId); else next.add(task.taskId); return next; })}
            onNavigateSession={props.onNavigateSession} language={language} now={now}
          />)}
          {!visibleTasks.length && <div class="supervision-task-console-state">{t(activeTab === 'active'
            ? 'supervision_task_console.no_active'
            : activeTab === 'pending'
              ? 'supervision_task_console.no_pending'
              : 'supervision_task_console.no_history')}</div>}
          {activeTab === 'history' && historyLimit < historyTasks.length && <button type="button" class="supervision-task-console-show-more" onClick={() => setHistoryLimit((value) => value + HISTORY_PAGE_SIZE)}>{t('supervision_task_console.show_more')}</button>}
        </section>}
      </div>
    </aside>
  );
}

export function SupervisionTaskConsole(props: {
  ws: WsClient | null;
  connected: boolean;
  userId: string;
  serverId: string;
  projectName: string;
  coordinatorSessionName: string;
  mobile: boolean;
  readOnly: boolean;
  onClose: () => void;
  onNavigateSession: (sessionName: string) => void;
  returnFocusRef?: RefObject<HTMLButtonElement>;
}) {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [width, setWidth] = useState(() => loadSupervisionTaskConsolePreferences(supervisionTaskConsolePreferenceBounds(window.innerWidth)).width);
  const { state, retry } = useSupervisionTaskConsole({
    ws: props.ws,
    connected: props.connected,
    userId: props.userId,
    serverId: props.serverId,
    scope: { projectName: props.projectName, coordinatorSessionName: props.coordinatorSessionName },
  });
  useEffect(() => {
    const handleViewportResize = () => { setViewportWidth(window.innerWidth); setWidth((current) => clampSupervisionConsoleWidth(current, window.innerWidth)); };
    window.addEventListener('resize', handleViewportResize);
    return () => window.removeEventListener('resize', handleViewportResize);
  }, []);
  const persistWidth = (next: number) => {
    const bounds = supervisionTaskConsolePreferenceBounds(window.innerWidth);
    const clamped = clampSupervisionConsoleWidth(next, window.innerWidth);
    const current = loadSupervisionTaskConsolePreferences(bounds);
    saveSupervisionTaskConsolePreferences({ ...current, width: clamped }, bounds);
    setWidth(clamped);
  };
  const startResize = (event: PointerEvent) => {
    if (props.mobile || event.button !== 0) return;
    const startX = event.clientX; const startWidth = width; const target = event.currentTarget as HTMLElement;
    target.setPointerCapture?.(event.pointerId);
    const move = (moveEvent: PointerEvent) => { if (moveEvent.pointerId === event.pointerId) persistWidth(startWidth + startX - moveEvent.clientX); };
    const stop = (stopEvent: PointerEvent) => { if (stopEvent.pointerId !== event.pointerId) return; target.releasePointerCapture?.(event.pointerId); document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', stop); document.removeEventListener('pointercancel', stop); };
    document.addEventListener('pointermove', move); document.addEventListener('pointerup', stop); document.addEventListener('pointercancel', stop);
  };
  const resizeWithKeyboard = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault(); persistWidth(width + (event.key === 'ArrowLeft' ? 24 : -24));
  };
  return <SupervisionTaskConsoleView
    scopeKey={JSON.stringify([props.serverId, props.projectName, props.coordinatorSessionName])}
    state={state} mobile={props.mobile} readOnly={props.readOnly} width={width}
    maxWidth={supervisionConsoleMaxWidth(viewportWidth)} onResizeStart={startResize}
    onResizeKeyDown={resizeWithKeyboard} onRetry={retry} onClose={props.onClose}
    onNavigateSession={props.onNavigateSession} returnFocusRef={props.returnFocusRef}
  />;
}
