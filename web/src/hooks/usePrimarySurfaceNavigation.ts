import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { GlobalTaskBrainSummary } from '@shared/global-task-mode.js';
import { fetchServerSessions, type ServerSessionRow } from '../api.js';
import type { WorkPlanSessionOption } from '../api/work-plans.js';
import type { TaskModeGestureHudHandle } from '../components/TaskModeGestureHud.js';
import { isServerOnline } from '../server-selection.js';
import {
  globalTaskModeStore,
  readInitialTaskModeOpen,
  syncTaskModeOpenPersistence,
} from '../global-task-mode-store.js';
import {
  PRIMARY_SURFACES,
  buildAllOnlineWorkPlanSessions,
  findMissingOnlineWorkPlanServerIds,
  type PrimarySurface,
  type PrimarySurfaceSwipeDirection,
  type WorkPlanActiveSessionLike,
  type WorkPlanServerLike,
} from '../primary-surface-navigation.js';
import { useTaskModePinchGesture, type PinchGestureProgress } from '../task-mode-pinch-gesture.js';
import { useTaskModeSwipeGesture, type SwipeGestureProgress } from '../task-mode-swipe-gesture.js';
import { useStableCallback } from './useStableCallback.js';

const EMPTY_WORK_PLAN_SESSIONS: WorkPlanSessionOption[] = [];

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function resolveBooleanUpdater(
  prev: boolean,
  updater: boolean | ((current: boolean) => boolean),
): boolean {
  return typeof updater === 'function' ? updater(prev) : updater;
}

function fingerprintBrains(brains: ReadonlyArray<GlobalTaskBrainSummary>): string {
  if (brains.length === 0) return '';
  let out = '';
  for (let i = 0; i < brains.length; i += 1) {
    const b = brains[i]!;
    out += `${b.serverId}\u0000${b.serverOnline ? '1' : '0'}\u0000${b.serverName}\u0000${b.sessionName}\u0000${b.projectName}\u0000${b.label}\u0001`;
  }
  return out;
}

export interface UsePrimarySurfaceNavigationOptions {
  isSharedRoute: boolean;
  onPinchUsed: () => void;
}

