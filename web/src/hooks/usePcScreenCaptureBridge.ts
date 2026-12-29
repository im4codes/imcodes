import { useEffect, useRef } from 'preact/hooks';
import { getPcAppScreenCaptureBridge, type PcAppScreenCaptureBridge } from '../native-platform.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';
import { globalTaskModeStore } from '../global-task-mode-store.js';
import { readCachedServerSessions } from '../session-list-cache.js';
import {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildPcCaptureTargetSessions,
  computeActiveCaptureIdentity,
  computeCaptureTargetsFingerprint,
  createPcCaptureDeliveryCoordinator,
  resolvePrimaryServerAccountUserId,
  type CaptureAggregateTabLike,
  type CaptureDirectoryEntryLike,
  type CaptureServerLike,
  type CaptureSessionLike,
  type CaptureSubSessionLike,
} from '../pc-screen-capture-delivery.js';
import type { ResolvedWorkspaceAggregateTab } from '../workspace-aggregate.js';
import { isSubSessionName } from '@shared/session-scope.js';

export {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildPcCaptureTargetSessions,
  computeCaptureTargetsFingerprint,
} from '../pc-screen-capture-delivery.js';

export interface UsePcScreenCaptureBridgeOptions {
  authenticated: boolean;
  selectedServerId: string | null;
  selectedServerName: string | null;
  /** Bound account userId for the active primary server. */
  selectedAccountUserId: string | null;
  /** Authenticated primary user ID. */
  authUserId: string | null;
  relayOrigin: string | null;
  manualDashboard: boolean;
  activeSession: string | null;
  focusedSubId: string | null;
  openSubIds: ReadonlySet<string>;
  sessions: readonly CaptureSessionLike[];
  subSessions: readonly CaptureSubSessionLike[];
  servers: readonly CaptureServerLike[];
  resolvedAggregateTabs?: readonly ResolvedWorkspaceAggregateTab[];
  onEnqueueUpload: (upload: PendingSharedSessionUpload) => void;
  onRemoveUpload: (uploadId: string) => void;
  onFocusSubSession?: (subId: string) => void;
  bridgeOverride?: PcAppScreenCaptureBridge | null;
  ackTimeoutMs?: number;
  /** Optional override for reading cached sessions of non-selected servers (tests). */
  readCachedSessions?: (serverId: string, scope: { accountUserId: string | null }) => readonly CaptureSessionLike[];
}

function collectMultiServerDirectoryEntries(opts: UsePcScreenCaptureBridgeOptions): CaptureDirectoryEntryLike[] {
  const entries: CaptureDirectoryEntryLike[] = [];
  const readCache = opts.readCachedSessions
    ?? ((serverId: string, scope: { accountUserId: string | null }) => (
      readCachedServerSessions(serverId, undefined, scope)
    ));

  for (const server of opts.servers) {
    if (!server?.id || server.id === opts.selectedServerId) continue;
    const serverAccount = resolvePrimaryServerAccountUserId(server, opts.authUserId, null);
    const cached = readCache(server.id, { accountUserId: serverAccount });
    for (const session of cached) {
      if (!session?.name || isSubSessionName(session.name)) continue;
      entries.push({
        serverId: server.id,
        serverName: server.name ?? server.id,
        sessionName: session.name,
        label: session.label ?? session.name,
        state: session.state ?? 'unknown',
        isSub: false,
        relayOrigin: null,
        accountUserId: serverAccount,
      });
    }
  }

  try {
    const gState = globalTaskModeStore.getState();
    for (const brain of gState.brains) {
      if (!brain?.serverId || !brain.sessionName) continue;
      if (brain.serverId === opts.selectedServerId) continue;
      const server = opts.servers.find((s) => s.id === brain.serverId);
      const serverAccount = resolvePrimaryServerAccountUserId(server, opts.authUserId, null);
      entries.push({
        serverId: brain.serverId,
        serverName: brain.serverName || server?.name || brain.serverId,
        sessionName: brain.sessionName,
        label: brain.label || brain.sessionName,
        state: brain.state || 'unknown',
        isSub: false,
        relayOrigin: null,
        accountUserId: serverAccount,
      });
    }
  } catch {
    // Store unavailable in isolated unit tests.
  }

  return entries;
}

function mapAggregateTabsForCapture(
  tabs: readonly ResolvedWorkspaceAggregateTab[] | undefined,
  servers: readonly CaptureServerLike[],
  authUserId: string | null,
): CaptureAggregateTabLike[] {
  if (!tabs || tabs.length === 0) return [];
  return tabs.map((tab) => {
    const matchedServer = servers.find((s) => s.id === tab.serverId);
    const accountUserId = tab.isExternalRelay
      ? null
      : resolvePrimaryServerAccountUserId(matchedServer, authUserId, null);
    return {
      serverId: tab.serverId,
      serverName: tab.serverName,
      sessionName: tab.sessionName,
      label: tab.displayLabel,
      state: tab.state,
      isSub: isSubSessionName(tab.sessionName),
      isExternalRelay: tab.isExternalRelay,
      externalRelayUnsupported: tab.externalRelayUnsupported,
      relayOrigin: tab.relayUrl ?? null,
      accountUserId,
      serverMissing: tab.serverMissing,
      sessionMissing: tab.sessionMissing,
    };
  });
}

