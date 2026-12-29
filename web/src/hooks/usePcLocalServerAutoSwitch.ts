import { useCallback, useEffect, useRef } from 'preact/hooks';
import { getPcAppBridge, type PcAppLocalNodeStatus } from '../native-platform.js';
import { isServerOnline } from '../server-selection.js';

/** Minimal server shape needed for PC App local-bound-server auto-switching. */
export interface PcLocalServerCandidate {
  id: string;
  name?: string;
  status: string;
  lastHeartbeatAt: number | null;
}

/** Bounded retry delays (~12s total) while waiting for a freshly bound server to appear in GET /api/server. */
export const PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS = [500, 1000, 1500, 2000, 3000, 4000] as const;

export interface UsePcLocalServerAutoSwitchOptions<T extends PcLocalServerCandidate = PcLocalServerCandidate> {
  auth: { userId: string; baseUrl?: string | null } | null;
  servers: readonly T[];
  serversLoaded: boolean;
  serversSynced: boolean;
  /** Authoritative ownership check backed by the primary account's GET /api/server response only. */
  isOwnedServerId: (serverId: string) => boolean;
  selectedServerId: string | null;
  selectedServerIsSharedIn?: boolean;
  aggregateViewActive?: boolean;
  manualDashboard?: boolean;
  refreshServers: (options?: { coalesceInFlight?: boolean }) => Promise<void> | void;
  onAutoSwitchServer: (server: T) => void;
}

export interface UsePcLocalServerAutoSwitchResult {
  notifyManualServerSelect: () => void;
}

function normalizeOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!parsed.origin || parsed.origin === 'null') return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function normalizeBoundServerId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

function resolveActiveOrigin(baseUrl: string | null | undefined): string | null {
  const fromBase = normalizeOrigin(baseUrl);
  if (fromBase) return fromBase;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return normalizeOrigin(window.location.origin);
  }
  return null;
}

/**
 * Automatically switches the selected Web UI server to the PC App's locally
 * bound server (`localBoundServerId`) when that ID belongs to the current
 * primary account's synced `GET /api/server` inventory:
 * - Rule A (fresh bind transition): triggered by `changeReason === 'bind'`
 *   (even before initial `getStatus()` finishes or with a non-empty stale list)
 *   or by a non-null `localBoundServerId` change for backwards compatibility
 *   with older PC App shells. Switches immediately if owned and synced;
 *   otherwise runs bounded `refreshServers` retries and marks handled on
 *   timeout so late refreshes never yank back via Rule B.
 * - Rule B (initial load/login): once `servers` and initial local-node status
 *   resolve, selects `localBoundServerId` once if it is owned by the primary
 *   account and current selection is missing, not in `servers`, or offline
 *   while the local bound server is online.
 * - Rule C (manual selection wins): `notifyManualServerSelect()` cancels any
 *   pending retry, marks the current bound ID handled, and prevents subsequent
 *   unchanged status events from reverting the user's choice.
 * - Rule D (non-PC no-op): pure zero-overhead no-op when no PC App bridge is
 *   present.
 */