export function usePrimarySurfaceNavigation({
  isSharedRoute,
  onPinchUsed,
}: UsePrimarySurfaceNavigationOptions) {
  const [activePrimarySurface, setActivePrimarySurfaceState] = useState<PrimarySurface>(() =>
    readInitialTaskModeOpen({ isSharedRoute }) ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE,
  );
  const activePrimarySurfaceRef = useRef<PrimarySurface>(activePrimarySurface);
  activePrimarySurfaceRef.current = activePrimarySurface;

  const showTaskMode = activePrimarySurface === PRIMARY_SURFACES.TASK_MODE;
  const showWorkReports = activePrimarySurface === PRIMARY_SURFACES.WORK_REPORTS;
  const showTaskModeRef = useRef(showTaskMode);
  showTaskModeRef.current = showTaskMode;
  const showWorkReportsRef = useRef(showWorkReports);
  showWorkReportsRef.current = showWorkReports;

  const onPinchUsedRef = useRef(onPinchUsed);
  onPinchUsedRef.current = onPinchUsed;

  const pinchEnabledRef = useRef(false);
  const swipeEnabledRef = useRef(false);

  const layoutRef = useRef<HTMLDivElement | null>(null);
  const taskModeOverlayRef = useRef<HTMLDivElement | null>(null);
  const workReportsOverlayRef = useRef<HTMLDivElement | null>(null);
  const taskModeGestureHudRef = useRef<TaskModeGestureHudHandle | null>(null);

  const prevSurfaceRef = useRef<PrimarySurface>(activePrimarySurface);
  const returnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swipeExitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTransitionRef = useRef<'pinch' | 'swipe'>('pinch');
  const lastSwipeTriggerTargetRef = useRef<PrimarySurface | null>(null);

  const [taskModeEntryKind, setTaskModeEntryKind] = useState<'pinch' | 'swipe'>('pinch');
  const [workReportsEntryKind, setWorkReportsEntryKind] = useState<'pinch' | 'swipe'>('pinch');
  const taskModeTransitionSettledRef = useRef(false);
  const workReportsTransitionSettledRef = useRef(false);

  const [swipeExitClosingSurface, setSwipeExitClosingSurface] = useState<PrimarySurface | null>(null);
  const swipeExitClosingSurfaceRef = useRef<PrimarySurface | null>(swipeExitClosingSurface);
  swipeExitClosingSurfaceRef.current = swipeExitClosingSurface;
  const swipeExitSuppressedRef = useRef(false);

  const getOverlayRef = useCallback((surface: PrimarySurface): HTMLDivElement | null => {
    if (surface === PRIMARY_SURFACES.TASK_MODE) return taskModeOverlayRef.current;
    if (surface === PRIMARY_SURFACES.WORK_REPORTS) return workReportsOverlayRef.current;
    return null;
  }, []);

  const getSettledRef = useCallback((surface: PrimarySurface) => {
    if (surface === PRIMARY_SURFACES.WORK_REPORTS) return workReportsTransitionSettledRef;
    return taskModeTransitionSettledRef;
  }, []);

  const markSurfaceTransitionSettled = useCallback((surface: PrimarySurface) => {
    const settledRef = getSettledRef(surface);
    if (!settledRef.current) {
      settledRef.current = true;
      getOverlayRef(surface)?.classList.add('is-transition-settled');
    }
  }, [getOverlayRef, getSettledRef]);

  const markTaskModeTransitionSettled = useCallback(
    () => markSurfaceTransitionSettled(PRIMARY_SURFACES.TASK_MODE),
    [markSurfaceTransitionSettled],
  );
  const markWorkReportsTransitionSettled = useCallback(
    () => markSurfaceTransitionSettled(PRIMARY_SURFACES.WORK_REPORTS),
    [markSurfaceTransitionSettled],
  );

  const clearSwipeExitClosing = useCallback(() => {
    if (swipeExitTimerRef.current) {
      clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = null;
    }
    swipeExitSuppressedRef.current = false;
    taskModeOverlayRef.current?.style.removeProperty('display');
    workReportsOverlayRef.current?.style.removeProperty('display');
    layoutRef.current?.style.removeProperty('--task-mode-swipe-exit-sign');
    if (swipeExitClosingSurfaceRef.current !== null) {
      swipeExitClosingSurfaceRef.current = null;
      setSwipeExitClosingSurface(null);
    }
  }, []);

  const suppressSwipeExitClosingForGesture = useCallback(() => {
    const closing = swipeExitClosingSurfaceRef.current;
    if (closing && !swipeExitSuppressedRef.current) {
      swipeExitSuppressedRef.current = true;
      getOverlayRef(closing)?.style.setProperty('display', 'none');
    }
  }, [getOverlayRef]);

  const clearReturnClasses = useCallback((el: HTMLDivElement) => {
    el.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
    if (returnTimerRef.current) {
      clearTimeout(returnTimerRef.current);
      returnTimerRef.current = null;
    }
  }, []);

  const switchPrimarySurface = useCallback((target: PrimarySurface) => {
    if (activePrimarySurfaceRef.current === target) return;
    activePrimarySurfaceRef.current = target;
    showTaskModeRef.current = target === PRIMARY_SURFACES.TASK_MODE;
    showWorkReportsRef.current = target === PRIMARY_SURFACES.WORK_REPORTS;
    setActivePrimarySurfaceState(target);
  }, []);

  const openWorkspace = useCallback(() => {
    clearSwipeExitClosing();
    switchPrimarySurface(PRIMARY_SURFACES.WORKSPACE);
  }, [clearSwipeExitClosing, switchPrimarySurface]);

  const openTaskMode = useCallback(() => {
    clearSwipeExitClosing();
    switchPrimarySurface(PRIMARY_SURFACES.TASK_MODE);
  }, [clearSwipeExitClosing, switchPrimarySurface]);

  const openWorkReports = useCallback(() => {
    clearSwipeExitClosing();
    switchPrimarySurface(PRIMARY_SURFACES.WORK_REPORTS);
  }, [clearSwipeExitClosing, switchPrimarySurface]);

  const toggleTaskMode = useCallback(() => {
    const next = activePrimarySurfaceRef.current === PRIMARY_SURFACES.TASK_MODE
      ? PRIMARY_SURFACES.WORKSPACE
      : PRIMARY_SURFACES.TASK_MODE;
    clearSwipeExitClosing();
    switchPrimarySurface(next);
  }, [clearSwipeExitClosing, switchPrimarySurface]);

  const toggleWorkReports = useCallback(() => {
    const next = activePrimarySurfaceRef.current === PRIMARY_SURFACES.WORK_REPORTS
      ? PRIMARY_SURFACES.WORKSPACE
      : PRIMARY_SURFACES.WORK_REPORTS;
    clearSwipeExitClosing();
    switchPrimarySurface(next);
  }, [clearSwipeExitClosing, switchPrimarySurface]);

  const setShowTaskMode = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const next = resolveBooleanUpdater(activePrimarySurfaceRef.current === PRIMARY_SURFACES.TASK_MODE, value);
    if (next) {
      switchPrimarySurface(PRIMARY_SURFACES.TASK_MODE);
    } else if (activePrimarySurfaceRef.current === PRIMARY_SURFACES.TASK_MODE) {
      switchPrimarySurface(PRIMARY_SURFACES.WORKSPACE);
    }
  }, [switchPrimarySurface]);

  const setShowWorkReports = useCallback((value: boolean | ((prev: boolean) => boolean)) => {
    const next = resolveBooleanUpdater(activePrimarySurfaceRef.current === PRIMARY_SURFACES.WORK_REPORTS, value);
    if (next) {
      switchPrimarySurface(PRIMARY_SURFACES.WORK_REPORTS);
    } else if (activePrimarySurfaceRef.current === PRIMARY_SURFACES.WORK_REPORTS) {
      switchPrimarySurface(PRIMARY_SURFACES.WORKSPACE);
    }
  }, [switchPrimarySurface]);

  useEffect(() => {
    syncTaskModeOpenPersistence(showTaskMode);
  }, [showTaskMode]);

  const handleTaskModePinchStart = useStableCallback(() => {
    suppressSwipeExitClosingForGesture();
    const el = layoutRef.current;
    if (el) clearReturnClasses(el);
    if (activePrimarySurfaceRef.current !== PRIMARY_SURFACES.WORKSPACE) {
      markSurfaceTransitionSettled(activePrimarySurfaceRef.current);
    }
  });

  const handleTaskModePinchTrigger = useStableCallback(() => {
    clearSwipeExitClosing();
    lastTransitionRef.current = 'pinch';
    lastSwipeTriggerTargetRef.current = null;
    if (activePrimarySurfaceRef.current === PRIMARY_SURFACES.WORKSPACE) {
      setTaskModeEntryKind('pinch');
      taskModeTransitionSettledRef.current = false;
      taskModeOverlayRef.current?.classList.remove('is-transition-settled');
    }
  });

  const handleTaskModeSwipeStart = useStableCallback((direction: PrimarySurfaceSwipeDirection) => {
    suppressSwipeExitClosingForGesture();
    const el = layoutRef.current;
    if (el) clearReturnClasses(el);
    if (direction === 'exit' || direction === 'switch') {
      markSurfaceTransitionSettled(activePrimarySurfaceRef.current);
    }
  });

  const scheduleSwipeExitClosing = useCallback((exitingSurface: PrimarySurface, swipeSign: 1 | -1) => {
    const el = layoutRef.current;
    el?.style.setProperty('--task-mode-swipe-exit-sign', String(swipeSign));
    if (!prefersReducedMotion() && exitingSurface !== PRIMARY_SURFACES.WORKSPACE) {
      swipeExitSuppressedRef.current = false;
      getOverlayRef(exitingSurface)?.style.removeProperty('display');
      swipeExitClosingSurfaceRef.current = exitingSurface;
      setSwipeExitClosingSurface(exitingSurface);
      if (swipeExitTimerRef.current) clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = setTimeout(() => {
        swipeExitTimerRef.current = null;
        swipeExitSuppressedRef.current = false;
        layoutRef.current?.style.removeProperty('--task-mode-swipe-exit-sign');
        taskModeOverlayRef.current?.style.removeProperty('display');
        workReportsOverlayRef.current?.style.removeProperty('display');
        swipeExitClosingSurfaceRef.current = null;
        setSwipeExitClosingSurface(null);
      }, 220);
    } else {
      clearSwipeExitClosing();
    }
  }, [clearSwipeExitClosing, getOverlayRef]);

  const handleTaskModeSwipeTrigger = useStableCallback((state: SwipeGestureProgress, swipeSign: 1 | -1) => {
    const fromSurface = state.fromSurface ?? activePrimarySurfaceRef.current;
    const targetSurface = state.targetSurface ?? (
      state.direction === 'enter' ? PRIMARY_SURFACES.TASK_MODE : PRIMARY_SURFACES.WORKSPACE
    );
    lastTransitionRef.current = 'swipe';
    lastSwipeTriggerTargetRef.current = targetSurface;
    const el = layoutRef.current;

    if (state.direction === 'enter' || state.direction === 'switch') {
      el?.style.setProperty('--task-mode-swipe-enter-sign', String(swipeSign));
      getOverlayRef(targetSurface)?.style.removeProperty('display');
      if (targetSurface === PRIMARY_SURFACES.TASK_MODE) {
        setTaskModeEntryKind('swipe');
        taskModeTransitionSettledRef.current = false;
        taskModeOverlayRef.current?.classList.remove('is-transition-settled');
      } else if (targetSurface === PRIMARY_SURFACES.WORK_REPORTS) {
        setWorkReportsEntryKind('swipe');
        workReportsTransitionSettledRef.current = false;
        workReportsOverlayRef.current?.classList.remove('is-transition-settled');
      }
      if (state.direction === 'switch') {
        scheduleSwipeExitClosing(fromSurface, swipeSign);
      } else {
        clearSwipeExitClosing();
      }
      return;
    }

    scheduleSwipeExitClosing(fromSurface, swipeSign);
  });

  const handleTaskModePinchProgress = useCallback((state: PinchGestureProgress | null) => {
    taskModeGestureHudRef.current?.setPinchProgress(state);
  }, []);

  const handleTaskModeSwipeProgress = useCallback((state: SwipeGestureProgress | null) => {
    taskModeGestureHudRef.current?.setSwipeProgress(state);
  }, []);

  const handleGestureSwitchSurface = useStableCallback((target: PrimarySurface) => {
    switchPrimarySurface(target);
  });

  const handleGesturePinchUsed = useStableCallback(() => {
    onPinchUsedRef.current();
  });

  useEffect(() => {
    const prev = prevSurfaceRef.current;
    prevSurfaceRef.current = activePrimarySurface;
    const el = layoutRef.current;
    if (!el) return;

    if (activePrimarySurface !== PRIMARY_SURFACES.WORKSPACE) {
      getOverlayRef(activePrimarySurface)?.style.removeProperty('display');
      if (swipeExitClosingSurfaceRef.current === activePrimarySurface) {
        clearSwipeExitClosing();
      }
      clearReturnClasses(el);
      if (lastSwipeTriggerTargetRef.current !== activePrimarySurface) {
        taskModeGestureHudRef.current?.clearLayoutVars();
      }
      lastSwipeTriggerTargetRef.current = null;
      return;
    }

    if (prev !== PRIMARY_SURFACES.WORKSPACE) {
      taskModeGestureHudRef.current?.clearLayoutVars();
      el.style.removeProperty('--task-mode-swipe-enter-sign');
      const returnClass = lastTransitionRef.current === 'swipe'
        ? 'is-swipe-returning-task-mode'
        : 'is-pinch-returning-task-mode';
      lastTransitionRef.current = 'pinch';
      lastSwipeTriggerTargetRef.current = null;
      setTaskModeEntryKind('pinch');
      setWorkReportsEntryKind('pinch');
      taskModeTransitionSettledRef.current = false;
      workReportsTransitionSettledRef.current = false;
      taskModeOverlayRef.current?.classList.remove('is-transition-settled');
      workReportsOverlayRef.current?.classList.remove('is-transition-settled');
      el.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
      el.classList.add(returnClass);
      if (returnTimerRef.current) clearTimeout(returnTimerRef.current);
      returnTimerRef.current = setTimeout(() => {
        returnTimerRef.current = null;
        layoutRef.current?.classList.remove('is-pinch-returning-task-mode', 'is-swipe-returning-task-mode');
      }, 360);
    }
  }, [activePrimarySurface, clearSwipeExitClosing, clearReturnClasses]);

  useEffect(() => () => {
    if (returnTimerRef.current) {
      clearTimeout(returnTimerRef.current);
      returnTimerRef.current = null;
    }
    if (swipeExitTimerRef.current) {
      clearTimeout(swipeExitTimerRef.current);
      swipeExitTimerRef.current = null;
    }
  }, []);

  const syncGestureAvailability = useCallback((options: {
    pinchEnabled: boolean;
    swipeEnabled: boolean;
  }) => {
    pinchEnabledRef.current = options.pinchEnabled;
    swipeEnabledRef.current = options.swipeEnabled;
  }, []);

  return {
    activePrimarySurface,
    activePrimarySurfaceRef,
    showTaskMode,
    showWorkReports,
    showTaskModeRef,
    showWorkReportsRef,
    setShowTaskMode,
    setShowWorkReports,
    openWorkspace,
    openTaskMode,
    openWorkReports,
    toggleTaskMode,
    toggleWorkReports,
    switchPrimarySurface,
    layoutRef,
    taskModeOverlayRef,
    workReportsOverlayRef,
    taskModeGestureHudRef,
    taskModeEntryKind,
    workReportsEntryKind,
    taskModeTransitionSettledRef,
    workReportsTransitionSettledRef,
    swipeExitClosingSurface,
    swipeExitSuppressedRef,
    pinchEnabledRef,
    swipeEnabledRef,
    syncGestureAvailability,
    clearSwipeExitClosing,
    markTaskModeTransitionSettled,
    markWorkReportsTransitionSettled,
    handleTaskModePinchStart,
    handleTaskModePinchTrigger,
    handleTaskModeSwipeStart,
    handleTaskModeSwipeTrigger,
    handleTaskModePinchProgress,
    handleTaskModeSwipeProgress,
    handleGestureSwitchSurface,
    handleGesturePinchUsed,
  };
}