export function usePcScreenCaptureBridge(options: UsePcScreenCaptureBridgeOptions): void {
  const bridge = options.bridgeOverride !== undefined
    ? options.bridgeOverride
    : getPcAppScreenCaptureBridge();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const lastFingerprintRef = useRef<string | null>(null);
  const lastActiveIdentityRef = useRef<string>('');
  const lastPushAtRef = useRef<number>(0);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTargetsRef = useRef<ReturnType<typeof buildPcCaptureTargetSessions>>([]);

  const buildCurrentTargets = () => {
    const latest = optionsRef.current;
    const aggregateTabs = mapAggregateTabsForCapture(
      latest.resolvedAggregateTabs,
      latest.servers,
      latest.authUserId,
    );
    const directoryEntries = collectMultiServerDirectoryEntries(latest);
    return buildPcCaptureTargetSessions({
      authenticated: latest.authenticated,
      selectedServerId: latest.selectedServerId,
      selectedServerName: latest.selectedServerName,
      selectedAccountUserId: latest.selectedAccountUserId,
      authUserId: latest.authUserId,
      relayOrigin: latest.relayOrigin,
      manualDashboard: latest.manualDashboard,
      activeSession: latest.activeSession,
      focusedSubId: latest.focusedSubId,
      openSubIds: latest.openSubIds,
      sessions: latest.sessions,
      subSessions: latest.subSessions,
      aggregateTabs,
      directoryEntries,
    });
  };

  // Only subscribe / compute when bridge exists — zero overhead in browser/iOS/Android.
  const active = Boolean(bridge);
  const sessionsLen = active ? options.sessions.length : 0;
  const subSessionsLen = active ? options.subSessions.length : 0;
  const openSubsLen = active ? options.openSubIds.size : 0;
  const serversLen = active ? options.servers.length : 0;
  const aggLen = active ? (options.resolvedAggregateTabs?.length ?? 0) : 0;

  useEffect(() => {
    if (!bridge?.syncTargetSessions) return undefined;

    const pushNow = () => {
      if (throttleTimerRef.current !== null) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      const list = buildCurrentTargets();
      lastTargetsRef.current = list;
      const fingerprint = computeCaptureTargetsFingerprint(list);
      if (fingerprint === lastFingerprintRef.current) return;
      lastFingerprintRef.current = fingerprint;
      lastActiveIdentityRef.current = computeActiveCaptureIdentity(list);
      lastPushAtRef.current = Date.now();
      try {
        void bridge.syncTargetSessions?.(list);
      } catch {
        // Ignore transient IPC errors during renderer teardown.
      }
    };

    const list = buildCurrentTargets();
    lastTargetsRef.current = list;
    const fingerprint = computeCaptureTargetsFingerprint(list);
    if (fingerprint === lastFingerprintRef.current) return undefined;
    const activeIdentity = computeActiveCaptureIdentity(list);
    const immediate =
      lastFingerprintRef.current === null
      || !optionsRef.current.authenticated
      || activeIdentity !== lastActiveIdentityRef.current;
    const elapsed = Date.now() - lastPushAtRef.current;

    if (immediate || elapsed >= PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS) {
      pushNow();
      return undefined;
    }

    if (throttleTimerRef.current === null) {
      const delay = Math.max(16, PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS - elapsed);
      throttleTimerRef.current = setTimeout(pushNow, delay);
    }
    return undefined;
  }, [
    bridge,
    options.authenticated,
    options.selectedServerId,
    options.selectedServerName,
    options.selectedAccountUserId,
    options.authUserId,
    options.relayOrigin,
    options.manualDashboard,
    options.activeSession,
    options.focusedSubId,
    options.sessions,
    options.subSessions,
    options.openSubIds,
    options.servers,
    options.resolvedAggregateTabs,
    sessionsLen,
    subSessionsLen,
    openSubsLen,
    serversLen,
    aggLen,
  ]);

  useEffect(() => () => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
  }, []);

  // Re-sync when globalTaskModeStore discovers other servers' brains (bridge-only).
  useEffect(() => {
    if (!bridge?.syncTargetSessions) return undefined;
    let prevBrains = globalTaskModeStore.getState().brains;
    return globalTaskModeStore.subscribe((next) => {
      if (next.brains === prevBrains) return;
      prevBrains = next.brains;
      const list = buildCurrentTargets();
      lastTargetsRef.current = list;
      const fp = computeCaptureTargetsFingerprint(list);
      if (fp === lastFingerprintRef.current) return;
      lastFingerprintRef.current = fp;
      lastActiveIdentityRef.current = computeActiveCaptureIdentity(list);
      lastPushAtRef.current = Date.now();
      try {
        void bridge.syncTargetSessions?.(list);
      } catch {
        // Ignore transient IPC errors.
      }
    });
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.onDeliverCapture) return undefined;
    const coordinator = createPcCaptureDeliveryCoordinator({
      bridge,
      getScope: () => {
        const latest = optionsRef.current;
        return {
          authenticated: latest.authenticated,
          selectedServerId: latest.selectedServerId,
          selectedAccountUserId: latest.selectedAccountUserId,
          authUserId: latest.authUserId,
          relayOrigin: latest.relayOrigin,
          servers: latest.servers,
          knownTargets: lastTargetsRef.current,
        };
      },
      getSubSessions: () => optionsRef.current.subSessions,
      onEnqueueUpload: (upload) => optionsRef.current.onEnqueueUpload(upload),
      onRemoveUpload: (uploadId) => optionsRef.current.onRemoveUpload(uploadId),
      onFocusSubSession: (subId) => optionsRef.current.onFocusSubSession?.(subId),
      ackTimeoutMs: optionsRef.current.ackTimeoutMs,
    });

    const unsub = bridge.onDeliverCapture((req) => {
      void coordinator.handleDeliver(req);
    });
    return () => {
      unsub?.();
      coordinator.dispose();
    };
  }, [bridge]);
}
