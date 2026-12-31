import { Fragment } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { useTranslation } from 'react-i18next';
import { isSubSessionRecord } from '@shared/agent-types.js';
import { parseAliasMarkers } from '@shared/alias-types.js';
import {
  cleanGlobalTaskCardSummary,
  computeGlobalTaskCompletionStats,
  hasDirectGlobalTaskSessionShare,
  isGlobalTaskServerSessionScoped,
  isNoAuditorSentinel,
  type GlobalTaskAccessScope,
  type GlobalTaskBrainSummary,
  type GlobalTaskBrainTextEvent,
  type GlobalTaskCompletionStats,
  type GlobalTaskShareRole,
  type GlobalTaskSummaryRow,
  type GlobalTaskWindowStats,
} from '@shared/global-task-mode.js';
import {
  LIVE_ACTIVITY_STAGE_QUEUED,
  normalizeLiveActivityTaskState,
} from '@shared/live-activity.js';
import {
  MAX_NATIVE_PRO_ACTIVE_ITEMS,
  TASK_SUMMARY_CACHE_MAX,
  buildLiveOverviewFingerprint,
  buildTaskSummaryFingerprint,
  getCachedNativeProLiveOverview,
  getCachedNativeProTaskSummary,
  hasNativeProPlugin,
  isNativeProLiveOverviewSupported,
  isNativeProTaskSummarySupported,
  openNativeProPaywall,
  openNativeProSettings,
  summarizeLiveOverviewViaNativePro,
  summarizeTaskSummaryViaNativePro,
  type NativeProLiveOverviewItemInput,
  type NativeProSummaryPriority,
  type NativeProTaskSummaryArgs,
} from '../pro-extension.js';
import { ProAiSummaryBadge, ProCrownGlyph, ProPrestigeButton } from './ProBadge.js';
import { markFirstContentReady } from '../native-platform.js';
import { useNativeProUnlocked } from '../hooks/useNativeProUnlocked.js';
import { isInternalSessionDisplayValue, pickReadableSessionDisplay } from '@shared/session-display.js';
import {
  collectTaskPairTitles,
  formatTaskPairDependencyTasks,
  taskPairDisplaySessionLabel,
} from '@shared/task-pair-display.js';
import { formatLabel } from '../format-label.js';
import { filterVisibleTaskPairFlags } from '@shared/task-pair.js';
import { formatModelPresentation } from '../model-label.js';
import {
  brainKey,
  computeDefaultMutedServerIds,
  globalTaskModeStore,
  resolveQuickDispatchBrains,
  resolveReadableSessionName,
  sortGlobalTaskServers,
  taskKey,
  type GlobalTaskJumpContext,
  type GlobalTaskModeState,
  type GlobalTaskQuickDispatchBrain,
} from '../global-task-mode-store.js';
import { formatTaskPairTtsAnnouncement } from '../task-pair-tts.js';
import { setTaskModeSurfaceActive } from '../task-pro-summary.js';
import {
  getTtsAutoReadEnabled,
  getTtsState,
  isTtsSupported,
  isTtsVoiceCaptureActive,
  prepareTextForTts,
  setTtsAutoReadEnabled,
  speakText,
  stopSpeaking,
  subscribeTtsPreferences,
  subscribeTtsState,
  type TtsPlaybackState,
} from '../tts.js';
import { TtsQuickSettingsPopover } from './TtsQuickSettingsPopover.js';
import { VoiceOverlay } from './VoiceOverlay.js';
import { encodeVoiceHotwordProjectKey } from '../voice-hotwords.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { formatTaskDuration, type ElapsedDurationUnits } from '../util/tool-duration.js';
import { triggerHaptic } from '../util/haptics.js';
import {
  clampContextMenuPosition,
  formatTaskPairCloseError,
  TaskPairCloseConfirmDialog,
  TaskPairContextMenu,
  type TaskPairCloseConfirmTarget,
  type TaskPairContextMenuItem,
} from './TaskPairActionMenus.js';
import type { TaskPairCloseAction } from '@shared/task-pair-close.js';
import { canReserveTaskModeSwipeStart } from '../task-mode-swipe-gesture.js';
import { GlobalTaskBriefModal, type GlobalTaskBriefTab } from './GlobalTaskBriefModal.js';
import { TaskAuditVerdictStrip } from './TaskAuditVerdictStrip.js';
import { TaskModeQuickCiteBar, insertCitationIntoTextarea } from './TaskModeQuickCiteBar.js';
import {
  buildGlobalTaskGroupRows,
  buildGlobalTaskGroupTree,
  resolveGroupAncestorChain,
} from '../global-task-groups.js';
import { useAliases } from '../hooks/useAliases.js';
import { useMachines } from '../hooks/useMachines.js';
import { useOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { sessionIdentitySessionKey } from '@shared/session-identity.js';

const LIVE_OVERVIEW_MAX_SUMMARY_CHARACTERS = 280;

export type GlobalTaskStatusFilter = 'all' | 'attention' | 'working' | 'audit' | 'done';

export interface GlobalTaskModeViewProps {
  onExit: () => void;
  onJumpToSession: (serverId: string, sessionName: string, taskContext?: GlobalTaskJumpContext) => void;
  pinnedServerIds?: ReadonlySet<string>;
  pinnedSessionNames?: ReadonlySet<string>;
  serverOrder?: readonly string[];
  tabOrder?: readonly string[];
  proUnlocked?: boolean;
  initialGroupId?: string | null;
  onSwitchToWorkReports?: () => void;
}

type SelectedGroupScope = 'all' | 'mine' | { groupId: string };

interface TaskModeTargetSnapshot {
  serverId: string;
  serverName: string;
  sessionName: string;
  label: string;
  projectName: string;
  taskId?: string;
  taskTitle?: string;
  taskStatus?: string;
  mode: 'reply' | 'dispatch';
  initialText?: string;
}

interface PressTracker {
  key: string;
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  firedLongPress: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  cleanup?: () => void;
}

const LONG_PRESS_MS = 260;
const MOVE_CANCEL_PX = 12;
const SWIPE_START_DX_PX = -12;
const SWIPE_VERTICAL_SLOP_PX = 10;
const SWIPE_REVEAL_OFFSET_PX = -84;
const SWIPE_MIN_OFFSET_PX = -112;
const SWIPE_REVEAL_THRESHOLD_PX = 40;
const SWIPE_CONFIRM_THRESHOLD_PX = 88;
const TASK_MODE_PRO_GUIDE_DISMISSED_KEY = 'imcodes_task_mode_pro_guide_dismissed';

export const GLOBAL_TASK_TTS_MAX_AGE_MS = 2 * 60 * 1000;
export const GLOBAL_TASK_TTS_CLOCK_SKEW_MS = 30 * 1000;
export const GLOBAL_TASK_TTS_QUEUE_CAP = 64;

export type TaskMode24hStats = GlobalTaskWindowStats;

export interface TaskModeCardModelDisplay {
  label: string;
  title?: string;
}

/**
 * Format compact inline executor/auditor model names (last 2 segments via
 * `formatModelPresentation`) for the card meta bar, omitting auditor when none.
 */
export function formatTaskCardModels(
  executorModel?: string,
  auditorModel?: string,
  auditor?: string,
): TaskModeCardModelDisplay | null {
  const execRaw = executorModel?.trim();
  const audRaw = isNoAuditorSentinel(auditor) || isNoAuditorSentinel(auditorModel)
    ? undefined
    : auditorModel?.trim();
  const execLabel = execRaw ? formatModelPresentation(execRaw).label?.trim() || null : null;
  const audLabel = audRaw ? formatModelPresentation(audRaw).label?.trim() || null : null;
  if (!execLabel && !audLabel) return null;
  const label = execLabel && audLabel
    ? `${execLabel} / ${audLabel}`
    : (execLabel ?? audLabel)!;
  const fullParts = [execRaw, audRaw].filter((v): v is string => Boolean(v));
  return {
    label,
    ...(fullParts.length > 0 ? { title: fullParts.join(' / ') } : {}),
  };
}

function resolveEffectiveShareRole(
  rowRole?: GlobalTaskShareRole,
  fallbackRole?: GlobalTaskShareRole,
): GlobalTaskShareRole {
  return rowRole ?? fallbackRole ?? 'owner';
}

function canSendWithShareRole(role: GlobalTaskShareRole): boolean {
  return role === 'owner' || role === 'participant';
}

function canCloseWithShareRole(role: GlobalTaskShareRole): boolean {
  return role === 'owner';
}

/**
 * Compute compact 24h completion count & average duration for finished (`done`)
 * tasks. Excludes cancelled, >24h, and invalid/reversed timestamps cleanly.
 */
export function computeTaskMode24hStats(
  tasks: readonly GlobalTaskSummaryRow[],
  nowMs: number,
): TaskMode24hStats {
  return computeGlobalTaskCompletionStats(tasks, nowMs).h24;
}

const STATS_WINDOW_LABELS: ReadonlyArray<{ key: keyof GlobalTaskCompletionStats; label: string }> = [
  { key: 'h24', label: '24h' },
  { key: 'h48', label: '48h' },
  { key: 'w1', label: '1w' },
  { key: 'm1', label: '1m' },
];

function formatCompactStatDuration(ms: number | null, units: ElapsedDurationUnits): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return hours > 0 ? `${days}${units.day}${hours}${units.hour}` : `${days}${units.day}`;
  if (hours > 0) return minutes > 0 ? `${hours}${units.hour}${minutes}${units.minute}` : `${hours}${units.hour}`;
  if (minutes > 0) return seconds > 0 && minutes < 10 ? `${minutes}${units.minute}${seconds}${units.second}` : `${minutes}${units.minute}`;
  return `${seconds}${units.second}`;
}

function formatWindowStatToken(
  label: string,
  stat: GlobalTaskWindowStats,
  units: ElapsedDurationUnits,
): string {
  if (stat.completedCount <= 0) return `${label} 0`;
  const avg = formatCompactStatDuration(stat.avgDurationMs, units);
  return avg ? `${label} ${stat.completedCount}·${avg}` : `${label} ${stat.completedCount}`;
}

export interface QueuedTaskModeTtsItem {
  text: string;
  messageId: string;
  lang: string;
  eventTs: number;
  arrivalSeq: number;
}

export function compareTaskModeTtsItems(a: QueuedTaskModeTtsItem, b: QueuedTaskModeTtsItem): number {
  if (a.eventTs !== b.eventTs) return a.eventTs - b.eventTs;
  return a.arrivalSeq - b.arrivalSeq;
}

export function enqueueChronologicalTtsItems(
  queue: QueuedTaskModeTtsItem[],
  items: readonly QueuedTaskModeTtsItem[],
  cap: number = GLOBAL_TASK_TTS_QUEUE_CAP,
): void {
  if (items.length === 0) return;
  queue.push(...items);
  queue.sort(compareTaskModeTtsItems);
  if (queue.length > cap) {
    queue.splice(0, queue.length - cap);
  }
}

export function shouldAutoSpeakTaskUpdate(input: {
  row: GlobalTaskSummaryRow;
  prev: GlobalTaskSummaryRow | undefined;
  now: number;
  mountAt: number;
}): boolean {
  const { row, prev, now, mountAt } = input;
  const updatedAt = row.updatedAt;
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return false;
  }
  if (now - updatedAt > GLOBAL_TASK_TTS_MAX_AGE_MS) {
    return false;
  }
  if (!prev) {
    return updatedAt >= mountAt - GLOBAL_TASK_TTS_CLOCK_SKEW_MS;
  }
  if (updatedAt < (prev.updatedAt || 0)) {
    return false;
  }
  const prevFlags = new Set(prev.flags ?? []);
  const newBlocked = row.flags.includes('blocked') && !prevFlags.has('blocked');
  const newNeedsInput = row.flags.includes('needs_input') && !prevFlags.has('needs_input');
  const statusChanged = prev.status !== row.status || (row.status === 'rework' && row.round !== prev.round);
  return statusChanged || newBlocked || newNeedsInput;
}

export function shouldAutoSpeakBrainText(input: {
  eventTs: number;
  now: number;
  mountAt: number;
}): boolean {
  const { eventTs, now, mountAt } = input;
  if (typeof eventTs !== 'number' || !Number.isFinite(eventTs) || eventTs <= 0) {
    return false;
  }
  if (now - eventTs > GLOBAL_TASK_TTS_MAX_AGE_MS) {
    return false;
  }
  return eventTs >= mountAt - GLOBAL_TASK_TTS_CLOCK_SKEW_MS;
}

/**
 * 16px-legible task checklist glyph depicting two checked items and one active item.
 */
export function TaskModeGlyphIcon({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg
      class={className}
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path d="M3.5 6.5l2 2 4-4" />
      <path d="M12.5 6.5h8" />
      <path d="M3.5 12.5l2 2 4-4" />
      <path d="M12.5 12.5h8" />
      <circle cx="6.25" cy="18.5" r="1.75" />
      <path d="M12.5 18.5h6.5" />
    </svg>
  );
}

/**
 * Leaf subscriber button for the Task Mode entry badge so `global_tasks.*`
 * updates only re-render this button when attention/active counts change,
 * never the root `App()` component tree.
 */
export function GlobalTaskModeEntryButton({
  className,
  testId,
  badgeTestId,
  active,
  title,
  ariaLabel,
  onClick,
}: {
  className: string;
  testId: string;
  badgeTestId: string;
  active: boolean;
  title: string;
  ariaLabel: string;
  onClick: () => void;
}) {
  const [summary, setSummary] = useState<{ attentionCount: number; activeCount: number }>(() => {
    const tasks = globalTaskModeStore.getState().tasks;
    let attentionCount = 0;
    let activeCount = 0;
    for (const t of tasks) {
      if (t.isTerminal) continue;
      activeCount += 1;
      if (t.needsAttention) attentionCount += 1;
    }
    return { attentionCount, activeCount };
  });
  useEffect(() => {
    let prevTasks = globalTaskModeStore.getState().tasks;
    const sync = (tasks: readonly GlobalTaskSummaryRow[]) => {
      prevTasks = tasks as GlobalTaskSummaryRow[];
      let attentionCount = 0;
      let activeCount = 0;
      for (const t of tasks) {
        if (t.isTerminal) continue;
        activeCount += 1;
        if (t.needsAttention) attentionCount += 1;
      }
      setSummary((prev) => (
        prev.attentionCount === attentionCount && prev.activeCount === activeCount
          ? prev
          : { attentionCount, activeCount }
      ));
    };
    const unsubscribe = globalTaskModeStore.subscribe((next) => {
      if (next.tasks === prevTasks) return;
      sync(next.tasks);
    });
    const currentTasks = globalTaskModeStore.getState().tasks;
    if (currentTasks !== prevTasks) sync(currentTasks);
    return unsubscribe;
  }, []);
  const hasAttention = summary.attentionCount > 0;
  const badgeCount = hasAttention ? summary.attentionCount : summary.activeCount;
  return (
    <button
      type="button"
      class={`${className}${hasAttention ? ' is-attention' : ''}`}
      data-testid={testId}
      onClick={onClick}
      title={title}
      aria-label={ariaLabel}
      aria-pressed={active}
    >
      <TaskModeGlyphIcon size={16} />
      {badgeCount > 0 && (
        <span class="global-task-mode-badge" data-testid={badgeTestId}>
          {badgeCount}
        </span>
      )}
    </button>
  );
}

function ReplyGlyph({ size = 12 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <polyline points="9 14 4 9 9 4" />
      <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
    </svg>
  );
}

function MicGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" y1="19" x2="12" y2="23" />
      <line x1="8" y1="23" x2="16" y2="23" />
    </svg>
  );
}

function SpeakerGlyph({ active, size = 13 }: { active?: boolean; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
      {active ? (
        <>
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </>
      ) : (
        <>
          <line x1="22" y1="9" x2="16" y2="15" />
          <line x1="16" y1="9" x2="22" y2="15" />
        </>
      )}
    </svg>
  );
}

function matchesTaskFilter(task: GlobalTaskSummaryRow, filter: GlobalTaskStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'done') return task.isTerminal;
  if (task.isTerminal) return false;
  if (filter === 'attention') {
    return task.needsAttention || task.status === 'awaiting_brain_decision';
  }
  if (filter === 'audit') {
    return task.status === 'in_audit' || task.status === 'awaiting_audit' || task.status === 'passed';
  }
  // 'working': active non-audit non-attention execution states
  return !task.needsAttention
    && task.status !== 'awaiting_brain_decision'
    && task.status !== 'in_audit'
    && task.status !== 'awaiting_audit'
    && task.status !== 'passed';
}

function resolveStatusTone(task: GlobalTaskSummaryRow): string {
  if (task.isTerminal) return 'terminal';
  if (task.needsAttention || task.status === 'awaiting_brain_decision' || task.status === 'rework') {
    return 'attention';
  }
  if (task.status === 'in_audit' || task.status === 'awaiting_audit' || task.status === 'passed') {
    return 'audit';
  }
  if (
    task.status === 'queued'
    || task.status === 'paused'
    || task.scheduling?.manual
    || (task.scheduling?.dependsOn?.length ?? 0) > 0
    || (task.scheduling?.hiddenDependencyCount ?? 0) > 0
  ) {
    return 'queued';
  }
  return 'working';
}

