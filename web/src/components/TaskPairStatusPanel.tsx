import { TaskPairDecisionPanel } from './TaskPairDecisionPanel.js';
import { getShareCancelActiveContext } from '../share-cancel-feedback.js';
import { getCurrentAuthUserId } from '../stores/auth-scope.js';
import { SYNCED_PREF_STORAGE_PREFIX } from '@shared/synced-preference.js';
import type { SupervisionConsolePairInfo } from '@shared/supervision-task-console.js';
import { readPairScheduling, TASK_PAIR_WAIT_KINDS, type TaskPairScheduling } from '@shared/task-pair-suspension.js';
import { taskPairDisplayTitle, taskPairResolveDisplaySessionLabel, collectTaskPairTitlesFromSnapshot, formatTaskPairDependencyTasks } from '@shared/task-pair-display.js';
import { isExpandedMobileViewport, isMobileLayout, subscribeDeviceLayoutChange } from '../mobile-device.js';
import { applyTaskPairPanelFit, bindTaskPairPanelFit, TASK_PAIR_PANEL_MAX_HEIGHT_VAR } from '../task-pair-panel-fit.js';
import { useTaskPairPanelWidth } from '../task-pair-panel-width.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import type { TimelineEvent } from '../ws-client.js';
import { TASK_PAIR_TERMINAL_STATUSES, TASK_PAIR_TIMELINE_EVENT, type TaskPairStatus } from '@shared/task-pair.js';
import { useNowTicker } from '../hooks/useNowTicker.js';
import { formatTaskDuration } from '../util/tool-duration.js';
import { watchProjectionStore } from '../watch-projection.js';
import { formatTaskPairBriefSourceVersion, TaskPairBrief } from './TaskPairBrief.js';
import { TaskAuditVerdictStrip } from './TaskAuditVerdictStrip.js';
import { GlobalTaskBriefModal } from './GlobalTaskBriefModal.js';
import { ProAiSummaryBadge } from './ProBadge.js';
import { useNativeProUnlocked } from '../hooks/useNativeProUnlocked.js';
import { getCachedNativeProTaskSummary, isNativeProTaskSummarySupported } from '../pro-extension.js';
import {
  buildTaskProAuditArgs,
  buildTaskProLiveArgs,
  prewarmGlobalTaskRows,
  resolveTaskProSummaryLocale,
  useTaskProSummaryCacheRevision,
} from '../task-pro-summary.js';
import {
  isNoAuditorSentinel,
  normalizeGlobalChecklist,
  normalizeGlobalTaskAuditSummary,
  type GlobalTaskSummaryRow,
} from '@shared/global-task-mode.js';
import { isInternalSessionDisplayValue } from '@shared/session-display.js';
import { formatLabel } from '../format-label.js';
import { formatModelPresentation } from '../model-label.js';
import { globalTaskModeStore } from '../global-task-mode-store.js';
import { useOrgUnitsSnapshot } from '../stores/org-units-store.js';
import { resolveOrgUnitForTask, type ResolvedTaskOrgUnit } from './opc/org-unit-attribution.js';
import { closeServerTaskPair } from '../api.js';
import type { TaskPairCloseAction } from '@shared/task-pair-close.js';
import {
  clampContextMenuPosition,
  formatTaskPairCloseError,
  TaskPairCloseConfirmDialog,
  TaskPairContextMenu,
  type TaskPairCloseConfirmTarget,
  type TaskPairContextMenuItem,
} from './TaskPairActionMenus.js';
import {
  DEFAULT_TASK_PAIR_SPLIT_MODIFIERS,
  KEYBOARD_SHORTCUTS_PREF_KEY,
  formatShortcutModifierKeycaps,
  isMacPlatform,
  resolveTaskPairSplitModifiers,
  type KeyboardShortcutOverrides,
  type ShortcutModifierKey,
} from '../keyboard-shortcuts.js';
import {
  getTaskPairWaitKind,
  groupAndOrderTaskPairRows,
  isAcceptedPanelSnapshot,
  isTaskPairSplittable,
  mergeSnapshotRows,
  mergeTaskPairTimelinePayload,
  normalizeTaskPairSnapshot,
  resolveTimelinePayloadBrain,
  type TaskPairConsoleSnapshotDetail,
  type TaskPairPanelRow,
} from '../task-pair-panel-order.js';
import {
  cleanLegacyTaskPairPanelKeysOnce,
  consumePendingTaskPanelCollapse,
  getPendingTaskPanelCollapse,
  isCoveringTaskPairPanelLayout,
  isNarrowScopedPaneWidth,
  isPendingTaskPanelCollapseConfirmed,
  isPhoneScreen,
  matchesPendingTaskPanelCollapse,
  measurePaneLayoutWidth,
  nextTaskPanelCollapseNonce,
  readServerWideChoice,
  recordPendingTaskPanelCollapse,
  resolveTaskPairPanelCollapsed,
  serverWideStorageKey,
  TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT,
  usesVisitScopedChoice,
  writeServerWideChoice,
  type PendingTaskPanelCollapseTarget,
} from '../task-pair-panel-state.js';
import { UI_SCALE_EVENT } from '../ui-scale.js';
import {
  isAppliedReworkTimelineEvent,
  resolveTaskPairReworkCount,
} from '../task-pair-rework.js';

export { isAppliedReworkTimelineEvent, resolveTaskPairReworkCount };

/** Kept for callers and tests: the server-wide flag's key (see task-pair-panel-state.ts). */
export const collapsedStorageKey = serverWideStorageKey;

type SnapshotScopeMeta = {
  authorityScopeKey?: string;
  scopeKey?: string;
  serverId?: string;
};

function readTaskPairSplitModifiers(): ShortcutModifierKey[] {
  const win = window as Window & { __imcodesTaskPairSplitModifiers?: ShortcutModifierKey[] };
  if (Array.isArray(win.__imcodesTaskPairSplitModifiers) && win.__imcodesTaskPairSplitModifiers.length > 0) {
    return win.__imcodesTaskPairSplitModifiers;
  }
  try {
    const raw = localStorage.getItem(`${SYNCED_PREF_STORAGE_PREFIX}${KEYBOARD_SHORTCUTS_PREF_KEY}`);
    if (raw) {
      const parsed = JSON.parse(raw) as { v?: KeyboardShortcutOverrides } | KeyboardShortcutOverrides;
      const overrides = (parsed && typeof parsed === 'object' && 'v' in parsed ? parsed.v : parsed) as KeyboardShortcutOverrides | undefined;
      return resolveTaskPairSplitModifiers(overrides);
    }
  } catch {}
  return [...DEFAULT_TASK_PAIR_SPLIT_MODIFIERS];
}

function formatTaskPairSplitHint(modifiers: readonly ShortcutModifierKey[], sequenceNumber: number): string {
  const isMac = isMacPlatform();
  const caps = formatShortcutModifierKeycaps(modifiers, isMac, DEFAULT_TASK_PAIR_SPLIT_MODIFIERS);
  return isMac ? `${caps.join('')}${sequenceNumber}` : `${caps.join('+')}+${sequenceNumber}`;
}

function readSnapshotScope(detail: unknown): SnapshotScopeMeta {
  if (!detail || typeof detail !== 'object') return {};
  const raw = detail as Record<string, unknown>;
  return {
    ...(typeof raw.authorityScopeKey === 'string' && raw.authorityScopeKey ? { authorityScopeKey: raw.authorityScopeKey } : {}),
    ...(typeof raw.scopeKey === 'string' && raw.scopeKey ? { scopeKey: raw.scopeKey } : {}),
    ...(typeof raw.serverId === 'string' && raw.serverId ? { serverId: raw.serverId } : {}),
  };
}

function isCrossScopeSnapshot(prev: SnapshotScopeMeta | undefined, next: SnapshotScopeMeta): boolean {
  if (!prev) return false;
  if (prev.authorityScopeKey && next.authorityScopeKey) {
    return prev.authorityScopeKey !== next.authorityScopeKey;
  }
  if (prev.scopeKey && next.scopeKey) {
    return prev.scopeKey !== next.scopeKey;
  }
  if (!prev.authorityScopeKey && next.authorityScopeKey) {
    return true;
  }
  return Boolean(prev.serverId && next.serverId && prev.serverId !== next.serverId);
}

type SessionLabelEntry = { name: string; label?: string | null; activeModel?: string | null; requestedModel?: string | null; effort?: string | null };

function resolveSessionModel(
  id: string,
  payloadModel: unknown,
  sessions: readonly SessionLabelEntry[] | undefined,
  projectionSessions: readonly { sessionName: string; title: string; activeModel?: string | null; requestedModel?: string | null }[],
): string | undefined {
  if (typeof payloadModel === 'string' && payloadModel.trim() && !isNoAuditorSentinel(payloadModel)) return payloadModel.trim();
  const session = sessions?.find((entry) => entry.name === id);
  const sessionModel = session?.activeModel?.trim() || session?.requestedModel?.trim();
  if (sessionModel && !isNoAuditorSentinel(sessionModel)) return sessionModel;
  const projected = projectionSessions.find((entry) => entry.sessionName === id);
  const projectedModel = projected?.activeModel?.trim() || projected?.requestedModel?.trim();
  return projectedModel && !isNoAuditorSentinel(projectedModel) ? projectedModel : undefined;
}

function hasPairActivity(events: readonly TimelineEvent[], serverId?: string | null): boolean {
  if (events.some((event) => event.type === TASK_PAIR_TIMELINE_EVENT)) return true;
  const snapshot = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
  if (!isAcceptedPanelSnapshot(snapshot, serverId)) return false;
  return Boolean(snapshot?.authorityUnavailable) || (Array.isArray(snapshot?.tasks) && snapshot.tasks.length > 0);
}

function resetScrollPosition(node: Element | EventTarget | null | undefined): void {
  if (!node || !('scrollTop' in node) || !('scrollLeft' in node)) return;
  const el = node as HTMLElement;
  if (el.scrollTop !== 0) el.scrollTop = 0;
  if (el.scrollLeft !== 0) el.scrollLeft = 0;
}

function resetPanelChromeScroll(panel: HTMLElement | null, toggleEl: HTMLElement | null): void {
  resetScrollPosition(panel);
  resetScrollPosition(toggleEl);
  if (panel?.parentElement?.classList.contains('chat-titlebar')) resetScrollPosition(panel.parentElement);
  if (!panel) return;
  for (const el of panel.querySelectorAll('.task-pair-status-toggle, .task-pair-status-compact, .task-pair-status-icons, .task-pair-status-mobile-content')) {
    resetScrollPosition(el);
  }
}

function clampElementScroll(event: { currentTarget: EventTarget | null }): void {
  resetScrollPosition(event.currentTarget);
}