export function usePrimarySurfaceGestures(options: {
  pinchEnabled: boolean;
  swipeEnabled: boolean;
  activeSurface: PrimarySurface;
  onSwitchSurface: (target: PrimarySurface) => void;
  onPinchUsed: () => void;
  onPinchProgress: (state: PinchGestureProgress | null) => void;
  onSwipeProgress: (state: SwipeGestureProgress | null) => void;
}): void {
  useTaskModePinchGesture({
    enabled: options.pinchEnabled,
    activeSurface: options.activeSurface,
    onSwitchSurface: options.onSwitchSurface,
    onPinchUsed: options.onPinchUsed,
    onPinchProgress: options.onPinchProgress,
  });

  useTaskModeSwipeGesture({
    enabled: options.swipeEnabled,
    activeSurface: options.activeSurface,
    onSwitchSurface: options.onSwitchSurface,
    onSwipeProgress: options.onSwipeProgress,
  });
}

export interface UseAllOnlineWorkPlanSessionsServerInput {
  id: string;
  name: string;
  remark?: string | null;
  online?: boolean;
  status?: string;
  lastHeartbeatAt?: number | null;
  accountUserId?: string | null;
}

export interface UseAllOnlineWorkPlanSessionsOptions {
  enabled: boolean;
  selectedServerId?: string | null;
  selectedServerName?: string | null;
  activeSessions: ReadonlyArray<WorkPlanActiveSessionLike>;
  servers: ReadonlyArray<UseAllOnlineWorkPlanSessionsServerInput>;
  serverOrder?: readonly string[];
  accountUserId?: string | null;
}