function formatUpdatedRelative(ts: number, locale: string): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Date(ts).toLocaleTimeString(locale || undefined, {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

type TaskSummarySlotKind = 'audit' | 'live' | 'brain';

interface RetainedSlotSummary {
  key: string;
  summary: string;
  rawText: string;
  round?: number;
}

function taskSummarySlotKey(serverId: string, taskId: string, slot: TaskSummarySlotKind): string {
  return `${taskKey(serverId, taskId)}\u001f${slot}`;
}

interface DisplayedTaskSummaryRequest {
  key: string;
  args: NativeProTaskSummaryArgs;
  sourceCardKeys: ReadonlyArray<string>;
  slotKeys: ReadonlyArray<string>;
}

function normalizeBrainAttributionText(value: string | undefined | null): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function doesBrainEventMatchTask(
  eventText: string,
  task: Pick<GlobalTaskSummaryRow, 'taskId' | 'title'>,
): boolean {
  const normalizedText = normalizeBrainAttributionText(eventText);
  if (!normalizedText) return false;
  const cleanTaskId = task.taskId.trim().toLowerCase();
  if (cleanTaskId) {
    const escapedId = cleanTaskId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^a-z0-9_])${escapedId}(?=$|[^a-z0-9_])`, 'i').test(normalizedText)) {
      return true;
    }
  }
  const cleanTitle = normalizeBrainAttributionText(task.title);
  if (!cleanTitle) return false;
  // Require enough signal so generic short titles cannot false-match unrelated cards.
  const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(cleanTitle);
  const minLen = hasCjk ? 3 : 6;
  if (cleanTitle.length < minLen) return false;
  return normalizedText.includes(cleanTitle);
}

/**
 * Attribute each Brain session's latest reply to at most one matching task card so
 * unrelated tasks sharing a project Brain never display cross-talk ("窜台") previews.
 */
function buildAttributedBrainEventsByTaskKey(
  allTasks: readonly GlobalTaskSummaryRow[],
  latestBrainTexts?: Readonly<Record<string, GlobalTaskBrainTextEvent>>,
  mutedServerIds?: ReadonlySet<string>,
  mutedProjectKeys?: ReadonlySet<string>,
): Map<string, GlobalTaskBrainTextEvent> {
  const result = new Map<string, GlobalTaskBrainTextEvent>();
  if (!latestBrainTexts || allTasks.length === 0) return result;

  const tasksByBrain = new Map<string, GlobalTaskSummaryRow[]>();
  for (const task of allTasks) {
    if (!task.brainSession || mutedServerIds?.has(task.serverId)) continue;
    const bKey = brainKey(task.serverId, task.brainSession);
    if (mutedProjectKeys?.has(bKey)) continue;
    const list = tasksByBrain.get(bKey);
    if (list) list.push(task);
    else tasksByBrain.set(bKey, [task]);
  }

  for (const [bKey, brainTasks] of tasksByBrain.entries()) {
    const event = latestBrainTexts[bKey];
    if (!event?.text?.trim()) continue;
    const matched = brainTasks.filter((t) => doesBrainEventMatchTask(event.text, t));
    if (matched.length === 1) {
      const target = matched[0]!;
      result.set(taskKey(target.serverId, target.taskId), event);
      continue;
    }
    if (matched.length > 1) {
      continue;
    }
    // Only fall back when this Brain group truly has a single task overall so finishing one sibling
    // never re-attributes an old unmatched Brain reply onto the remaining active card.
    if (brainTasks.length === 1) {
      const target = brainTasks[0]!;
      result.set(taskKey(target.serverId, target.taskId), event);
    }
  }
  return result;
}

function buildBrainPreviewSummaryArgs(
  task: Pick<GlobalTaskSummaryRow, 'serverId' | 'brainSession'>,
  rawText: string,
  locale: string,
): NativeProTaskSummaryArgs {
  const cleanServerId = typeof task.serverId === 'string' ? task.serverId.trim() : '';
  const cleanBrain = typeof task.brainSession === 'string' ? task.brainSession.trim() : '';
  return {
    taskId: `brain:${cleanServerId}:${cleanBrain}`,
    title: '',
    rawText,
    locale,
  };
}

function shouldShowTaskLiveSummary(
  task: Pick<GlobalTaskSummaryRow, 'status' | 'round' | 'flags' | 'liveSummary' | 'lastAudit'>,
): boolean {
  const live = task.liveSummary?.trim();
  if (!live) return false;
  if (!task.lastAudit) return true;
  if (
    (task.flags.includes('blocked') || task.flags.includes('needs_input') || task.status === 'awaiting_brain_decision')
    && live !== task.lastAudit.summary
  ) {
    return true;
  }
  if (
    (task.status === 'working' || (task.status === 'in_audit' && (task.lastAudit.round ?? task.round) !== task.round))
    && live !== task.lastAudit.summary
  ) {
    return true;
  }
  return false;
}

function isTaskBlockedOrNeedsDecision(
  task: Pick<GlobalTaskSummaryRow, 'status' | 'flags'>,
): boolean {
  return task.flags.includes('blocked')
    || task.flags.includes('needs_input')
    || task.status === 'awaiting_brain_decision';
}

function resolveVisibleCardSecondarySummarySlots(
  task: Pick<GlobalTaskSummaryRow, 'status' | 'round' | 'flags' | 'liveSummary' | 'lastAudit'>,
  latestBrainEvent?: GlobalTaskBrainTextEvent,
  renderedAuditText?: string,
): { showLive: boolean; showBrain: boolean } {
  const rawLive = task.liveSummary?.trim() ?? '';
  const hasVisibleLive = shouldShowTaskLiveSummary(task)
    && rawLive.length > 0
    && (!renderedAuditText || rawLive !== renderedAuditText.trim())
    && (!task.lastAudit?.summary || rawLive !== task.lastAudit.summary.trim());
  const hasVisibleBrain = Boolean(latestBrainEvent?.text?.trim());

  if (isTaskBlockedOrNeedsDecision(task) && hasVisibleLive) {
    return { showLive: true, showBrain: false };
  }
  if (hasVisibleBrain) {
    return { showLive: false, showBrain: true };
  }
  if (hasVisibleLive) {
    return { showLive: true, showBrain: false };
  }
  return { showLive: false, showBrain: false };
}

function resolveTaskPrimarySummarySlotAndArgs(
  task: GlobalTaskSummaryRow,
  locale: string,
  attributedBrainEvent?: GlobalTaskBrainTextEvent,
): { slot: TaskSummarySlotKind; args: NativeProTaskSummaryArgs } | null {
  const secondary = resolveVisibleCardSecondarySummarySlots(task, attributedBrainEvent);
  if (secondary.showLive && task.liveSummary?.trim()) {
    return {
      slot: 'live',
      args: {
        taskId: task.taskId,
        title: task.title,
        rawText: task.liveSummary,
        status: task.status,
        round: task.round,
        locale,
      },
    };
  }
  if (secondary.showBrain && attributedBrainEvent?.text?.trim()) {
    return {
      slot: 'brain',
      args: buildBrainPreviewSummaryArgs(task, attributedBrainEvent.text, locale),
    };
  }
  const auditArgs = buildTaskAuditSummaryArgs(task, locale);
  if (auditArgs) {
    return { slot: 'audit', args: auditArgs };
  }
  return null;
}

function buildTaskAuditSummaryArgs(
  task: Pick<GlobalTaskSummaryRow, 'taskId' | 'title' | 'status' | 'round' | 'lastAudit'>,
  locale: string,
): NativeProTaskSummaryArgs | null {
  const summary = task.lastAudit?.summary?.trim();
  if (!summary) return null;
  return {
    taskId: task.taskId,
    title: task.title,
    rawText: summary,
    status: task.status,
    round: task.lastAudit?.round ?? task.round,
    locale,
  };
}

function buildUnresolvedReworkOverviewDetail(
  task: Pick<GlobalTaskSummaryRow, 'lastAudit'>,
  auditReasonText: string,
  secondaryText: string,
): string | null {
  const audit = task.lastAudit;
  if (!audit || audit.verb !== 'REWORK') return null;
  const p0Count = typeof audit.counts?.p0 === 'number' && Number.isFinite(audit.counts.p0)
    ? Math.max(0, Math.floor(audit.counts.p0))
    : 0;
  const blockingCount = typeof audit.blockingCount === 'number' && Number.isFinite(audit.blockingCount)
    ? Math.max(0, Math.floor(audit.blockingCount))
    : 0;
  if (p0Count <= 0 && blockingCount <= 0) return null;

  let prefix: string;
  if (p0Count > 0) {
    prefix = `P0×${p0Count} REWORK`;
  } else {
    const blockingTags = Array.isArray(audit.blocking)
      ? audit.blocking.map((b) => String(b).trim()).filter(Boolean)
      : [];
    const scopeTag = blockingTags.length > 0
      ? (blockingTags.some((b) => b.toUpperCase() === 'P0') ? blockingTags.join('/') : `P0/${blockingTags.join('/')}`)
      : 'P0';
    prefix = `${scopeTag}-blocking×${blockingCount} REWORK`;
  }

  const cleanReason = auditReasonText.trim();
  const p0Part = cleanReason ? `${prefix}: ${cleanReason}` : prefix;
  const cleanSecondary = secondaryText.trim();
  if (cleanSecondary && cleanSecondary !== cleanReason && !cleanSecondary.includes(cleanReason)) {
    return `${p0Part} | ${cleanSecondary}`;
  }
  return p0Part;
}

function buildQueuedTaskWaitDetail(
  task: GlobalTaskSummaryRow,
  tasksByServer: {
    byServer: ReadonlyMap<string, ReadonlyMap<string, GlobalTaskSummaryRow>>;
    titlesByServer: ReadonlyMap<string, ReadonlyMap<string, string>>;
  },
  tr: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const sched = resolveTaskSchedulingDisplay(task, tasksByServer);
  const waitParts: string[] = [];
  if (sched.pendingDepTitlesText) {
    waitParts.push(tr('taskPair.waiting_for_tasks', { tasks: sched.pendingDepTitlesText }));
  }
  if (task.scheduling?.manual || task.status === 'paused') {
    waitParts.push(tr('taskPair.status.paused'));
  }
  if (sched.waitNote) {
    waitParts.push(sched.waitNote);
  }
  if (waitParts.length === 0) {
    if ((task.scheduling?.hiddenDependencyCount ?? 0) > 0) {
      waitParts.push(tr('taskPair.status.waiting_dependencies'));
    } else {
      waitParts.push(tr('taskPair.status.queued'));
    }
  }
  return waitParts.join(' · ');
}

function resolveRetainedAuditReasonSummary(
  task: GlobalTaskSummaryRow,
  locale: string,
  proSummaries: Readonly<Record<string, string>>,
  retainedBySlot?: Readonly<Record<string, RetainedSlotSummary>>,
): string | undefined {
  const auditArgs = buildTaskAuditSummaryArgs(task, locale);
  if (!auditArgs) return undefined;
  const auditFp = buildTaskSummaryFingerprint(auditArgs);
  const exact = proSummaries[auditFp] ?? getCachedNativeProTaskSummary(auditArgs) ?? undefined;
  if (exact) return exact;
  if (retainedBySlot) {
    const retainedAudit = retainedBySlot[taskSummarySlotKey(task.serverId, task.taskId, 'audit')];
    if (
      retainedAudit?.summary
      && retainedAudit.rawText === auditArgs.rawText
      && retainedAudit.round === auditArgs.round
    ) {
      return retainedAudit.summary;
    }
  }
  return undefined;
}

function enrichLiveOverviewItemsWithCardSummaries(
  tasks: readonly GlobalTaskSummaryRow[],
  baseItems: ReadonlyArray<NativeProLiveOverviewItemInput>,
  locale: string,
  proSummaries: Readonly<Record<string, string>>,
  attributedBrainEvents: ReadonlyMap<string, GlobalTaskBrainTextEvent>,
  retainedBySlot?: Readonly<Record<string, RetainedSlotSummary>>,
  queuedWaitDetailsByKey?: ReadonlyMap<string, string>,
): NativeProLiveOverviewItemInput[] {
  const tasksByKey = new Map<string, GlobalTaskSummaryRow>();
  for (const task of tasks) {
    tasksByKey.set(taskKey(task.serverId, task.taskId), task);
  }
  return baseItems.map((item) => {
    const task = item.key ? tasksByKey.get(item.key) : undefined;
    if (!task) return item;

    const auditAiText = resolveRetainedAuditReasonSummary(task, locale, proSummaries, retainedBySlot);
    const auditFallback = task.lastAudit?.summary?.trim()
      ? (cleanGlobalTaskCardSummary(task.lastAudit.summary) || task.lastAudit.summary.trim())
      : '';
    const auditReason = auditAiText?.trim() || auditFallback;

    if (item.stage === LIVE_ACTIVITY_STAGE_QUEUED) {
      const waitDetail = (item.key ? queuedWaitDetailsByKey?.get(item.key) : undefined) ?? item.detail ?? '';
      const reworkRaw = buildUnresolvedReworkOverviewDetail(task, auditReason, waitDetail);
      if (!reworkRaw) return item;
      return {
        ...item,
        rawText: reworkRaw,
      };
    }

    const attributed = attributedBrainEvents.get(taskKey(task.serverId, task.taskId));
    const primary = resolveTaskPrimarySummarySlotAndArgs(task, locale, attributed);
    let primaryAiText: string | undefined;
    if (primary) {
      const primaryFp = buildTaskSummaryFingerprint(primary.args);
      primaryAiText = proSummaries[primaryFp] ?? getCachedNativeProTaskSummary(primary.args) ?? undefined;
      if (!primaryAiText && retainedBySlot) {
        const retained = retainedBySlot[taskSummarySlotKey(task.serverId, task.taskId, primary.slot)];
        if (retained?.summary) {
          if (primary.slot === 'audit') {
            if (retained.rawText === primary.args.rawText.trim() && retained.round === primary.args.round) {
              primaryAiText = retained.summary;
            }
          } else if (retained.summary !== retained.rawText || retained.rawText === primary.args.rawText.trim()) {
            primaryAiText = retained.summary;
          }
        }
      }
    }

    const secondary = resolveVisibleCardSecondarySummarySlots(task, attributed);
    const liveTextForRework = secondary.showLive
      ? (primaryAiText?.trim() || task.liveSummary?.trim() || '')
      : secondary.showBrain
        ? (primaryAiText?.trim() || attributed?.text?.trim() || '')
        : '';
    const reworkRaw = buildUnresolvedReworkOverviewDetail(task, auditReason, liveTextForRework);
    if (reworkRaw) {
      return {
        ...item,
        ...(auditAiText || primaryAiText ? { rawText: reworkRaw } : {}),
      };
    }

    if (!primaryAiText?.trim()) return item;
    return {
      ...item,
      rawText: primaryAiText.trim(),
    };
  });
}

interface ResolvedTaskSchedulingDisplay {
  pendingDepTitlesText: string;
  doneDepTitlesText: string;
  waitNote: string;
}

function resolveTaskSchedulingDisplay(
  task: GlobalTaskSummaryRow,
  tasksByServer: {
    byServer: ReadonlyMap<string, ReadonlyMap<string, GlobalTaskSummaryRow>>;
    titlesByServer: ReadonlyMap<string, ReadonlyMap<string, string>>;
  },
): ResolvedTaskSchedulingDisplay {
  const waitScheduling = !task.isTerminal ? task.scheduling : undefined;
  const depIds = waitScheduling?.dependsOn ?? [];
  const serverTasks = tasksByServer.byServer.get(task.serverId);
  const serverTitles = tasksByServer.titlesByServer.get(task.serverId);
  const completedDepSet = new Set(waitScheduling?.completedDepIds ?? []);
  const pendingDepIds: string[] = [];
  const doneDepIds: string[] = [];
  for (const depId of depIds) {
    const depTask = serverTasks?.get(depId);
    // Authoritative same-server row takes precedence; fall back to completedDepIds when aged out of snapshot window.
    // Only Brain-accepted 'done' satisfies a dependency (never 'passed' or 'cancelled').
    const isDone = depTask ? depTask.status === 'done' : completedDepSet.has(depId);
    if (isDone) {
      doneDepIds.push(depId);
    } else {
      pendingDepIds.push(depId);
    }
  }
  return {
    pendingDepTitlesText: pendingDepIds.length > 0
      ? formatTaskPairDependencyTasks(pendingDepIds, serverTitles, waitScheduling?.dependencyTitles)
      : '',
    doneDepTitlesText: doneDepIds.length > 0
      ? formatTaskPairDependencyTasks(doneDepIds, serverTitles, waitScheduling?.dependencyTitles)
      : '',
    waitNote: waitScheduling?.note?.trim() ?? '',
  };
}

function pickActiveFirstKeys(
  orderedKeys: readonly string[],
  activeKeySet: ReadonlySet<string>,
  limit: number = MAX_NATIVE_PRO_ACTIVE_ITEMS,
): Set<string> {
  const next = new Set<string>();
  for (const k of orderedKeys) {
    if (activeKeySet.has(k)) {
      next.add(k);
      if (next.size >= limit) return next;
    }
  }
  for (const k of orderedKeys) {
    if (!activeKeySet.has(k)) {
      next.add(k);
      if (next.size >= limit) return next;
    }
  }
  return next;
}

function collectDisplayedTaskSummaryRequests(
  tasks: readonly GlobalTaskSummaryRow[],
  locale: string,
  attributedBrainEvents?: ReadonlyMap<string, GlobalTaskBrainTextEvent>,
): DisplayedTaskSummaryRequest[] {
  const items: DisplayedTaskSummaryRequest[] = [];
  const byKey = new Map<string, {
    args: NativeProTaskSummaryArgs;
    sourceCardKeys: Set<string>;
    slotKeys: Set<string>;
  }>();
  const pushArgs = (args: NativeProTaskSummaryArgs, cardKey: string, slotKey: string) => {
    if (!args.rawText || !args.rawText.trim()) return;
    const key = buildTaskSummaryFingerprint(args);
    const existing = byKey.get(key);
    if (existing) {
      existing.sourceCardKeys.add(cardKey);
      existing.slotKeys.add(slotKey);
      return;
    }
    byKey.set(key, {
      args,
      sourceCardKeys: new Set<string>([cardKey]),
      slotKeys: new Set<string>([slotKey]),
    });
  };
  for (const task of tasks) {
    const cardKey = taskKey(task.serverId, task.taskId);
    const auditArgs = buildTaskAuditSummaryArgs(task, locale);
    if (auditArgs) {
      pushArgs(auditArgs, cardKey, taskSummarySlotKey(task.serverId, task.taskId, 'audit'));
    }
    const attributedBrainEvent = attributedBrainEvents?.get(cardKey);
    const secondary = resolveVisibleCardSecondarySummarySlots(task, attributedBrainEvent);
    if (secondary.showLive && task.liveSummary) {
      pushArgs({
        taskId: task.taskId,
        title: task.title,
        rawText: task.liveSummary,
        status: task.status,
        round: task.round,
        locale,
      }, cardKey, taskSummarySlotKey(task.serverId, task.taskId, 'live'));
    }
    if (secondary.showBrain && attributedBrainEvent?.text) {
      pushArgs(
        buildBrainPreviewSummaryArgs(task, attributedBrainEvent.text, locale),
        cardKey,
        taskSummarySlotKey(task.serverId, task.taskId, 'brain'),
      );
    }
  }
  for (const [key, entry] of byKey.entries()) {
    items.push({
      key,
      args: entry.args,
      sourceCardKeys: Array.from(entry.sourceCardKeys),
      slotKeys: Array.from(entry.slotKeys),
    });
  }
  return items;
}

interface ResolvedTaskCardSummary {
  text: string;
  isAi: boolean;
}

function resolveTaskCardSummaryDisplay(
  args: NativeProTaskSummaryArgs,
  proSummaries: Readonly<Record<string, string>>,
  proUnlocked = true,
  retainedSlotSummary?: string,
): ResolvedTaskCardSummary {
  if (proUnlocked) {
    const key = buildTaskSummaryFingerprint(args);
    const aiText = getCachedNativeProTaskSummary(args) ?? proSummaries[key];
    if (aiText) return { text: aiText, isAi: true };
    if (retainedSlotSummary) return { text: retainedSlotSummary, isAi: true };
  }
  return { text: cleanGlobalTaskCardSummary(args.rawText), isAi: false };
}

function syncVisibleTaskSummaries(
  prev: Readonly<Record<string, string>>,
  requests: ReadonlyArray<DisplayedTaskSummaryRequest>,
  proUnlocked: boolean,
): Record<string, string> {
  if (!proUnlocked || !isNativeProTaskSummarySupported() || requests.length === 0) {
    return Object.keys(prev).length === 0 ? (prev as Record<string, string>) : {};
  }
  const next: Record<string, string> = {};
  let count = 0;
  for (const { key, args } of requests) {
    const value = getCachedNativeProTaskSummary(args) ?? prev[key];
    if (value !== null && value !== undefined) {
      next[key] = value;
      count += 1;
      if (count >= TASK_SUMMARY_CACHE_MAX) break;
    }
  }
  const prevKeys = Object.keys(prev);
  if (prevKeys.length === count && Object.keys(next).every((k) => prev[k] === next[k])) {
    return prev as Record<string, string>;
  }
  return next;
}

function upsertVisibleTaskSummary(
  prev: Readonly<Record<string, string>>,
  key: string,
  summary: string,
  activeKeys: ReadonlySet<string>,
): Record<string, string> {
  if (!activeKeys.has(key)) return prev as Record<string, string>;
  if (prev[key] === summary) return prev as Record<string, string>;
  const next: Record<string, string> = {};
  for (const existingKey of Object.keys(prev)) {
    if (existingKey !== key && activeKeys.has(existingKey)) {
      next[existingKey] = prev[existingKey]!;
    }
  }
  const keys = Object.keys(next);
  while (keys.length >= TASK_SUMMARY_CACHE_MAX) {
    const oldest = keys.shift();
    if (oldest !== undefined) delete next[oldest];
  }
  next[key] = summary;
  return next;
}

function retainedSlotEntriesEqual(a: RetainedSlotSummary | undefined, b: RetainedSlotSummary | undefined): boolean {
  if (!a || !b) return a === b;
  return a.key === b.key && a.summary === b.summary && a.rawText === b.rawText && a.round === b.round;
}

function trimRetainedSlotRecord(record: Record<string, RetainedSlotSummary>): Record<string, RetainedSlotSummary> {
  const keys = Object.keys(record);
  if (keys.length <= TASK_SUMMARY_CACHE_MAX) return record;
  const trimmed: Record<string, RetainedSlotSummary> = {};
  const keepFrom = keys.length - TASK_SUMMARY_CACHE_MAX;
  for (let i = keepFrom; i < keys.length; i += 1) {
    const k = keys[i]!;
    trimmed[k] = record[k]!;
  }
  return trimmed;
}

function syncRetainedSlotSummaries(
  prev: Readonly<Record<string, RetainedSlotSummary>>,
  validSlotKeys: ReadonlySet<string>,
  requests: ReadonlyArray<DisplayedTaskSummaryRequest>,
  currentSummaries: Readonly<Record<string, string>>,
  proUnlocked: boolean,
): Record<string, RetainedSlotSummary> {
  if (!proUnlocked || !isNativeProTaskSummarySupported() || validSlotKeys.size === 0) {
    return Object.keys(prev).length === 0 ? (prev as Record<string, RetainedSlotSummary>) : {};
  }
  const next: Record<string, RetainedSlotSummary> = {};
  for (const slotKey of Object.keys(prev)) {
    if (validSlotKeys.has(slotKey)) {
      next[slotKey] = prev[slotKey]!;
    }
  }
  for (const req of requests) {
    const summary = getCachedNativeProTaskSummary(req.args) ?? currentSummaries[req.key];
    if (!summary) continue;
    const entry: RetainedSlotSummary = {
      key: req.key,
      summary,
      rawText: req.args.rawText.trim(),
      round: req.args.round,
    };
    for (const slotKey of req.slotKeys) {
      if (validSlotKeys.has(slotKey)) {
        next[slotKey] = entry;
      }
    }
  }
  const bounded = trimRetainedSlotRecord(next);
  const prevKeys = Object.keys(prev);
  const boundedKeys = Object.keys(bounded);
  if (
    prevKeys.length === boundedKeys.length
    && boundedKeys.every((k) => retainedSlotEntriesEqual(prev[k], bounded[k]))
  ) {
    return prev as Record<string, RetainedSlotSummary>;
  }
  return bounded;
}

function upsertRetainedSlotSummaries(
  prev: Readonly<Record<string, RetainedSlotSummary>>,
  slotKeys: ReadonlyArray<string>,
  requestKey: string,
  args: NativeProTaskSummaryArgs,
  summary: string,
  validSlotKeys: ReadonlySet<string>,
): Record<string, RetainedSlotSummary> {
  const targetSlots = slotKeys.filter((sk) => validSlotKeys.has(sk));
  if (targetSlots.length === 0) return prev as Record<string, RetainedSlotSummary>;
  const entry: RetainedSlotSummary = {
    key: requestKey,
    summary,
    rawText: args.rawText.trim(),
    round: args.round,
  };
  if (targetSlots.every((sk) => retainedSlotEntriesEqual(prev[sk], entry))) {
    return prev as Record<string, RetainedSlotSummary>;
  }
  const next: Record<string, RetainedSlotSummary> = {};
  const targetSet = new Set(targetSlots);
  for (const existingKey of Object.keys(prev)) {
    if (!targetSet.has(existingKey) && validSlotKeys.has(existingKey)) {
      next[existingKey] = prev[existingKey]!;
    }
  }
  for (const sk of targetSlots) {
    next[sk] = entry;
  }
  return trimRetainedSlotRecord(next);
}

function requestHasRetainedForAllSlots(
  req: DisplayedTaskSummaryRequest,
  retained: Readonly<Record<string, RetainedSlotSummary>>,
): boolean {
  return req.slotKeys.length > 0 && req.slotKeys.every((sk) => Boolean(retained[sk]?.summary));
}

function StatusFilterIcon({ filter }: { filter: GlobalTaskStatusFilter }) {
  switch (filter) {
    case 'attention':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      );
    case 'working':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
        </svg>
      );
    case 'audit':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'done':
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="9" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      );
    case 'all':
    default:
      return (
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="12 2 2 7 12 12 22 7 12 2" />
          <polyline points="2 12 12 17 22 12" />
          <polyline points="2 17 12 22 22 17" />
        </svg>
      );
  }
}

export function GlobalTaskModeView({
  onExit,
  onJumpToSession,
  pinnedServerIds,
  pinnedSessionNames,
  serverOrder,
  tabOrder,
  proUnlocked: proUnlockedProp,
  initialGroupId,
}: GlobalTaskModeViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage || i18n?.language || (typeof document !== 'undefined' ? document.documentElement?.lang : '') || 'en';
  const proUnlocked = useNativeProUnlocked(proUnlockedProp);
  const proUnlockedRef = useRef(proUnlocked);
  proUnlockedRef.current = proUnlocked;
  const nativeProSupported = hasNativeProPlugin();
  const showProHeaderBtn = nativeProSupported || proUnlocked;
  const [proGuideDismissed, setProGuideDismissed] = useState<boolean>(() => {
    try {
      return typeof sessionStorage !== 'undefined' && sessionStorage.getItem(TASK_MODE_PRO_GUIDE_DISMISSED_KEY) === '1';
    } catch {
      return false;
    }
  });

  const [state, setState] = useState<GlobalTaskModeState>(() => globalTaskModeStore.getState());
  useEffect(() => {
    if (!state.loading || state.tasks.length > 0 || state.error !== null) {
      markFirstContentReady();
    }
  }, [state.loading, state.tasks.length, state.error]);
  const [statusFilter, setStatusFilter] = useState<GlobalTaskStatusFilter>('all');
  const [orgDeptFilterId, setOrgDeptFilterId] = useState<string>('all');
  const orgUnitsState = useOrgUnitsSnapshot();
  const orgUnitsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const u of orgUnitsState.units) map.set(u.id, u.name);
    return map;
  }, [orgUnitsState.units]);
  const resolveTaskDept = useCallback((task: GlobalTaskSummaryRow): { id: string; name: string } | null => {
    if (orgUnitsState.units.length === 0) return null;
    const sessionKey = task.brainSession ? sessionIdentitySessionKey(task.serverId, task.brainSession) : '';
    const sessionBinding = sessionKey
      ? orgUnitsState.bindings.find((b) => b.targetType === 'session' && b.targetKey === sessionKey)
      : undefined;
    if (sessionBinding) {
      const name = orgUnitsById.get(sessionBinding.unitId);
      if (name) return { id: sessionBinding.unitId, name };
    }
    if (task.projectName) {
      const projBinding = orgUnitsState.bindings.find(
        (b) => b.targetType === 'project' && b.targetKey === task.projectName,
      );
      if (projBinding) {
        const name = orgUnitsById.get(projBinding.unitId);
        if (name) return { id: projBinding.unitId, name };
      }
    }
    return null;
  }, [orgUnitsById, orgUnitsState.bindings, orgUnitsState.units.length]);
  const [selectedGroupScope, setSelectedGroupScope] = useState<SelectedGroupScope>(() => {
    const init = initialGroupId?.trim();
    return init ? { groupId: init } : 'all';
  });
  const prevInitialGroupIdRef = useRef<string | null | undefined>(initialGroupId);
  const pendingInitialGroupUnmuteRef = useRef<string | null>(initialGroupId?.trim() || null);
  useEffect(() => {
    if (prevInitialGroupIdRef.current !== initialGroupId) {
      prevInitialGroupIdRef.current = initialGroupId;
      const init = initialGroupId?.trim();
      pendingInitialGroupUnmuteRef.current = init || null;
      setSelectedGroupScope(init ? { groupId: init } : 'all');
    }
  }, [initialGroupId]);
  const [finishedExpanded, setFinishedExpanded] = useState(true);
  const [proSummaries, setProSummaries] = useState<Record<string, string>>({});
  const [retainedProSummariesBySlot, setRetainedProSummariesBySlot] = useState<Record<string, RetainedSlotSummary>>({});
  const [liveOverview, setLiveOverview] = useState<{ key: string; enrichedKey: string; summary: string } | null>(null);
  const [overviewRefreshing, setOverviewRefreshing] = useState(false);
  const proSummariesRef = useRef<Record<string, string>>({});
  proSummariesRef.current = proSummaries;
  const retainedProSummariesBySlotRef = useRef<Record<string, RetainedSlotSummary>>({});
  retainedProSummariesBySlotRef.current = retainedProSummariesBySlot;
  const liveOverviewRef = useRef<{ key: string; enrichedKey: string; summary: string } | null>(null);
  liveOverviewRef.current = liveOverview;
  const activeSummaryKeysRef = useRef<Set<string>>(new Set());
  const settledSummaryKeysRef = useRef<Set<string>>(new Set());
  const validRetainedSlotKeysRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);
  const cardPumpTokenRef = useRef<object | null>(null);
  const cardPumpDirtyRef = useRef(false);
  const cardTriedThisPassRef = useRef<Set<string>>(new Set());
  const cardInFlightRef = useRef<{
    key: string;
    priority: NativeProSummaryPriority;
    sourceCardKeys: ReadonlyArray<string>;
    slotKeys: ReadonlyArray<string>;
    abortController: AbortController;
  } | null>(null);
  const overviewPumpTokenRef = useRef<object | null>(null);
  const overviewTriedEnrichedKeyRef = useRef('');
  const cardSummaryCommitSeqRef = useRef(0);
  const lastOverviewLaunchCommitSeqRef = useRef(-1);
  const overviewInFlightRef = useRef<{
    baseKey: string;
    enrichedKey: string;
    nativeStarted: boolean;
    abortController: AbortController;
  } | null>(null);
  const boardBodyRef = useRef<HTMLDivElement>(null);
  const overviewSlotRef = useRef<HTMLDivElement>(null);
  const viewportGenerationRef = useRef(0);
  const summaryRequestGenerationRef = useRef(0);
  const overviewViewportGenerationRef = useRef(0);
  const overviewRequestGenerationRef = useRef(0);
  const prevMeasurementSignatureRef = useRef('');
  const latestVisibleCardKeysRef = useRef<ReadonlySet<string> | null>(null);
  const latestOverviewCardKeysRef = useRef<ReadonlySet<string> | null>(null);
  const latestSummarySignatureRef = useRef('');
  const latestLiveOverviewKeyRef = useRef('');
  const prevOverviewSlotHeightRef = useRef<number | null>(null);
  const skippedOverviewShiftRef = useRef(false);
  const ownBannerShiftRef = useRef<{
    scrollTop: number;
    scrollHeight: number;
    bodyBottom: number;
    bodyWidth: number;
    expiresAt: number;
  } | null>(null);
  const [summaryViewportState, setSummaryViewportState] = useState<{
    signature: string;
    mode: 'unmeasured' | 'fallback' | 'viewport';
    visibleKeys: ReadonlySet<string>;
  }>({
    signature: '',
    mode: 'unmeasured',
    visibleKeys: new Set<string>(),
  });
  const [overviewViewportState, setOverviewViewportState] = useState<{
    signature: string;
    mode: 'unmeasured' | 'fallback' | 'viewport';
    visibleKeys: ReadonlySet<string>;
  }>({
    signature: '',
    mode: 'unmeasured',
    visibleKeys: new Set<string>(),
  });
  const [expandedTaskKeys, setExpandedTaskKeys] = useState<Set<string>>(() => new Set());
  const [serverMenuOpen, setServerMenuOpen] = useState(false);
  const [expandedServerFilterIds, setExpandedServerFilterIds] = useState<Set<string>>(() => new Set());

  const [ttsAutoRead, setTtsAutoRead] = useState<boolean>(() => getTtsAutoReadEnabled());
  const [ttsState, setTtsState] = useState<TtsPlaybackState>(() => getTtsState());
  const [ttsSettingsOpen, setTtsSettingsOpen] = useState(false);
  const ttsControlRef = useRef<HTMLDivElement>(null);
  const serverFilterRef = useRef<HTMLDivElement>(null);
  const serverFilterBtnRef = useRef<HTMLButtonElement>(null);
  const [serverMenuTop, setServerMenuTop] = useState<number | null>(null);

  const { aliases: aliasAll, loaded: aliasLoaded, error: aliasError, refetch: refetchAliases } = useAliases();
  const { machines: machineAll, loaded: machineLoaded, error: machineError } = useMachines();

  const [composerTarget, setComposerTarget] = useState<TaskModeTargetSnapshot | null>(null);
  const [composerDraft, setComposerDraft] = useState('');
  const [composerSending, setComposerSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement>(null);

  const [voiceTarget, setVoiceTarget] = useState<TaskModeTargetSnapshot | null>(null);

  const [addModalOpen, setAddModalOpen] = useState(false);
  const [addServerId, setAddServerId] = useState('');
  const [addSessionName, setAddSessionName] = useState('');
  const [addMessage, setAddMessage] = useState('');
  const [addSending, setAddSending] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const addTextareaRef = useRef<HTMLTextAreaElement>(null);

  const [revealedSwipeKey, setRevealedSwipeKey] = useState<string | null>(null);
  const [draggingSwipe, setDraggingSwipe] = useState<{ key: string; offset: number } | null>(null);
  const [cardContextMenu, setCardContextMenu] = useState<{ task: GlobalTaskSummaryRow; x: number; y: number } | null>(null);
  const [closeConfirmTarget, setCloseConfirmTarget] = useState<TaskPairCloseConfirmTarget | null>(null);
  const [closeSending, setCloseSending] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [briefModalState, setBriefModalState] = useState<{ task: GlobalTaskSummaryRow; initialTab: GlobalTaskBriefTab } | null>(null);
  const swipeDragRef = useRef<{
    key: string;
    startX: number;
    startY: number;
    dx: number;
    mode: 'undecided' | 'horizontal' | 'vertical';
    source: 'touch' | 'pointer';
    pointerId?: number;
    baseOffset: number;
  } | null>(null);
  const suppressCardClickKeyRef = useRef<string | null>(null);

  // Refs for TTS lifecycle & press gestures
  const ttsAutoReadRef = useRef(ttsAutoRead);
  ttsAutoReadRef.current = ttsAutoRead;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const translateRef = useRef(t);
  translateRef.current = t;
  const taskModeSpokenIdsRef = useRef<Set<string>>(new Set());
  const seenTtsKeysRef = useRef<Set<string>>(new Set());
  const pendingTtsQueueRef = useRef<QueuedTaskModeTtsItem[]>([]);
  const ttsArrivalSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(false);
  const inSyncTtsDispatchRef = useRef<boolean>(false);
  const drainScheduledRef = useRef<boolean>(false);
  const mountAtRef = useRef<number>(Date.now());
  const entrySnapshotSeqRef = useRef<number>(globalTaskModeStore.getState().snapshotSeq);
  const lastSnapshotSeqRef = useRef<number>(globalTaskModeStore.getState().snapshotSeq);
  const seededLifecycleRef = useRef<boolean>(false);
  const prevMutedSetRef = useRef<Set<string>>(new Set(globalTaskModeStore.getState().mutedServerIds));
  const pendingUnmuteServersRef = useRef<Set<string>>(new Set());
  const prevTasksRef = useRef<Map<string, GlobalTaskSummaryRow>>(new Map());
  const pressTrackersRef = useRef<Map<string, PressTracker>>(new Map());
  const suppressClickKeysRef = useRef<Set<string>>(new Set());

  const handleCloseTtsSettings = useCallback(() => setTtsSettingsOpen(false), []);

  // Store & TTS subscriptions + single-connection lifecycle
  useEffect(() => {
    const initial = globalTaskModeStore.getState();
    mountedRef.current = true;
    mountAtRef.current = Date.now();
    entrySnapshotSeqRef.current = initial.snapshotSeq;
    lastSnapshotSeqRef.current = initial.snapshotSeq;
    seededLifecycleRef.current = false;
    prevMutedSetRef.current = new Set(initial.mutedServerIds);
    pendingUnmuteServersRef.current.clear();
    pendingTtsQueueRef.current = [];
    prevTasksRef.current = new Map(initial.tasks.map((row) => [taskKey(row.serverId, row.taskId), row]));

    const drainPendingTts = () => {
      if (!mountedRef.current || !ttsAutoReadRef.current || !isTtsSupported()) return;
      if (isTtsVoiceCaptureActive()) {
        pendingTtsQueueRef.current.length = 0;
        return;
      }
      if (inSyncTtsDispatchRef.current) return;

      while (
        pendingTtsQueueRef.current.length > 0
        && mountedRef.current
        && ttsAutoReadRef.current
        && !isTtsVoiceCaptureActive()
        && getTtsState().status === 'idle'
      ) {
        const nextItem = pendingTtsQueueRef.current.shift()!;
        taskModeSpokenIdsRef.current.add(nextItem.messageId);
        inSyncTtsDispatchRef.current = true;
        let resultPromise: ReturnType<typeof speakText>;
        try {
          resultPromise = speakText(nextItem.text, {
            messageId: nextItem.messageId,
            lang: nextItem.lang,
            queue: true,
          });
        } finally {
          inSyncTtsDispatchRef.current = false;
        }
        void resultPromise.then((res) => {
          if (res.reason === 'suppressed' || isTtsVoiceCaptureActive()) {
            pendingTtsQueueRef.current.length = 0;
            return;
          }
          if (!res.started && mountedRef.current && ttsAutoReadRef.current && getTtsState().status === 'idle') {
            scheduleDrainPendingTts();
          }
        }).catch(() => {
          if (mountedRef.current && ttsAutoReadRef.current && !isTtsVoiceCaptureActive() && getTtsState().status === 'idle') {
            scheduleDrainPendingTts();
          }
        });
      }
    };

    const scheduleDrainPendingTts = () => {
      if (drainScheduledRef.current) return;
      drainScheduledRef.current = true;
      queueMicrotask(() => {
        drainScheduledRef.current = false;
        drainPendingTts();
      });
    };

    const unsubStore = globalTaskModeStore.subscribe((next) => {
      setState(next);

      const mutedSet = new Set(next.mutedServerIds);
      const prevMutedSet = prevMutedSetRef.current;

      for (const id of prevMutedSet) {
        if (!mutedSet.has(id)) {
          pendingUnmuteServersRef.current.add(id);
        }
      }
      for (const id of mutedSet) {
        pendingUnmuteServersRef.current.delete(id);
      }

      const isSnapshot = next.snapshotSeq > lastSnapshotSeqRef.current;
      if (isSnapshot) {
        lastSnapshotSeqRef.current = next.snapshotSeq;
        if (!seededLifecycleRef.current) {
          // Initial post-mount snapshot: silently seed without speaking history.
          if (next.snapshotSeq > entrySnapshotSeqRef.current) {
            seededLifecycleRef.current = true;
          }
          prevMutedSetRef.current = mutedSet;
          pendingUnmuteServersRef.current.clear();
          prevTasksRef.current = new Map(next.tasks.map((row) => [taskKey(row.serverId, row.taskId), row]));
          return;
        }
      } else if (!seededLifecycleRef.current) {
        prevMutedSetRef.current = mutedSet;
        prevTasksRef.current = new Map(next.tasks.map((row) => [taskKey(row.serverId, row.taskId), row]));
        return;
      }

      const now = Date.now();
      const mutedProjectSet = new Set(next.mutedProjectKeys);
      const nextMap = new Map<string, GlobalTaskSummaryRow>();
      const candidates: QueuedTaskModeTtsItem[] = [];
      for (const row of next.tasks) {
        const key = taskKey(row.serverId, row.taskId);
        nextMap.set(key, row);
        if (mutedSet.has(row.serverId) || prevMutedSet.has(row.serverId)) continue;
        if (mutedProjectSet.has(brainKey(row.serverId, row.brainSession))) continue;
        if (isSnapshot && pendingUnmuteServersRef.current.has(row.serverId)) continue;

        const prev = prevTasksRef.current.get(key);
        if (!shouldAutoSpeakTaskUpdate({ row, prev, now, mountAt: mountAtRef.current })) continue;

        const prevFlags = new Set(prev?.flags ?? []);
        const newBlocked = row.flags.includes('blocked') && !prevFlags.has('blocked');
        const newNeedsInput = row.flags.includes('needs_input') && !prevFlags.has('needs_input');

        const payload: Record<string, unknown> = {
          taskId: row.taskId,
          title: row.title,
          toStatus: row.status,
          round: row.round,
          ...(newBlocked ? { verb: 'BLOCKED' } : newNeedsInput ? { verb: 'NEEDS_INPUT' } : {}),
        };
        const announcement = formatTaskPairTtsAnnouncement(translateRef.current, payload);
        if (!announcement) continue;

        const dedupKey = `tp:${row.serverId}:${announcement.dedupKey}`;
        if (seenTtsKeysRef.current.has(dedupKey)) continue;
        seenTtsKeysRef.current.add(dedupKey);

        if (!ttsAutoReadRef.current || !isTtsSupported()) continue;
        const serverLabel = row.serverName || row.serverId;
        const spoken = translateRef.current('taskMode.tts_brain_prefix', {
          server: serverLabel,
          text: announcement.text,
        });
        if (!prepareTextForTts(spoken, localeRef.current)) continue;
        const arrivalSeq = ++ttsArrivalSeqRef.current;
        const msgId = `gt-tp:${row.serverId}:${row.taskId}:${row.status}:${row.round}:${row.updatedAt}:${arrivalSeq}`;
        candidates.push({
          text: spoken,
          messageId: msgId,
          lang: localeRef.current,
          eventTs: row.updatedAt || now,
          arrivalSeq,
        });
      }
      if (candidates.length > 0) {
        enqueueChronologicalTtsItems(pendingTtsQueueRef.current, candidates);
        scheduleDrainPendingTts();
      }
      if (isSnapshot) {
        for (const id of [...pendingUnmuteServersRef.current]) {
          if (!mutedSet.has(id)) {
            pendingUnmuteServersRef.current.delete(id);
          }
        }
      }
      prevMutedSetRef.current = mutedSet;
      prevTasksRef.current = nextMap;
    });

    const unsubBrainText = globalTaskModeStore.subscribeBrainText((event) => {
      const current = globalTaskModeStore.getState();
      if (current.mutedServerIds.includes(event.serverId)) return;
      if (current.mutedProjectKeys.includes(brainKey(event.serverId, event.sessionName))) return;
      if (!shouldAutoSpeakBrainText({ eventTs: event.ts, now: Date.now(), mountAt: mountAtRef.current })) return;
      const dedupKey = `brain:${event.eventId}`;
      if (seenTtsKeysRef.current.has(dedupKey)) return;
      seenTtsKeysRef.current.add(dedupKey);

      if (!ttsAutoReadRef.current || !isTtsSupported()) return;
      const serverLabel = event.serverName || event.serverId;
      const spoken = translateRef.current('taskMode.tts_brain_prefix', {
        server: serverLabel,
        text: event.text,
      });
      if (!prepareTextForTts(spoken, localeRef.current)) return;
      const arrivalSeq = ++ttsArrivalSeqRef.current;
      const msgId = `gt-brain:${event.eventId}`;
      enqueueChronologicalTtsItems(pendingTtsQueueRef.current, [{
        text: spoken,
        messageId: msgId,
        lang: localeRef.current,
        eventTs: event.ts,
        arrivalSeq,
      }]);
      scheduleDrainPendingTts();
    });

    const unsubTtsState = subscribeTtsState((nextTts) => {
      setTtsState(nextTts);
      if (nextTts.status === 'idle' && !inSyncTtsDispatchRef.current) {
        drainPendingTts();
      }
    });
    const unsubTtsPrefs = subscribeTtsPreferences(() => {
      const enabled = getTtsAutoReadEnabled();
      setTtsAutoRead(enabled);
      if (!enabled) {
        pendingTtsQueueRef.current.length = 0;
      }
    });

    const releaseStream = typeof globalTaskModeStore.acquire === 'function'
      ? globalTaskModeStore.acquire()
      : (() => {
        void globalTaskModeStore.start();
        return () => { globalTaskModeStore.stop(); };
      })();

    return () => {
      mountedRef.current = false;
      pendingTtsQueueRef.current.length = 0;
      pendingUnmuteServersRef.current.clear();
      for (const tracker of pressTrackersRef.current.values()) {
        if (tracker.timer) clearTimeout(tracker.timer);
        tracker.cleanup?.();
      }
      pressTrackersRef.current.clear();
      unsubStore();
      unsubBrainText();
      unsubTtsState();
      unsubTtsPrefs();
      releaseStream();

      const activeTts = getTtsState();
      if (
        activeTts.status === 'speaking'
        && activeTts.activeMessageId
        && taskModeSpokenIdsRef.current.has(activeTts.activeMessageId)
      ) {
        void stopSpeaking();
      }
      taskModeSpokenIdsRef.current.clear();
    };
  }, []);

  // Default server filter to workspace-pinned servers until the user explicitly customizes it.
  useEffect(() => {
    if (state.servers.length === 0) return;
    if (globalTaskModeStore.hasExplicitMutedServerFilter()) return;
    const defaultMuted = computeDefaultMutedServerIds(state.servers, pinnedServerIds);
    globalTaskModeStore.applyDefaultMutedServerIds(defaultMuted);
  }, [pinnedServerIds, state.servers]);

  // Close server filter menu on outside click / Escape
  useEffect(() => {
    if (!serverMenuOpen) return;
    const onPointerDown = (e: Event) => {
      const target = e.target as Node | null;
      if (target && serverFilterRef.current?.contains(target)) return;
      setServerMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setServerMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [serverMenuOpen]);

  // Keep server filter dropdown bounded within current viewport on open / resize
  useEffect(() => {
    if (!serverMenuOpen) {
      setServerMenuTop(null);
      setExpandedServerFilterIds((open) => open.size > 0 ? new Set() : open);
      return;
    }
    const updateMenuTop = () => {
      const rect = serverFilterBtnRef.current?.getBoundingClientRect();
      if (rect && rect.bottom > 0) {
        setServerMenuTop(Math.round(rect.bottom + 6));
      }
    };
    updateMenuTop();
    window.addEventListener('resize', updateMenuTop);
    window.visualViewport?.addEventListener('resize', updateMenuTop);
    return () => {
      window.removeEventListener('resize', updateMenuTop);
      window.visualViewport?.removeEventListener('resize', updateMenuTop);
    };
  }, [serverMenuOpen]);

  // Derived data
  const mutedSet = useMemo(() => new Set(state.mutedServerIds), [state.mutedServerIds]);
  const mutedProjectSet = useMemo(() => new Set(state.mutedProjectKeys), [state.mutedProjectKeys]);
  const serversById = useMemo(
    () => new Map(state.servers.map((s) => [s.id, s])),
    [state.servers],
  );
  const sortedServers = useMemo(
    () => sortGlobalTaskServers(state.servers, pinnedServerIds, serverOrder),
    [pinnedServerIds, serverOrder, state.servers],
  );
  const unmutedServers = useMemo(
    () => sortedServers.filter((s) => !mutedSet.has(s.id)),
    [sortedServers, mutedSet],
  );
  const serverGroups = useMemo(() => buildGlobalTaskGroupRows(sortedServers, mutedSet), [mutedSet, sortedServers]);
  const groupTree = useMemo(() => buildGlobalTaskGroupTree(sortedServers), [sortedServers]);
  const hasGroupHierarchy = serverGroups.some((group) => group.depth > 0);
  const hasMineServers = useMemo(
    () => state.servers.some((s) => (
      s.accessScope !== 'org_oversight'
      || Boolean(s.hasDirectShare)
      || Boolean(s.hasDirectServerShare)
      || Boolean(s.directSharedBrainSessions?.length)
    )),
    [state.servers],
  );
  const hasOversightServers = useMemo(
    () => state.servers.some((s) => s.accessScope === 'org_oversight' || Boolean(s.hasOrgOversight)),
    [state.servers],
  );
  const showMineGroupTab = hasMineServers && hasOversightServers;
  useEffect(() => {
    const pendingGroupId = pendingInitialGroupUnmuteRef.current;
    if (pendingGroupId && groupTree.nodes.has(pendingGroupId)) {
      pendingInitialGroupUnmuteRef.current = null;
      const node = groupTree.nodes.get(pendingGroupId)!;
      const liveMuted = globalTaskModeStore.getState().mutedServerIds;
      if (liveMuted.some((id) => node.subtreeServerIds.includes(id))) {
        globalTaskModeStore.unmuteServers(node.subtreeServerIds);
      }
    }
    if (typeof selectedGroupScope === 'object') {
      const hasLoadedServers = state.servers.length > 0 || (state.snapshotSeq > 0 && !state.loading) || state.lastSyncedAt !== null;
      if (hasLoadedServers && !groupTree.nodes.has(selectedGroupScope.groupId)) {
        if (pendingInitialGroupUnmuteRef.current === selectedGroupScope.groupId) {
          pendingInitialGroupUnmuteRef.current = null;
        }
        setSelectedGroupScope('all');
      }
    } else if (selectedGroupScope === 'mine') {
      const hasLoadedServers = state.servers.length > 0 || (state.snapshotSeq > 0 && !state.loading) || state.lastSyncedAt !== null;
      if (hasLoadedServers && !showMineGroupTab) {
        setSelectedGroupScope('all');
      }
    }
  }, [groupTree.nodes, selectedGroupScope, showMineGroupTab, state.lastSyncedAt, state.loading, state.servers.length, state.snapshotSeq]);
  const pinnedBrainKeys = useMemo(
    () => new Set(state.pinnedBrains.map((p) => brainKey(p.serverId, p.sessionName))),
    [state.pinnedBrains],
  );
  const brainsByKey = useMemo(() => {
    const map = new Map<string, GlobalTaskBrainSummary>();
    for (const b of state.brains) {
      map.set(brainKey(b.serverId, b.sessionName), b);
    }
    return map;
  }, [state.brains]);

  const resolveBrainLabel = useCallback((b: Pick<GlobalTaskBrainSummary, 'label' | 'projectName' | 'sessionName'>): string => (
    resolveReadableSessionName([b.label, b.projectName], b.sessionName)
  ), []);

  const brainsByServer = useMemo(() => {
    const byServer = new Map<string, Array<{ brain: GlobalTaskBrainSummary; label: string }>>();
    for (const brain of state.brains) {
      if (isSubSessionRecord({ name: brain.sessionName })) continue;
      const item = { brain, label: resolveBrainLabel(brain) };
      const entries = byServer.get(brain.serverId);
      if (entries) entries.push(item);
      else byServer.set(brain.serverId, [item]);
    }
    return byServer;
  }, [resolveBrainLabel, state.brains]);

  const resolveTaskBrainLabel = useCallback((task: GlobalTaskSummaryRow): string => {
    const liveBrain = brainsByKey.get(brainKey(task.serverId, task.brainSession));
    return resolveReadableSessionName(
      [liveBrain?.label, task.brainLabel, liveBrain?.projectName, task.projectName],
      task.brainSession,
    );
  }, [brainsByKey]);

  const sendableBrains = useMemo(
    () => state.brains.filter((b) => canSendWithShareRole(resolveEffectiveShareRole(b.shareRole, serversById.get(b.serverId)?.shareRole))),
    [serversById, state.brains],
  );
  const hasViewerOnlyScope = state.brains.length > 0 && sendableBrains.length === 0;
  const sendableServers = useMemo(() => {
    const base = unmutedServers.length > 0 ? unmutedServers : sortedServers;
    if (state.brains.length === 0) return base;
    const serverIdsWithSendable = new Set(sendableBrains.map((b) => b.serverId));
    return base.filter((s) => serverIdsWithSendable.has(s.id) || (s.shareRole !== 'viewer' && !state.brains.some((b) => b.serverId === s.id)));
  }, [sendableBrains, sortedServers, state.brains, unmutedServers]);

  const isBrainSendable = useCallback((serverId: string, sessionName: string): boolean => {
    const serverMeta = serversById.get(serverId);
    if (!serverMeta) return false;
    const brainMeta = brainsByKey.get(brainKey(serverId, sessionName));
    if (brainMeta) {
      return canSendWithShareRole(resolveEffectiveShareRole(brainMeta.shareRole, serverMeta.shareRole));
    }
    if (!brainMeta && Array.isArray(serverMeta.allowedBrainSessions)) {
      if (!serverMeta.allowedBrainSessions.includes(sessionName)) return false;
      const explicitRole = resolveEffectiveShareRole(serverMeta.sessionRoles?.[sessionName], serverMeta.shareRole);
      return canSendWithShareRole(explicitRole);
    }
    if (serverMeta.shareRole === 'viewer' || isGlobalTaskServerSessionScoped(serverMeta)) {
      return false;
    }
    if (state.brains.some((b) => b.serverId === serverId)) return false;
    return canSendWithShareRole(resolveEffectiveShareRole(undefined, serverMeta.shareRole));
  }, [brainsByKey, serversById, state.brains]);

  const isTaskCloseable = useCallback((task: GlobalTaskSummaryRow | null | undefined): boolean => {
    if (!task || task.isTerminal) return false;
    const serverMeta = serversById.get(task.serverId);
    if (!serverMeta) return false;
    const brainMeta = brainsByKey.get(brainKey(task.serverId, task.brainSession));
    if (!brainMeta && Array.isArray(serverMeta.allowedBrainSessions)) {
      if (!serverMeta.allowedBrainSessions.includes(task.brainSession)) return false;
      const explicitRole = resolveEffectiveShareRole(
        serverMeta.sessionRoles?.[task.brainSession] ?? task.shareRole,
        serverMeta.shareRole,
      );
      return canCloseWithShareRole(explicitRole);
    }
    if (!brainMeta && isGlobalTaskServerSessionScoped(serverMeta)) {
      return false;
    }
    const role = resolveEffectiveShareRole(brainMeta?.shareRole ?? task.shareRole, serverMeta.shareRole);
    return canCloseWithShareRole(role);
  }, [brainsByKey, serversById]);

  useEffect(() => {
    if (composerTarget && !isBrainSendable(composerTarget.serverId, composerTarget.sessionName)) {
      setComposerTarget(null);
      setComposerDraft('');
      setComposerError(null);
    }
    if (voiceTarget && !isBrainSendable(voiceTarget.serverId, voiceTarget.sessionName)) {
      setVoiceTarget(null);
    }
    if (addModalOpen && hasViewerOnlyScope) {
      setAddModalOpen(false);
    }
    if (cardContextMenu && !state.tasks.some((item) => item.serverId === cardContextMenu.task.serverId && item.taskId === cardContextMenu.task.taskId)) {
      setCardContextMenu(null);
    }
    if (closeConfirmTarget) {
      const liveCloseTask = state.tasks.find(
        (item) => item.serverId === closeConfirmTarget.serverId && item.taskId === closeConfirmTarget.taskId,
      );
      if (!isTaskCloseable(liveCloseTask)) {
        setCloseConfirmTarget(null);
        setCloseError(null);
      }
    }
    if (briefModalState && !state.tasks.some((item) => item.serverId === briefModalState.task.serverId && item.taskId === briefModalState.task.taskId)) {
      setBriefModalState(null);
    }
  }, [addModalOpen, briefModalState, cardContextMenu, closeConfirmTarget, composerTarget, hasViewerOnlyScope, isBrainSendable, isTaskCloseable, state.tasks, voiceTarget]);

  const quickDispatchBrains = useMemo(
    () => resolveQuickDispatchBrains(
      state.pinnedBrains,
      state.recentBrains,
      state.brains,
      state.mutedServerIds,
      { pinnedServerIds, pinnedSessionNames, serverOrder, tabOrder, servers: state.servers },
      state.mutedProjectKeys,
    ),
    [
      pinnedServerIds,
      pinnedSessionNames,
      serverOrder,
      state.brains,
      state.mutedProjectKeys,
      state.mutedServerIds,
      state.pinnedBrains,
      state.recentBrains,
      state.servers,
      tabOrder,
    ],
  );

  // Sync add-modal defaults when opened or servers/brains change
  useEffect(() => {
    if (!addModalOpen) return;
    const candidates = sendableServers.length > 0
      ? sendableServers
      : (unmutedServers.length > 0 ? unmutedServers : sortedServers);
    const chosenServer = candidates.some((s) => s.id === addServerId)
      ? addServerId
      : (candidates[0]?.id ?? '');
    if (chosenServer !== addServerId) {
      setAddServerId(chosenServer);
    }
    const serverMeta = serversById.get(chosenServer);
    const brainsForServer = state.brains.filter(
      (b) => b.serverId === chosenServer && canSendWithShareRole(resolveEffectiveShareRole(b.shareRole, serverMeta?.shareRole)),
    );
    if (!brainsForServer.some((b) => b.sessionName === addSessionName)) {
      setAddSessionName(brainsForServer[0]?.sessionName ?? '');
    }
  }, [addModalOpen, addServerId, addSessionName, sendableServers, serversById, sortedServers, state.brains, unmutedServers]);

  const isTaskInMineScope = useCallback((row: GlobalTaskSummaryRow): boolean => {
    const srv = serversById.get(row.serverId);
    const brain = brainsByKey.get(brainKey(row.serverId, row.brainSession));
    const effectiveScope = brain?.accessScope ?? row.accessScope ?? srv?.accessScope ?? 'owner';
    return hasDirectGlobalTaskSessionShare(srv, row.brainSession, effectiveScope);
  }, [brainsByKey, serversById]);

  const canOpenTaskSession = useCallback((task: GlobalTaskSummaryRow): boolean => {
    const serverMeta = serversById.get(task.serverId);
    const brainMeta = brainsByKey.get(brainKey(task.serverId, task.brainSession));
    const effectiveScope: GlobalTaskAccessScope = brainMeta?.accessScope ?? task.accessScope ?? serverMeta?.accessScope ?? 'owner';
    return hasDirectGlobalTaskSessionShare(serverMeta, task.brainSession, effectiveScope);
  }, [brainsByKey, serversById]);

  const unmutedTasks = useMemo(
    () => state.tasks.filter((row) => !mutedSet.has(row.serverId) && !mutedProjectSet.has(brainKey(row.serverId, row.brainSession))),
    [mutedProjectSet, mutedSet, state.tasks],
  );

  const selectedGroupServerIdSet = useMemo(() => {
    if (typeof selectedGroupScope !== 'object') return null;
    const node = groupTree.nodes.get(selectedGroupScope.groupId);
    if (!node) return null;
    return new Set(node.subtreeServerIds);
  }, [groupTree.nodes, selectedGroupScope]);

  const visibleTasks = useMemo(() => {
    if (selectedGroupScope === 'all') return unmutedTasks;
    if (selectedGroupScope === 'mine') return unmutedTasks.filter(isTaskInMineScope);
    if (!selectedGroupServerIdSet) return unmutedTasks;
    return unmutedTasks.filter((row) => selectedGroupServerIdSet.has(row.serverId));
  }, [isTaskInMineScope, selectedGroupScope, selectedGroupServerIdSet, unmutedTasks]);

  const groupTabCounts = useMemo(() => {
    let allActive = 0;
    let mineActive = 0;
    const byServer = new Map<string, number>();
    for (const row of unmutedTasks) {
      if (row.isTerminal) continue;
      allActive += 1;
      if (isTaskInMineScope(row)) mineActive += 1;
      byServer.set(row.serverId, (byServer.get(row.serverId) ?? 0) + 1);
    }
    const byGroup = new Map<string, number>();
    for (const [gid, node] of groupTree.nodes) {
      let total = 0;
      for (const sid of node.subtreeServerIds) {
        total += byServer.get(sid) ?? 0;
      }
      byGroup.set(gid, total);
    }
    return { allActive, mineActive, byGroup };
  }, [groupTree.nodes, isTaskInMineScope, unmutedTasks]);

  const activeGroupNode = typeof selectedGroupScope === 'object'
    ? groupTree.nodes.get(selectedGroupScope.groupId) ?? null
    : null;
  const activeGroupAncestors = useMemo(
    () => (activeGroupNode ? resolveGroupAncestorChain(groupTree, activeGroupNode.id) : []),
    [activeGroupNode, groupTree],
  );
  const activeRootGroupId = activeGroupAncestors[0]?.id ?? null;
  const activeGroupChildren = useMemo(
    () => (activeGroupNode ? activeGroupNode.childIds.map((id) => groupTree.nodes.get(id)).filter((n): n is NonNullable<typeof n> => Boolean(n)) : []),
    [activeGroupNode, groupTree.nodes],
  );

  const counts = useMemo(() => {
    let attention = 0;
    let working = 0;
    let audit = 0;
    let done = 0;
    for (const row of visibleTasks) {
      if (matchesTaskFilter(row, 'attention')) attention += 1;
      else if (matchesTaskFilter(row, 'audit')) audit += 1;
      else if (matchesTaskFilter(row, 'working')) working += 1;
      else if (matchesTaskFilter(row, 'done')) done += 1;
    }
    return {
      all: visibleTasks.length,
      attention,
      working,
      audit,
      done,
    };
  }, [visibleTasks]);

  const availableOrgDeptChips = useMemo(() => {
    if (orgUnitsState.units.length === 0) return [];
    const counts = new Map<string, { id: string; name: string; count: number }>();
    for (const task of visibleTasks) {
      const dept = resolveTaskDept(task);
      if (!dept) continue;
      const existing = counts.get(dept.id);
      if (existing) existing.count += 1;
      else counts.set(dept.id, { id: dept.id, name: dept.name, count: 1 });
    }
    return [...counts.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [orgUnitsState.units.length, resolveTaskDept, visibleTasks]);

  const filteredTasks = useMemo(
    () => visibleTasks.filter((task) => {
      if (!matchesTaskFilter(task, statusFilter)) return false;
      if (orgDeptFilterId !== 'all') {
        const dept = resolveTaskDept(task);
        if (!dept || dept.id !== orgDeptFilterId) return false;
      }
      return true;
    }),
    [orgDeptFilterId, resolveTaskDept, statusFilter, visibleTasks],
  );

  const activeTasks = useMemo(
    () => filteredTasks.filter((task) => !task.isTerminal),
    [filteredTasks],
  );

  const terminalTasks = useMemo(
    () => filteredTasks.filter((task) => task.isTerminal),
    [filteredTasks],
  );

  const displayedTasks = useMemo<GlobalTaskSummaryRow[]>(() => [
    ...(statusFilter !== 'done' ? activeTasks : []),
    ...((statusFilter === 'done' || finishedExpanded) ? terminalTasks : []),
  ], [activeTasks, finishedExpanded, statusFilter, terminalTasks]);

  const overviewSlotVisible = proUnlocked && isNativeProLiveOverviewSupported() && activeTasks.length > 0;
  const measurementSignature = useMemo(
    () => `${displayedTasks.map((task) => taskKey(task.serverId, task.taskId)).join('\n')}\u0001slot:${overviewSlotVisible ? '1' : '0'}`,
    [displayedTasks, overviewSlotVisible],
  );
  const prevExternalDepsRef = useRef<{
    displayedTasks: GlobalTaskSummaryRow[];
    measurementSignature: string;
    latestBrainTexts: Record<string, GlobalTaskBrainTextEvent>;
    locale: string;
    expandedTaskKeys: Set<string>;
  } | null>(null);
  const externalMeasurementIdRef = useRef(0);
  const displayedTaskKeysRef = useRef<string[]>([]);
  displayedTaskKeysRef.current = displayedTasks.map((task) => taskKey(task.serverId, task.taskId));
  const activeTaskKeysRef = useRef<Set<string>>(new Set());
  activeTaskKeysRef.current = new Set(activeTasks.map((task) => taskKey(task.serverId, task.taskId)));
  if (prevMeasurementSignatureRef.current !== measurementSignature) {
    prevMeasurementSignatureRef.current = measurementSignature;
    viewportGenerationRef.current += 1;
    latestVisibleCardKeysRef.current = null;
  }
  const prevExt = prevExternalDepsRef.current;
  if (
    !prevExt
    || prevExt.displayedTasks !== displayedTasks
    || prevExt.measurementSignature !== measurementSignature
    || prevExt.latestBrainTexts !== state.latestBrainTexts
    || prevExt.locale !== locale
    || prevExt.expandedTaskKeys !== expandedTaskKeys
  ) {
    prevExternalDepsRef.current = {
      displayedTasks,
      measurementSignature,
      latestBrainTexts: state.latestBrainTexts,
      locale,
      expandedTaskKeys,
    };
    externalMeasurementIdRef.current += 1;
    overviewViewportGenerationRef.current += 1;
    overviewRequestGenerationRef.current += 1;
    latestOverviewCardKeysRef.current = null;
    latestLiveOverviewKeyRef.current = '';
    ownBannerShiftRef.current = null;
  }
  const externalMeasurementId = String(externalMeasurementIdRef.current);

  // Scope Pro summarization strictly to cards visible in the scroll viewport (hard-capped at MAX_NATIVE_PRO_ACTIVE_ITEMS).
  useLayoutEffect(() => {
    const bodyEl = boardBodyRef.current;
    const currentTaskKeys = displayedTaskKeysRef.current;
    if (!bodyEl || currentTaskKeys.length === 0) {
      viewportGenerationRef.current += 1;
      overviewViewportGenerationRef.current += 1;
      overviewRequestGenerationRef.current += 1;
      latestVisibleCardKeysRef.current = null;
      latestOverviewCardKeysRef.current = null;
      latestLiveOverviewKeyRef.current = '';
      ownBannerShiftRef.current = null;
      setSummaryViewportState((prev) => (
        prev.signature === measurementSignature
        && prev.mode === 'unmeasured'
        && prev.visibleKeys.size === 0
          ? prev
          : { signature: measurementSignature, mode: 'unmeasured', visibleKeys: new Set<string>() }
      ));
      setOverviewViewportState((prev) => (
        prev.signature === externalMeasurementId
        && prev.mode === 'unmeasured'
        && prev.visibleKeys.size === 0
          ? prev
          : { signature: externalMeasurementId, mode: 'unmeasured', visibleKeys: new Set<string>() }
      ));
      return;
    }

    const setsEqual = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => (
      a.size === b.size && Array.from(a).every((k) => b.has(k))
    );

    const cardEls = Array.from(bodyEl.querySelectorAll<HTMLElement>('[data-task-summary-key]'));
    const bodyRect = bodyEl.getBoundingClientRect();
    const hasLayout = typeof IntersectionObserver === 'function'
      && bodyRect.height > 0
      && cardEls.some((el) => el.getBoundingClientRect().height > 0);

    if (!hasLayout) {
      const fallbackKeys = pickActiveFirstKeys(currentTaskKeys, activeTaskKeysRef.current);
      if (!latestVisibleCardKeysRef.current || !setsEqual(latestVisibleCardKeysRef.current, fallbackKeys)) {
        viewportGenerationRef.current += 1;
        latestVisibleCardKeysRef.current = fallbackKeys;
      }
      if (!latestOverviewCardKeysRef.current || !setsEqual(latestOverviewCardKeysRef.current, fallbackKeys)) {
        overviewViewportGenerationRef.current += 1;
        overviewRequestGenerationRef.current += 1;
        latestOverviewCardKeysRef.current = fallbackKeys;
        latestLiveOverviewKeyRef.current = '';
      }
      setSummaryViewportState((prev) => (
        prev.signature === measurementSignature
        && prev.mode === 'fallback'
        && prev.visibleKeys.size === 0
          ? prev
          : { signature: measurementSignature, mode: 'fallback', visibleKeys: new Set<string>() }
      ));
      setOverviewViewportState((prev) => (
        prev.signature === externalMeasurementId
        && prev.mode === 'fallback'
        && prev.visibleKeys.size === 0
          ? prev
          : { signature: externalMeasurementId, mode: 'fallback', visibleKeys: new Set<string>() }
      ));
      return;
    }

    const orderedKeys: string[] = [];
    const intersectingByKey = new Map<string, boolean>();
    for (const el of cardEls) {
      const k = el.getAttribute('data-task-summary-key');
      if (!k) continue;
      orderedKeys.push(k);
      const rect = el.getBoundingClientRect();
      const verticallyVisible = rect.height > 0 && rect.bottom > bodyRect.top && rect.top < bodyRect.bottom;
      const horizontallyVisible = bodyRect.width <= 0 || rect.width <= 0 || (rect.right > bodyRect.left && rect.left < bodyRect.right);
      intersectingByKey.set(k, verticallyVisible && horizontallyVisible);
    }

    const buildCappedVisibleSet = (): Set<string> => (
      pickActiveFirstKeys(
        orderedKeys.filter((k) => intersectingByKey.get(k)),
        activeTaskKeysRef.current,
      )
    );

    const isSelfInducedBannerIoShift = (): boolean => {
      const supp = ownBannerShiftRef.current;
      if (!supp) return false;
      if (Date.now() > supp.expiresAt) {
        ownBannerShiftRef.current = null;
        return false;
      }
      const currBodyRect = bodyEl.getBoundingClientRect();
      const unchangedGeometry = Math.abs(bodyEl.scrollTop - supp.scrollTop) <= 1
        && Math.abs(bodyEl.scrollHeight - supp.scrollHeight) <= 1
        && Math.abs(currBodyRect.bottom - supp.bodyBottom) <= 1
        && Math.abs(currBodyRect.width - supp.bodyWidth) <= 1;
      if (!unchangedGeometry) {
        ownBannerShiftRef.current = null;
        return false;
      }
      return true;
    };

    const measureVisibleKeysFromDom = (): Set<string> => {
      const currentBodyRect = bodyEl.getBoundingClientRect();
      const visibleMap = new Map<string, boolean>();
      for (const el of cardEls) {
        const k = el.getAttribute('data-task-summary-key');
        if (!k) continue;
        const rect = el.getBoundingClientRect();
        const verticallyVisible = rect.height > 0 && rect.bottom > currentBodyRect.top && rect.top < currentBodyRect.bottom;
        const horizontallyVisible = currentBodyRect.width <= 0 || rect.width <= 0 || (rect.right > currentBodyRect.left && rect.left < currentBodyRect.right);
        visibleMap.set(k, verticallyVisible && horizontallyVisible);
      }
      return pickActiveFirstKeys(
        orderedKeys.filter((k) => visibleMap.get(k)),
        activeTaskKeysRef.current,
      );
    };

    const applyOverviewVisibleKeys = (nextKeys: ReadonlySet<string>) => {
      skippedOverviewShiftRef.current = false;
      const prevOverviewKeys = latestOverviewCardKeysRef.current;
      const overviewChanged = !prevOverviewKeys || !setsEqual(prevOverviewKeys, nextKeys);
      if (overviewChanged) {
        overviewViewportGenerationRef.current += 1;
        overviewRequestGenerationRef.current += 1;
        latestOverviewCardKeysRef.current = nextKeys;
        latestLiveOverviewKeyRef.current = '';
      }
      setOverviewViewportState((prev) => (
        prev.signature === externalMeasurementId
        && prev.mode === 'viewport'
        && setsEqual(prev.visibleKeys, nextKeys)
          ? prev
          : { signature: externalMeasurementId, mode: 'viewport', visibleKeys: nextKeys }
      ));
    };

    const applyVisibleKeys = (nextKeys: ReadonlySet<string>, source: 'layout' | 'io') => {
      const prevKeys = latestVisibleCardKeysRef.current;
      const changed = !prevKeys || !setsEqual(prevKeys, nextKeys);
      if (changed) {
        viewportGenerationRef.current += 1;
        latestVisibleCardKeysRef.current = nextKeys;
      }
      setSummaryViewportState((prev) => (
        prev.signature === measurementSignature
        && prev.mode === 'viewport'
        && setsEqual(prev.visibleKeys, nextKeys)
          ? prev
          : { signature: measurementSignature, mode: 'viewport', visibleKeys: nextKeys }
      ));

      if (source === 'io' && isSelfInducedBannerIoShift()) {
        skippedOverviewShiftRef.current = true;
        return;
      }

      applyOverviewVisibleKeys(nextKeys);
    };

    const onBodyScroll = () => {
      const supp = ownBannerShiftRef.current;
      if (supp && Math.abs(bodyEl.scrollTop - supp.scrollTop) <= 1) {
        return;
      }
      ownBannerShiftRef.current = null;
      if (skippedOverviewShiftRef.current) {
        applyOverviewVisibleKeys(measureVisibleKeysFromDom());
      }
    };
    bodyEl.addEventListener('scroll', onBodyScroll, { passive: true });

    let disposed = false;
    let observerDelivered = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed) return;
        observerDelivered = true;
        for (const entry of entries) {
          const k = (entry.target as HTMLElement).getAttribute?.('data-task-summary-key');
          if (!k) continue;
          intersectingByKey.set(k, Boolean(entry.isIntersecting));
        }
        applyVisibleKeys(buildCappedVisibleSet(), 'io');
      },
      { root: bodyEl, threshold: 0.01, rootMargin: '0px' },
    );

    for (const el of cardEls) {
      observer.observe(el);
    }

    if (!observerDelivered && !disposed) {
      applyVisibleKeys(buildCappedVisibleSet(), 'layout');
    }

    return () => {
      disposed = true;
      bodyEl.removeEventListener('scroll', onBodyScroll);
      observer.disconnect();
    };
  }, [externalMeasurementId, measurementSignature]);

  useLayoutEffect(() => {
    const slotEl = overviewSlotRef.current;
    const bodyEl = boardBodyRef.current;
    const nextHeight = slotEl ? slotEl.getBoundingClientRect().height : 0;
    const prevHeight = prevOverviewSlotHeightRef.current;
    prevOverviewSlotHeightRef.current = nextHeight;

    if (
      prevHeight !== null
      && Math.abs(nextHeight - prevHeight) > 0.5
      && bodyEl
      && overviewSlotVisible
    ) {
      const bodyRect = bodyEl.getBoundingClientRect();
      ownBannerShiftRef.current = {
        scrollTop: bodyEl.scrollTop,
        scrollHeight: bodyEl.scrollHeight,
        bodyBottom: bodyRect.bottom,
        bodyWidth: bodyRect.width,
        expiresAt: Date.now() + 500,
      };
    }
  }, [liveOverview?.key, liveOverview?.summary, overviewSlotVisible]);

  const summaryViewportMeasured = displayedTasks.length > 0
    && summaryViewportState.signature === measurementSignature
    && summaryViewportState.mode !== 'unmeasured';

  const overviewViewportMeasured = displayedTasks.length > 0
    && overviewViewportState.signature === externalMeasurementId
    && overviewViewportState.mode !== 'unmeasured';

  const firstScreenSummaryTasks = useMemo<GlobalTaskSummaryRow[]>(() => {
    if (!summaryViewportMeasured) return [];
    const visible = summaryViewportState.mode === 'fallback'
      ? displayedTasks
      : displayedTasks.filter((task) => summaryViewportState.visibleKeys.has(taskKey(task.serverId, task.taskId)));
    const visibleActive = visible.filter((task) => !task.isTerminal);
    const visibleTerminal = visible.filter((task) => task.isTerminal);
    return [...visibleActive, ...visibleTerminal].slice(0, MAX_NATIVE_PRO_ACTIVE_ITEMS);
  }, [displayedTasks, summaryViewportMeasured, summaryViewportState]);

  const firstScreenActiveSummaryTasks = useMemo<GlobalTaskSummaryRow[]>(
    () => firstScreenSummaryTasks.filter((task) => !task.isTerminal),
    [firstScreenSummaryTasks],
  );

  const firstScreenTerminalSummaryTasks = useMemo<GlobalTaskSummaryRow[]>(
    () => firstScreenSummaryTasks.filter((task) => task.isTerminal),
    [firstScreenSummaryTasks],
  );

  const firstScreenOverviewActiveTasks = useMemo<GlobalTaskSummaryRow[]>(() => {
    if (!overviewViewportMeasured) return [];
    const visible = overviewViewportState.mode === 'fallback'
      ? displayedTasks
      : displayedTasks.filter((task) => overviewViewportState.visibleKeys.has(taskKey(task.serverId, task.taskId)));
    return visible.filter((task) => !task.isTerminal).slice(0, MAX_NATIVE_PRO_ACTIVE_ITEMS);
  }, [displayedTasks, overviewViewportMeasured, overviewViewportState]);

  const attributedBrainEvents = useMemo(
    () => buildAttributedBrainEventsByTaskKey(state.tasks, state.latestBrainTexts, mutedSet, mutedProjectSet),
    [mutedProjectSet, mutedSet, state.latestBrainTexts, state.tasks],
  );

  const tasksByServer = useMemo(() => {
    const byServer = new Map<string, Map<string, GlobalTaskSummaryRow>>();
    const titlesByServer = new Map<string, Map<string, string>>();
    for (const task of state.tasks) {
      let serverTasks = byServer.get(task.serverId);
      if (!serverTasks) {
        serverTasks = new Map<string, GlobalTaskSummaryRow>();
        byServer.set(task.serverId, serverTasks);
      }
      serverTasks.set(task.taskId, task);

      let serverTitles = titlesByServer.get(task.serverId);
      if (!serverTitles) {
        serverTitles = new Map<string, string>();
        titlesByServer.set(task.serverId, serverTitles);
      }
      collectTaskPairTitles([task], serverTitles);
    }
    return { byServer, titlesByServer };
  }, [state.tasks]);

  const tRef = useRef(t);
  tRef.current = t;

  const { liveOverviewItems, queuedWaitDetailsByKey } = useMemo(() => {
    if (!proUnlocked || firstScreenOverviewActiveTasks.length === 0) {
      return {
        liveOverviewItems: [] as NativeProLiveOverviewItemInput[],
        queuedWaitDetailsByKey: new Map<string, string>(),
      };
    }
    const tr = tRef.current;
    const waitDetailsMap = new Map<string, string>();
    const items: NativeProLiveOverviewItemInput[] = firstScreenOverviewActiveTasks.map((task) => {
      const normalized = normalizeLiveActivityTaskState(task);
      const latestBrain = attributedBrainEvents.get(taskKey(task.serverId, task.taskId));
      const key = taskKey(task.serverId, task.taskId);
      const auditRaw = task.lastAudit?.summary?.trim() || '';
      const cleanedAudit = auditRaw ? (cleanGlobalTaskCardSummary(auditRaw) || auditRaw) : '';
      let detail: string;
      let rawText: string;
      if (normalized.stage === LIVE_ACTIVITY_STAGE_QUEUED) {
        const waitDetail = buildQueuedTaskWaitDetail(task, tasksByServer, tr);
        waitDetailsMap.set(key, waitDetail);
        const reworkDetail = buildUnresolvedReworkOverviewDetail(task, cleanedAudit, waitDetail);
        detail = reworkDetail ?? waitDetail;
        rawText = detail;
      } else {
        const secondary = resolveVisibleCardSecondarySummarySlots(task, latestBrain);
        const secondaryRaw = secondary.showLive
          ? (task.liveSummary?.trim() ?? '')
          : secondary.showBrain
            ? (latestBrain?.text?.trim() ?? '')
            : '';
        const reworkDetail = buildUnresolvedReworkOverviewDetail(task, cleanedAudit, secondaryRaw);
        const livePart = secondaryRaw || auditRaw || task.liveSummary?.trim() || '';
        detail = reworkDetail ?? livePart;
        rawText = detail || latestBrain?.text?.trim() || '';
      }
      return {
        key,
        taskId: task.taskId,
        serverId: task.serverId,
        serverName: task.serverName,
        sessionName: task.brainSession,
        label: task.title || task.brainLabel || task.projectName || task.taskId,
        state: normalized.state,
        stage: normalized.stage,
        round: task.round,
        isAbnormal: normalized.isAbnormal,
        detail,
        rawText,
      };
    });
    return { liveOverviewItems: items, queuedWaitDetailsByKey: waitDetailsMap };
  }, [attributedBrainEvents, firstScreenOverviewActiveTasks, locale, proUnlocked, tasksByServer]);

  const liveOverviewKey = useMemo(
    () => (liveOverviewItems.length > 0 ? buildLiveOverviewFingerprint(liveOverviewItems, locale) : ''),
    [liveOverviewItems, locale],
  );

  // Synchronously publish/invalidate desired overview fingerprint at render/commit BEFORE async completions can settle.
  const desiredLiveOverviewKey = overviewSlotVisible && (displayedTasks.length === 0 || overviewViewportMeasured)
    ? liveOverviewKey
    : '';
  if (latestLiveOverviewKeyRef.current !== desiredLiveOverviewKey) {
    latestLiveOverviewKeyRef.current = desiredLiveOverviewKey;
    overviewRequestGenerationRef.current += 1;
  }

  const activeSummaryRequests = useMemo(
    () => collectDisplayedTaskSummaryRequests(firstScreenActiveSummaryTasks, locale, attributedBrainEvents),
    [attributedBrainEvents, firstScreenActiveSummaryTasks, locale],
  );
  const terminalSummaryRequests = useMemo(() => {
    const raw = collectDisplayedTaskSummaryRequests(firstScreenTerminalSummaryTasks, locale, attributedBrainEvents);
    if (activeSummaryRequests.length === 0) return raw;
    const activeKeys = new Set(activeSummaryRequests.map((item) => item.key));
    return raw.filter((item) => !activeKeys.has(item.key));
  }, [activeSummaryRequests, attributedBrainEvents, firstScreenTerminalSummaryTasks, locale]);
  const summaryRequests = useMemo(
    () => [...activeSummaryRequests, ...terminalSummaryRequests],
    [activeSummaryRequests, terminalSummaryRequests],
  );
  const desiredSummarySignature = (
    proUnlocked
    && isNativeProTaskSummarySupported()
    && (displayedTasks.length === 0 || summaryViewportMeasured)
  )
    ? summaryRequests.map((item) => item.key).join('\u0001')
    : '';
  if (latestSummarySignatureRef.current !== desiredSummarySignature) {
    latestSummarySignatureRef.current = desiredSummarySignature;
    summaryRequestGenerationRef.current += 1;
  }
  if (!proUnlocked || !isNativeProTaskSummarySupported() || displayedTasks.length === 0 || summaryViewportMeasured) {
    activeSummaryKeysRef.current = new Set(summaryRequests.map((item) => item.key));
  }

  const validRetainedSlotKeys = useMemo(() => {
    const valid = new Set<string>();
    if (!proUnlocked || activeTasks.length === 0) return valid;
    for (const task of state.tasks) {
      if (task.lastAudit?.summary?.trim()) {
        valid.add(taskSummarySlotKey(task.serverId, task.taskId, 'audit'));
      }
      if (task.liveSummary?.trim()) {
        valid.add(taskSummarySlotKey(task.serverId, task.taskId, 'live'));
      }
      const brainEvent = attributedBrainEvents.get(taskKey(task.serverId, task.taskId));
      if (brainEvent?.text?.trim()) {
        valid.add(taskSummarySlotKey(task.serverId, task.taskId, 'brain'));
      }
    }
    return valid;
  }, [activeTasks.length, attributedBrainEvents, proUnlocked, state.tasks]);
  validRetainedSlotKeysRef.current = validRetainedSlotKeys;

  const latestCardPipelineRef = useRef<{
    enabled: boolean;
    activeRequests: ReadonlyArray<DisplayedTaskSummaryRequest>;
    terminalRequests: ReadonlyArray<DisplayedTaskSummaryRequest>;
  }>({
    enabled: false,
    activeRequests: [],
    terminalRequests: [],
  });
  const latestOverviewPipelineRef = useRef<{
    enabled: boolean;
    baseKey: string;
    locale: string;
    firstScreenOverviewActiveTasks: ReadonlyArray<GlobalTaskSummaryRow>;
    liveOverviewItems: ReadonlyArray<NativeProLiveOverviewItemInput>;
    attributedBrainEvents: ReadonlyMap<string, GlobalTaskBrainTextEvent>;
    queuedWaitDetailsByKey: ReadonlyMap<string, string>;
  }>({
    enabled: false,
    baseKey: '',
    locale,
    firstScreenOverviewActiveTasks: [],
    liveOverviewItems: [],
    attributedBrainEvents,
    queuedWaitDetailsByKey,
  });

  const cardPipelineEnabled = proUnlocked
    && isNativeProTaskSummarySupported()
    && (displayedTasks.length === 0 || summaryViewportMeasured);
  if (cardPipelineEnabled) {
    latestCardPipelineRef.current = {
      enabled: true,
      activeRequests: activeSummaryRequests,
      terminalRequests: terminalSummaryRequests,
    };
  } else if (!proUnlocked || !isNativeProTaskSummarySupported() || displayedTasks.length === 0) {
    latestCardPipelineRef.current = {
      enabled: false,
      activeRequests: [],
      terminalRequests: [],
    };
  }

  const overviewPipelineEnabled = proUnlocked
    && isNativeProLiveOverviewSupported()
    && overviewSlotVisible
    && activeTasks.length > 0
    && (displayedTasks.length === 0 || overviewViewportMeasured)
    && liveOverviewItems.length > 0
    && Boolean(liveOverviewKey);
  if (overviewPipelineEnabled) {
    latestOverviewPipelineRef.current = {
      enabled: true,
      baseKey: liveOverviewKey,
      locale,
      firstScreenOverviewActiveTasks,
      liveOverviewItems,
      attributedBrainEvents,
      queuedWaitDetailsByKey,
    };
  } else if (
    !proUnlocked
    || !isNativeProLiveOverviewSupported()
    || !overviewSlotVisible
    || activeTasks.length === 0
    || (overviewViewportMeasured && (liveOverviewItems.length === 0 || !liveOverviewKey))
  ) {
    latestOverviewPipelineRef.current = {
      enabled: false,
      baseKey: '',
      locale,
      firstScreenOverviewActiveTasks: [],
      liveOverviewItems: [],
      attributedBrainEvents,
      queuedWaitDetailsByKey,
    };
  }

  const isAnyCardVisible = useCallback((sourceCardKeys: ReadonlyArray<string>): boolean => {
    const liveCards = latestVisibleCardKeysRef.current;
    return liveCards !== null && sourceCardKeys.some((ck) => liveCards.has(ck));
  }, []);

  const isRequestPending = useCallback((req: DisplayedTaskSummaryRequest): boolean => (
    proSummariesRef.current[req.key] === undefined
    && getCachedNativeProTaskSummary(req.args) === null
    && !settledSummaryKeysRef.current.has(req.key)
    && !cardTriedThisPassRef.current.has(req.key)
  ), []);

  const hasPendingActiveCardRequest = useCallback((): boolean => {
    const pipe = latestCardPipelineRef.current;
    if (!pipe.enabled) return false;
    return pipe.activeRequests.some((req) => isAnyCardVisible(req.sourceCardKeys) && isRequestPending(req));
  }, [isAnyCardVisible, isRequestPending]);

  const computeDesiredOverviewEnrichedKey = useCallback((): {
    ov: typeof latestOverviewPipelineRef.current;
    items: NativeProLiveOverviewItemInput[];
    enrichedKey: string;
  } | null => {
    const ov = latestOverviewPipelineRef.current;
    if (!ov.enabled || !ov.baseKey) return null;
    const liveOvKeys = latestOverviewCardKeysRef.current;
    if (!liveOvKeys || !ov.firstScreenOverviewActiveTasks.some((t) => liveOvKeys.has(taskKey(t.serverId, t.taskId)))) {
      return null;
    }
    const items = enrichLiveOverviewItemsWithCardSummaries(
      ov.firstScreenOverviewActiveTasks,
      ov.liveOverviewItems,
      ov.locale,
      proSummariesRef.current,
      ov.attributedBrainEvents,
      retainedProSummariesBySlotRef.current,
      ov.queuedWaitDetailsByKey,
    );
    return {
      ov,
      items,
      enrichedKey: buildLiveOverviewFingerprint(items, ov.locale),
    };
  }, []);

  const canTriggerOverviewNow = useCallback((): boolean => {
    const desired = computeDesiredOverviewEnrichedKey();
    if (!desired) return false;
    const { ov, enrichedKey } = desired;
    if (liveOverviewRef.current?.enrichedKey === enrichedKey || overviewTriedEnrichedKeyRef.current === enrichedKey) {
      return false;
    }

    // Do not start overview on raw un-summarized active cards until at least 1 active overview card
    // has settled an exact or fresh retained Pro summary (or zero active overview cards are pending).
    const cardPipe = latestCardPipelineRef.current;
    if (cardPipe.enabled) {
      const ovCardKeySet = new Set(ov.firstScreenOverviewActiveTasks.map((t) => taskKey(t.serverId, t.taskId)));
      let anyExactReady = false;
      let anyRetainedReady = false;
      for (const task of ov.firstScreenOverviewActiveTasks) {
        const attributed = ov.attributedBrainEvents.get(taskKey(task.serverId, task.taskId));
        const primary = resolveTaskPrimarySummarySlotAndArgs(task, ov.locale, attributed);
        if (!primary) continue;
        const fp = buildTaskSummaryFingerprint(primary.args);
        if (proSummariesRef.current[fp] !== undefined || getCachedNativeProTaskSummary(primary.args) !== null) {
          anyExactReady = true;
          break;
        }
        const retained = retainedProSummariesBySlotRef.current[taskSummarySlotKey(task.serverId, task.taskId, primary.slot)];
        if (retained?.summary && (retained.summary !== retained.rawText || retained.rawText === primary.args.rawText.trim())) {
          anyRetainedReady = true;
        }
      }
      const hasFreshRetainedCommit = anyRetainedReady && (
        liveOverviewRef.current === null
        || cardSummaryCommitSeqRef.current > lastOverviewLaunchCommitSeqRef.current
      );
      if (!anyExactReady && !hasFreshRetainedCommit) {
        const anyOverviewCardPending = cardPipe.activeRequests.some(
          (req) => req.sourceCardKeys.some((ck) => ovCardKeySet.has(ck))
            && isAnyCardVisible(req.sourceCardKeys)
            && isRequestPending(req),
        );
        if (anyOverviewCardPending) return false;
      }
    }

    return true;
  }, [computeDesiredOverviewEnrichedKey, isAnyCardVisible, isRequestPending]);

  const isPageHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const kickCardPumpRef = useRef<() => void>(() => {});
  const kickOverviewPumpRef = useRef<() => void>(() => {});

  const kickOverviewPump = useCallback(() => {
    if (unmountedRef.current || !proUnlockedRef.current || isPageHidden()) return;
    if (overviewPumpTokenRef.current !== null) {
      // If an un-started waiter is queued behind a hung native overview and newer card summaries arrived,
      // abort only the un-started queued waiter so waitQueue coalesces to the latest merged input.
      const inFlight = overviewInFlightRef.current;
      if (inFlight && !inFlight.nativeStarted) {
        const desired = computeDesiredOverviewEnrichedKey();
        if (desired && desired.enrichedKey !== inFlight.enrichedKey) {
          overviewPumpTokenRef.current = null;
          inFlight.abortController.abort();
          overviewInFlightRef.current = null;
        } else {
          return;
        }
      } else {
        return;
      }
    }
    if (!canTriggerOverviewNow()) return;

    const myToken = {};
    overviewPumpTokenRef.current = myToken;
    void (async () => {
      try {
        while (!unmountedRef.current && proUnlockedRef.current && overviewPumpTokenRef.current === myToken) {
          if (!canTriggerOverviewNow() || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) break;
          const desired = computeDesiredOverviewEnrichedKey();
          if (!desired) break;
          const { ov, items: overviewCallItems, enrichedKey: reqEnrichedKey } = desired;
          const reqBaseKey = ov.baseKey;
          if (liveOverviewRef.current?.enrichedKey === reqEnrichedKey || overviewTriedEnrichedKeyRef.current === reqEnrichedKey) {
            break;
          }

          const cachedOverview = getCachedNativeProLiveOverview(overviewCallItems, ov.locale);
          if (cachedOverview) {
            const currentLatestBaseKey = latestLiveOverviewKeyRef.current;
            const isSupersededOverExisting = liveOverviewRef.current !== null && reqBaseKey !== currentLatestBaseKey;
            if (!isSupersededOverExisting) {
              const next = { key: reqBaseKey, enrichedKey: reqEnrichedKey, summary: cachedOverview };
              liveOverviewRef.current = next;
              setLiveOverview(next);
            } else {
              continue;
            }
            continue;
          }

          const abortController = new AbortController();
          const inFlight = {
            baseKey: reqBaseKey,
            enrichedKey: reqEnrichedKey,
            nativeStarted: false,
            abortController,
          };
          overviewInFlightRef.current = inFlight;
          lastOverviewLaunchCommitSeqRef.current = cardSummaryCommitSeqRef.current;
          if (liveOverviewRef.current !== null) {
            setOverviewRefreshing(true);
          }

          const res = await summarizeLiveOverviewViaNativePro(overviewCallItems, ov.locale, {
            serialOverview: true,
            priority: 'high',
            waitForSlotUntilAborted: true,
            maxSummaryCharacters: LIVE_OVERVIEW_MAX_SUMMARY_CHARACTERS,
            signal: abortController.signal,
            onStart: () => {
              inFlight.nativeStarted = true;
            },
            shouldStart: () => (
              !abortController.signal.aborted
              && overviewPumpTokenRef.current === myToken
              && !unmountedRef.current
              && proUnlockedRef.current
              && latestOverviewPipelineRef.current.enabled
              && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
            ),
          });
          if (overviewInFlightRef.current === inFlight) {
            overviewInFlightRef.current = null;
          }
          if (
            overviewPumpTokenRef.current !== myToken
            || unmountedRef.current
            || !proUnlockedRef.current
            || !latestOverviewPipelineRef.current.enabled
          ) {
            break;
          }

          if (res.summarized && res.summary) {
            const currentLatestBaseKey = latestLiveOverviewKeyRef.current;
            const isSupersededOverExisting = liveOverviewRef.current !== null && reqBaseKey !== currentLatestBaseKey;
            if (!isSupersededOverExisting) {
              const next = { key: reqBaseKey, enrichedKey: reqEnrichedKey, summary: res.summary };
              liveOverviewRef.current = next;
              setLiveOverview(next);
            }
          } else if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
            break;
          } else if (!abortController.signal.aborted) {
            overviewTriedEnrichedKeyRef.current = reqEnrichedKey;
            break;
          }
        }
      } finally {
        if (overviewPumpTokenRef.current === myToken) {
          overviewInFlightRef.current = null;
          overviewPumpTokenRef.current = null;
          if (!unmountedRef.current) {
            setOverviewRefreshing(false);
            if (!isPageHidden() && proUnlockedRef.current) {
              kickCardPumpRef.current();
            }
          }
        }
      }
    })();
  }, [canTriggerOverviewNow, computeDesiredOverviewEnrichedKey]);
  kickOverviewPumpRef.current = kickOverviewPump;

  const pickNextCardRequest = useCallback((): {
    request: DisplayedTaskSummaryRequest;
    priority: NativeProSummaryPriority;
  } | null => {
    const pipe = latestCardPipelineRef.current;
    if (!pipe.enabled) return null;

    const retained = retainedProSummariesBySlotRef.current;
    // Priority 1: Visible active cards with at least one un-summarized slot (top-to-bottom from card #1).
    for (const req of pipe.activeRequests) {
      if (!isAnyCardVisible(req.sourceCardKeys) || !isRequestPending(req)) continue;
      if (!requestHasRetainedForAllSlots(req, retained)) {
        return { request: req, priority: 'high' };
      }
    }
    // Priority 2: Visible active cards already displaying retained Pro summaries (smooth background refresh).
    for (const req of pipe.activeRequests) {
      if (!isAnyCardVisible(req.sourceCardKeys) || !isRequestPending(req)) continue;
      if (requestHasRetainedForAllSlots(req, retained)) {
        return { request: req, priority: 'high' };
      }
    }

    // Idle-only gate for terminal cards: wait while live overview is running or ready to run.
    if (overviewInFlightRef.current !== null || canTriggerOverviewNow()) {
      return null;
    }

    // Priority 3: Visible terminal cards without retained summaries first, then background refreshes.
    for (const req of pipe.terminalRequests) {
      if (!isAnyCardVisible(req.sourceCardKeys) || !isRequestPending(req)) continue;
      if (!requestHasRetainedForAllSlots(req, retained)) {
        return { request: req, priority: 'low' };
      }
    }
    for (const req of pipe.terminalRequests) {
      if (!isAnyCardVisible(req.sourceCardKeys) || !isRequestPending(req)) continue;
      if (requestHasRetainedForAllSlots(req, retained)) {
        return { request: req, priority: 'low' };
      }
    }
    return null;
  }, [canTriggerOverviewNow, isAnyCardVisible, isRequestPending]);

  const kickCardPump = useCallback(() => {
    if (unmountedRef.current || !proUnlockedRef.current || isPageHidden()) return;
    if (cardPumpTokenRef.current !== null) {
      cardPumpDirtyRef.current = true;
      return;
    }

    const first = pickNextCardRequest();
    if (!first) {
      kickOverviewPumpRef.current();
      return;
    }

    const myToken = {};
    cardPumpTokenRef.current = myToken;
    void (async () => {
      try {
        while (!unmountedRef.current && proUnlockedRef.current && cardPumpTokenRef.current === myToken) {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') break;
          cardPumpDirtyRef.current = false;
          const nextItem = pickNextCardRequest();
          if (!nextItem) break;
          const { request, priority } = nextItem;
          const abortController = new AbortController();
          const inFlight = {
            key: request.key,
            priority,
            sourceCardKeys: request.sourceCardKeys,
            slotKeys: request.slotKeys,
            abortController,
          };
          cardInFlightRef.current = inFlight;

          const res = await summarizeTaskSummaryViaNativePro(request.args, {
            serial: true,
            priority,
            waitForSlotUntilAborted: priority === 'high',
            signal: abortController.signal,
            shouldStart: () => (
              !abortController.signal.aborted
              && cardPumpTokenRef.current === myToken
              && !unmountedRef.current
              && proUnlockedRef.current
              && activeSummaryKeysRef.current.has(request.key)
              && isAnyCardVisible(request.sourceCardKeys)
              && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
              && (priority === 'high' || (!hasPendingActiveCardRequest() && overviewInFlightRef.current === null && !canTriggerOverviewNow()))
            ),
          });
          if (cardInFlightRef.current === inFlight) {
            cardInFlightRef.current = null;
          }
          if (cardPumpTokenRef.current !== myToken || unmountedRef.current || !proUnlockedRef.current) break;

          if (res.summarized && res.summary) {
            const stillVisible = isAnyCardVisible(request.sourceCardKeys);
            const stillHasSlot = priority === 'high'
              ? request.slotKeys.some((sk) => validRetainedSlotKeysRef.current.has(sk))
              : activeSummaryKeysRef.current.has(request.key);
            if (stillVisible && stillHasSlot) {
              settledSummaryKeysRef.current.add(request.key);
              if (activeSummaryKeysRef.current.has(request.key)) {
                const nextSummaries = upsertVisibleTaskSummary(
                  proSummariesRef.current,
                  request.key,
                  res.summary,
                  activeSummaryKeysRef.current,
                );
                proSummariesRef.current = nextSummaries;
                setProSummaries(nextSummaries);
              }
              const nextRetained = upsertRetainedSlotSummaries(
                retainedProSummariesBySlotRef.current,
                request.slotKeys,
                request.key,
                request.args,
                res.summary,
                validRetainedSlotKeysRef.current,
              );
              if (nextRetained !== retainedProSummariesBySlotRef.current) {
                retainedProSummariesBySlotRef.current = nextRetained;
                setRetainedProSummariesBySlot(nextRetained);
              }
              if (priority === 'high' && !isPageHidden()) {
                cardSummaryCommitSeqRef.current += 1;
                kickOverviewPumpRef.current();
              } else if (priority === 'high') {
                cardSummaryCommitSeqRef.current += 1;
              }
            }
          } else if (isPageHidden()) {
            break;
          } else if (!abortController.signal.aborted) {
            cardTriedThisPassRef.current.add(request.key);
            if (priority === 'high' && !isPageHidden()) {
              kickOverviewPumpRef.current();
            }
          }
        }
      } finally {
        if (cardPumpTokenRef.current === myToken) {
          cardInFlightRef.current = null;
          cardPumpTokenRef.current = null;
          const visibleNow = typeof document === 'undefined' || document.visibilityState !== 'hidden';
          if (visibleNow && cardPumpDirtyRef.current && !unmountedRef.current && proUnlockedRef.current) {
            cardPumpDirtyRef.current = false;
            kickCardPumpRef.current();
          } else if (visibleNow && !unmountedRef.current && proUnlockedRef.current) {
            kickOverviewPumpRef.current();
          }
        }
      }
    })();
  }, [canTriggerOverviewNow, hasPendingActiveCardRequest, isAnyCardVisible, pickNextCardRequest]);
  kickCardPumpRef.current = kickCardPump;

  useEffect(() => {
    unmountedRef.current = false;
    const releaseSurface = setTaskModeSurfaceActive(true);
    const onVisibilityChange = () => {
      if (unmountedRef.current) return;
      if (document.visibilityState === 'hidden') {
        cardPumpTokenRef.current = null;
        overviewPumpTokenRef.current = null;
        cardInFlightRef.current?.abortController.abort();
        cardInFlightRef.current = null;
        overviewInFlightRef.current?.abortController.abort();
        overviewInFlightRef.current = null;
        setOverviewRefreshing(false);
        return;
      }
      cardTriedThisPassRef.current.clear();
      overviewTriedEnrichedKeyRef.current = '';
      if (proUnlockedRef.current && !isPageHidden()) {
        kickCardPumpRef.current();
        kickOverviewPumpRef.current();
      }
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      releaseSurface();
      unmountedRef.current = true;
      cardPumpTokenRef.current = null;
      overviewPumpTokenRef.current = null;
      cardInFlightRef.current?.abortController.abort();
      cardInFlightRef.current = null;
      overviewInFlightRef.current?.abortController.abort();
      overviewInFlightRef.current = null;
    };
  }, []);

  // Bounded 2-lane Pro AI pipeline:
  // - Card lane (serial: true, 1-slot taskModeSerialPool): Priority 1 un-summarized active cards (top-down) ->
  //   Priority 2 retained-slot background refreshes -> terminal cards only when foreground is idle.
  // - Overview lane (independent liveOverviewScope, single-flight + dirty-coalescing): fires incrementally
  //   as soon as the 1st active card settles, never starved by slow/updating cards.
  useEffect(() => {
    if (!proUnlocked) {
      cardPumpTokenRef.current = null;
      overviewPumpTokenRef.current = null;
      cardInFlightRef.current?.abortController.abort();
      cardInFlightRef.current = null;
      overviewInFlightRef.current?.abortController.abort();
      overviewInFlightRef.current = null;
      activeSummaryKeysRef.current = new Set();
      settledSummaryKeysRef.current.clear();
      cardTriedThisPassRef.current.clear();
      overviewTriedEnrichedKeyRef.current = '';
      latestSummarySignatureRef.current = '';
      proSummariesRef.current = {};
      setProSummaries((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      retainedProSummariesBySlotRef.current = {};
      setRetainedProSummariesBySlot((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      latestLiveOverviewKeyRef.current = '';
      liveOverviewRef.current = null;
      setLiveOverview(null);
      setOverviewRefreshing(false);
      return;
    }

    if (displayedTasks.length > 0 && !summaryViewportMeasured) {
      if (activeTasks.length === 0) {
        retainedProSummariesBySlotRef.current = {};
        setRetainedProSummariesBySlot((prev) => (Object.keys(prev).length === 0 ? prev : {}));
        overviewPumpTokenRef.current = null;
        overviewInFlightRef.current?.abortController.abort();
        overviewInFlightRef.current = null;
        latestLiveOverviewKeyRef.current = '';
        liveOverviewRef.current = null;
        setLiveOverview(null);
        setOverviewRefreshing(false);
      }
      return;
    }

    const activeKeys = new Set(summaryRequests.map((item) => item.key));
    activeSummaryKeysRef.current = activeKeys;
    for (const k of settledSummaryKeysRef.current) {
      if (!activeKeys.has(k)) settledSummaryKeysRef.current.delete(k);
    }
    cardTriedThisPassRef.current.clear();
    overviewTriedEnrichedKeyRef.current = '';

    const synced = syncVisibleTaskSummaries(proSummariesRef.current, summaryRequests, proUnlocked);
    proSummariesRef.current = synced;
    setProSummaries((prev) => (prev === synced ? prev : synced));

    const nextRetained = syncRetainedSlotSummaries(
      retainedProSummariesBySlotRef.current,
      validRetainedSlotKeys,
      summaryRequests,
      synced,
      proUnlocked,
    );
    retainedProSummariesBySlotRef.current = nextRetained;
    setRetainedProSummariesBySlot((prev) => (prev === nextRetained ? prev : nextRetained));

    const cardSupported = isNativeProTaskSummarySupported();
    if (!cardSupported || summaryRequests.length === 0) {
      settledSummaryKeysRef.current.clear();
    }

    for (const { key } of summaryRequests) {
      if (cardSupported && synced[key] !== undefined) {
        settledSummaryKeysRef.current.add(key);
      }
    }

    const overviewSupported = isNativeProLiveOverviewSupported();
    if (
      !overviewSupported
      || activeTasks.length === 0
      || (overviewViewportMeasured && (liveOverviewItems.length === 0 || !liveOverviewKey))
    ) {
      overviewPumpTokenRef.current = null;
      overviewInFlightRef.current?.abortController.abort();
      overviewInFlightRef.current = null;
      latestLiveOverviewKeyRef.current = '';
      liveOverviewRef.current = null;
      setLiveOverview(null);
      setOverviewRefreshing(false);
    }

    const inFlightCard = cardInFlightRef.current;
    if (inFlightCard) {
      const stillVisible = isAnyCardVisible(inFlightCard.sourceCardKeys);
      const stillHasSlot = inFlightCard.priority === 'low'
        ? activeKeys.has(inFlightCard.key)
        : inFlightCard.slotKeys.some((sk) => validRetainedSlotKeys.has(sk));
      const preemptLow = inFlightCard.priority === 'low' && (hasPendingActiveCardRequest() || canTriggerOverviewNow());
      if (!cardSupported || !stillVisible || !stillHasSlot || preemptLow) {
        cardPumpTokenRef.current = null;
        inFlightCard.abortController.abort();
        cardInFlightRef.current = null;
      }
    }

    if (!isPageHidden()) {
      kickCardPump();
      kickOverviewPump();
    }
  }, [
    activeSummaryRequests,
    activeTasks.length,
    attributedBrainEvents,
    canTriggerOverviewNow,
    displayedTasks.length,
    firstScreenOverviewActiveTasks,
    hasPendingActiveCardRequest,
    isAnyCardVisible,
    kickCardPump,
    kickOverviewPump,
    liveOverviewItems,
    liveOverviewKey,
    locale,
    overviewViewportMeasured,
    proUnlocked,
    summaryRequests,
    summaryViewportMeasured,
    terminalSummaryRequests,
    validRetainedSlotKeys,
  ]);

  const hasLiveTimingTask = useMemo(
    () => activeTasks.some((task) => {
      const startTs = typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && task.startedAt > 0
        ? task.startedAt
        : (typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) && task.createdAt > 0 ? task.createdAt : 0);
      return startTs > 0;
    }),
    [activeTasks],
  );
  const now = useNowTicker(hasLiveTimingTask);
  const durationUnits = useMemo(
    () => ({
      day: t('taskPair.panel_duration_day'),
      hour: t('taskPair.panel_duration_hour'),
      minute: t('taskPair.panel_duration_minute'),
      second: t('taskPair.panel_duration_second'),
      separator: t('taskPair.panel_duration_separator'),
    }),
    [t],
  );
  const completionStats = useMemo<GlobalTaskCompletionStats>(
    () => (selectedGroupScope === 'all' && state.stats)
      ? state.stats
      : computeGlobalTaskCompletionStats(visibleTasks.filter((t) => t.isTerminal), now),
    [selectedGroupScope, state.stats, visibleTasks, now],
  );
  const statsItems = useMemo(
    () => STATS_WINDOW_LABELS.map(({ key, label }) => ({
      key,
      text: formatWindowStatToken(label, completionStats[key], durationUnits),
    })),
    [completionStats, durationUnits],
  );

  // Gesture helpers: tap -> quick composer, long-press (260ms) -> VoiceOverlay, scroll (>12px) -> cancelled
  const finishPressTracker = useCallback((key: string, cancelPress: boolean) => {
    const tracker = pressTrackersRef.current.get(key);
    if (!tracker) return;
    if (tracker.timer) {
      clearTimeout(tracker.timer);
      tracker.timer = null;
    }
    tracker.cleanup?.();
    if (cancelPress || tracker.moved || tracker.firedLongPress) {
      suppressClickKeysRef.current.add(key);
    }
    pressTrackersRef.current.delete(key);
  }, []);

  const bindDualActionButton = useCallback((
    key: string,
    onTap: () => void,
    onLongPress: () => void,
  ) => ({
    onPointerDown: (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      finishPressTracker(key, false);
      suppressClickKeysRef.current.delete(key);

      const handleDocMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== tracker.pointerId || tracker.moved) return;
        if (Math.hypot(moveEvent.clientX - tracker.startX, moveEvent.clientY - tracker.startY) > MOVE_CANCEL_PX) {
          tracker.moved = true;
          if (tracker.timer) {
            clearTimeout(tracker.timer);
            tracker.timer = null;
          }
        }
      };
      const handleDocUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== tracker.pointerId) return;
        finishPressTracker(key, false);
      };
      const handleDocCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== tracker.pointerId) return;
        finishPressTracker(key, true);
      };

      const tracker: PressTracker = {
        key,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        firedLongPress: false,
        timer: setTimeout(() => {
          tracker.timer = null;
          if (tracker.moved) return;
          tracker.firedLongPress = true;
          suppressClickKeysRef.current.add(key);
          triggerHaptic('medium', 20);
          onLongPress();
        }, LONG_PRESS_MS),
        cleanup: () => {
          document.removeEventListener('pointermove', handleDocMove, true);
          document.removeEventListener('pointerup', handleDocUp, true);
          document.removeEventListener('pointercancel', handleDocCancel, true);
        },
      };

      document.addEventListener('pointermove', handleDocMove, true);
      document.addEventListener('pointerup', handleDocUp, true);
      document.addEventListener('pointercancel', handleDocCancel, true);
      pressTrackersRef.current.set(key, tracker);
    },
    onPointerMove: (e: PointerEvent) => {
      const tracker = pressTrackersRef.current.get(key);
      if (!tracker || tracker.pointerId !== e.pointerId || tracker.moved) return;
      if (Math.hypot(e.clientX - tracker.startX, e.clientY - tracker.startY) > MOVE_CANCEL_PX) {
        tracker.moved = true;
        if (tracker.timer) {
          clearTimeout(tracker.timer);
          tracker.timer = null;
        }
      }
    },
    onPointerUp: (e: PointerEvent) => {
      const tracker = pressTrackersRef.current.get(key);
      if (!tracker || tracker.pointerId !== e.pointerId) return;
      finishPressTracker(key, false);
    },
    onPointerCancel: (e: PointerEvent) => {
      const tracker = pressTrackersRef.current.get(key);
      if (!tracker || tracker.pointerId !== e.pointerId) return;
      finishPressTracker(key, true);
    },
    onClick: (e: MouseEvent) => {
      e.stopPropagation();
      if (suppressClickKeysRef.current.has(key)) {
        suppressClickKeysRef.current.delete(key);
        return;
      }
      onTap();
    },
  }), [finishPressTracker]);

  const openQuickComposer = useCallback((snapshot: TaskModeTargetSnapshot) => {
    setComposerTarget(snapshot);
    setComposerDraft(snapshot.initialText ?? '');
    setComposerError(null);
  }, []);

  const openVoiceInput = useCallback((snapshot: TaskModeTargetSnapshot) => {
    setComposerTarget(null);
    setVoiceTarget(snapshot);
  }, []);

  const handleInsertComposerMarker = useCallback((marker: string) => {
    const el = composerTextareaRef.current;
    const { nextText, nextCaret } = insertCitationIntoTextarea(el, el?.value ?? composerDraft, marker);
    setComposerDraft(nextText);
    setComposerError(null);
    const restoreFocus = () => {
      const targetEl = composerTextareaRef.current;
      if (!targetEl) return;
      targetEl.focus();
      targetEl.setSelectionRange(nextCaret, nextCaret);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreFocus);
    else setTimeout(restoreFocus, 0);
  }, [composerDraft]);

  const handleInsertAddMarker = useCallback((marker: string) => {
    const el = addTextareaRef.current;
    const { nextText, nextCaret } = insertCitationIntoTextarea(el, el?.value ?? addMessage, marker);
    setAddMessage(nextText);
    setAddError(null);
    const restoreFocus = () => {
      const targetEl = addTextareaRef.current;
      if (!targetEl) return;
      targetEl.focus();
      targetEl.setSelectionRange(nextCaret, nextCaret);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreFocus);
    else setTimeout(restoreFocus, 0);
  }, [addMessage]);

  const handleSendComposer = useCallback(async () => {
    const target = composerTarget;
    const text = composerDraft.trim();
    if (!target || !text || composerSending) return;
    if (!isBrainSendable(target.serverId, target.sessionName)) {
      setComposerTarget(null);
      setComposerError(t('taskMode.viewer_readonly_hint', 'Read-only access'));
      return;
    }
    if (parseAliasMarkers(text).length > 0 && (!aliasLoaded || aliasError != null)) {
      setComposerError(t('alias.error.list_unavailable', 'Aliases are still loading or failed to load. Please try again in a moment.'));
      refetchAliases();
      return;
    }
    setComposerSending(true);
    setComposerError(null);
    try {
      await globalTaskModeStore.sendGlobalBrainMessage({
        serverId: target.serverId,
        sessionName: target.sessionName,
        text,
        ...(target.mode === 'reply' && target.taskTitle ? { taskTitle: target.taskTitle } : {}),
        locale,
        projectName: target.projectName,
        label: target.label,
        aliases: aliasAll,
        machines: machineAll,
      });
      setComposerTarget(null);
      setComposerDraft('');
    } catch (err) {
      setComposerError(err instanceof Error ? err.message : t('taskMode.send_failed', 'Failed to send message'));
    } finally {
      setComposerSending(false);
    }
  }, [aliasAll, aliasError, aliasLoaded, composerDraft, composerSending, composerTarget, isBrainSendable, locale, machineAll, refetchAliases, t]);

  const handleVoiceSend = useCallback((text: string): 'accepted' | 'pending' | 'rejected' => {
    const target = voiceTarget;
    const trimmed = text.trim();
    if (!target || !trimmed || !isBrainSendable(target.serverId, target.sessionName)) return 'rejected';
    if (parseAliasMarkers(trimmed).length > 0 && (!aliasLoaded || aliasError != null)) {
      refetchAliases();
      return 'rejected';
    }
    void globalTaskModeStore.sendGlobalBrainMessage({
      serverId: target.serverId,
      sessionName: target.sessionName,
      text: trimmed,
      ...(target.mode === 'reply' && target.taskTitle ? { taskTitle: target.taskTitle } : {}),
      locale,
      projectName: target.projectName,
      label: target.label,
      aliases: aliasAll,
      machines: machineAll,
    }).catch(() => {
      // Non-blocking error; voice overlay settles cleanly and store preserves recent state on success.
    });
    return 'accepted';
  }, [aliasAll, aliasError, aliasLoaded, isBrainSendable, locale, machineAll, refetchAliases, voiceTarget]);

  const handleAddDispatch = useCallback(async () => {
    const text = addMessage.trim();
    if (!addServerId || !addSessionName || !text || addSending) return;
    if (!isBrainSendable(addServerId, addSessionName)) {
      setAddError(t('taskMode.viewer_readonly_hint', 'Read-only access'));
      return;
    }
    if (parseAliasMarkers(text).length > 0 && (!aliasLoaded || aliasError != null)) {
      setAddError(t('alias.error.list_unavailable', 'Aliases are still loading or failed to load. Please try again in a moment.'));
      refetchAliases();
      return;
    }
    const serverMeta = state.servers.find((s) => s.id === addServerId);
    const brainMeta = state.brains.find((b) => b.serverId === addServerId && b.sessionName === addSessionName);
    setAddSending(true);
    setAddError(null);
    try {
      await globalTaskModeStore.sendGlobalBrainMessage({
        serverId: addServerId,
        sessionName: addSessionName,
        text,
        locale,
        projectName: brainMeta?.projectName,
        label: resolveReadableSessionName([brainMeta?.label, brainMeta?.projectName], addSessionName),
        aliases: aliasAll,
        machines: machineAll,
      });
      setAddModalOpen(false);
      setAddMessage('');
      if (serverMeta && mutedSet.has(serverMeta.id)) {
        globalTaskModeStore.toggleMutedServer(serverMeta.id);
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : t('taskMode.send_failed', 'Failed to send message'));
    } finally {
      setAddSending(false);
    }
  }, [addMessage, addSending, addServerId, addSessionName, aliasAll, aliasError, aliasLoaded, isBrainSendable, locale, machineAll, mutedSet, refetchAliases, state.brains, state.servers, t]);

  const handleToggleManualSpeak = useCallback((task: GlobalTaskSummaryRow, previewText: string, eventId: string) => {
    const manualMsgId = `gt-manual:${task.serverId}:${task.taskId}:${eventId}`;
    pendingTtsQueueRef.current.length = 0;
    if (ttsState.status === 'speaking' && ttsState.activeMessageId === manualMsgId) {
      void stopSpeaking();
      return;
    }
    const serverLabel = task.serverName || task.serverId;
    const spoken = t('taskMode.tts_brain_prefix', { server: serverLabel, text: previewText });
    taskModeSpokenIdsRef.current.add(manualMsgId);
    void speakText(spoken, { messageId: manualMsgId, lang: locale, queue: false });
  }, [locale, t, ttsState.activeMessageId, ttsState.status]);

  const toggleExpandTask = useCallback((key: string) => {
    setExpandedTaskKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const openBriefModal = useCallback((task: GlobalTaskSummaryRow, initialTab: GlobalTaskBriefTab) => {
    setRevealedSwipeKey(null);
    setDraggingSwipe(null);
    setCardContextMenu(null);
    setBriefModalState({ task, initialTab });
  }, []);

  const openCloseConfirm = useCallback((task: GlobalTaskSummaryRow, action: TaskPairCloseAction = 'cancel') => {
    setRevealedSwipeKey(null);
    setDraggingSwipe(null);
    setCardContextMenu(null);
    setCloseError(null);
    setCloseConfirmTarget({
      serverId: task.serverId,
      taskId: task.taskId,
      title: task.title,
      action,
      status: task.status,
    });
  }, []);

  const handleConfirmCloseTask = useCallback(async () => {
    const target = closeConfirmTarget;
    if (!target || closeSending) return;
    const liveTask = state.tasks.find(
      (item) => item.serverId === target.serverId && item.taskId === target.taskId,
    );
    if (!isTaskCloseable(liveTask)) {
      setCloseConfirmTarget(null);
      setCloseError(null);
      return;
    }
    setCloseSending(true);
    setCloseError(null);
    try {
      const result = await globalTaskModeStore.closeTaskPair({
        serverId: target.serverId,
        taskId: target.taskId,
        action: target.action,
        ...(target.action === 'done' ? { force: true } : {}),
      });
      if (!result.ok) {
        setCloseError(formatTaskPairCloseError(result.error, (k, d) => t(k, d ?? k)));
        return;
      }
      setCloseConfirmTarget(null);
      setCloseError(null);
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : t('taskMode.cancel_failed', 'Failed to cancel task'));
    } finally {
      setCloseSending(false);
    }
  }, [closeConfirmTarget, closeSending, isTaskCloseable, state.tasks, t]);

  const startCardSwipe = useCallback((
    key: string,
    task: GlobalTaskSummaryRow,
    clientX: number,
    clientY: number,
    source: 'touch' | 'pointer',
    eventTarget: EventTarget | null,
    pointerId?: number,
  ) => {
    const role = resolveEffectiveShareRole(task.shareRole, serversById.get(task.serverId)?.shareRole);
    if (task.isTerminal || !canCloseWithShareRole(role)) return;
    if (source === 'pointer' && swipeDragRef.current?.source === 'touch') return;
    const el = eventTarget as Element | null;
    if (el?.closest?.('button, a, input, textarea, select')) return;
    if (
      canReserveTaskModeSwipeStart(
        eventTarget,
        [{ clientX, clientY, target: eventTarget }],
        {
          enabled: true,
          inTaskMode: true,
          document: el?.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined),
        },
      )
    ) {
      return;
    }
    swipeDragRef.current = {
      key,
      startX: clientX,
      startY: clientY,
      dx: 0,
      mode: 'undecided',
      source,
      pointerId,
      baseOffset: revealedSwipeKey === key ? SWIPE_REVEAL_OFFSET_PX : 0,
    };
  }, [revealedSwipeKey, serversById]);

  const moveCardSwipe = useCallback((
    key: string,
    clientX: number,
    clientY: number,
    source: 'touch' | 'pointer',
    pointerId?: number,
  ) => {
    const drag = swipeDragRef.current;
    if (!drag || drag.key !== key || drag.source !== source) return;
    if (source === 'pointer' && pointerId !== drag.pointerId) return;
    const dx = clientX - drag.startX;
    const dy = clientY - drag.startY;
    drag.dx = dx;
    if (drag.mode === 'undecided') {
      if (Math.abs(dy) > SWIPE_VERTICAL_SLOP_PX && Math.abs(dy) >= Math.abs(dx)) {
        drag.mode = 'vertical';
        setDraggingSwipe(null);
        return;
      }
      const wantsHorizontalLeft = dx < SWIPE_START_DX_PX && Math.abs(dx) > Math.abs(dy) * 1.4;
      const wantsDismissRight = drag.baseOffset < 0 && dx > 12 && Math.abs(dx) > Math.abs(dy) * 1.4;
      if (wantsHorizontalLeft || wantsDismissRight) {
        drag.mode = 'horizontal';
        suppressCardClickKeyRef.current = key;
      } else {
        return;
      }
    }
    if (drag.mode === 'horizontal') {
      const nextOffset = Math.max(SWIPE_MIN_OFFSET_PX, Math.min(0, drag.baseOffset + dx));
      setDraggingSwipe({ key, offset: nextOffset });
    }
  }, []);

  const endCardSwipe = useCallback((
    key: string,
    task: GlobalTaskSummaryRow,
    source: 'touch' | 'pointer',
    cancelled = false,
    pointerId?: number,
  ) => {
    const drag = swipeDragRef.current;
    if (!drag || drag.key !== key || drag.source !== source) return;
    if (source === 'pointer' && pointerId !== undefined && pointerId !== drag.pointerId) return;
    swipeDragRef.current = null;
    setDraggingSwipe(null);
    if (cancelled || drag.mode !== 'horizontal') {
      return;
    }
    const finalOffset = Math.max(SWIPE_MIN_OFFSET_PX, Math.min(0, drag.baseOffset + drag.dx));
    if (!task.isTerminal && Math.abs(finalOffset) >= SWIPE_CONFIRM_THRESHOLD_PX) {
      openCloseConfirm(task, 'cancel');
    } else if (!task.isTerminal && Math.abs(finalOffset) >= SWIPE_REVEAL_THRESHOLD_PX) {
      setRevealedSwipeKey(key);
    } else {
      setRevealedSwipeKey((prev) => (prev === key ? null : prev));
    }
  }, [openCloseConfirm]);

  const renderTaskStatusLabel = (task: GlobalTaskSummaryRow): string => {
    if (!task.isTerminal) {
      if (task.scheduling?.manual) return t('taskPair.status.paused');
      if ((task.scheduling?.dependsOn?.length ?? 0) > 0 || (task.scheduling?.hiddenDependencyCount ?? 0) > 0) {
        return t('taskPair.status.waiting_dependencies');
      }
    }
    if (task.flags.includes('blocked')) return t('taskPair.flag.blocked');
    if (task.flags.includes('needs_input')) return t('taskPair.flag.needs_input');
    if (task.status === 'rework' && task.round > 0) {
      return t('taskPair.status.rework_round', { round: task.round });
    }
    return t(`taskPair.status.${task.status}`, { defaultValue: task.status });
  };

  const resolveTaskDisplayLabels = (task: GlobalTaskSummaryRow): {
    statusLabel: string;
    executorDisplay: string;
    auditorDisplay: string;
  } => {
    const statusLabel = renderTaskStatusLabel(task);
    const execNorm = taskPairDisplaySessionLabel('', task.executorLabel) ?? task.executorLabel?.trim();
    const execReadable = pickReadableSessionDisplay([execNorm]);
    const executorDisplay = execReadable ? formatLabel(execReadable) : t('taskPair.card_unassigned');
    let auditorDisplay: string;
    if (task.auditor === 'none') {
      auditorDisplay = t('taskMode.auditor_none', 'None');
    } else {
      const audNorm = task.auditorLabel
        ? (taskPairDisplaySessionLabel(task.auditor ?? '', task.auditorLabel) ?? task.auditorLabel.trim())
        : undefined;
      const audReadable = pickReadableSessionDisplay([audNorm], task.auditor);
      if (audReadable) auditorDisplay = formatLabel(audReadable);
      else if (task.auditor && !isInternalSessionDisplayValue(task.auditor)) auditorDisplay = formatLabel(task.auditor);
      else auditorDisplay = task.auditor ? t('taskPair.panel_auditor') : t('taskPair.card_unassigned');
    }
    return { statusLabel, executorDisplay, auditorDisplay };
  };

  const renderTaskCard = (task: GlobalTaskSummaryRow) => {
    const key = taskKey(task.serverId, task.taskId);
    const expanded = expandedTaskKeys.has(key);
    const tone = resolveStatusTone(task);
    const latestBrainEvent = attributedBrainEvents.get(key);
    const manualMsgId = latestBrainEvent ? `gt-manual:${task.serverId}:${task.taskId}:${latestBrainEvent.eventId}` : '';
    const isSpeakingThisCard = Boolean(
      latestBrainEvent
      && ttsState.status === 'speaking'
      && ttsState.activeMessageId === manualMsgId,
    );

    const total = task.checklist.total;
    const implDone = Math.min(total, Math.max(0, task.checklist.implemented));
    const auditDone = Math.min(total, Math.max(0, task.checklist.audited));
    const implPct = total > 0 ? Math.round((implDone / total) * 100) : 0;
    const auditPct = total > 0 ? Math.round((auditDone / total) * 100) : 0;
    const hasAuditProgress = !(isNoAuditorSentinel(task.auditor) || isNoAuditorSentinel(task.auditorModel)) || auditDone > 0;

    const effectiveStartTs = typeof task.startedAt === 'number' && Number.isFinite(task.startedAt) && task.startedAt > 0
      ? task.startedAt
      : (typeof task.createdAt === 'number' && Number.isFinite(task.createdAt) && task.createdAt > 0 ? task.createdAt : 0);
    const startTimeText = effectiveStartTs > 0 ? formatUpdatedRelative(effectiveStartTs, locale) : '';
    const durationText = effectiveStartTs > 0
      ? formatTaskDuration({
          startedAt: effectiveStartTs,
          endedAt: task.endedAt,
          updatedAt: task.updatedAt,
          now,
          terminal: task.isTerminal,
        }, durationUnits)
      : undefined;
    const timingEl = (startTimeText || durationText) ? (
      <span class="global-task-card-timing" data-testid={`task-mode-timing-${task.taskId}`}>
        {startTimeText && durationText
          ? `${startTimeText} · ⏱ ${durationText}`
          : (durationText ? `⏱ ${durationText}` : startTimeText)}
      </span>
    ) : null;

    const taskBrainLabel = resolveTaskBrainLabel(task);
    const modelDisplay = formatTaskCardModels(task.executorModel, task.auditorModel, task.auditor);
    const { executorDisplay, auditorDisplay } = resolveTaskDisplayLabels(task);
    const { pendingDepTitlesText, doneDepTitlesText, waitNote } = resolveTaskSchedulingDisplay(task, tasksByServer);

    const replySnapshot: TaskModeTargetSnapshot = {
      serverId: task.serverId,
      serverName: task.serverName,
      sessionName: task.brainSession,
      label: taskBrainLabel,
      projectName: task.projectName,
      taskId: task.taskId,
      taskTitle: task.title,
      taskStatus: task.status,
      mode: 'reply',
    };

    const replyPressProps = bindDualActionButton(
      `reply:${key}`,
      () => openQuickComposer(replySnapshot),
      () => openVoiceInput(replySnapshot),
    );

    const cardServerMeta = serversById.get(task.serverId);
    const cardBrainMeta = brainsByKey.get(brainKey(task.serverId, task.brainSession));
    const effectiveRole = resolveEffectiveShareRole(cardBrainMeta?.shareRole ?? task.shareRole, cardServerMeta?.shareRole);
    const effectiveScope: GlobalTaskAccessScope = cardBrainMeta?.accessScope ?? task.accessScope ?? cardServerMeta?.accessScope ?? 'owner';
    const effectiveGroupName = cardBrainMeta?.groupName ?? task.groupName ?? cardServerMeta?.groupName;
    const effectiveOwnerLabel = cardBrainMeta?.ownerLabel ?? task.ownerLabel ?? cardServerMeta?.ownerLabel;
    const canSendTask = canSendWithShareRole(effectiveRole);
    const canCloseTask = canCloseWithShareRole(effectiveRole);
    const canOpenSession = canOpenTaskSession(task);
    const isSharedCard = effectiveScope !== 'owner' || effectiveRole !== 'owner';
    const showScopeBadge = isSharedCard || Boolean(effectiveGroupName);
    const sharedScopeBadgeText = effectiveGroupName
      ? effectiveGroupName
      : (effectiveScope === 'session_share' || (effectiveScope === 'org_oversight' && isGlobalTaskServerSessionScoped(cardServerMeta)))
        ? t('taskMode.scope_shared_project', 'Shared project')
        : t('taskMode.scope_shared_server', 'Shared');
    const sharedScopeTitle = effectiveScope === 'owner' && effectiveRole === 'owner' && effectiveGroupName
      ? effectiveGroupName
      : [
          (effectiveScope === 'session_share' || (effectiveScope === 'org_oversight' && isGlobalTaskServerSessionScoped(cardServerMeta)))
            ? t('taskMode.scope_shared_project', 'Shared project')
            : t('taskMode.scope_shared_server', 'Shared'),
          effectiveGroupName,
          effectiveRole === 'viewer'
            ? t('taskMode.role_viewer', 'Read-only')
            : effectiveRole === 'participant'
              ? t('taskMode.role_participant', 'Participant')
              : null,
        ].filter(Boolean).join(' · ');

    const swipeOffset = (!task.isTerminal && canCloseTask)
      ? (draggingSwipe?.key === key ? draggingSwipe.offset : (revealedSwipeKey === key ? SWIPE_REVEAL_OFFSET_PX : 0))
      : 0;
    const isSwipeDragging = draggingSwipe?.key === key;
    const visibleFlags = filterVisibleTaskPairFlags(task);
    const flagChipsEl = visibleFlags.length > 0 ? (
      <div class="global-task-detail-flags">
        {visibleFlags.map((flag) => (
          <span key={flag} class="global-task-flag-chip">
            {t(`taskPair.flag.${flag}`, { defaultValue: flag })}
          </span>
        ))}
      </div>
    ) : null;

    const renderCardActionButtons = (variant: 'running' | 'detail') => {
      const compact = variant === 'running';
      return (
        <>
          <button
            type="button"
            class={`global-task-brief-detail-btn${compact ? ' is-compact' : ''}`}
            data-testid={compact ? `task-mode-running-brief-${task.taskId}` : `task-mode-detail-brief-${task.taskId}`}
            onClick={(e) => {
              e.stopPropagation();
              openBriefModal(task, total > 0 ? 'checklist' : 'brief');
            }}
          >
            <span aria-hidden="true">◈</span>
            {t('taskMode.view_brief_progress', 'Brief & Progress')}
          </button>
          {canOpenSession && (
            <button
              type="button"
              class={`global-task-jump-btn${compact ? ' is-compact' : ''}`}
              data-testid={compact ? `task-mode-running-jump-${task.taskId}` : `task-mode-jump-${task.taskId}`}
              onClick={(e) => {
                e.stopPropagation();
                onJumpToSession(task.serverId, task.brainSession, {
                  taskId: task.taskId,
                  title: task.title,
                  status: task.status,
                });
              }}
            >
              {t('taskMode.enter_session', 'Open session')}
            </button>
          )}
        </>
      );
    };

    return (
      <article
        key={key}
        class={`global-task-card is-${tone}${task.isTerminal ? ' is-terminal' : ''}${expanded ? ' is-expanded' : ''}${swipeOffset < 0 ? ' is-swiped' : ''}`}
        data-testid={`task-mode-card-${task.taskId}`}
        data-task-summary-key={key}
        data-task-card-swipeable={!task.isTerminal && canCloseTask ? 'true' : undefined}
        onClick={() => {
          if (suppressCardClickKeyRef.current === key) {
            suppressCardClickKeyRef.current = null;
            return;
          }
          if (revealedSwipeKey === key) {
            setRevealedSwipeKey(null);
            return;
          }
          toggleExpandTask(key);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const pos = clampContextMenuPosition(e.clientX, e.clientY, 210, 150);
          setCardContextMenu({ task, x: pos.x, y: pos.y });
        }}
        onTouchStart={(e) => {
          if (e.touches.length !== 1) return;
          const touch = e.touches[0]!;
          startCardSwipe(key, task, touch.clientX, touch.clientY, 'touch', e.target);
        }}
        onTouchMove={(e) => {
          if (e.touches.length !== 1) return;
          const touch = e.touches[0]!;
          moveCardSwipe(key, touch.clientX, touch.clientY, 'touch');
        }}
        onTouchEnd={() => endCardSwipe(key, task, 'touch', false)}
        onTouchCancel={() => endCardSwipe(key, task, 'touch', true)}
        onPointerDown={(e) => {
          if (e.pointerType !== 'touch') return;
          startCardSwipe(key, task, e.clientX, e.clientY, 'pointer', e.target, e.pointerId);
        }}
        onPointerMove={(e) => {
          if (e.pointerType !== 'touch') return;
          moveCardSwipe(key, e.clientX, e.clientY, 'pointer', e.pointerId);
        }}
        onPointerUp={(e) => {
          if (e.pointerType !== 'touch') return;
          endCardSwipe(key, task, 'pointer', false, e.pointerId);
        }}
        onPointerCancel={(e) => {
          if (e.pointerType !== 'touch') return;
          endCardSwipe(key, task, 'pointer', true, e.pointerId);
        }}
      >
        {!task.isTerminal && canCloseTask && swipeOffset < 0 && (
          <div class="global-task-swipe-action">
            <button
              type="button"
              class="global-task-swipe-cancel-btn"
              data-testid={`task-mode-swipe-cancel-${task.taskId}`}
              onClick={(e) => {
                e.stopPropagation();
                openCloseConfirm(task, 'cancel');
              }}
            >
              {t('taskMode.swipe_cancel_hint', 'Cancel')}
            </button>
          </div>
        )}
        <div
          class={`global-task-card-surface${isSwipeDragging ? ' is-dragging' : ''}`}
          style={swipeOffset !== 0 ? { transform: `translateX(${swipeOffset}px)` } : undefined}
        >
        <div class="global-task-card-main">
          <div class="global-task-card-content">
            <div class="global-task-card-meta">
              <span class={`global-task-server-tag${task.serverOnline ? ' is-online' : ' is-offline'}`} title={task.serverName}>
                <span class="global-task-dot" aria-hidden="true" />
                <span class="global-task-tag-text">{task.serverName}</span>
              </span>
              {(() => {
                const dept = resolveTaskDept(task);
                if (!dept) return null;
                return (
                  <span class="opc-task-dept-badge" data-testid="task-mode-dept-badge" title={dept.name}>
                    {dept.name}
                  </span>
                );
              })()}
              <span class="global-task-brain-tag" title={taskBrainLabel}>{taskBrainLabel}</span>
              <span class={`global-task-status-badge is-${tone}`}>{renderTaskStatusLabel(task)}</span>
              {task.round > 0 && (
                <span class="global-task-round-badge">R{task.round}</span>
              )}
              {modelDisplay && (
                <span
                  class="global-task-model-tag"
                  data-testid={`task-mode-models-${task.taskId}`}
                  title={modelDisplay.title}
                >
                  {modelDisplay.label}
                </span>
              )}
              {showScopeBadge && (
                <span
                  class="global-task-share-badge"
                  data-testid={`task-mode-share-scope-${task.taskId}`}
                  title={sharedScopeTitle}
                >
                  {sharedScopeBadgeText}
                </span>
              )}
              {effectiveOwnerLabel && (
                <span
                  class="global-task-owner-tag"
                  data-testid={`task-mode-owner-${task.taskId}`}
                  title={t('taskMode.owner_label', { owner: effectiveOwnerLabel, defaultValue: `Owner: ${effectiveOwnerLabel}` })}
                >
                  {effectiveOwnerLabel}
                </span>
              )}
              <div class="global-task-card-quick-actions">
                <button
                  type="button"
                  class="global-task-brief-icon-btn"
                  data-testid={`task-mode-brief-btn-${task.taskId}`}
                  title={t('taskMode.view_brief_progress', 'Brief & Progress')}
                  aria-label={t('taskMode.view_brief_progress', 'Brief & Progress')}
                  onClick={(e) => {
                    e.stopPropagation();
                    openBriefModal(task, total > 0 ? 'checklist' : 'brief');
                  }}
                >
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="4" y="3" width="16" height="18" rx="2" />
                    <path d="M8 8h8M8 12h8M8 16h5" />
                  </svg>
                </button>
                {canSendTask ? (
                  <button
                    type="button"
                    class="global-task-reply-btn"
                    data-testid={`task-mode-reply-${task.taskId}`}
                    title={t('taskMode.reply_hint', 'Tap to type, hold for voice')}
                    aria-label={task.isTerminal ? t('taskMode.follow_up', 'Follow up') : t('taskMode.reply', 'Reply')}
                    {...replyPressProps}
                  >
                    <ReplyGlyph size={12} />
                    <MicGlyph size={11} />
                  </button>
                ) : (
                  <span
                    class="global-task-viewer-chip"
                    data-testid={`task-mode-viewer-${task.taskId}`}
                    title={t('taskMode.viewer_readonly_hint', 'Read-only access')}
                  >
                    {t('taskMode.role_viewer', 'Read-only')}
                  </span>
                )}
              </div>
            </div>

            <div class="global-task-card-title" title={task.title}>{task.title}</div>

            {(pendingDepTitlesText || doneDepTitlesText || waitNote) && (
              <div
                class="global-task-scheduling-meta"
                data-testid={`task-mode-scheduling-${task.taskId}`}
                title={[
                  pendingDepTitlesText ? t('taskPair.waiting_for_tasks', { tasks: pendingDepTitlesText }) : '',
                  doneDepTitlesText ? `✓ ${doneDepTitlesText} (${t('taskPair.status.done')})` : '',
                  waitNote,
                ].filter(Boolean).join(' · ')}
              >
                {pendingDepTitlesText && (
                  <span
                    class="global-task-scheduling-deps"
                    data-testid={`task-mode-scheduling-deps-${task.taskId}`}
                  >
                    {t('taskPair.waiting_for_tasks', { tasks: pendingDepTitlesText })}
                  </span>
                )}
                {doneDepTitlesText && (
                  <span
                    class="global-task-scheduling-done"
                    data-testid={`task-mode-scheduling-done-${task.taskId}`}
                  >
                    {`✓ ${doneDepTitlesText} (${t('taskPair.status.done')})`}
                  </span>
                )}
                {waitNote && (
                  <span class="global-task-scheduling-note">{waitNote}</span>
                )}
              </div>
            )}

            {total > 0 && (
              <div
                class="global-task-progress-wrap is-inspectable"
                data-testid={`task-mode-progress-${task.taskId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  openBriefModal(task, 'checklist');
                }}
              >
                <button
                  type="button"
                  class="global-task-progress-inspect-btn"
                  data-testid={`task-mode-progress-btn-${task.taskId}`}
                  title={t('taskMode.brief_inspect_hint', 'Inspect checklist & brief')}
                  aria-label={t('taskMode.brief_inspect_hint', 'Inspect checklist & brief')}
                  onClick={(e) => {
                    e.stopPropagation();
                    openBriefModal(task, 'checklist');
                  }}
                >
                  <div class="global-task-progress-labels">
                    <span class="global-task-progress-impl-label" data-testid={`task-mode-impl-progress-${task.taskId}`}>
                      {t('taskMode.progress_impl', { done: implDone, total })}
                    </span>
                    {hasAuditProgress && (
                      <span class="global-task-progress-audit-label" data-testid={`task-mode-audit-progress-${task.taskId}`}>
                        {t('taskMode.progress_audit', { done: auditDone, total })}
                      </span>
                    )}
                  </div>
                  <svg class="global-task-progress-hud-glyph" width="9" height="9" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
                    <path d="M6 1.5L10.5 6L6 10.5L1.5 6Z" />
                    <circle cx="6" cy="6" r="1.2" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <div class="global-task-progress-track" aria-hidden="true">
                  <div class="global-task-progress-impl-bar" style={{ width: `${implPct}%` }} />
                  {hasAuditProgress && (
                    <div class="global-task-progress-audit-bar" style={{ width: `${auditPct}%` }} />
                  )}
                </div>
                {timingEl}
              </div>
            )}

            {total === 0 && timingEl && (
              <div class="global-task-timing-row">{timingEl}</div>
            )}

            {(() => {
              const allowRetained = activeTasks.length > 0;
              const auditDisplay = task.lastAudit?.summary
                ? resolveTaskCardSummaryDisplay({
                    taskId: task.taskId,
                    title: task.title,
                    rawText: task.lastAudit.summary,
                    status: task.status,
                    round: task.lastAudit.round ?? task.round,
                    locale,
                  }, proSummaries, proUnlocked, allowRetained ? retainedProSummariesBySlot[taskSummarySlotKey(task.serverId, task.taskId, 'audit')]?.summary : undefined)
                : undefined;
              const secondarySlots = resolveVisibleCardSecondarySummarySlots(task, latestBrainEvent, auditDisplay?.text);
              const liveDisplay = secondarySlots.showLive && task.liveSummary
                ? resolveTaskCardSummaryDisplay({
                    taskId: task.taskId,
                    title: task.title,
                    rawText: task.liveSummary,
                    status: task.status,
                    round: task.round,
                    locale,
                  }, proSummaries, proUnlocked, allowRetained ? retainedProSummariesBySlot[taskSummarySlotKey(task.serverId, task.taskId, 'live')]?.summary : undefined)
                : undefined;
              const brainDisplay = secondarySlots.showBrain && latestBrainEvent
                ? resolveTaskCardSummaryDisplay(
                    buildBrainPreviewSummaryArgs(task, latestBrainEvent.text, locale),
                    proSummaries,
                    proUnlocked,
                    allowRetained ? retainedProSummariesBySlot[taskSummarySlotKey(task.serverId, task.taskId, 'brain')]?.summary : undefined,
                  )
                : undefined;
              const shownBrainText = brainDisplay?.text || latestBrainEvent?.text || '';
              return (
                <>
                  {task.lastAudit && (
                    <TaskAuditVerdictStrip
                      audit={task.lastAudit}
                      taskId={task.taskId}
                      testIdPrefix="task-mode"
                      displaySummary={auditDisplay?.text}
                      isAiSummary={auditDisplay?.isAi}
                      onOpenDetails={() => openBriefModal(task, 'audit')}
                    />
                  )}

                  {secondarySlots.showLive && task.liveSummary && liveDisplay && (
                    <div class="global-task-live-summary" title={task.liveSummary}>
                      {liveDisplay.isAi && liveDisplay.text.trim() && (
                        <ProAiSummaryBadge size={10} testId={`task-mode-live-ai-badge-${task.taskId}`} />
                      )}
                      {liveDisplay.text}
                    </div>
                  )}

                  {secondarySlots.showBrain && latestBrainEvent && brainDisplay && (
                    <div
                      class="global-task-brain-preview"
                      data-testid={`task-mode-brain-preview-${task.taskId}`}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <span class="global-task-brain-preview-text" title={latestBrainEvent.text}>
                        {brainDisplay.isAi && brainDisplay.text.trim() && (
                          <ProAiSummaryBadge size={10} testId={`task-mode-brain-ai-badge-${task.taskId}`} />
                        )}
                        {shownBrainText}
                      </span>
                      <button
                        type="button"
                        class={`global-task-speak-btn${isSpeakingThisCard ? ' is-speaking' : ''}`}
                        data-testid={`task-mode-speak-${task.taskId}`}
                        title={isSpeakingThisCard ? t('taskMode.stop_speak', 'Stop speaking') : t('taskMode.speak_reply', 'Read aloud')}
                        aria-label={isSpeakingThisCard ? t('taskMode.stop_speak', 'Stop speaking') : t('taskMode.speak_reply', 'Read aloud')}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleManualSpeak(task, latestBrainEvent.text, latestBrainEvent.eventId);
                        }}
                      >
                        <SpeakerGlyph active={!isSpeakingThisCard} size={13} />
                      </button>
                    </div>
                  )}
                </>
              );
            })()}

            {!task.isTerminal && !expanded && (
              <div class="global-task-desktop-running-meta" data-testid={`task-mode-running-meta-${task.taskId}`}>
                {flagChipsEl}
                <div class="global-task-desktop-running-bar">
                  <div class="global-task-desktop-running-row">
                    <span>{t('taskPair.card_executor')}: {executorDisplay}</span>
                    <span>{t('taskPair.card_auditor')}: {auditorDisplay}</span>
                    {task.projectName && task.projectName !== taskBrainLabel && (
                      <span>{t('taskMode.project_label', 'Project')}: {task.projectName}</span>
                    )}
                    {task.updatedAt > 0 && <span>{formatUpdatedRelative(task.updatedAt, locale)}</span>}
                  </div>
                  <div class="global-task-desktop-running-actions" onClick={(e) => e.stopPropagation()}>
                    {renderCardActionButtons('running')}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        {expanded && (
          <div class="global-task-card-details" data-testid={`task-mode-details-${task.taskId}`} onClick={(e) => e.stopPropagation()}>
            <div class="global-task-detail-row">
              <span>{t('taskPair.card_executor')}: {executorDisplay}</span>
              <span>
                {t('taskPair.card_auditor')}: {auditorDisplay}
              </span>
              {task.projectName && <span>{t('taskMode.project_label', 'Project')}: {task.projectName}</span>}
              {task.updatedAt > 0 && <span>{formatUpdatedRelative(task.updatedAt, locale)}</span>}
            </div>
            {flagChipsEl}
            <div class="global-task-detail-footer">
              <button
                type="button"
                class="global-task-card-collapse-btn"
                data-testid={`task-mode-collapse-${task.taskId}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggleExpandTask(key);
                }}
                aria-label={t('taskPair.card_collapse')}
                title={t('taskPair.card_collapse')}
              >
                <span aria-hidden="true">▲</span>
                <span>{t('taskPair.card_collapse')}</span>
              </button>
              <div class="global-task-detail-actions">
                {renderCardActionButtons('detail')}
              </div>
            </div>
          </div>
        )}
        </div>
      </article>
    );
  };

  const filterChips: Array<{ id: GlobalTaskStatusFilter; label: string; count: number }> = [
    { id: 'all', label: t('taskMode.filter_all', 'All'), count: counts.all },
    { id: 'attention', label: t('taskMode.filter_attention', 'Attention'), count: counts.attention },
    { id: 'working', label: t('taskMode.filter_working', 'Working'), count: counts.working },
    { id: 'audit', label: t('taskMode.filter_audit', 'Audit'), count: counts.audit },
    { id: 'done', label: t('taskMode.filter_done', 'Done'), count: counts.done },
  ];

  const totalServersCount = state.servers.length;
  const activeServersCount = state.servers.filter((s) => !mutedSet.has(s.id)).length;
  const serverFilterLabel = t('taskMode.server_filter', { active: activeServersCount, total: totalServersCount });
  const syncLabel = state.connected
    ? t('taskMode.live_sync', 'Live sync')
    : state.connecting
      ? t('common.reconnecting', 'Reconnecting…')
      : t('common.disconnected', 'Disconnected');
  const addServerMeta = serversById.get(addServerId);
  const brainsForSelectedAddServer = state.brains.filter(
    (b) => b.serverId === addServerId && canSendWithShareRole(resolveEffectiveShareRole(b.shareRole, addServerMeta?.shareRole)),
  );
  const isAddTargetPinned = Boolean(addServerId && addSessionName && pinnedBrainKeys.has(brainKey(addServerId, addSessionName)));

  const quickReplyChips = [
    t('taskMode.quick_chip_continue', 'Continue'),
    t('taskMode.quick_chip_status', 'Report status & blockers'),
    t('taskMode.quick_chip_merge', 'Approved to merge'),
  ];

  return (
    <div class="global-task-mode-view" data-testid="global-task-mode-view">
      {/* Top Bar */}
      <header class="global-task-mode-topbar">
        <div class="global-task-mode-topbar-left">
          <div class="global-task-mode-switcher" role="tablist" aria-label={t('taskMode.title', 'Task Mode')}>
            <button
              type="button"
              class="global-task-mode-switch-btn"
              data-testid="task-mode-exit-btn"
              onClick={onExit}
            >
              {t('taskMode.workspace_tab', 'Workspace')}
            </button>
            <button
              type="button"
              class="global-task-mode-switch-btn is-active"
              aria-current="page"
            >
              {t('taskMode.title', 'Task Mode')}
            </button>
          </div>

          <div class="global-task-mode-filters" role="group" aria-label={t('taskMode.status_filter_label', 'Status filter')}>
            {filterChips.map((chip) => {
              const filterAria = `${chip.label} (${chip.count})`;
              return (
                <button
                  key={chip.id}
                  type="button"
                  class={`global-task-mode-filter-pill${statusFilter === chip.id ? ' is-active' : ''}${chip.id === 'attention' && chip.count > 0 ? ' has-attention' : ''}`}
                  data-filter={chip.id}
                  data-testid={`task-mode-filter-${chip.id}`}
                  title={filterAria}
                  aria-label={filterAria}
                  aria-pressed={statusFilter === chip.id}
                  onClick={() => setStatusFilter(chip.id)}
                >
                  <span class="global-task-mode-filter-icon" aria-hidden="true">
                    <StatusFilterIcon filter={chip.id} />
                  </span>
                  <span class="global-task-mode-filter-count">{chip.count}</span>
                </button>
              );
            })}
            {availableOrgDeptChips.length > 0 && (
              <>
                <button
                  type="button"
                  class={`global-task-mode-filter-pill opc-task-dept-chip${orgDeptFilterId === 'all' ? ' is-active' : ''}`}
                  data-testid="task-mode-dept-filter-all"
                  aria-pressed={orgDeptFilterId === 'all'}
                  onClick={() => setOrgDeptFilterId('all')}
                >
                  {t('opcHub.filters.allDepts')}
                </button>
                {availableOrgDeptChips.map((dept) => (
                  <button
                    key={dept.id}
                    type="button"
                    class={`global-task-mode-filter-pill opc-task-dept-chip${orgDeptFilterId === dept.id ? ' is-active' : ''}`}
                    data-testid={`task-mode-dept-filter-${dept.id}`}
                    aria-pressed={orgDeptFilterId === dept.id}
                    onClick={() => setOrgDeptFilterId(dept.id)}
                  >
                    {dept.name} ({dept.count})
                  </button>
                ))}
              </>
            )}
          </div>
        </div>

        <div class="global-task-mode-topbar-right">
          {showProHeaderBtn && (
            <ProPrestigeButton
              proUnlocked={proUnlocked}
              size={11}
              className="global-task-pro-btn"
              testId="task-mode-pro-btn"
              title={proUnlocked
                ? t('settings.pro_extension_manage')
                : t('pro.task_mode_guide_text', 'Unlock IM.codes Pro for on-device AI task summaries & live overview')}
              onClick={() => {
                if (proUnlocked) void openNativeProSettings();
                else void openNativeProPaywall('task_mode_header');
              }}
            />
          )}
          <div
            class={`global-task-mode-sync-badge${state.connected ? ' is-connected' : state.error ? ' is-error' : ' is-connecting'}`}
            data-testid="task-mode-sync-badge"
            title={syncLabel}
            aria-label={syncLabel}
          >
            <span class="global-task-mode-sync-dot" aria-hidden="true" />
            <span class="global-task-mode-sync-label">{syncLabel}</span>
          </div>

          {/* Reused unified TTS auto-read + quick settings popover */}
          <div ref={ttsControlRef} class="chat-tts-control-wrap">
            <div class="chat-tts-control-group" data-testid="task-mode-tts-control-group">
              <button
                type="button"
                class={`chat-tts-autoread-btn${ttsAutoRead ? ' is-active' : ''}${ttsAutoRead && ttsState.status === 'speaking' ? ' is-speaking' : ''}`}
                data-testid="task-mode-tts-autoread-btn"
                title={ttsAutoRead ? t('chat.tts_autoread_off') : t('chat.tts_autoread_on')}
                aria-label={ttsAutoRead ? t('chat.tts_autoread_off') : t('chat.tts_autoread_on')}
                aria-pressed={ttsAutoRead}
                onClick={() => {
                  const next = !ttsAutoRead;
                  setTtsAutoReadEnabled(next);
                  setTtsAutoRead(next);
                  if (!next) {
                    pendingTtsQueueRef.current.length = 0;
                    void stopSpeaking();
                  }
                }}
              >
                <SpeakerGlyph active={ttsAutoRead} size={13} />
              </button>
              <button
                type="button"
                class={`chat-tts-settings-btn${ttsSettingsOpen ? ' is-open' : ''}`}
                data-testid="task-mode-tts-settings-btn"
                title={t('chat.tts_settings')}
                aria-label={t('chat.tts_settings')}
                aria-expanded={ttsSettingsOpen}
                aria-haspopup="dialog"
                onClick={() => setTtsSettingsOpen((prev) => !prev)}
              >
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
                </svg>
              </button>
            </div>
            {ttsSettingsOpen && (
              <TtsQuickSettingsPopover
                anchorRef={ttsControlRef}
                locale={locale}
                onClose={handleCloseTtsSettings}
              />
            )}
          </div>

          {/* Server Filter Dropdown */}
          <div ref={serverFilterRef} class="global-task-server-filter-wrap">
            <button
              ref={serverFilterBtnRef}
              type="button"
              class="global-task-server-filter-btn"
              data-testid="task-mode-server-filter-btn"
              title={serverFilterLabel}
              aria-label={serverFilterLabel}
              aria-expanded={serverMenuOpen}
              onClick={() => setServerMenuOpen((prev) => !prev)}
            >
              <span class="global-task-server-filter-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <rect x="2" y="3" width="20" height="8" rx="2" />
                  <rect x="2" y="13" width="20" height="8" rx="2" />
                  <line x1="6" y1="7" x2="6.01" y2="7" />
                  <line x1="6" y1="17" x2="6.01" y2="17" />
                </svg>
              </span>
              <span class="global-task-server-filter-count">{activeServersCount}/{totalServersCount}</span>
            </button>
            {serverMenuOpen && (
              <div
                class="global-task-server-filter-menu"
                data-testid="task-mode-server-filter-menu"
                role="dialog"
                style={serverMenuTop !== null ? ({ '--filter-menu-top': `${serverMenuTop}px` } as Record<string, string>) : undefined}
              >
                <div class="global-task-filter-scroll">
                  <div class="global-task-server-filter-title">{t('taskMode.server_filter_heading', 'Visible Servers')}</div>
                  {sortedServers.length === 0 ? (
                    <div class="global-task-server-filter-empty">{t('taskMode.no_servers', 'No servers')}</div>
                  ) : (
                    <div class="global-task-server-filter-list" data-testid="task-mode-server-filter-list">
                      {sortedServers.map((server) => {
                        const enabled = !mutedSet.has(server.id);
                        const conversations = brainsByServer.get(server.id) ?? [];
                        const canExpand = enabled && conversations.length > 0;
                        const isExpanded = canExpand && expandedServerFilterIds.has(server.id);
                        const conversationsId = `task-mode-server-projects-${server.id}`;
                        const labelCounts = new Map<string, number>();
                        if (isExpanded) {
                          for (const { label } of conversations) {
                            labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
                          }
                        }
                        const scopeTag = server.shareRole === 'viewer'
                          ? t('taskMode.role_viewer', 'Read-only')
                          : isGlobalTaskServerSessionScoped(server)
                            ? t('taskMode.scope_shared_project', 'Shared project')
                            : server.accessScope === 'server_share' || server.accessScope === 'org_oversight'
                              ? t('taskMode.scope_shared_server', 'Shared')
                              : null;
                        return (
                          <Fragment key={server.id}>
                            <div class="global-task-server-filter-entry">
                              <label class="global-task-server-filter-item">
                                <input
                                  type="checkbox"
                                  checked={enabled}
                                  data-testid={`task-mode-server-toggle-${server.id}`}
                                  onChange={() => globalTaskModeStore.toggleMutedServer(server.id)}
                                />
                                <span class={`global-task-dot${server.online ? ' is-online' : ' is-offline'}`} aria-hidden="true" />
                                <span
                                  class="global-task-server-filter-name"
                                  title={`${server.groupName ? `${server.name} (${server.groupName})` : server.name}${server.ownerLabel ? ` · ${server.ownerLabel}` : ''}`}
                                >
                                  {server.name}
                                  {server.ownerLabel && (
                                    <span class="global-task-server-filter-owner"> · {server.ownerLabel}</span>
                                  )}
                                </span>
                                {scopeTag && (
                                  <span class="global-task-filter-tag">{scopeTag}</span>
                                )}
                              </label>
                              {canExpand && (
                                <button
                                  type="button"
                                  class="global-task-server-filter-expand"
                                  data-testid={`task-mode-server-expand-${server.id}`}
                                  aria-label={t('taskMode.server_filter_conversations', { server: server.name })}
                                  aria-expanded={isExpanded}
                                  aria-controls={isExpanded ? conversationsId : undefined}
                                  onClick={() => setExpandedServerFilterIds((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(server.id)) next.delete(server.id);
                                    else next.add(server.id);
                                    return next;
                                  })}
                                >
                                  <span aria-hidden="true">{isExpanded ? '▾' : '▸'}</span>
                                </button>
                              )}
                            </div>
                            {isExpanded && (
                              <div
                                class="global-task-server-filter-list global-task-server-filter-conversations"
                                id={conversationsId}
                                data-testid={conversationsId}
                              >
                                {conversations.map(({ brain, label }) => {
                                  const key = brainKey(brain.serverId, brain.sessionName);
                                  const effectiveRole = resolveEffectiveShareRole(brain.shareRole, server.shareRole);
                                  return (
                                    <label key={key} class="global-task-server-filter-item">
                                      <input
                                        type="checkbox"
                                        checked={!mutedProjectSet.has(key)}
                                        data-testid={`task-mode-project-toggle-${brain.serverId}-${brain.sessionName}`}
                                        onChange={() => globalTaskModeStore.toggleMutedProject(key)}
                                      />
                                      <span class="global-task-server-filter-conversation">
                                        <span class="global-task-server-filter-name" title={label}>{label}</span>
                                        {(labelCounts.get(label) ?? 0) > 1 && (
                                          <span class="global-task-server-filter-session-name">({brain.sessionName})</span>
                                        )}
                                      </span>
                                      {effectiveRole === 'viewer' && (
                                        <span class="global-task-filter-tag">{t('taskMode.role_viewer', 'Read-only')}</span>
                                      )}
                                    </label>
                                  );
                                })}
                              </div>
                            )}
                          </Fragment>
                        );
                      })}
                    </div>
                  )}

                  {serverGroups.length > 0 && (
                    <div class="global-task-filter-section">
                      <div class="global-task-server-filter-title">{t('taskMode.group_filter_heading', 'Groups')}</div>
                      <div class={`global-task-server-filter-list${hasGroupHierarchy ? ' global-task-group-tree' : ''}`} data-testid="task-mode-group-filter-list">
                        {serverGroups.map((group) => {
                          const allEnabled = group.enabled === group.total;
                          const partiallyEnabled = hasGroupHierarchy && group.enabled > 0 && !allEnabled;
                          return (
                            <label
                              key={group.id}
                              class="global-task-server-filter-item"
                              style={hasGroupHierarchy ? { paddingInlineStart: `${6 + Math.min(group.depth, 6) * 12}px` } : undefined}
                            >
                              <input
                                type="checkbox"
                                checked={allEnabled}
                                ref={(el) => { if (el) el.indeterminate = partiallyEnabled; }}
                                data-testid={`task-mode-group-toggle-${group.id}`}
                                onChange={() => globalTaskModeStore.toggleMutedGroup(group.id)}
                              />
                              <span class="global-task-server-filter-name" title={group.name}>{group.name}</span>
                              {hasGroupHierarchy && <span class="global-task-filter-tag">{group.enabled}/{group.total}</span>}
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </header>

      {serverGroups.length > 0 && (
        <div class="global-task-group-bar-wrap">
          <nav
            class="global-task-group-bar"
            data-testid="task-mode-group-bar"
            aria-label={t('taskMode.group_bar_label', 'Groups')}
          >
            <button
              type="button"
              class={`global-task-group-pill${selectedGroupScope === 'all' ? ' is-active' : ''}`}
              data-testid="task-mode-group-tab-all"
              aria-pressed={selectedGroupScope === 'all'}
              onClick={() => setSelectedGroupScope('all')}
            >
              <span class="global-task-group-pill-label">{t('taskMode.group_all', 'All')}</span>
              <span class="global-task-group-pill-count">{groupTabCounts.allActive}</span>
            </button>
            {showMineGroupTab && (
              <button
                type="button"
                class={`global-task-group-pill${selectedGroupScope === 'mine' ? ' is-active' : ''}`}
                data-testid="task-mode-group-tab-mine"
                aria-pressed={selectedGroupScope === 'mine'}
                onClick={() => setSelectedGroupScope('mine')}
              >
                <span class="global-task-group-pill-label">{t('taskMode.group_mine', 'Mine')}</span>
                <span class="global-task-group-pill-count">{groupTabCounts.mineActive}</span>
              </button>
            )}
            {groupTree.rootIds.map((rootId) => {
              const root = groupTree.nodes.get(rootId);
              if (!root) return null;
              const isSelected = activeRootGroupId === root.id;
              return (
                <button
                  key={root.id}
                  type="button"
                  class={`global-task-group-pill${isSelected ? ' is-active' : ''}`}
                  data-testid={`task-mode-group-tab-${root.id}`}
                  aria-pressed={isSelected}
                  onClick={() => setSelectedGroupScope({ groupId: root.id })}
                >
                  <span class="global-task-group-pill-label">{root.name}</span>
                  <span class="global-task-group-pill-count">{groupTabCounts.byGroup.get(root.id) ?? 0}</span>
                </button>
              );
            })}
          </nav>

          {activeGroupNode && (activeGroupAncestors.length > 1 || activeGroupChildren.length > 0) && (
            <nav
              class="global-task-subgroup-bar"
              data-testid="task-mode-subgroup-bar"
              aria-label={t('taskMode.group_subgroups_label', 'Subgroups')}
            >
              {activeGroupAncestors.length > 1 && (
                <div class="global-task-group-breadcrumbs">
                  {activeGroupAncestors.map((crumb, idx) => {
                    const isCurrent = idx === activeGroupAncestors.length - 1;
                    return (
                      <Fragment key={crumb.id}>
                        {idx > 0 && <span class="global-task-group-breadcrumb-sep" aria-hidden="true">/</span>}
                        <button
                          type="button"
                          class={`global-task-group-breadcrumb${isCurrent ? ' is-active' : ''}`}
                          aria-current={isCurrent ? 'page' : undefined}
                          onClick={() => setSelectedGroupScope({ groupId: crumb.id })}
                        >
                          {crumb.name}
                        </button>
                      </Fragment>
                    );
                  })}
                </div>
              )}
              {activeGroupChildren.length > 0 && (
                <div class="global-task-subgroup-pills">
                  {activeGroupChildren.map((child) => {
                    const isSelected = activeGroupNode.id === child.id;
                    return (
                      <button
                        key={child.id}
                        type="button"
                        class={`global-task-group-pill is-subgroup${isSelected ? ' is-active' : ''}`}
                        data-testid={`task-mode-group-tab-${child.id}`}
                        aria-pressed={isSelected}
                        onClick={() => setSelectedGroupScope({ groupId: child.id })}
                      >
                        <span class="global-task-group-pill-label">{child.name}</span>
                        <span class="global-task-group-pill-count">{groupTabCounts.byGroup.get(child.id) ?? 0}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </nav>
          )}
        </div>
      )}

      {/* Auto-expanding Pro Overview Slot (mounted outside scrollable body so content never gets clipped inside list) */}
      {overviewSlotVisible && (
        <div class="global-task-overview-slot" ref={overviewSlotRef} data-testid="task-mode-live-overview-slot">
          {liveOverview && liveOverview.summary && (liveOverviewItems.length > 0 || !overviewViewportMeasured) && (
            <section
              class="global-task-overview-banner"
              data-testid="task-mode-live-overview"
              data-refreshing={(liveOverviewKey && liveOverview.key !== liveOverviewKey) || overviewRefreshing ? 'true' : undefined}
              aria-label={t('taskMode.live_overview', 'Live overview')}
              title={liveOverview.summary}
            >
              <ProAiSummaryBadge
                size={13}
                className="global-task-overview-banner-icon"
                testId="task-mode-overview-ai-badge"
                title={t('pro.live_overview_ai', 'IM.codes Pro AI Live Overview')}
              />
              <span class="global-task-overview-banner-text">{liveOverview.summary}</span>
            </section>
          )}
        </div>
      )}

      {/* Scrollable Body */}
      <div class="global-task-mode-body" ref={boardBodyRef}>

        {/* Non-blocking Pro Teaser Guide (visible only on Pro-capable native builds before unlock) */}
        {!proUnlocked && nativeProSupported && activeTasks.length > 0 && !proGuideDismissed && (
          <section class="global-task-pro-guide" data-testid="task-mode-pro-guide" aria-label={t('pro.try_pro', 'Try Pro')}>
            <span class="global-task-pro-guide-icon" aria-hidden="true">
              <ProCrownGlyph size={14} />
            </span>
            <span class="global-task-pro-guide-text">
              {t('pro.task_mode_guide_text', 'Unlock IM.codes Pro for on-device AI task summaries & live overview')}
            </span>
            <ProPrestigeButton
              proUnlocked={false}
              label={t('pro.try_pro', 'Try Pro')}
              size={11}
              className="global-task-pro-guide-cta"
              testId="task-mode-pro-guide-cta"
              onClick={() => { void openNativeProPaywall('task_mode_overview'); }}
            />
            <button
              type="button"
              class="global-task-pro-guide-dismiss"
              data-testid="task-mode-pro-guide-dismiss"
              aria-label={t('common.close', 'Close')}
              title={t('common.close', 'Close')}
              onClick={() => {
                setProGuideDismissed(true);
                try {
                  if (typeof sessionStorage !== 'undefined') {
                    sessionStorage.setItem(TASK_MODE_PRO_GUIDE_DISMISSED_KEY, '1');
                  }
                } catch {
                  // Ignore restricted storage.
                }
              }}
            >
              ×
            </button>
          </section>
        )}

        {/* Quick Dispatch Brain Bar */}
        <section class="global-task-quickbar" data-testid="task-mode-quickbar">
          <div class="global-task-quickbar-header">
            <span class="global-task-quickbar-label">{t('taskMode.quick_dispatch', 'Quick dispatch')}</span>
            {!hasViewerOnlyScope && (
              <button
                type="button"
                class="global-task-add-btn"
                data-testid="task-mode-add-brain-btn"
                title={t('taskMode.add_or_dispatch', '+ Add / Dispatch')}
                aria-label={t('taskMode.add_or_dispatch', '+ Add / Dispatch')}
                onClick={() => {
                  setAddError(null);
                  setAddModalOpen(true);
                }}
              >
                +
              </button>
            )}
          </div>
          {quickDispatchBrains.length > 0 && (
            <div class="global-task-quickbar-list" data-testid="task-mode-quickbar-list">
              {quickDispatchBrains.map((brain: GlobalTaskQuickDispatchBrain) => {
                const displayLabel = resolveBrainLabel(brain);
                const brainRole = resolveEffectiveShareRole(brain.shareRole, serversById.get(brain.serverId)?.shareRole);
                const canSendBrain = canSendWithShareRole(brainRole);
                const dispatchSnapshot: TaskModeTargetSnapshot = {
                  serverId: brain.serverId,
                  serverName: brain.serverName,
                  sessionName: brain.sessionName,
                  label: displayLabel,
                  projectName: brain.projectName,
                  mode: 'dispatch',
                };
                const pillLabel = `${brain.serverName} · ${displayLabel}`;
                const pressProps = canSendBrain
                  ? bindDualActionButton(
                      `brain:${brain.serverId}:${brain.sessionName}`,
                      () => openQuickComposer(dispatchSnapshot),
                      () => openVoiceInput(dispatchSnapshot),
                    )
                  : {
                      onClick: () => onJumpToSession(brain.serverId, brain.sessionName),
                    };
                return (
                  <div
                    key={`${brain.serverId}:${brain.sessionName}`}
                    class={`global-task-brain-pill${brain.pinned ? ' is-pinned' : ''}${!canSendBrain ? ' is-readonly' : ''}`}
                    data-testid={`task-mode-brain-pill-${brain.serverId}-${brain.sessionName}`}
                    role="button"
                    tabIndex={0}
                    title={canSendBrain ? pillLabel : `${pillLabel} (${t('taskMode.role_viewer', 'Read-only')})`}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (canSendBrain) openQuickComposer(dispatchSnapshot);
                        else onJumpToSession(brain.serverId, brain.sessionName);
                      }
                    }}
                    {...pressProps}
                  >
                    <button
                      type="button"
                      class={`global-task-brain-pin-btn${brain.pinned ? ' is-pinned' : ''}`}
                      data-testid={`task-mode-brain-pin-${brain.serverId}-${brain.sessionName}`}
                      aria-pressed={brain.pinned}
                      title={brain.pinned ? t('taskMode.unpin_brain', 'Unpin Brain') : t('taskMode.pin_brain', 'Pin Brain')}
                      aria-label={brain.pinned ? t('taskMode.unpin_brain', 'Unpin Brain') : t('taskMode.pin_brain', 'Pin Brain')}
                      onPointerDown={(e) => e.stopPropagation()}
                      onPointerUp={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        globalTaskModeStore.togglePinnedBrain({
                          serverId: brain.serverId,
                          sessionName: brain.sessionName,
                          label: displayLabel,
                          projectName: brain.projectName,
                        });
                      }}
                    >
                      {brain.pinned ? '★' : '☆'}
                    </button>
                    <span class={`global-task-dot${brain.serverOnline ? ' is-online' : ' is-offline'}`} aria-hidden="true" />
                    <span class="global-task-brain-pill-text" title={pillLabel}>
                      {pillLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Active Tasks Section */}
        {statusFilter !== 'done' && (
          <section class="global-task-section" data-testid="task-mode-active-section">
            {activeTasks.length > 0 ? (
              <div class="global-task-mode-grid is-active-grid">
                {activeTasks.map(renderTaskCard)}
              </div>
            ) : (
              <div class="global-task-empty-state" data-testid="task-mode-empty-active">
                {state.loading
                  ? t('common.loading', 'Loading…')
                  : t('taskMode.empty_active', 'No active tasks matching filter. Use Quick Dispatch above to start a new task anytime.')}
              </div>
            )}
          </section>
        )}

        {/* Recent Finished Section (collapsible) */}
        {(terminalTasks.length > 0 || statusFilter === 'done') && (
          <section class="global-task-section global-task-finished-section" data-testid="task-mode-finished-section">
            <div class="global-task-finished-header">
              <button
                type="button"
                class="global-task-finished-toggle"
                data-testid="task-mode-finished-toggle"
                aria-expanded={statusFilter === 'done' ? true : finishedExpanded}
                onClick={() => setFinishedExpanded((prev) => !prev)}
              >
                <span>{t('taskMode.recent_finished', 'Recent finished')} ({terminalTasks.length})</span>
                <span aria-hidden="true">{statusFilter === 'done' || finishedExpanded ? '▾' : '▸'}</span>
              </button>
              <span class="global-task-finished-stats" data-testid="task-mode-24h-stats">
                {statsItems.map((item, idx) => (
                  <span
                    key={item.key}
                    class="global-task-finished-stat-item"
                    data-testid={`task-mode-stat-${item.key}`}
                  >
                    {idx > 0 ? `· ${item.text}` : item.text}
                  </span>
                ))}
              </span>
            </div>
            {(statusFilter === 'done' || finishedExpanded) && (
              terminalTasks.length > 0 ? (
                <div class="global-task-mode-grid is-finished-grid">
                  {terminalTasks.map(renderTaskCard)}
                </div>
              ) : (
                <div class="global-task-empty-state">
                  {t('taskMode.empty_done', 'No recent finished tasks')}
                </div>
              )
            )}
          </section>
        )}
      </div>

      {/* Compact Quick Reply / Dispatch Composer Popover */}
      {composerTarget && (
        <div
          class="global-task-modal-backdrop"
          data-testid="task-mode-composer-backdrop"
          onClick={() => setComposerTarget(null)}
        >
          <div
            class="global-task-composer-dialog"
            data-testid="task-mode-composer"
            role="dialog"
            aria-label={composerTarget.mode === 'reply' ? t('taskMode.reply', 'Reply') : t('taskMode.quick_dispatch', 'Quick dispatch')}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="global-task-composer-header">
              <div class="global-task-composer-target">
                <span class="global-task-composer-server">{composerTarget.serverName} · {composerTarget.label}</span>
                {composerTarget.taskTitle && (
                  <span class="global-task-composer-task-title">{composerTarget.taskTitle}</span>
                )}
              </div>
              <button
                type="button"
                class="global-task-modal-close"
                aria-label={t('common.close', 'Close')}
                onClick={() => setComposerTarget(null)}
              >
                ✕
              </button>
            </div>

            {composerTarget.mode === 'reply' && (
              <div class="global-task-composer-chips">
                {quickReplyChips.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    class="global-task-composer-chip"
                    onClick={() => setComposerDraft((prev) => (prev.trim() ? `${prev.trim()} ${chip}` : chip))}
                  >
                    {chip}
                  </button>
                ))}
              </div>
            )}

            <TaskModeQuickCiteBar
              aliases={aliasAll}
              aliasLoaded={aliasLoaded}
              aliasError={aliasError}
              machines={machineAll}
              machineLoaded={machineLoaded}
              machineError={machineError}
              testIdPrefix="task-mode-composer"
              onInsertMarker={handleInsertComposerMarker}
            />

            <textarea
              ref={composerTextareaRef}
              class="global-task-composer-input"
              data-testid="task-mode-composer-input"
              rows={3}
              value={composerDraft}
              placeholder={composerTarget.mode === 'reply'
                ? t('taskMode.reply_placeholder', 'Write instruction for this task…')
                : t('taskMode.dispatch_placeholder', 'Send new instruction to this Brain…')}
              onInput={(e) => setComposerDraft((e.currentTarget as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSendComposer();
                }
              }}
            />

            {composerError && (
              <div class="global-task-error-banner">{composerError}</div>
            )}

            <div class="global-task-composer-footer">
              <button
                type="button"
                class="global-task-composer-enter-btn"
                data-testid="task-mode-composer-enter-session"
                onClick={() => {
                  const { serverId, sessionName, taskId, taskTitle, taskStatus } = composerTarget;
                  setComposerTarget(null);
                  setComposerDraft('');
                  setComposerError(null);
                  const cleanTitle = taskTitle?.trim();
                  if (cleanTitle) {
                    onJumpToSession(serverId, sessionName, {
                      ...(taskId ? { taskId } : {}),
                      title: cleanTitle,
                      ...(taskStatus ? { status: taskStatus } : {}),
                    });
                  } else {
                    onJumpToSession(serverId, sessionName);
                  }
                }}
              >
                {t('taskMode.enter_session', 'Open session')}
              </button>
              <button
                type="button"
                class="global-task-composer-voice-btn"
                data-testid="task-mode-composer-voice-btn"
                title={t('voice.voice_input', 'Voice input')}
                aria-label={t('voice.voice_input', 'Voice input')}
                onClick={() => openVoiceInput({ ...composerTarget, initialText: composerDraft })}
              >
                <MicGlyph size={14} />
              </button>
              <button
                type="button"
                class="global-task-composer-send-btn"
                data-testid="task-mode-composer-send-btn"
                disabled={composerSending || !composerDraft.trim()}
                onClick={() => void handleSendComposer()}
              >
                {composerSending ? t('common.loading', 'Sending…') : t('common.send', 'Send')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add / Dispatch New Task Modal */}
      {addModalOpen && (
        <div
          class="global-task-modal-backdrop"
          data-testid="task-mode-add-backdrop"
          onClick={() => setAddModalOpen(false)}
        >
          <div
            class="global-task-composer-dialog"
            data-testid="task-mode-add-modal"
            role="dialog"
            aria-label={t('taskMode.add_or_dispatch', '+ Add / Dispatch')}
            onClick={(e) => e.stopPropagation()}
          >
            <div class="global-task-composer-header">
              <strong>{t('taskMode.add_or_dispatch', '+ Add / Dispatch')}</strong>
              <button
                type="button"
                class="global-task-modal-close"
                aria-label={t('common.close', 'Close')}
                onClick={() => setAddModalOpen(false)}
              >
                ✕
              </button>
            </div>

            <div class="global-task-add-fields">
              <label class="global-task-add-field">
                <span>{t('shareTarget.server_label', 'Server')}</span>
                <select
                  data-testid="task-mode-add-server-select"
                  value={addServerId}
                  onChange={(e) => {
                    const nextServer = (e.currentTarget as HTMLSelectElement).value;
                    setAddServerId(nextServer);
                    const nextServerMeta = serversById.get(nextServer);
                    const firstBrain = state.brains.find(
                      (b) => b.serverId === nextServer && canSendWithShareRole(resolveEffectiveShareRole(b.shareRole, nextServerMeta?.shareRole)),
                    );
                    setAddSessionName(firstBrain?.sessionName ?? '');
                  }}
                >
                  {(sendableServers.length > 0 ? sendableServers : (unmutedServers.length > 0 ? unmutedServers : sortedServers)).map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>

              <label class="global-task-add-field">
                <span>Brain</span>
                <select
                  data-testid="task-mode-add-brain-select"
                  value={addSessionName}
                  onChange={(e) => setAddSessionName((e.currentTarget as HTMLSelectElement).value)}
                >
                  {brainsForSelectedAddServer.map((b) => {
                    const displayLabel = resolveBrainLabel(b);
                    return (
                      <option key={b.sessionName} value={b.sessionName}>
                        {displayLabel}{b.projectName && b.projectName !== displayLabel ? ` (${b.projectName})` : ''}
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>

            {addServerId && addSessionName && (
              <div class="global-task-add-pin-row">
                <button
                  type="button"
                  class={`global-task-pin-action-btn${isAddTargetPinned ? ' is-pinned' : ''}`}
                  data-testid="task-mode-add-pin-toggle"
                  onClick={() => {
                    const brain = brainsForSelectedAddServer.find((b) => b.sessionName === addSessionName);
                    globalTaskModeStore.togglePinnedBrain({
                      serverId: addServerId,
                      sessionName: addSessionName,
                      label: resolveReadableSessionName([brain?.label, brain?.projectName], addSessionName),
                      projectName: brain?.projectName,
                    });
                  }}
                >
                  {isAddTargetPinned
                    ? `★ ${t('taskMode.pinned_brain', 'Pinned')}`
                    : `☆ ${t('taskMode.pin_brain', 'Pin Brain')}`}
                </button>
              </div>
            )}

            <TaskModeQuickCiteBar
              aliases={aliasAll}
              aliasLoaded={aliasLoaded}
              aliasError={aliasError}
              machines={machineAll}
              machineLoaded={machineLoaded}
              machineError={machineError}
              testIdPrefix="task-mode-add"
              onInsertMarker={handleInsertAddMarker}
            />

            <textarea
              ref={addTextareaRef}
              class="global-task-composer-input"
              data-testid="task-mode-add-input"
              rows={3}
              value={addMessage}
              placeholder={t('taskMode.dispatch_placeholder', 'Send new instruction to this Brain…')}
              onInput={(e) => setAddMessage((e.currentTarget as HTMLTextAreaElement).value)}
            />

            {addError && (
              <div class="global-task-error-banner">{addError}</div>
            )}

            <div class="global-task-composer-footer">
              <button
                type="button"
                class="global-task-composer-enter-btn"
                data-testid="task-mode-add-enter-session"
                disabled={!addServerId || !addSessionName}
                onClick={() => {
                  if (!addServerId || !addSessionName) return;
                  setAddModalOpen(false);
                  onJumpToSession(addServerId, addSessionName);
                }}
              >
                {t('taskMode.enter_session', 'Open session')}
              </button>
              <button
                type="button"
                class="global-task-composer-voice-btn"
                data-testid="task-mode-add-voice-btn"
                disabled={!addServerId || !addSessionName}
                title={t('voice.voice_input', 'Voice input')}
                aria-label={t('voice.voice_input', 'Voice input')}
                onClick={() => {
                  const server = state.servers.find((s) => s.id === addServerId);
                  const brain = brainsForSelectedAddServer.find((b) => b.sessionName === addSessionName);
                  setAddModalOpen(false);
                  openVoiceInput({
                    serverId: addServerId,
                    serverName: server?.name ?? addServerId,
                    sessionName: addSessionName,
                    label: resolveReadableSessionName([brain?.label, brain?.projectName], addSessionName),
                    projectName: brain?.projectName ?? '',
                    mode: 'dispatch',
                    initialText: addMessage,
                  });
                }}
              >
                <MicGlyph size={14} />
              </button>
              <button
                type="button"
                class="global-task-composer-send-btn"
                data-testid="task-mode-add-submit-btn"
                disabled={addSending || !addServerId || !addSessionName || !addMessage.trim()}
                onClick={() => void handleAddDispatch()}
              >
                {addSending ? t('common.loading', 'Sending…') : t('taskMode.dispatch_now', 'Dispatch now')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Strictly reused VoiceOverlay */}
      {voiceTarget && (
        <VoiceOverlay
          open
          autoStartListening
          initialText={voiceTarget.initialText ?? ''}
          projectKey={voiceTarget.projectName
            ? encodeVoiceHotwordProjectKey(voiceTarget.projectName, voiceTarget.serverId)
            : null}
          sessionLabel={voiceTarget.taskTitle
            ? `${voiceTarget.serverName} · ${voiceTarget.label} · ${voiceTarget.taskTitle}`
            : `${voiceTarget.serverName} · ${voiceTarget.label}`}
          onClose={() => setVoiceTarget(null)}
          onSend={handleVoiceSend}
        />
      )}

      {cardContextMenu && (() => {
        const ctxTask = state.tasks.find(
          (item) => item.serverId === cardContextMenu.task.serverId && item.taskId === cardContextMenu.task.taskId,
        );
        if (!ctxTask) return null;
        const ctxBrainLabel = resolveTaskBrainLabel(ctxTask);
        const ctxServerMeta = serversById.get(ctxTask.serverId);
        const ctxBrainMeta = brainsByKey.get(brainKey(ctxTask.serverId, ctxTask.brainSession));
        const ctxRole = resolveEffectiveShareRole(
          ctxBrainMeta?.shareRole ?? ctxTask.shareRole,
          ctxServerMeta?.shareRole,
        );
        const ctxCanSend = isBrainSendable(ctxTask.serverId, ctxTask.brainSession) && canSendWithShareRole(ctxRole);
        const ctxCanClose = isTaskCloseable(ctxTask) && canCloseWithShareRole(ctxRole);
        const ctxCanOpenSession = canOpenTaskSession(ctxTask);
        const ctxReplySnapshot: TaskModeTargetSnapshot = {
          serverId: ctxTask.serverId,
          serverName: ctxTask.serverName,
          sessionName: ctxTask.brainSession,
          label: ctxBrainLabel,
          projectName: ctxTask.projectName,
          taskId: ctxTask.taskId,
          taskTitle: ctxTask.title,
          taskStatus: ctxTask.status,
          mode: 'reply',
        };
        const items: TaskPairContextMenuItem[] = [];
        if (!ctxTask.isTerminal && ctxCanClose) {
          items.push({
            id: 'cancel',
            label: t('taskMode.cancel_task', 'Cancel task'),
            danger: true,
            testId: `task-mode-ctx-cancel-${ctxTask.taskId}`,
            onSelect: () => openCloseConfirm(ctxTask, 'cancel'),
          });
          if (ctxTask.status === 'passed' || ctxTask.status === 'awaiting_brain_decision') {
            items.push({
              id: 'done',
              label: t('taskMode.close_task_done', 'Close as done'),
              testId: `task-mode-ctx-done-${ctxTask.taskId}`,
              onSelect: () => openCloseConfirm(ctxTask, 'done'),
            });
          }
        }
        items.push({
          id: 'brief-progress',
          label: t('taskMode.view_brief_progress', 'Brief & Progress'),
          testId: `task-mode-ctx-brief-${ctxTask.taskId}`,
          onSelect: () => openBriefModal(ctxTask, ctxTask.checklist.total > 0 ? 'checklist' : 'brief'),
        });
        if (ctxCanOpenSession) {
          items.push({
            id: 'open-session',
            label: t('taskMode.enter_session', 'Open session'),
            testId: `task-mode-ctx-open-${ctxTask.taskId}`,
            onSelect: () => onJumpToSession(ctxTask.serverId, ctxTask.brainSession, {
              taskId: ctxTask.taskId,
              title: ctxTask.title,
              status: ctxTask.status,
            }),
          });
        }
        if (ctxCanSend) {
          items.push({
            id: 'reply',
            label: ctxTask.isTerminal ? t('taskMode.follow_up', 'Follow up') : t('taskMode.reply', 'Reply'),
            testId: `task-mode-ctx-reply-${ctxTask.taskId}`,
            onSelect: () => openQuickComposer(ctxReplySnapshot),
          });
        }
        return (
          <TaskPairContextMenu
            x={cardContextMenu.x}
            y={cardContextMenu.y}
            ariaLabel={ctxTask.title}
            items={items}
            onClose={() => setCardContextMenu(null)}
          />
        );
      })()}

      <TaskPairCloseConfirmDialog
        target={closeConfirmTarget}
        busy={closeSending}
        error={closeError}
        onCancel={() => {
          if (!closeSending) {
            setCloseConfirmTarget(null);
            setCloseError(null);
          }
        }}
        onConfirm={() => void handleConfirmCloseTask()}
      />

      {briefModalState && (() => {
        const liveTask = state.tasks.find(
          (item) => item.serverId === briefModalState.task.serverId && item.taskId === briefModalState.task.taskId,
        );
        if (!liveTask) return null;
        const { statusLabel, executorDisplay, auditorDisplay } = resolveTaskDisplayLabels(liveTask);
        return (
          <GlobalTaskBriefModal
            task={liveTask}
            initialTab={briefModalState.initialTab}
            statusLabel={statusLabel}
            executorDisplay={executorDisplay}
            auditorDisplay={auditorDisplay}
            canOpenSession={canOpenTaskSession(liveTask)}
            onClose={() => setBriefModalState(null)}
            onJumpToSession={onJumpToSession}
          />
        );
      })()}
    </div>
  );
}