export function TaskPairStatusPanel({
  events,
  sessions,
  serverId,
  externalRelayOrigin,
  accountUserId,
  scopeSessionId,
  collapsedVisitKey,
  mobileAnchor,
  visible = true,
  canCloseTasks = true,
  sessionName,
  pendingCollapseOverlay = null,
  onPendingCollapseConsumed,
}: {
  events: readonly TimelineEvent[];
  sessions?: readonly SessionLabelEntry[];
  serverId?: string | null;
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
  scopeSessionId?: string | null;
  collapsedVisitKey?: string | null;
  mobileAnchor?: Element | null;
  visible?: boolean;
  canCloseTasks?: boolean;
  sessionName?: string | null;
  pendingCollapseOverlay?: PendingTaskPanelCollapseTarget | boolean | null;
  onPendingCollapseConsumed?: (nonce?: number) => void;
}) {
  const { t, i18n } = useTranslation();
  // Snapshot owning target scope for this panel instance so delayed clicks never
  // re-tag actions with a newer global active target after switching server/relay/account.
  const panelScopeSnapshot = useMemo(() => {
    if (externalRelayOrigin !== undefined || accountUserId !== undefined) {
      const normalizedRelay = externalRelayOrigin ?? null;
      return {
        serverId: serverId ?? null,
        externalRelayOrigin: normalizedRelay,
        accountUserId: normalizedRelay ? null : (accountUserId ?? getCurrentAuthUserId()),
      };
    }
    const activeScope = getShareCancelActiveContext();
    const matchesPanelServer = !serverId || !activeScope?.serverId || activeScope.serverId === serverId;
    if (matchesPanelServer && activeScope) {
      return {
        serverId: serverId ?? activeScope.serverId ?? null,
        externalRelayOrigin: activeScope.externalRelayOrigin ?? null,
        accountUserId: activeScope.externalRelayOrigin ? null : (activeScope.accountUserId ?? getCurrentAuthUserId()),
      };
    }
    return {
      serverId: serverId ?? null,
      externalRelayOrigin: undefined as string | null | undefined,
      accountUserId: undefined as string | null | undefined,
    };
  }, [accountUserId, externalRelayOrigin, serverId]);
  const proUnlocked = useNativeProUnlocked();
  useTaskProSummaryCacheRevision(proUnlocked);
  const proLocale = resolveTaskProSummaryLocale(i18n?.language, i18n?.resolvedLanguage);
  const [isMobile, setIsMobile] = useState(isMobileLayout);
  const [isExpandedMobile, setIsExpandedMobile] = useState(isExpandedMobileViewport);
  // A phone sub-session or split-executor visit shows its panel CLOSED every time it is opened and keeps the user's own choice in this component's memory only
  // (it lives while the view stays mounted, through resizes, and is gone when the user leaves): nothing is stored. The main chat and
  // other desktop windows keep the stored server-wide flag. See task-pair-panel-state.ts.
  const phoneNow = () => isPhoneScreen({ mobile: isMobileLayout(), screenWidth: window.screen?.width, screenHeight: window.screen?.height, innerWidth: window.innerWidth });
  const [phone, setPhone] = useState(phoneNow);
  const visitScoped = usesVisitScopedChoice({ phone, scopeSessionId, collapsedVisitKey });
  const targetSessionIdentifier = sessionName ?? scopeSessionId ?? undefined;
  const targetPendingCollapse: PendingTaskPanelCollapseTarget | null = (
    typeof pendingCollapseOverlay === 'object' && pendingCollapseOverlay !== null
      ? (matchesPendingTaskPanelCollapse(pendingCollapseOverlay, serverId, targetSessionIdentifier) ? pendingCollapseOverlay : null)
      : (matchesPendingTaskPanelCollapse(getPendingTaskPanelCollapse(), serverId, targetSessionIdentifier)
          ? getPendingTaskPanelCollapse()
          : null)
  );
  const activePendingCollapse: PendingTaskPanelCollapseTarget | null = (
    targetPendingCollapse && !isPendingTaskPanelCollapseConfirmed(targetPendingCollapse.nonce)
      ? targetPendingCollapse
      : (pendingCollapseOverlay === true
          ? { serverId: serverId ?? null, sessionName: targetSessionIdentifier ?? '', nonce: 0 }
          : null)
  );
  const consumedNoncesRef = useRef<Set<number>>(new Set());
  const [choice, setChoice] = useState<boolean | undefined>(() => {
    if (usesVisitScopedChoice({ phone: phoneNow(), scopeSessionId, collapsedVisitKey })) {
      return undefined;
    }
    const initialIsMobile = isMobileLayout();
    const initialIsExpanded = isExpandedMobileViewport();
    const stored = readServerWideChoice({ serverId, mobile: initialIsMobile });
    const layoutDecided = !scopeSessionId || (initialIsMobile && !initialIsExpanded);
    if (layoutDecided && activePendingCollapse) {
      consumedNoncesRef.current.add(activePendingCollapse.nonce);
      const initialCovering = isCoveringTaskPairPanelLayout({
        isMobile: initialIsMobile,
        isExpandedMobile: initialIsExpanded,
        scopeSessionId,
      });
      const didConsume = consumePendingTaskPanelCollapse({
        serverId,
        sessionName: targetSessionIdentifier,
        nonce: activePendingCollapse.nonce,
        isCovering: initialCovering,
        onCollapse: () => {
          writeServerWideChoice({ serverId, mobile: initialIsMobile, collapsed: true });
        },
      });
      if (didConsume) {
        onPendingCollapseConsumed?.(activePendingCollapse.nonce);
      }
      if (initialCovering) {
        return true;
      }
    }
    return stored;
  });
  cleanLegacyTaskPairPanelKeysOnce();
  // The mobile panel is measured against the visible chat area; when too little
  // room is left (landscape phone, keyboard open) the collapsed strip is shown
  // instead, without touching the user's choice.
  const [cramped, setCramped] = useState(false);
  // Narrow desktop/tablet scoped sub-session panes (< 680px) cannot fit both
  // a 300px docked sidebar and readable chat bubbles; auto-collapse to the
  // titlebar strip without overwriting serverWideChoice, and overlay on click.
  const [narrowScoped, setNarrowScoped] = useState(false);
  const [narrowVisitChoice, setNarrowVisitChoice] = useState<boolean | undefined>(undefined);
  const [manualOpenWhileIdle, setManualOpenWhileIdle] = useState(false);
  const prevNarrowRef = useRef(false);
  const panelRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLElement | null>(null);
  const setToggleNode = useCallback((el: HTMLElement | null) => { toggleRef.current = el; }, []);
  const persistCollapsed = useCallback((next: boolean) => {
    if (next) {
      setManualOpenWhileIdle(false);
    }
    if (narrowScoped) {
      setNarrowVisitChoice(next);
      return;
    }
    setChoice(next);
    if (!visitScoped) writeServerWideChoice({ serverId, mobile: isMobile, collapsed: next });
  }, [narrowScoped, serverId, isMobile, visitScoped]);
  useEffect(() => {
    // Only the layout class is tracked here; the choice is re-read by the effect below when the layout (or the panel's scope) changes.
    const onChange = () => {
      setIsMobile(isMobileLayout());
      setIsExpandedMobile(isExpandedMobileViewport());
      setPhone(phoneNow());
    };
    onChange();
    return subscribeDeviceLayoutChange(onChange, { includeResize: true });
  }, []);
  // The choice is re-resolved only when what it belongs to changes: another server or sub-session, or the layout class. A phone
  // sub-session starts closed again for a different session; a resize within the same view never reaches this.
  // A split visit survives responsive layout changes, but not another task/session/server or exit/re-entry.
  const scopeKey = JSON.stringify([serverId, scopeSessionId, collapsedVisitKey, visitScoped ? 'visit' : isMobile ? 'mobile' : 'desktop']);
  const lastScopeKey = useRef(scopeKey);
  useEffect(() => {
    if (lastScopeKey.current === scopeKey) return;
    lastScopeKey.current = scopeKey;
    const currentCovering = isCoveringTaskPairPanelLayout({
      isMobile,
      isExpandedMobile,
      scopeSessionId,
      narrowScoped,
    });
    if (activePendingCollapse && !consumedNoncesRef.current.has(activePendingCollapse.nonce) && !isPendingTaskPanelCollapseConfirmed(activePendingCollapse.nonce)) {
      consumedNoncesRef.current.add(activePendingCollapse.nonce);
      const didConsume = consumePendingTaskPanelCollapse({
        serverId,
        sessionName: targetSessionIdentifier,
        nonce: activePendingCollapse.nonce,
        isCovering: currentCovering,
        onCollapse: () => {
          writeServerWideChoice({ serverId, mobile: isMobile, collapsed: true });
        },
      });
      if (didConsume) {
        onPendingCollapseConsumed?.(activePendingCollapse.nonce);
      }
      if (currentCovering) {
        setChoice(true);
      } else {
        setChoice(visitScoped ? undefined : readServerWideChoice({ serverId, mobile: isMobile }));
      }
    } else {
      setChoice(visitScoped ? undefined : readServerWideChoice({ serverId, mobile: isMobile }));
    }
    setNarrowVisitChoice(undefined);
  }, [
    scopeKey,
    serverId,
    isMobile,
    isExpandedMobile,
    scopeSessionId,
    narrowScoped,
    visitScoped,
    activePendingCollapse,
    targetSessionIdentifier,
    onPendingCollapseConsumed,
  ]);
  const lastSnapshotScopeRef = useRef<SnapshotScopeMeta | undefined>((() => {
    const detail = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    if (!isAcceptedPanelSnapshot(detail, serverId)) return undefined;
    const scope = readSnapshotScope(detail);
    return scope.authorityScopeKey || scope.scopeKey || scope.serverId ? scope : undefined;
  })());
  const [snapshotRows, setSnapshotRows] = useState<readonly Record<string, unknown>[] | null>(() => {
    const detail = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    return detail && isAcceptedPanelSnapshot(detail, serverId) ? normalizeTaskPairSnapshot(detail) : null;
  });
  const [snapshotTitles, setSnapshotTitles] = useState<Map<string, string>>(() => {
    const detail = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    return isAcceptedPanelSnapshot(detail, serverId) ? collectTaskPairTitlesFromSnapshot(detail) : new Map();
  });
  const [activeSplitTaskId, setActiveSplitTaskId] = useState<string | null>(() => {
    return (window as Window & { __imcodesActiveSplitTaskId?: string | null }).__imcodesActiveSplitTaskId ?? null;
  });
  const [splitShortcutModifiers, setSplitShortcutModifiers] = useState<ShortcutModifierKey[]>(readTaskPairSplitModifiers);
  const [optimisticClosedRows, setOptimisticClosedRows] = useState<Map<string, { toStatus: string; updatedAt: number; endedAt?: number }>>(() => new Map());
  const [rowContextMenu, setRowContextMenu] = useState<{
    taskId: string;
    title: string;
    status: string;
    terminal: boolean;
    payload: Record<string, unknown>;
    x: number;
    y: number;
  } | null>(null);
  const [closeConfirmTarget, setCloseConfirmTarget] = useState<TaskPairCloseConfirmTarget | null>(null);
  const [closeSending, setCloseSending] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [orgDeptFilterId, setOrgDeptFilterId] = useState<string>('all');
  const orgUnitsState = useOrgUnitsSnapshot(
    {
      relayOrigin: panelScopeSnapshot.externalRelayOrigin,
      accountUserId: panelScopeSnapshot.accountUserId,
    },
    { autoFetch: visible },
  );
  const [auditModalTarget, setAuditModalTarget] = useState<{
    serverId: string;
    taskId: string;
    fallback: {
      task: GlobalTaskSummaryRow;
      statusLabel: string;
      executorDisplay: string;
      auditorDisplay: string;
    };
  } | null>(null);
  useEffect(() => {
    setOptimisticClosedRows(new Map());
    setRowContextMenu(null);
    setCloseConfirmTarget(null);
    setCloseError(null);
    setAuditModalTarget(null);
    initializedProBaselineRef.current = false;
    observedProSigsRef.current = new Map();
    settledProSigsRef.current = new Map();
    pendingTerminalProSigsRef.current = new Map();
  }, [serverId]);
  useEffect(() => {
    setAuditModalTarget(null);
    setRowContextMenu(null);
  }, [serverId, scopeSessionId, collapsedVisitKey]);
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      setActiveSplitTaskId(detail?.activeTaskId ?? null);
    };
    const onModifiersChange = () => setSplitShortcutModifiers(readTaskPairSplitModifiers());
    window.addEventListener('deck:pair-split-state', handler);
    window.addEventListener('deck:task-pair-split-modifiers', onModifiersChange);
    return () => {
      window.removeEventListener('deck:pair-split-state', handler);
      window.removeEventListener('deck:task-pair-split-modifiers', onModifiersChange);
    };
  }, []);
  useEffect(() => {
    const applyPanelSnapshot = (detail: TaskPairConsoleSnapshotDetail | undefined) => {
      if (!detail || !isAcceptedPanelSnapshot(detail, serverId)) return;
      if (detail.scopeReset) {
        (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = undefined;
        lastSnapshotScopeRef.current = undefined;
        setSnapshotRows(null);
        setSnapshotTitles(new Map());
        return;
      }
      if (detail.authorityUnavailable) {
        setSnapshotTitles(new Map());
      } else if (Array.isArray(detail.tasks) || detail.taskTitles) {
        setSnapshotTitles(collectTaskPairTitlesFromSnapshot(detail));
      }
      if (Array.isArray(detail.tasks)) {
        const normalized = normalizeTaskPairSnapshot(detail);
        if (normalized) {
          const nextScope = readSnapshotScope(detail);
          const crossScope = isCrossScopeSnapshot(lastSnapshotScopeRef.current, nextScope);
          if (nextScope.authorityScopeKey || nextScope.scopeKey || nextScope.serverId) {
            lastSnapshotScopeRef.current = nextScope;
          }
          setSnapshotRows((current) => mergeSnapshotRows(crossScope ? null : current, normalized));
        }
      }
    };
    const current = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    if (current && !current.scopeReset) {
      applyPanelSnapshot(current);
    } else if (!current && lastSnapshotScopeRef.current?.serverId && serverId && lastSnapshotScopeRef.current.serverId !== serverId) {
      lastSnapshotScopeRef.current = undefined;
      setSnapshotRows(null);
      setSnapshotTitles(new Map());
    }
    const onSnapshot = (event: Event) => {
      applyPanelSnapshot((event as CustomEvent).detail as TaskPairConsoleSnapshotDetail | undefined);
    };
    window.addEventListener('supervision:task-pairs', onSnapshot);
    return () => window.removeEventListener('supervision:task-pairs', onSnapshot);
  }, [serverId]);
  const {
    reworkCounts,
    taskTitles,
    taskBrains,
    allRows,
    groups,
    globalSequenceByTaskId,
    scopedDefaultTaskId,
    counts,
    hasRows,
    hasActiveDurationRow,
  } = useMemo(() => {
    const latest = new Map<string, TaskPairPanelRow>();
    const nextReworkCounts = new Map<string, number>();
    const nextTaskTitles = new Map<string, string>();
    const nextTaskBrains = new Map<string, string>();
    for (const event of events) {
      if (event.type !== TASK_PAIR_TIMELINE_EVENT) continue;
      const eventPayload = event.payload as Record<string, unknown>;
      if (typeof eventPayload.taskId === 'string') {
        const eventTitle = taskPairDisplayTitle(eventPayload.title, eventPayload.taskId, eventPayload.brief);
        if (eventTitle) nextTaskTitles.set(eventPayload.taskId, eventTitle);
        const eventBrain = resolveTimelinePayloadBrain(eventPayload);
        if (eventBrain) nextTaskBrains.set(eventPayload.taskId, eventBrain);
        if (isAppliedReworkTimelineEvent(eventPayload)) {
          nextReworkCounts.set(eventPayload.taskId, (nextReworkCounts.get(eventPayload.taskId) ?? 0) + 1);
        }
      }
    }
    for (const [id, resolved] of snapshotTitles) nextTaskTitles.set(id, resolved);
    if (snapshotRows) {
      for (const payload of snapshotRows) {
        if (typeof payload.taskId === 'string') {
          latest.set(payload.taskId, { payload, startedAt: Number(payload.startedAt), updatedAt: Number(payload.updatedAt) });
        }
      }
    }
    for (const event of events) {
      if (snapshotRows) break;
      if (event.type !== TASK_PAIR_TIMELINE_EVENT) continue;
      const payload = event.payload as Record<string, unknown>;
      if (typeof payload.taskId === 'string') {
        const old = latest.get(payload.taskId);
        latest.set(payload.taskId, {
          payload: mergeTaskPairTimelinePayload(old?.payload, payload),
          startedAt: old?.startedAt ?? event.ts,
          updatedAt: event.ts,
        });
      }
    }
    for (const [id, row] of latest.entries()) {
      const override = optimisticClosedRows.get(id);
      if (override) {
        const existingUpdatedAt = Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
        if (!TASK_PAIR_TERMINAL_STATUSES.includes(row.payload.toStatus as TaskPairStatus) || override.updatedAt >= existingUpdatedAt) {
          const nextPayload: Record<string, unknown> = {
            ...row.payload,
            toStatus: override.toStatus,
            updatedAt: override.updatedAt,
            ...(override.endedAt !== undefined ? { endedAt: override.endedAt } : {}),
          };
          latest.set(id, { ...row, payload: nextPayload, updatedAt: override.updatedAt });
        }
      }
      const effectiveRow = latest.get(id) ?? row;
      const resolved = taskPairDisplayTitle(effectiveRow.payload.title, id, effectiveRow.payload.brief);
      if (resolved) nextTaskTitles.set(id, resolved);
      const resolvedBrain = resolveTimelinePayloadBrain(effectiveRow.payload);
      if (resolvedBrain) nextTaskBrains.set(id, resolvedBrain);
    }
    const grouped = groupAndOrderTaskPairRows(latest.values(), scopeSessionId);
    const globalRows = scopeSessionId ? groupAndOrderTaskPairRows(latest.values()).orderedRows : grouped.orderedRows;
    const nextGlobalSequenceByTaskId = new Map<string, number>();
    globalRows.forEach((row, idx) => {
      nextGlobalSequenceByTaskId.set(String(row.payload.taskId), idx + 1);
    });
    const nextScopedDefaultTaskId = scopeSessionId
      ? (grouped.allRows.find((row) => ['working', 'in_audit', 'awaiting_audit', 'rework'].includes(String(row.payload.toStatus)))?.payload.taskId ?? grouped.allRows[0]?.payload.taskId)
      : undefined;
    const nextCounts = grouped.allRows.reduce<{ working: number; audit: number; queued: number; awaitingBrain: number; waiting: number }>((result, row) => {
      if (getTaskPairWaitKind(row.payload)) { result.waiting += 1; return result; }
      const value = row.payload.toStatus;
      if (value === 'working' || value === 'rework') result.working += 1;
      else if (value === 'in_audit' || value === 'awaiting_audit') result.audit += 1;
      else if (value === 'awaiting_brain_decision') result.awaitingBrain += 1;
      else if (value === 'queued') result.queued += 1;
      return result;
    }, { working: 0, audit: 0, queued: 0, awaitingBrain: 0, waiting: 0 });
    const nextHasActiveDurationRow = grouped.allRows.some(
      (row) => !TASK_PAIR_TERMINAL_STATUSES.includes(row.payload.toStatus as TaskPairStatus),
    );
    return {
      reworkCounts: nextReworkCounts,
      taskTitles: nextTaskTitles,
      taskBrains: nextTaskBrains,
      allRows: grouped.allRows,
      groups: grouped.groups,
      globalSequenceByTaskId: nextGlobalSequenceByTaskId,
      scopedDefaultTaskId: nextScopedDefaultTaskId,
      counts: nextCounts,
      hasRows: latest.size > 0 && grouped.allRows.length > 0,
      hasActiveDurationRow: nextHasActiveDurationRow,
    };
  }, [events, snapshotRows, snapshotTitles, scopeSessionId, optimisticClosedRows]);
  const initializedProBaselineRef = useRef(false);
  const observedProSigsRef = useRef<Map<string, string>>(new Map());
  const settledProSigsRef = useRef<Map<string, string>>(new Map());
  const pendingTerminalProSigsRef = useRef<Map<string, string>>(new Map());
  const hasActiveTasks = hasActiveDurationRow;
  const transitionScopeRef = useRef(scopeKey);
  const prevHasActiveTasksRef = useRef(hasActiveTasks);
  useLayoutEffect(() => {
    if (transitionScopeRef.current !== scopeKey) {
      transitionScopeRef.current = scopeKey;
      prevHasActiveTasksRef.current = hasActiveTasks;
      setManualOpenWhileIdle(false);
      return;
    }
    const prev = prevHasActiveTasksRef.current;
    if (prev === hasActiveTasks) return;
    prevHasActiveTasksRef.current = hasActiveTasks;
    if (prev && !hasActiveTasks) {
      // Edge-triggered auto-collapse once when the last active task ends, without polluting desktop serverWideChoice.
      setManualOpenWhileIdle(false);
      setNarrowVisitChoice(undefined);
      if (visitScoped) setChoice(undefined);
    }
  }, [scopeKey, hasActiveTasks, visitScoped]);
  // What is shown: the user's own choice if there is one, else the default (a phone sub-session: closed); too little room on a phone
  // inline sub-window shows the strip without touching the choice. On narrow mobile main chat (no scopeSessionId), expanding uses fullscreen
  // overlay so inline cramped measurement / --task-pair-panel-max-h must not collapse or clip it; on expanded mobile (>= 720px), main chat docks right in .chat-main.
  const usesScopedPaneWidth = (!isMobile || isExpandedMobile) && Boolean(scopeSessionId);
  const usesInlineMobileFit = isMobile && Boolean(scopeSessionId);
  const baseCollapsed = narrowScoped
    ? (narrowVisitChoice !== undefined ? narrowVisitChoice : true)
    : resolveTaskPairPanelCollapsed({
        choice,
        mobile: isMobile,
        phone,
        scopeSessionId,
        collapsedVisitKey,
        hasActiveTasks,
        manualOpenWhileIdle,
      });
  const collapsed = baseCollapsed || (usesInlineMobileFit && cramped);
  const [docHidden, setDocHidden] = useState(() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    const onVis = () => setDocHidden(document.visibilityState === 'hidden');
    onVis();
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
  const panelMountedRef = useRef(true);
  useEffect(() => {
    panelMountedRef.current = true;
    return () => {
      panelMountedRef.current = false;
    };
  }, []);
  const prewarmPlan = useMemo(() => {
    const entries: Array<{
      taskId: string;
      title: string;
      lastAudit?: ReturnType<typeof normalizeGlobalTaskAuditSummary>;
      liveSummary?: string;
      status: string;
      flags: string[];
      round: number;
      updatedAt: number;
      isTerminal: boolean;
      sig: string;
    }> = [];
    const sigParts: string[] = [];
    for (const row of allRows) {
      const p = row.payload;
      const id = String(p.taskId ?? '');
      if (!id) continue;
      const status = String(p.toStatus ?? '');
      const auditSummary = normalizeGlobalTaskAuditSummary(p.lastAudit);
      const rawLive = typeof p.liveSummary === 'string' && p.liveSummary.trim()
        ? p.liveSummary
        : (typeof p.blockedNote === 'string' && p.blockedNote.trim()
          ? p.blockedNote
          : (typeof p.reason === 'string' && p.reason.trim() ? p.reason : undefined));
      const flags = Array.isArray(p.flags) ? p.flags.filter((f): f is string => typeof f === 'string') : [];
      const round = Number(p.round ?? 0);
      const isTerminal = TASK_PAIR_TERMINAL_STATUSES.includes(status as TaskPairStatus);
      const title = taskPairDisplayTitle(p.title, id, p.brief) ?? '';
      const sig = `${proLocale}|${title}|${status}|${round}|${auditSummary?.verb ?? ''}|${auditSummary?.round ?? ''}|${auditSummary?.summary ?? ''}|${rawLive ?? ''}|${flags.join(',')}`;
      sigParts.push(`${id}\u001f${sig}`);
      entries.push({
        taskId: id,
        title,
        lastAudit: auditSummary,
        liveSummary: rawLive,
        status,
        flags,
        round,
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
        isTerminal,
        sig,
      });
    }
    return {
      entries,
      contentKey: sigParts.join('\u001e'),
    };
  }, [allRows, proLocale]);
  const latestPrewarmEntriesRef = useRef(prewarmPlan.entries);
  latestPrewarmEntriesRef.current = prewarmPlan.entries;

  useEffect(() => {
    if (!visible || collapsed || docHidden || !proUnlocked || !isNativeProTaskSummarySupported()) return;
    const entries = latestPrewarmEntriesRef.current;
    const currentTaskIds = new Set(entries.map((entry) => entry.taskId));
    for (const staleId of Array.from(observedProSigsRef.current.keys())) {
      if (!currentTaskIds.has(staleId)) observedProSigsRef.current.delete(staleId);
    }
    for (const staleId of Array.from(settledProSigsRef.current.keys())) {
      if (!currentTaskIds.has(staleId)) settledProSigsRef.current.delete(staleId);
    }
    for (const staleId of Array.from(pendingTerminalProSigsRef.current.keys())) {
      if (!currentTaskIds.has(staleId)) pendingTerminalProSigsRef.current.delete(staleId);
    }
    const wasInitialized = initializedProBaselineRef.current;
    const changed: typeof entries = [];
    const fallbackActive: typeof entries = [];
    const sigByTaskId = new Map<string, string>();
    for (const entry of entries) {
      const id = entry.taskId;
      const sig = entry.sig;
      sigByTaskId.set(id, sig);
      if (settledProSigsRef.current.get(id) === sig) {
        observedProSigsRef.current.set(id, sig);
        continue;
      }
      const prevObserved = observedProSigsRef.current.get(id);
      if (entry.isTerminal && entry.status !== 'rework') {
        if (prevObserved === undefined) {
          observedProSigsRef.current.set(id, sig);
          settledProSigsRef.current.set(id, sig);
          continue;
        }
        observedProSigsRef.current.set(id, sig);
        if (prevObserved !== sig) {
          pendingTerminalProSigsRef.current.set(id, sig);
          changed.push(entry);
        } else if (pendingTerminalProSigsRef.current.get(id) === sig) {
          changed.push(entry);
        }
        continue;
      }
      observedProSigsRef.current.set(id, sig);
      pendingTerminalProSigsRef.current.delete(id);
      if (prevObserved !== undefined) changed.push(entry);
      else fallbackActive.push(entry);
    }
    if (entries.length > 0) {
      initializedProBaselineRef.current = true;
    }
    const targets = changed.length > 0 && fallbackActive.length > 0
      ? [...changed, ...fallbackActive]
      : (changed.length > 0 ? changed : fallbackActive);
    if (targets.length === 0) return;
    const controller = new AbortController();
    prewarmGlobalTaskRows(targets, proLocale, {
      isSnapshot: !wasInitialized,
      signal: controller.signal,
      shouldStart: () => (
        !controller.signal.aborted
        && panelMountedRef.current
        && visibleRef.current
        && !collapsedRef.current
        && (typeof document === 'undefined' || document.visibilityState !== 'hidden')
      ),
      onRowSettled: (rowId, outcome) => {
        if (outcome === 'aborted') return;
        const settledSig = sigByTaskId.get(rowId);
        if (!settledSig) return;
        // Mark row settled only after its prewarm targets finish or hit cache; aborted rows stay eligible on re-expand/show.
        settledProSigsRef.current.set(rowId, settledSig);
        if (pendingTerminalProSigsRef.current.get(rowId) === settledSig) {
          pendingTerminalProSigsRef.current.delete(rowId);
        }
      },
    });
    return () => {
      controller.abort();
    };
  }, [visible, collapsed, docHidden, proUnlocked, proLocale, prewarmPlan.contentKey]);
  useEffect(() => {
    if ((!visible || collapsed || !hasRows) && (auditModalTarget || rowContextMenu)) {
      setAuditModalTarget(null);
      setRowContextMenu(null);
    }
  }, [visible, collapsed, hasRows, auditModalTarget, rowContextMenu]);
  const now = useNowTicker(visible && !collapsed && hasRows && hasActiveDurationRow);
  const isExpandedDocked = isMobile && isExpandedMobile && !scopeSessionId && !collapsed;
  const isFullscreen = isMobile && !isExpandedMobile && !scopeSessionId && !collapsed;
  const isOverlay = narrowScoped && !collapsed && !isFullscreen;
  useEffect(() => {
    const onCollapse = () => {
      const currentCovering = isCoveringTaskPairPanelLayout({
        isMobile,
        isExpandedMobile,
        scopeSessionId,
        narrowScoped,
      });
      if (currentCovering) {
        persistCollapsed(true);
      }
      const pending = getPendingTaskPanelCollapse();
      if (pending && matchesPendingTaskPanelCollapse(pending, serverId, targetSessionIdentifier)) {
        if (!isPendingTaskPanelCollapseConfirmed(pending.nonce) && !consumedNoncesRef.current.has(pending.nonce)) {
          consumedNoncesRef.current.add(pending.nonce);
          const didConsume = consumePendingTaskPanelCollapse({
            serverId,
            sessionName: targetSessionIdentifier,
            nonce: pending.nonce,
            isCovering: currentCovering,
            onCollapse: () => persistCollapsed(true),
          });
          if (didConsume) {
            onPendingCollapseConsumed?.(pending.nonce);
          }
        }
      }
    };
    window.addEventListener(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, onCollapse);
    return () => window.removeEventListener(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT, onCollapse);
  }, [
    isMobile,
    isExpandedMobile,
    scopeSessionId,
    narrowScoped,
    serverId,
    targetSessionIdentifier,
    persistCollapsed,
    onPendingCollapseConsumed,
  ]);
  useLayoutEffect(() => {
    if (!activePendingCollapse || consumedNoncesRef.current.has(activePendingCollapse.nonce) || isPendingTaskPanelCollapseConfirmed(activePendingCollapse.nonce)) {
      return;
    }
    consumedNoncesRef.current.add(activePendingCollapse.nonce);
    const currentCovering = isCoveringTaskPairPanelLayout({
      isMobile,
      isExpandedMobile,
      scopeSessionId,
      narrowScoped,
    });
    const didConsume = consumePendingTaskPanelCollapse({
      serverId,
      sessionName: targetSessionIdentifier,
      nonce: activePendingCollapse.nonce,
      isCovering: currentCovering,
      onCollapse: () => persistCollapsed(true),
    });
    if (didConsume) {
      onPendingCollapseConsumed?.(activePendingCollapse.nonce);
    }
  }, [
    activePendingCollapse,
    isMobile,
    isExpandedMobile,
    scopeSessionId,
    narrowScoped,
    serverId,
    targetSessionIdentifier,
    persistCollapsed,
    onPendingCollapseConsumed,
  ]);
  const shouldPortalToAnchor = Boolean(mobileAnchor && !isExpandedDocked && (isMobile || collapsed));
  const panelWidth = useTaskPairPanelWidth(panelRef, !isMobile && !collapsed && hasRows, Boolean(scopeSessionId || collapsedVisitKey));
  const syncTopActive = !collapsed && (!isMobile || isExpandedDocked);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!syncTopActive || !hasRows || !panel || !mobileAnchor) {
      panel?.style.removeProperty('top');
      return undefined;
    }
    const syncDesktopTop = () => {
      const mainEl = panel.closest('.chat-main');
      if (!mainEl) return;
      const mainRect = mainEl.getBoundingClientRect();
      const anchorRect = mobileAnchor.getBoundingClientRect();
      if (mainRect.height <= 0 || anchorRect.height <= 0) {
        panel.style.removeProperty('top');
        return;
      }
      const offsetTop = Math.max(40, Math.ceil(anchorRect.bottom - mainRect.top));
      if (offsetTop > 40) panel.style.top = `${offsetTop}px`;
      else panel.style.removeProperty('top');
    };
    syncDesktopTop();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(syncDesktopTop);
    const mainEl = panel.closest('.chat-main');
    if (observer) {
      observer.observe(mobileAnchor);
      if (mainEl && mainEl !== mobileAnchor) observer.observe(mainEl);
    }
    window.addEventListener('resize', syncDesktopTop);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', syncDesktopTop);
      panel.style.removeProperty('top');
    };
  }, [syncTopActive, hasRows, mobileAnchor]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    const mainEl = usesScopedPaneWidth && hasRows && panel ? panel.closest<HTMLElement>('.chat-main') : null;
    if (!mainEl) {
      if (prevNarrowRef.current) {
        prevNarrowRef.current = false;
        setNarrowScoped(false);
        setNarrowVisitChoice(undefined);
      }
      return undefined;
    }
    const measure = () => {
      const next = isNarrowScopedPaneWidth(measurePaneLayoutWidth(mainEl));
      if (prevNarrowRef.current !== next) {
        prevNarrowRef.current = next;
        setNarrowScoped(next);
        setNarrowVisitChoice(undefined);
      }
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(mainEl);
    window.addEventListener('resize', measure);
    window.addEventListener(UI_SCALE_EVENT, measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener(UI_SCALE_EVENT, measure);
    };
  }, [usesScopedPaneWidth, hasRows, collapsed, mobileAnchor]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!usesInlineMobileFit || !hasRows || !panel) {
      panel?.style.removeProperty(TASK_PAIR_PANEL_MAX_HEIGHT_VAR);
      setCramped(false);
      return undefined;
    }
    return bindTaskPairPanelFit(panel, setCramped);
  }, [usesInlineMobileFit, hasRows, mobileAnchor]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    resetPanelChromeScroll(panel, toggleRef.current);
    if (!usesInlineMobileFit || !hasRows || !panel) {
      panel?.style.removeProperty(TASK_PAIR_PANEL_MAX_HEIGHT_VAR);
      return;
    }
    applyTaskPairPanelFit(panel, setCramped);
  }, [usesInlineMobileFit, hasRows, collapsed, mobileAnchor]);
  if (!hasRows) return null;
  const toggle = () => {
    if (!hasActiveTasks) {
      const nextOpen = collapsed;
      setManualOpenWhileIdle(nextOpen);
      if (narrowScoped) {
        setNarrowVisitChoice(nextOpen ? false : true);
      }
      return;
    }
    persistCollapsed(!collapsed);
  };
  const toggleWithKeyboard = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    toggle();
  };
  const projectionSessions = watchProjectionStore.getSnapshot().sessions;
  const { deptByTaskId, availableDeptChips, effectiveDeptFilterId, visibleGroups } = useMemo(() => {
    const deptMap = new Map<string, ResolvedTaskOrgUnit>();
    const chipMap = new Map<string, string>();
    const targetServerId = panelScopeSnapshot.serverId ?? serverId ?? null;
    if (orgUnitsState.units.length > 0 && orgUnitsState.bindings.length > 0) {
      const globalTasks = globalTaskModeStore.getState().tasks;
      for (const row of allRows) {
        const payload = row.payload;
        const taskIdStr = String(payload.taskId ?? '');
        if (!taskIdStr) continue;
        const matchedGlobal = targetServerId
          ? globalTasks.find((item) => item.serverId === targetServerId && item.taskId === taskIdStr)
          : undefined;
        const globalRec = matchedGlobal as (typeof matchedGlobal & { canonicalProjectKey?: string | null; canonicalRepoId?: string | null }) | undefined;
        const projectKey = (typeof payload.projectName === 'string' && payload.projectName.trim())
          ? payload.projectName.trim()
          : (matchedGlobal?.projectName ?? null);
        const canonicalProjectKey = (typeof payload.canonicalProjectKey === 'string' && payload.canonicalProjectKey.trim())
          ? payload.canonicalProjectKey.trim()
          : (typeof payload.canonicalRepoId === 'string' && payload.canonicalRepoId.trim())
            ? payload.canonicalRepoId.trim()
            : (globalRec?.canonicalProjectKey ?? globalRec?.canonicalRepoId ?? null);
        const brainSession = resolveTimelinePayloadBrain(payload) ?? taskBrains.get(taskIdStr) ?? matchedGlobal?.brainSession ?? null;
        const resolved = resolveOrgUnitForTask(
          {
            serverId: targetServerId,
            sessionName: brainSession ?? (typeof payload.executor === 'string' ? payload.executor : null),
            projectKey,
            canonicalProjectKey,
          },
          orgUnitsState.units,
          orgUnitsState.bindings,
        );
        if (resolved) {
          deptMap.set(taskIdStr, resolved);
          chipMap.set(resolved.id, resolved.name);
        }
      }
    }
    const chips = [...chipMap.entries()].map(([id, name]) => ({ id, name }));
    const activeFilter = orgDeptFilterId === 'all' || chipMap.has(orgDeptFilterId) ? orgDeptFilterId : 'all';
    const nextGroups = activeFilter === 'all'
      ? groups
      : groups
          .map((group) => ({
            ...group,
            rows: group.rows.filter((row) => deptMap.get(String(row.payload.taskId))?.id === activeFilter),
          }))
          .filter((group) => group.rows.length > 0);
    return {
      deptByTaskId: deptMap,
      availableDeptChips: chips,
      effectiveDeptFilterId: activeFilter,
      visibleGroups: nextGroups,
    };
  }, [allRows, groups, orgDeptFilterId, orgUnitsState.bindings, orgUnitsState.units, panelScopeSnapshot.serverId, serverId, taskBrains]);
  const resolveCompactModel = (rawModel: unknown) => {
    const trimmed = typeof rawModel === 'string' && rawModel.trim() && !isNoAuditorSentinel(rawModel)
      ? rawModel.trim()
      : '';
    return trimmed ? formatModelPresentation(trimmed) : null;
  };
  const buildAuditModalContext = (row: TaskPairPanelRow) => {
    if (!serverId) return null;
    const payload = row.payload;
    const taskIdStr = String(payload.taskId);
    const taskStatus = String(payload.toStatus);
    const title = taskPairDisplayTitle(payload.title, taskIdStr, payload.brief) ?? t('taskPair.panel_untitled');
    const auditRound = Math.max(0, Math.floor(Number(payload.round ?? 0) || 0));
    const flags = Array.isArray(payload.flags)
      ? payload.flags.filter((f): f is string => typeof f === 'string')
      : [];
    const execId = typeof payload.executor === 'string' && payload.executor && !isNoAuditorSentinel(payload.executor)
      ? payload.executor
      : undefined;
    const audRawId = typeof payload.auditor === 'string' ? payload.auditor : undefined;
    const audId = audRawId && !isNoAuditorSentinel(audRawId) ? audRawId : undefined;
    const execLabel = execId
      ? (taskPairResolveDisplaySessionLabel(
          execId,
          payload.executorLabel,
          sessions?.find((entry) => entry.name === execId),
          projectionSessions.find((entry) => entry.sessionName === execId)?.title,
        ) || t('taskPair.panel_executor'))
      : undefined;
    const audLabel = audId
      ? (taskPairResolveDisplaySessionLabel(
          audId,
          payload.auditorLabel,
          sessions?.find((entry) => entry.name === audId),
          projectionSessions.find((entry) => entry.sessionName === audId)?.title,
        ) || t('taskPair.panel_auditor'))
      : undefined;
    const executorDisplay = execLabel ? formatLabel(execLabel) : t('taskPair.card_unassigned');
    let auditorDisplay: string;
    if (isNoAuditorSentinel(audRawId)) {
      auditorDisplay = t('taskMode.auditor_none', 'None');
    } else if (audLabel) {
      auditorDisplay = formatLabel(audLabel);
    } else if (audId && !isInternalSessionDisplayValue(audId)) {
      auditorDisplay = formatLabel(audId);
    } else {
      auditorDisplay = audId ? t('taskPair.panel_auditor') : t('taskPair.card_unassigned');
    }
    const rawExecModel = execId
      ? resolveSessionModel(execId, payload.executorModel, sessions, projectionSessions)
      : (typeof payload.executorModel === 'string' && payload.executorModel.trim() && !isNoAuditorSentinel(payload.executorModel)
        ? payload.executorModel.trim()
        : undefined);
    const rawPayloadAudModel = typeof payload.auditorModel === 'string' && payload.auditorModel.trim()
      ? payload.auditorModel.trim()
      : undefined;
    const rawAudModel = isNoAuditorSentinel(audRawId) || isNoAuditorSentinel(rawPayloadAudModel)
      ? undefined
      : (audId
        ? resolveSessionModel(audId, rawPayloadAudModel, sessions, projectionSessions)
        : rawPayloadAudModel);
    const execCompact = rawExecModel ? formatModelPresentation(rawExecModel).label?.trim() || rawExecModel : undefined;
    const audCompact = rawAudModel ? formatModelPresentation(rawAudModel).label?.trim() || rawAudModel : undefined;
    const waitKind = getTaskPairWaitKind(payload);
    const statusLabel = waitKind
      ? t(`taskPair.status.${waitKind}`)
      : flags.includes('blocked')
        ? t('taskPair.flag.blocked')
        : flags.includes('needs_input')
          ? t('taskPair.flag.needs_input')
          : taskStatus === 'rework' && auditRound > 0
            ? t('taskPair.status.rework_round', { round: auditRound })
            : t(`taskPair.status.${taskStatus}`, { defaultValue: taskStatus });
    const globalState = globalTaskModeStore.getState();
    const matchedGlobalTask = globalState.tasks.find(
      (item) => item.serverId === serverId && item.taskId === taskIdStr,
    );
    const matchedGlobalServer = globalState.servers.find((item) => item.id === serverId);
    const rawGlobalSnapshot = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    const acceptedRawSnapshot = isAcceptedPanelSnapshot(rawGlobalSnapshot, serverId) && Array.isArray(rawGlobalSnapshot?.tasks)
      ? rawGlobalSnapshot
      : null;
    const matchedRawTask = acceptedRawSnapshot?.tasks?.find((item) => String(item.taskId) === taskIdStr);
    const matchedRawPair = (matchedRawTask?.pair && typeof matchedRawTask.pair === 'object'
      ? matchedRawTask.pair
      : undefined) as Record<string, unknown> | undefined;
    const snapshotBrain = resolveTimelinePayloadBrain(matchedRawPair) ?? resolveTimelinePayloadBrain(matchedRawTask);
    const rawBrainCandidate = resolveTimelinePayloadBrain(payload)
      ?? taskBrains.get(taskIdStr)
      ?? snapshotBrain
      ?? matchedGlobalTask?.brainSession;
    const brainSession = rawBrainCandidate
      && rawBrainCandidate.trim()
      && rawBrainCandidate.trim() !== execId
      && rawBrainCandidate.trim() !== audId
      ? rawBrainCandidate.trim()
      : '';
    const createdAt = Number.isFinite(Number(payload.createdAt))
      ? Number(payload.createdAt)
      : (Number.isFinite(row.startedAt) ? row.startedAt : row.updatedAt);
    const updatedAt = Number.isFinite(row.updatedAt) ? row.updatedAt : 0;
    const lastAudit = normalizeGlobalTaskAuditSummary(payload.lastAudit);
    const projectName = typeof payload.projectName === 'string' && payload.projectName.trim()
      ? payload.projectName.trim()
      : (matchedGlobalTask?.projectName ?? '');
    const taskRow: GlobalTaskSummaryRow = {
      serverId,
      serverName: matchedGlobalTask?.serverName || matchedGlobalServer?.name || serverId,
      serverOnline: matchedGlobalTask?.serverOnline ?? matchedGlobalServer?.online ?? true,
      projectName,
      brainSession,
      brainLabel: matchedGlobalTask?.brainLabel ?? '',
      taskId: taskIdStr,
      title,
      status: taskStatus,
      flags,
      round: auditRound,
      checklist: normalizeGlobalChecklist(payload.checklist as { total?: number; implemented?: number; audited?: number } | undefined),
      ...(execLabel ? { executorLabel: execLabel } : {}),
      ...(audLabel ? { auditorLabel: audLabel } : {}),
      ...(execCompact ? { executorModel: execCompact } : {}),
      ...(audCompact ? { auditorModel: audCompact } : {}),
      ...(audRawId ? { auditor: audRawId } : {}),
      ...(lastAudit ? { lastAudit } : {}),
      ...(Number.isFinite(row.startedAt) ? { startedAt: row.startedAt } : {}),
      ...(Number.isFinite(Number(payload.endedAt)) ? { endedAt: Number(payload.endedAt) } : {}),
      createdAt,
      updatedAt,
      isTerminal: TASK_PAIR_TERMINAL_STATUSES.includes(taskStatus as TaskPairStatus),
      needsAttention: flags.includes('blocked') || flags.includes('needs_input') || taskStatus === 'awaiting_brain_decision',
    };
    return {
      task: taskRow,
      statusLabel,
      executorDisplay,
      auditorDisplay,
    };
  };
  const session = (id: unknown, label: unknown, model: unknown, _thinking: unknown, role: 'executor' | 'auditor') => {
    // 'none' is a real, deliberate value (auditor=none): there is no session
    // to open, so it must not render as a dangling clickable placeholder.
    if (typeof id !== 'string' || !id || id === 'none') return null;
    const text = taskPairResolveDisplaySessionLabel(id, label, sessions?.find((entry) => entry.name === id), projectionSessions.find((entry) => entry.sessionName === id)?.title) || t(`taskPair.panel_${role}`);
    const resolvedModel = resolveSessionModel(id, model, sessions, projectionSessions);
    const compactModel = resolveCompactModel(resolvedModel);
    return <button type="button" class="task-pair-status-session" data-session-name={id} onClick={() => {
      if (isFullscreen) persistCollapsed(true);
      window.dispatchEvent(new CustomEvent('deck:navigate', {
        detail: {
          ...(panelScopeSnapshot.serverId ? { serverId: panelScopeSnapshot.serverId } : {}),
          session: id,
          preferWorkspaceAggregate: true,
          ...(panelScopeSnapshot.externalRelayOrigin !== undefined ? { externalRelayOrigin: panelScopeSnapshot.externalRelayOrigin } : {}),
          ...(panelScopeSnapshot.accountUserId !== undefined ? { accountUserId: panelScopeSnapshot.accountUserId } : {}),
        },
      }));
    }}>
      <span class="task-pair-status-session-main">
        <span class="task-pair-status-session-label">{text}</span>
        {compactModel?.label?.trim() && (
          <small class="task-pair-status-session-model" title={compactModel.title}>
            {compactModel.label}
          </small>
        )}
      </span>
    </button>;
  };
  const unassigned = (model: unknown, _thinking: unknown) => {
    const compactModel = resolveCompactModel(model);
    return <small class="task-pair-role-unassigned" title={compactModel?.title}>{t('taskPair.panel_unassigned')}{compactModel?.label?.trim() ? `${t('taskPair.panel_model_separator')}${compactModel.label}` : ''}</small>;
  };
  const durationUnits = {
    hour: t('taskPair.panel_duration_hour'),
    day: t('taskPair.panel_duration_day'),
    minute: t('taskPair.panel_duration_minute'),
    second: t('taskPair.panel_duration_second'),
    separator: t('taskPair.panel_duration_separator'),
  };
  const toggleLabel = `${t(collapsed ? 'taskPair.panel_expand' : 'taskPair.panel_collapse')} — ${t('taskPair.panel_title')}`;
  const toggleContent = collapsed ? <span class={`task-pair-status-icons${isMobile ? ' task-pair-status-mobile-content' : ''}`} role="group" aria-label={t('taskPair.panel_title')}>
    {counts.waiting > 0 && <span class="task-pair-status-icon" title={t('taskPair.status.paused')} aria-label={t('taskPair.status.paused')}><span aria-hidden="true">⏸</span><b>{counts.waiting}</b></span>}
    {isMobile && <span class="task-pair-status-mobile-label">{t('taskPair.panel_title')}</span>}
    <span class={`task-pair-status-icon task-pair-status-icon--working${counts.working === 0 ? ' is-zero' : ''}`} title={t('taskPair.panel_icon_working')} aria-label={t('taskPair.panel_icon_working')}><span aria-hidden="true">▶</span><b>{counts.working}</b></span>
    <span class={`task-pair-status-icon task-pair-status-icon--audit${counts.audit === 0 ? ' is-zero' : ''}`} title={t('taskPair.panel_icon_audit')} aria-label={t('taskPair.panel_icon_audit')}><span aria-hidden="true">◉</span><b>{counts.audit}</b></span>
    <span class={`task-pair-status-icon task-pair-status-icon--queued${counts.queued === 0 ? ' is-zero' : ''}`} title={t('taskPair.panel_icon_queued')} aria-label={t('taskPair.panel_icon_queued')}><span aria-hidden="true">⏳</span><b>{counts.queued}</b></span>
    <span class={`task-pair-status-icon task-pair-status-icon--awaiting${counts.awaitingBrain === 0 ? ' is-zero' : ' is-highlighted'}`} title={t('taskPair.panel_icon_awaiting_brain')} aria-label={t('taskPair.panel_icon_awaiting_brain')}><span aria-hidden="true">🧠</span><b>{counts.awaitingBrain}</b></span>
    {!isMobile && <span class="task-pair-status-collapse-icon" aria-hidden="true">⌄</span>}
  </span> : <><strong>{t('taskPair.panel_title')}</strong>
    <span class="task-pair-status-summary">
      <span class="task-pair-status-badge task-pair-status-badge--sm task-pair-chip--working">{t('taskPair.panel_count_working', { count: counts.working })}</span>
      <span class="task-pair-status-badge task-pair-status-badge--sm task-pair-chip--in_audit">{t('taskPair.panel_count_audit', { count: counts.audit })}</span>
      <span class="task-pair-status-badge task-pair-status-badge--sm task-pair-chip--queued">{t('taskPair.panel_count_queued', { count: counts.queued })}</span>
      <span class="task-pair-status-badge task-pair-status-badge--sm task-pair-chip--awaiting_brain_decision">{t('taskPair.status.awaiting_brain_decision')} ({counts.awaitingBrain})</span>
    </span><span class="task-pair-status-collapse-icon" aria-hidden="true">⌃</span></>;
  const panelEl = <aside ref={panelRef} class={`task-pair-status-panel${collapsed ? ' is-collapsed' : ''}${isMobile ? ' is-mobile' : ' is-desktop'}${isFullscreen ? ' is-fullscreen' : ''}${isOverlay ? ' is-overlay' : ''}`} data-testid="task-pair-status-panel" onScroll={clampElementScroll}>
    {!isMobile && !collapsed && <div class="task-pair-status-resize" role="separator" tabIndex={0}
      aria-label={t('taskPair.panel_resize')} title={t('taskPair.panel_resize')} aria-orientation="vertical"
      aria-valuemin={panelWidth.min} aria-valuemax={panelWidth.max} aria-valuenow={panelWidth.width}
      onPointerDown={panelWidth.onPointerDown} onKeyDown={panelWidth.onKeyDown} />}
    {isMobile && collapsed ? <div key="compact-toggle" ref={setToggleNode} class="task-pair-status-toggle task-pair-status-compact" role="button" tabIndex={0} aria-expanded={false} aria-label={toggleLabel} title={t('taskPair.panel_expand')} onClick={toggle} onKeyDown={toggleWithKeyboard} onScroll={clampElementScroll}>
      {toggleContent}
    </div> : <button key={collapsed ? 'collapsed-toggle' : 'expanded-toggle'} ref={setToggleNode} type="button" class="task-pair-status-toggle" aria-expanded={!collapsed} aria-label={toggleLabel} title={t(collapsed ? 'taskPair.panel_expand' : 'taskPair.panel_collapse')} onClick={toggle} onScroll={clampElementScroll}>
      {toggleContent}
    </button>}
    {!collapsed && <div key="expanded-body" class="task-pair-status-body">
      {availableDeptChips.length > 0 && (
        <div class="opc-filter-chips task-pair-dept-filters" data-testid="task-pair-dept-filters">
          <button
            type="button"
            class={`opc-filter-chip${effectiveDeptFilterId === 'all' ? ' is-active' : ''}`}
            data-testid="task-pair-dept-filter-all"
            onClick={() => setOrgDeptFilterId('all')}
          >
            {t('opcHub.filters.all')}
          </button>
          {availableDeptChips.map((chip) => (
            <button
              key={chip.id}
              type="button"
              class={`opc-filter-chip${effectiveDeptFilterId === chip.id ? ' is-active' : ''}`}
              data-testid={`task-pair-dept-filter-${chip.id}`}
              onClick={() => setOrgDeptFilterId(chip.id)}
            >
              {chip.name}
            </button>
          ))}
        </div>
      )}
      <div class="task-pair-status-rows" data-testid="task-pair-status-rows">
      {(() => { let localSequence = 0; return visibleGroups.map((group) => {
        const heading = <h4>{TASK_PAIR_WAIT_KINDS.includes(group.key as typeof TASK_PAIR_WAIT_KINDS[number]) ? t(`taskPair.status.${group.key}`) : group.key === 'awaiting_brain_decision' ? t('taskPair.status.awaiting_brain_decision') : t(`taskPair.panel_group_${group.key}`)} <small>({group.rows.length})</small></h4>;
        const content = group.rows.map((row, index) => { const payload = row.payload; const taskIdStr = String(payload.taskId); localSequence += 1; const globalSequence = globalSequenceByTaskId.get(taskIdStr); const sequenceNumber = globalSequence ?? localSequence; const hasGlobalShortcut = globalSequence !== undefined && globalSequence <= 9; const queued = group.key === 'queued'; const terminal = TASK_PAIR_TERMINAL_STATUSES.includes(payload.toStatus as TaskPairStatus); const duration = formatTaskDuration({ startedAt: row.startedAt, finishedAt: payload.finishedAt, endedAt: payload.endedAt, updatedAt: row.updatedAt, now, durationMs: payload.durationMs, terminal }, durationUnits); const title = taskPairDisplayTitle(payload.title, taskIdStr, payload.brief) ?? t('taskPair.panel_untitled'); const taskStatus = String(payload.toStatus); const auditRound = Number(payload.round ?? 0); const deliveryRound = Math.max(1, Number(payload.deliveryRound ?? 1)); const reworkCount = resolveTaskPairReworkCount({ eventsCount: reworkCounts.get(taskIdStr) ?? 0, status: taskStatus, auditRound, deliveryRound }); const reworkBadgeLabel = t('taskPair.panel_rework_badge_label', { count: reworkCount }); const canOpenMenu = (canCloseTasks && Boolean(serverId)) || (!isMobile && isTaskPairSplittable(payload) && activeSplitTaskId !== taskIdStr); return <div class={`task-pair-status-row task-pair-chip--${taskStatus}`} data-status={taskStatus} data-task-id={taskIdStr} key={taskIdStr} onContextMenu={(e) => { if (!canOpenMenu) return; e.preventDefault(); e.stopPropagation(); const pos = clampContextMenuPosition(e.clientX, e.clientY, 210, 130); setRowContextMenu({ taskId: taskIdStr, title, status: taskStatus, terminal, payload, x: pos.x, y: pos.y }); }}>
          <div class="task-pair-status-row-top">
            <div class="task-pair-status-row-head">
              <span class={`task-pair-status-badge task-pair-chip--${taskStatus}`}>
                <span class="task-pair-status-badge-dot" aria-hidden="true" />
                {getTaskPairWaitKind(payload) ? t(`taskPair.status.${getTaskPairWaitKind(payload)}`) : taskStatus === 'rework' ? t('taskPair.panel_rework_count', { count: reworkCount }) : taskStatus === 'working' && deliveryRound > 1 ? t('taskPair.panel_round_in_progress', { round: deliveryRound }) : t(`taskPair.status.${taskStatus}`)}
              </span>
              {!queued && auditRound > 0 && <span class="task-pair-status-round-badge">{deliveryRound > 1 ? t('taskPair.panel_round_of', { delivery: deliveryRound, audit: auditRound }) : t('taskPair.panel_round', { round: auditRound })}</span>}
              {!queued && <span class="task-pair-status-round-badge task-pair-status-blocking-badge">{t('taskPair.blocking', { levels: Array.isArray(payload.blocking) ? payload.blocking.join(',') : 'P0' })}</span>}
              {(() => {
                const taskDept = deptByTaskId.get(taskIdStr);
                return taskDept ? <span class="opc-task-dept-badge" data-testid="task-pair-dept-badge">{taskDept.name}</span> : null;
              })()}
              {queued && payload.urgent === true && <span class="task-pair-status-urgent">!</span>}
            </div>
            <span class="task-pair-status-corner-badges">
              <span class={`task-pair-status-rework-badge${reworkCount > 0 ? ' is-reworked' : ''}`} title={reworkBadgeLabel} aria-label={reworkBadgeLabel}>{`R${reworkCount}`}</span>
              <span class="task-pair-status-sequence" title={hasGlobalShortcut ? formatTaskPairSplitHint(splitShortcutModifiers, sequenceNumber) : `#${sequenceNumber}`} aria-label={`#${sequenceNumber}`}>{sequenceNumber}</span>
            </span>
          </div>
          <strong class="task-pair-status-row-title">{queued && <em>#{Number(payload.queuePosition ?? index + 1)} </em>}{title}</strong>
          {(() => {
            const rowWaitKind = getTaskPairWaitKind(payload);
            if (!rowWaitKind || rowWaitKind === 'resuming') return null;
            const rowScheduling = readPairScheduling(payload.scheduling as TaskPairScheduling | undefined);
            const deps = rowScheduling?.dependsOn ?? [];
            if (!rowScheduling?.note && deps.length === 0) return null;
            return <small class="task-pair-status-row-meta">{rowScheduling?.note}{deps.length > 0 && t('taskPair.waiting_for_tasks', { tasks: formatTaskPairDependencyTasks(deps, taskTitles, rowScheduling?.dependencyTitles) })}</small>;
          })()}
          <TaskPairDecisionPanel taskId={String(payload.taskId)} pair={{ ...payload,
            status: payload.toStatus, flags: payload.flags ?? [], round: payload.round ?? 0,
          } as SupervisionConsolePairInfo} taskTitles={taskTitles} />
          <TaskPairBrief key={JSON.stringify([serverId, scopeSessionId, String(payload.taskId)])} brief={typeof payload.brief === 'string' ? payload.brief : undefined} briefRevision={typeof payload.briefRevision === 'string' ? payload.briefRevision : undefined} checklist={payload.checklist as { total: number; implemented: number; audited: number } | undefined} sourceVersion={formatTaskPairBriefSourceVersion({ ts: Number.isFinite(row.updatedAt) ? row.updatedAt : payload.updatedAt, toStatus: payload.toStatus, round: payload.round })} taskId={String(payload.taskId)} serverId={serverId ?? undefined} defaultOpen={Boolean((typeof payload.brief === 'string' && payload.brief.trim()) || (typeof payload.briefRevision === 'string' && payload.briefRevision)) && String(payload.taskId) === String(scopedDefaultTaskId)} />
          {(() => {
            const auditSummary = normalizeGlobalTaskAuditSummary(payload.lastAudit);
            const rawFlags = Array.isArray(payload.flags) ? payload.flags.filter((f): f is string => typeof f === 'string') : [];
            const rawLive = typeof payload.liveSummary === 'string' && payload.liveSummary.trim()
              ? payload.liveSummary
              : (typeof payload.blockedNote === 'string' && payload.blockedNote.trim()
                ? payload.blockedNote
                : (typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason : undefined));
            const auditArgs = proUnlocked && auditSummary
              ? buildTaskProAuditArgs({ taskId: taskIdStr, title, lastAudit: auditSummary, status: taskStatus, round: auditRound, locale: proLocale })
              : null;
            const aiAuditSummary = auditArgs ? getCachedNativeProTaskSummary(auditArgs) : null;
            const liveArgs = proUnlocked
              ? buildTaskProLiveArgs({
                  taskId: taskIdStr,
                  title,
                  liveSummary: rawLive,
                  lastAudit: auditSummary,
                  status: taskStatus,
                  flags: rawFlags,
                  round: auditRound,
                  locale: proLocale,
                })
              : null;
            const aiLiveSummary = liveArgs ? getCachedNativeProTaskSummary(liveArgs) : null;
            return (
              <>
                {auditSummary && (
                  <TaskAuditVerdictStrip
                    audit={auditSummary}
                    taskId={taskIdStr}
                    testIdPrefix="task-pair-panel"
                    displaySummary={aiAuditSummary ?? undefined}
                    isAiSummary={Boolean(aiAuditSummary)}
                    interactive={Boolean(serverId)}
                    onOpenDetails={serverId ? () => {
                      const ctx = buildAuditModalContext(row);
                      if (!ctx) return;
                      setAuditModalTarget({
                        serverId,
                        taskId: taskIdStr,
                        fallback: ctx,
                      });
                    } : undefined}
                  />
                )}
                {proUnlocked && aiLiveSummary && (
                  <div class="global-task-live-summary" title={rawLive ?? aiLiveSummary}>
                    <ProAiSummaryBadge size={10} testId={`task-pair-panel-live-ai-badge-${taskIdStr}`} />
                    {aiLiveSummary}
                  </div>
                )}
              </>
            );
          })()}
          {duration !== undefined && <small class="task-pair-status-row-meta"><span class="task-pair-status-row-meta-icon" aria-hidden="true">⏱</span>{Number.isFinite(row.startedAt) && <>{t('taskPair.panel_started', { time: new Date(row.startedAt).toLocaleTimeString() })} · </>}{queued ? t('taskPair.panel_queued', { duration }) : t('taskPair.panel_elapsed', { duration })}</small>}
          <div class="task-pair-status-row-roles">
            <span class="task-pair-role-chip" role="group" aria-label={t('taskPair.panel_executor')}><span class={`task-pair-status-dot ${payload.executorState === 'running' ? 'is-running' : ''}`} />{session(payload.executor, payload.executorLabel, payload.executorModel, payload.executorThinking, 'executor') ?? unassigned(payload.executorModel, payload.executorThinking)}</span>
            {payload.auditor === 'none'
              ? <span class="task-pair-role-chip task-pair-role-chip--muted">{t('taskPair.panel_no_audit')}</span>
              : <span class="task-pair-role-chip" role="group" aria-label={t('taskPair.panel_auditor')}><span class={`task-pair-status-dot ${payload.auditorState === 'running' ? 'is-running' : ''}`} />{session(payload.auditor, payload.auditorLabel, payload.auditorModel, payload.auditorThinking, 'auditor') ?? unassigned(payload.auditorModel, payload.auditorThinking)}</span>}
            {!isMobile && isTaskPairSplittable(payload) && (() => {
              const taskIdStr = String(payload.taskId);
              // The active pair exits from either window's titlebar.
              if (activeSplitTaskId === taskIdStr) return null;
              const splitLabel = t('taskPair.panel_open_split');
              const splitHint = hasGlobalShortcut ? `${splitLabel} (${formatTaskPairSplitHint(splitShortcutModifiers, sequenceNumber)})` : splitLabel;
              return (
                <button
                  type="button"
                  class="task-pair-split-btn"
                  title={splitHint}
                  aria-label={splitLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    window.dispatchEvent(new CustomEvent('deck:pair-split', {
                      detail: {
                        taskId: taskIdStr,
                        title,
                        executor: payload.executor,
                        auditor: payload.auditor,
                        action: 'open',
                        ...(panelScopeSnapshot.serverId ? { serverId: panelScopeSnapshot.serverId } : {}),
                        ...(panelScopeSnapshot.externalRelayOrigin !== undefined ? { externalRelayOrigin: panelScopeSnapshot.externalRelayOrigin } : {}),
                        ...(panelScopeSnapshot.accountUserId !== undefined ? { accountUserId: panelScopeSnapshot.accountUserId } : {}),
                      },
                    }));
                  }}
                >
                  <span class="task-pair-split-icon" aria-hidden="true">◫</span>
                  <span class="task-pair-split-text">{t('taskPair.panel_open_split')}</span>
                </button>
              );
            })()}
          </div>
        </div>; });
        return group.key === 'recent'
          ? <details class={`task-pair-status-group task-pair-status-group-${group.key}`} key={group.key}><summary>{heading}</summary>{content}</details>
          : <section class={`task-pair-status-group task-pair-status-group-${group.key}`} key={group.key}>{heading}{content}</section>;
      }); })()}
    </div></div>}
  </aside>;
  const handleConfirmCloseTask = useCallback(async () => {
    const target = closeConfirmTarget;
    if (!target || closeSending || !target.serverId) return;
    setCloseSending(true);
    setCloseError(null);
    try {
      const result = await closeServerTaskPair(target.serverId, target.taskId, {
        action: target.action,
        ...(target.action === 'done' ? { force: true } : {}),
      });
      if (!result.ok) {
        setCloseError(formatTaskPairCloseError(result.error, (k, d) => t(k, d ?? k)));
        return;
      }
      const nextStatus = result.status ?? (target.action === 'done' ? 'done' : 'cancelled');
      const nextUpdatedAt = typeof result.updatedAt === 'number' && Number.isFinite(result.updatedAt)
        ? result.updatedAt
        : Date.now();
      const nextEndedAt = typeof result.endedAt === 'number' && Number.isFinite(result.endedAt)
        ? result.endedAt
        : nextUpdatedAt;
      setOptimisticClosedRows((prev) => {
        const next = new Map(prev);
        next.set(target.taskId, { toStatus: nextStatus, updatedAt: nextUpdatedAt, endedAt: nextEndedAt });
        return next;
      });
      setSnapshotRows((prev) => {
        if (!prev) return prev;
        return prev.map((row) => (
          String(row.taskId) === target.taskId
            ? { ...row, toStatus: nextStatus, updatedAt: nextUpdatedAt, endedAt: nextEndedAt }
            : row
        ));
      });
      setCloseConfirmTarget(null);
      setCloseError(null);
    } catch (err) {
      setCloseError(err instanceof Error ? err.message : t('taskMode.cancel_failed', 'Failed to cancel task'));
    } finally {
      setCloseSending(false);
    }
  }, [closeConfirmTarget, closeSending, t]);

  const portalOrPanel = shouldPortalToAnchor && mobileAnchor ? createPortal(panelEl, mobileAnchor) : panelEl;
  const openCloseDialog = (menu: NonNullable<typeof rowContextMenu>, action: TaskPairCloseAction) => {
    if (!serverId) return;
    setCloseError(null);
    setCloseConfirmTarget({
      serverId,
      taskId: menu.taskId,
      title: menu.title,
      action,
      status: menu.status,
    });
  };
  const contextItems: TaskPairContextMenuItem[] = rowContextMenu ? (() => {
    const items: TaskPairContextMenuItem[] = [];
    if (canCloseTasks && serverId) {
      items.push({
        id: 'cancel',
        label: t('taskMode.cancel_task', 'Cancel task'),
        danger: true,
        disabled: rowContextMenu.terminal,
        testId: `task-pair-panel-ctx-cancel-${rowContextMenu.taskId}`,
        onSelect: () => openCloseDialog(rowContextMenu, 'cancel'),
      });
      if (!rowContextMenu.terminal && (rowContextMenu.status === 'passed' || rowContextMenu.status === 'awaiting_brain_decision')) {
        items.push({
          id: 'done',
          label: t('taskMode.close_task_done', 'Close as done'),
          testId: `task-pair-panel-ctx-done-${rowContextMenu.taskId}`,
          onSelect: () => openCloseDialog(rowContextMenu, 'done'),
        });
      }
    }
    if (!isMobile && isTaskPairSplittable(rowContextMenu.payload) && activeSplitTaskId !== rowContextMenu.taskId) {
      items.push({
        id: 'split',
        label: t('taskPair.panel_open_split'),
        testId: `task-pair-panel-ctx-split-${rowContextMenu.taskId}`,
        onSelect: () => {
          window.dispatchEvent(new CustomEvent('deck:pair-split', {
            detail: {
              taskId: rowContextMenu.taskId,
              title: rowContextMenu.title,
              executor: rowContextMenu.payload.executor,
              auditor: rowContextMenu.payload.auditor,
              action: 'open',
            },
          }));
        },
      });
    }
    return items;
  })() : [];

  return <>
    {portalOrPanel}
    {rowContextMenu && (
      <TaskPairContextMenu
        x={rowContextMenu.x}
        y={rowContextMenu.y}
        ariaLabel={rowContextMenu.title}
        items={contextItems}
        onClose={() => setRowContextMenu(null)}
      />
    )}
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
    {visible && !collapsed && hasRows && auditModalTarget && auditModalTarget.serverId === serverId && (() => {
      const liveRow = allRows.find((r) => String(r.payload.taskId) === auditModalTarget.taskId);
      const ctx = (liveRow ? buildAuditModalContext(liveRow) : null) ?? auditModalTarget.fallback;
      return (
        <GlobalTaskBriefModal
          task={ctx.task}
          initialTab="audit"
          statusLabel={ctx.statusLabel}
          executorDisplay={ctx.executorDisplay}
          auditorDisplay={ctx.auditorDisplay}
          onClose={() => setAuditModalTarget(null)}
          onJumpToSession={(srvId, targetSession, taskContext) => {
            setAuditModalTarget(null);
            if (!targetSession.trim()) return;
            const currentCovering = isCoveringTaskPairPanelLayout({
              isMobile,
              isExpandedMobile,
              scopeSessionId,
              narrowScoped,
            });
            if (currentCovering) persistCollapsed(true);
            const collapseNonce = nextTaskPanelCollapseNonce();
            recordPendingTaskPanelCollapse({ serverId: srvId, sessionName: targetSession, nonce: collapseNonce });
            window.dispatchEvent(new CustomEvent(TASK_PAIR_PANEL_COLLAPSE_OVERLAY_EVENT));
            window.dispatchEvent(new CustomEvent('deck:navigate', {
              detail: {
                ...(srvId ? { serverId: srvId } : {}),
                session: targetSession,
                ...(taskContext ? { taskContext } : {}),
                taskPanelCollapseNonce: collapseNonce,
                preferWorkspaceAggregate: true,
              },
            }));
          }}
        />
      );
    })()}
  </>;
}