function normalizeWorkPlanServers(
  servers: ReadonlyArray<UseAllOnlineWorkPlanSessionsServerInput>,
): WorkPlanServerLike[] {
  return servers.map((server) => ({
    id: server.id,
    name: server.name,
    remark: server.remark,
    online: typeof server.online === 'boolean'
      ? server.online
      : isServerOnline({ status: server.status ?? '', lastHeartbeatAt: server.lastHeartbeatAt ?? null }),
  }));
}

function buildServerAccountOwnerMap(
  servers: ReadonlyArray<UseAllOnlineWorkPlanSessionsServerInput>,
): Map<string, string | undefined> {
  const owners = new Map<string, string | undefined>();
  for (const server of servers) {
    if (!server?.id) continue;
    const owner = server.accountUserId?.trim() || undefined;
    owners.set(server.id, owner);
  }
  return owners;
}

/**
 * Subscribe to `globalTaskModeStore` brains ONLY while Work Reports is open,
 * lazily fetching `/api/server/:id/sessions` for any online non-selected server
 * missing from `brains`. Zero subscriptions or network calls when closed.
 *
 * Uses per-target AbortControllers decoupled from `fetchedByServer` state so
 * completing one server never aborts sibling in-flight requests, routes each
 * fetch using that target server's own `accountUserId` (never forcing the
 * primary userId over companion servers), and never caches transient errors as `[]`.
 */