export function usePcLocalServerAutoSwitch<T extends PcLocalServerCandidate>({
  auth,
  servers,
  serversLoaded,
  serversSynced,
  isOwnedServerId,
  selectedServerId,
  selectedServerIsSharedIn = false,
  aggregateViewActive = false,
  manualDashboard = false,
  refreshServers,
  onAutoSwitchServer,
}: UsePcLocalServerAutoSwitchOptions<T>): UsePcLocalServerAutoSwitchResult {
  const activeOrigin = auth ? resolveActiveOrigin(auth.baseUrl) : null;
  const contextKey = auth && activeOrigin ? `${auth.userId}\0${activeOrigin}` : '';

  const latestRef = useRef({
    activeOrigin,
    contextKey,
    servers,
    serversLoaded,
    serversSynced,
    isOwnedServerId,
    selectedServerId,
    selectedServerIsSharedIn,
    aggregateViewActive,
    manualDashboard,
    refreshServers,
    onAutoSwitchServer,
  });
  latestRef.current = {
    activeOrigin,
    contextKey,
    servers,
    serversLoaded,
    serversSynced,
    isOwnedServerId,
    selectedServerId,
    selectedServerIsSharedIn,
    aggregateViewActive,
    manualDashboard,
    refreshServers,
    onAutoSwitchServer,
  };

  const contextGenRef = useRef(0);
  const lastContextKeyRef = useRef('');
  const hasInitialStatusRef = useRef(false);
  const receivedLiveStatusRef = useRef(false);
  const lastObservedBoundServerIdRef = useRef<string | null>(null);
  const pendingBindServerIdRef = useRef<string | null>(null);
  const retryAttemptRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initialHandledKeyRef = useRef<string | null>(null);
  const manualOverrideRef = useRef(false);
  const mountedRef = useRef(true);

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const cancelPendingAutoSwitch = useCallback(() => {
    clearRetryTimer();
    pendingBindServerIdRef.current = null;
    retryAttemptRef.current = 0;
  }, [clearRetryTimer]);

  const markBoundIdHandled = useCallback((boundId: string | null) => {
    const origin = latestRef.current.activeOrigin;
    if (origin && boundId) {
      initialHandledKeyRef.current = `${origin}:${boundId}`;
    }
  }, []);

  const notifyManualServerSelect = useCallback(() => {
    manualOverrideRef.current = true;
    const activeBoundId = pendingBindServerIdRef.current ?? lastObservedBoundServerIdRef.current;
    cancelPendingAutoSwitch();
    markBoundIdHandled(activeBoundId);
  }, [cancelPendingAutoSwitch, markBoundIdHandled]);

  const findOwnedBoundServer = useCallback((targetId: string): T | null => {
    const latest = latestRef.current;
    if (!latest.serversSynced) return null;
    if (!latest.isOwnedServerId(targetId)) return null;
    return latest.servers.find((server) => server.id === targetId) ?? null;
  }, []);

  const tryFulfillPendingBind = useCallback((): boolean => {
    const targetId = pendingBindServerIdRef.current;
    if (!targetId) return false;
    const matched = findOwnedBoundServer(targetId);
    if (!matched) return false;
    cancelPendingAutoSwitch();
    markBoundIdHandled(targetId);
    latestRef.current.onAutoSwitchServer(matched);
    return true;
  }, [cancelPendingAutoSwitch, findOwnedBoundServer, markBoundIdHandled]);

  const schedulePendingBindRetry = useCallback((expectedGen: number, expectedTargetId: string) => {
    clearRetryTimer();
    const attempt = retryAttemptRef.current;
    if (attempt >= PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS.length) {
      cancelPendingAutoSwitch();
      markBoundIdHandled(expectedTargetId);
      return;
    }
    const delayMs = PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS[attempt]!;
    retryAttemptRef.current = attempt + 1;
    retryTimerRef.current = setTimeout(() => {
      retryTimerRef.current = null;
      if (!mountedRef.current || contextGenRef.current !== expectedGen) return;
      if (pendingBindServerIdRef.current !== expectedTargetId) return;
      if (tryFulfillPendingBind()) return;
      if (retryAttemptRef.current >= PC_LOCAL_BIND_SERVER_RETRY_DELAYS_MS.length) {
        cancelPendingAutoSwitch();
        markBoundIdHandled(expectedTargetId);
        return;
      }
      void latestRef.current.refreshServers({ coalesceInFlight: true });
      schedulePendingBindRetry(expectedGen, expectedTargetId);
    }, delayMs);
  }, [cancelPendingAutoSwitch, clearRetryTimer, markBoundIdHandled, tryFulfillPendingBind]);

  const beginFreshBindAutoSwitch = useCallback((boundId: string, expectedGen: number) => {
    lastObservedBoundServerIdRef.current = boundId;
    manualOverrideRef.current = false;
    const origin = latestRef.current.activeOrigin;
    if (origin && initialHandledKeyRef.current === `${origin}:${boundId}`) {
      initialHandledKeyRef.current = null;
    }
    pendingBindServerIdRef.current = boundId;
    retryAttemptRef.current = 0;
    if (tryFulfillPendingBind()) return;
    void latestRef.current.refreshServers();
    schedulePendingBindRetry(expectedGen, boundId);
  }, [schedulePendingBindRetry, tryFulfillPendingBind]);

  const evaluateInitialAutoSwitch = useCallback(() => {
    const latest = latestRef.current;
    if (!latest.contextKey || !latest.activeOrigin) return;
    if (!hasInitialStatusRef.current) return;
    if (manualOverrideRef.current) return;
    if (pendingBindServerIdRef.current !== null) return;
    if (!latest.serversLoaded || !latest.serversSynced) return;

    const boundId = lastObservedBoundServerIdRef.current;
    if (!boundId) return;

    const handledKey = `${latest.activeOrigin}:${boundId}`;
    if (initialHandledKeyRef.current === handledKey) return;

    const localServer = findOwnedBoundServer(boundId);
    if (!localServer) {
      if (latest.servers.length > 0) {
        initialHandledKeyRef.current = handledKey;
      }
      return;
    }

    initialHandledKeyRef.current = handledKey;

    if (
      latest.selectedServerId === localServer.id
      && !latest.selectedServerIsSharedIn
      && !latest.aggregateViewActive
    ) {
      return;
    }

    if (!latest.selectedServerId) {
      if (!latest.manualDashboard && !latest.aggregateViewActive) {
        latest.onAutoSwitchServer(localServer);
      }
      return;
    }

    if (latest.selectedServerIsSharedIn || latest.aggregateViewActive) {
      return;
    }

    // Current-selection online check intentionally uses the full display list
    // so an active online companion/shared server is never replaced on boot.
    const currentServer = latest.servers.find((server) => server.id === latest.selectedServerId);
    if (!currentServer) {
      latest.onAutoSwitchServer(localServer);
      return;
    }

    if (!isServerOnline(currentServer) && isServerOnline(localServer)) {
      latest.onAutoSwitchServer(localServer);
    }
  }, [findOwnedBoundServer]);

  const handleStatusUpdate = useCallback((
    status: PcAppLocalNodeStatus | null | undefined,
    source: 'initial' | 'live',
    expectedGen: number,
  ) => {
    if (!mountedRef.current || contextGenRef.current !== expectedGen) return;
    const latest = latestRef.current;
    if (!latest.activeOrigin) return;
    if (source === 'initial' && receivedLiveStatusRef.current) return;

    const statusOrigin = normalizeOrigin(status?.currentOrigin);
    if (!statusOrigin || statusOrigin !== latest.activeOrigin) return;

    const boundId = normalizeBoundServerId(status?.localBoundServerId);
    const isExplicitBindEvent = source === 'live' && status?.changeReason === 'bind';
    if (source === 'live') {
      receivedLiveStatusRef.current = true;
    }

    // Explicit bind completion ALWAYS enters Rule A, even before the initial
    // getStatus() settles or when the server list already has older entries.
    if (isExplicitBindEvent && boundId) {
      hasInitialStatusRef.current = true;
      beginFreshBindAutoSwitch(boundId, expectedGen);
      return;
    }

    if (!hasInitialStatusRef.current) {
      hasInitialStatusRef.current = true;
      lastObservedBoundServerIdRef.current = boundId;
      evaluateInitialAutoSwitch();
      return;
    }

    const prevBoundId = lastObservedBoundServerIdRef.current;
    if (boundId === prevBoundId) {
      return;
    }

    if (!boundId) {
      lastObservedBoundServerIdRef.current = null;
      cancelPendingAutoSwitch();
      return;
    }

    // Backwards compatibility for older PC App shells that omit `changeReason`:
    // a live transition from a previous value to a new non-null ID starts Rule A.
    beginFreshBindAutoSwitch(boundId, expectedGen);
  }, [beginFreshBindAutoSwitch, cancelPendingAutoSwitch, evaluateInitialAutoSwitch]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRetryTimer();
    };
  }, [clearRetryTimer]);

  // Subscribe once per auth/origin context; pure no-op when PC App bridge is absent.
  useEffect(() => {
    if (lastContextKeyRef.current !== contextKey) {
      contextGenRef.current += 1;
      lastContextKeyRef.current = contextKey;
      hasInitialStatusRef.current = false;
      receivedLiveStatusRef.current = false;
      lastObservedBoundServerIdRef.current = null;
      initialHandledKeyRef.current = null;
      manualOverrideRef.current = false;
      cancelPendingAutoSwitch();
    }

    if (!contextKey) return;
    const bridge = getPcAppBridge()?.localNode;
    if (!bridge || (!bridge.getStatus && !bridge.onChanged)) return;

    const expectedGen = contextGenRef.current;
    let disposed = false;

    const unsubscribe = bridge.onChanged?.((nextStatus) => {
      if (disposed) return;
      handleStatusUpdate(nextStatus, 'live', expectedGen);
    });

    if (bridge.getStatus) {
      void Promise.resolve(bridge.getStatus())
        .then((initialStatus) => {
          if (disposed) return;
          handleStatusUpdate(initialStatus, 'initial', expectedGen);
        })
        .catch(() => {
          // Ignore transient IPC read errors; subsequent onChanged events still work.
        });
    }

    return () => {
      disposed = true;
      contextGenRef.current += 1;
      cancelPendingAutoSwitch();
      unsubscribe?.();
    };
  }, [cancelPendingAutoSwitch, contextKey, handleStatusUpdate]);

  // React to server inventory updates: fulfill pending fresh bind (Rule A) or run initial switch (Rule B).
  useEffect(() => {
    if (!contextKey) return;
    if (pendingBindServerIdRef.current !== null) {
      tryFulfillPendingBind();
      return;
    }
    evaluateInitialAutoSwitch();
  }, [contextKey, evaluateInitialAutoSwitch, servers, serversLoaded, serversSynced, tryFulfillPendingBind]);

  return { notifyManualServerSelect };
}