/** Avoid mounting responsive panel effects in ordinary chats until pair data exists. */
export function TaskPairStatusPanelHost(props: {
  events: readonly TimelineEvent[];
  sessions?: readonly SessionLabelEntry[];
  serverId?: string | null;
  scopeSessionId?: string | null;
  collapsedVisitKey?: string | null;
  mobileAnchor?: Element | null;
  mobileAnchorRef?: { current: Element | null };
  visible?: boolean;
  canCloseTasks?: boolean;
  sessionName?: string | null;
  pendingCollapseOverlay?: PendingTaskPanelCollapseTarget | boolean | null;
  onPendingCollapseConsumed?: (nonce?: number) => void;
}) {
  const initialSnapshot = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
  const [active, setActive] = useState(() => hasPairActivity(props.events, props.serverId));
  const [authorityUnavailable, setAuthorityUnavailable] = useState(() => (
    isAcceptedPanelSnapshot(initialSnapshot, props.serverId) && Boolean(initialSnapshot?.authorityUnavailable)
  ));
  const [resolvedMobileAnchor, setResolvedMobileAnchor] = useState<Element | null>(() => props.mobileAnchor ?? props.mobileAnchorRef?.current ?? null);
  useLayoutEffect(() => {
    const anchor = props.mobileAnchor ?? props.mobileAnchorRef?.current ?? null;
    if (anchor !== resolvedMobileAnchor) setResolvedMobileAnchor(anchor);
  });
  useEffect(() => {
    if (!active && hasPairActivity(props.events, props.serverId)) {
      setActive(true);
    }
  }, [active, props.events, props.serverId]);
  useEffect(() => {
    const applySnapshot = (detail: TaskPairConsoleSnapshotDetail | undefined) => {
      if (!detail || !isAcceptedPanelSnapshot(detail, props.serverId)) return;
      if (detail.scopeReset) {
        setActive(true);
        setAuthorityUnavailable(true);
        return;
      }
      if ((Array.isArray(detail.tasks) && detail.tasks.length > 0) || detail.op === 'task_upsert' || detail.task) {
        if (Array.isArray(detail.tasks)) (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = detail;
        setActive(true);
      } else if (Array.isArray(detail.tasks)) {
        (window as Window & { __imcodesTaskPairSnapshot?: unknown }).__imcodesTaskPairSnapshot = detail;
      }
      if ('authorityUnavailable' in detail) {
        setAuthorityUnavailable(Boolean(detail.authorityUnavailable));
        setActive(true);
      } else if (Array.isArray(detail.tasks)) {
        setAuthorityUnavailable(false);
      }
    };
    const current = (window as Window & { __imcodesTaskPairSnapshot?: TaskPairConsoleSnapshotDetail }).__imcodesTaskPairSnapshot;
    if (current && !current.scopeReset) applySnapshot(current);
    const onSnapshot = (event: Event) => {
      applySnapshot((event as CustomEvent).detail as TaskPairConsoleSnapshotDetail | undefined);
    };
    window.addEventListener('supervision:task-pairs', onSnapshot);
    return () => window.removeEventListener('supervision:task-pairs', onSnapshot);
  }, [props.serverId]);
  if (!active) return null;
  // Owner rule: load silently, never cover the chat. While the authoritative
  // snapshot for a new scope is pending (or unavailable), render nothing: stale
  // rows from the previous scope must not show, and no full-size placeholder
  // box may cover the conversation. The panel reappears with fresh data.
  if (authorityUnavailable) return null;
  // Portal when collapsed (strip sits in .chat-titlebar flex flow) or when
  // mobile inline/fullscreen anchors against .chat-titlebar. Desktop and
  // expanded-mobile main-chat docked panels render directly inside .chat-main
  // so bottom: 0 fills full height.
  const { mobileAnchor, mobileAnchorRef, ...panelProps } = props;
  return <TaskPairStatusPanel {...panelProps} mobileAnchor={resolvedMobileAnchor} />;
}