export function useAllOnlineWorkPlanSessions({
  enabled,
  selectedServerId,
  selectedServerName,
  activeSessions,
  servers,
  serverOrder,
  accountUserId,
}: UseAllOnlineWorkPlanSessionsOptions): WorkPlanSessionOption[] {
  const [brainsSnapshot, setBrainsSnapshot] = useState<GlobalTaskBrainSummary[]>(() => (
    enabled ? globalTaskModeStore.getState().brains : []
  ));
  const brainsFpRef = useRef<string>(enabled ? fingerprintBrains(globalTaskModeStore.getState().brains) : '');
  const [fetchedByServer, setFetchedByServer] = useState<Record<string, ServerSessionRow[]>>({});
  const fetchedByServerRef = useRef<Record<string, ServerSessionRow[]>>(fetchedByServer);
  fetchedByServerRef.current = fetchedByServer;
  const fetchedOwnerByServerRef = useRef<Map<string, string | undefined>>(new Map());
  const prevOnlineIdsRef = useRef<Set<string>>(new Set());
  const fetchedScopeRef = useRef<string>(accountUserId ?? '');
  const enabledRef = useRef<boolean>(enabled);
  enabledRef.current = enabled;
  const generationRef = useRef<number>(0);
  const inFlightRef = useRef<Map<string, AbortController>>(new Map());
  const failedKeysRef = useRef<Set<string>>(new Set());

  const abortAllInFlight = useCallback(() => {
    for (const controller of inFlightRef.current.values()) {
      controller.abort();
    }
    inFlightRef.current.clear();
  }, []);

  useEffect(() => () => {
    generationRef.current += 1;
    abortAllInFlight();
  }, [abortAllInFlight]);

  useEffect(() => {
    const nextScope = accountUserId ?? '';
    if (fetchedScopeRef.current !== nextScope) {
      fetchedScopeRef.current = nextScope;
      generationRef.current += 1;
      abortAllInFlight();
      failedKeysRef.current.clear();
      fetchedOwnerByServerRef.current.clear();
      prevOnlineIdsRef.current.clear();
      fetchedByServerRef.current = {};
      setFetchedByServer({});
    }
  }, [accountUserId, abortAllInFlight]);

  useEffect(() => {
    if (!enabled) {
      generationRef.current += 1;
      abortAllInFlight();
      failedKeysRef.current.clear();
      fetchedOwnerByServerRef.current.clear();
      prevOnlineIdsRef.current.clear();
      if (Object.keys(fetchedByServerRef.current).length > 0) {
        fetchedByServerRef.current = {};
        setFetchedByServer({});
      }
      return;
    }
    const syncBrains = (nextBrains: GlobalTaskBrainSummary[]) => {
      const nextFp = fingerprintBrains(nextBrains);
      if (nextFp === brainsFpRef.current) return;
      brainsFpRef.current = nextFp;
      setBrainsSnapshot(nextBrains);
    };
    syncBrains(globalTaskModeStore.getState().brains);
    return globalTaskModeStore.subscribe((state) => {
      syncBrains(state.brains);
    });
  }, [enabled, abortAllInFlight]);

  const normalizedServers = useMemo(
    () => (enabled ? normalizeWorkPlanServers(servers) : []),
    [enabled, servers],
  );
  const serverAccountOwners = useMemo(
    () => (enabled ? buildServerAccountOwnerMap(servers) : new Map<string, string | undefined>()),
    [enabled, servers],
  );

  useEffect(() => {
    if (!enabled) return;

    const scope = accountUserId ?? '';
    const onlineIds = new Set<string>();
    for (const server of normalizedServers) {
      if (server.online) onlineIds.add(server.id);
    }

    // Abort in-flight requests for servers that went offline and clear their
    // failure latches so they retry cleanly when they come back online.
    for (const [reqKey, controller] of inFlightRef.current.entries()) {
      const [keyScope, keyServerId, keyOwner] = reqKey.split('\u0000');
      const currentOwner = serverAccountOwners.get(keyServerId ?? '') ?? '';
      if (
        keyScope !== scope
        || !onlineIds.has(keyServerId ?? '')
        || keyOwner !== currentOwner
      ) {
        controller.abort();
        inFlightRef.current.delete(reqKey);
      }
    }
    for (const failedKey of Array.from(failedKeysRef.current)) {
      const [keyScope, keyServerId, keyOwner] = failedKey.split('\u0000');
      const wasOnline = prevOnlineIdsRef.current.has(keyServerId ?? '');
      const isOnlineNow = onlineIds.has(keyServerId ?? '');
      const currentOwner = serverAccountOwners.get(keyServerId ?? '') ?? '';
      if (
        keyScope !== scope
        || !isOnlineNow
        || (!wasOnline && isOnlineNow)
        || keyOwner !== currentOwner
      ) {
        failedKeysRef.current.delete(failedKey);
      }
    }
    prevOnlineIdsRef.current = onlineIds;

    // If a cached server went offline, was removed, or changed account owner,
    // drop its stale snapshot so it refetches cleanly when online/re-owned.
    let nextCache: Record<string, ServerSessionRow[]> | null = null;
    for (const cachedServerId of Object.keys(fetchedByServerRef.current)) {
      const cachedOwner = fetchedOwnerByServerRef.current.get(cachedServerId);
      const currentOwner = serverAccountOwners.get(cachedServerId);
      if (!onlineIds.has(cachedServerId) || cachedOwner !== currentOwner) {
        if (!nextCache) nextCache = { ...fetchedByServerRef.current };
        delete nextCache[cachedServerId];
        fetchedOwnerByServerRef.current.delete(cachedServerId);
      }
    }
    if (nextCache) {
      fetchedByServerRef.current = nextCache;
      setFetchedByServer(nextCache);
    }

    const missing = findMissingOnlineWorkPlanServerIds({
      selectedServerId,
      servers: normalizedServers,
      serverOrder,
      brains: brainsSnapshot,
      fetchedSessionsByServer: fetchedByServerRef.current,
    });

    for (const serverId of missing) {
      const targetAccountUserId = serverAccountOwners.get(serverId);
      const reqKey = `${scope}\u0000${serverId}\u0000${targetAccountUserId ?? ''}`;
      if (inFlightRef.current.has(reqKey) || failedKeysRef.current.has(reqKey)) continue;

      const controller = new AbortController();
      const gen = generationRef.current;
      inFlightRef.current.set(reqKey, controller);

      void fetchServerSessions(serverId, {
        signal: controller.signal,
        accountUserId: targetAccountUserId,
      })
        .then((rows) => {
          if (inFlightRef.current.get(reqKey) === controller) {
            inFlightRef.current.delete(reqKey);
          }
          if (controller.signal.aborted || gen !== generationRef.current || !enabledRef.current) return;
          failedKeysRef.current.delete(reqKey);
          fetchedOwnerByServerRef.current.set(serverId, targetAccountUserId);
          const merged = { ...fetchedByServerRef.current, [serverId]: rows };
          fetchedByServerRef.current = merged;
          setFetchedByServer(merged);
        })
        .catch(() => {
          if (inFlightRef.current.get(reqKey) === controller) {
            inFlightRef.current.delete(reqKey);
          }
          if (controller.signal.aborted || gen !== generationRef.current || !enabledRef.current) return;
          // Do not cache transient/HTTP errors as [] so reopen or reconnect retries cleanly.
          failedKeysRef.current.add(reqKey);
        });
    }
  }, [enabled, selectedServerId, normalizedServers, serverAccountOwners, serverOrder, brainsSnapshot, accountUserId]);

  return useMemo(() => {
    if (!enabled) return EMPTY_WORK_PLAN_SESSIONS;
    return buildAllOnlineWorkPlanSessions({
      selectedServerId,
      selectedServerName,
      activeSessions,
      servers: normalizedServers,
      serverOrder,
      brains: brainsSnapshot,
      fetchedSessionsByServer: fetchedByServer,
    });
  }, [enabled, selectedServerId, selectedServerName, activeSessions, normalizedServers, serverOrder, brainsSnapshot, fetchedByServer]);
}
