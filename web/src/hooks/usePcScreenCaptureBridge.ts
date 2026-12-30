import { useEffect, useRef } from 'preact/hooks';
import { getPcAppScreenCaptureBridge, type PcAppScreenCaptureBridge } from '../native-platform.js';
import type { PendingSharedSessionUpload } from '../services/share-receiver.js';
import { globalTaskModeStore } from '../global-task-mode-store.js';
import { readCachedServerSessions } from '../session-list-cache.js';
import { fetchServerSessions, listSubSessions, type SharedEntrySummary } from '../api.js';
import {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildPcCaptureTargetSessions,
  computeActiveCaptureIdentity,
  computeCaptureTargetsFingerprint,
  createPcCaptureDeliveryCoordinator,
  isWritableCaptureSharedEntry,
  resolvePrimaryServerAccountUserId,
  resolveSharedEntryEffectiveAccountUserId,
  type CaptureAggregateTabLike,
  type CaptureDirectoryEntryLike,
  type CaptureServerLike,
  type CaptureSessionLike,
  type CaptureSubSessionLike,
} from '../pc-screen-capture-delivery.js';
import type { ResolvedWorkspaceAggregateTab } from '../workspace-aggregate.js';
import { isSubSessionName } from '@shared/session-scope.js';
import { subscribePcPrimaryAccountSynced } from '../multi-relay.js';

export {
  PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS,
  buildPcCaptureTargetSessions,
  computeCaptureTargetsFingerprint,
} from '../pc-screen-capture-delivery.js';

const DIRECTORY_REFRESH_TTL_MS = 30_000;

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
  /** Active shared entries so unvisited writable shared targets enter the picker. */
  sharedEntries?: readonly SharedEntrySummary[];
  onEnqueueUpload: (upload: PendingSharedSessionUpload) => void;
  onRemoveUpload: (uploadId: string) => void;
  onFocusSubSession?: (subId: string) => void;
  bridgeOverride?: PcAppScreenCaptureBridge | null;
  ackTimeoutMs?: number;
  progressTimeoutMs?: number;
  maxUploadMs?: number;
  /** Optional override for background directory refresh interval (tests). */
  directoryRefreshIntervalMs?: number;
  /** Optional overrides for testing non-selected server discovery. */
  readCachedSessions?: (serverId: string, scope: { accountUserId: string | null }) => readonly CaptureSessionLike[];
  fetchRemoteSessions?: (serverId: string, opts: { accountUserId: string | null; signal: AbortSignal }) => Promise<readonly CaptureSessionLike[]>;
  fetchRemoteSubSessions?: (serverId: string, opts: { accountUserId: string | null; signal: AbortSignal }) => Promise<readonly CaptureSubSessionLike[]>;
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

function computeLightActiveIdentity(opts: UsePcScreenCaptureBridgeOptions): string {
  if (!opts.authenticated || opts.manualDashboard || !opts.selectedServerId) return '';
  const relay = opts.relayOrigin ?? '';
  const acct = relay ? '' : (opts.selectedAccountUserId ?? opts.authUserId ?? '');
  if (opts.focusedSubId && opts.openSubIds.has(opts.focusedSubId)) {
    const sub = opts.subSessions.find((s) => s.id === opts.focusedSubId);
    return sub ? `${opts.selectedServerId}\u0000${sub.sessionName}\u00001\u0000${relay}\u0000${acct}` : '';
  }
  return opts.activeSession ? `${opts.selectedServerId}\u0000${opts.activeSession}\u00000\u0000${relay}\u0000${acct}` : '';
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

  // Cached directory entries for non-selected servers (avoids re-parsing localStorage on every store tick).
  const cachedDirEntriesRef = useRef<CaptureDirectoryEntryLike[]>([]);
  const fetchedDirByServerRef = useRef<Map<string, { fetchedAt: number; scopeKey: string; entries: CaptureDirectoryEntryLike[] }>>(new Map());
  const inFlightDirRef = useRef<Map<string, AbortController>>(new Map());
  const cacheScopeRef = useRef<string>('');
  const authScopeTokenRef = useRef<string>('');
  const refreshRemoteDirRef = useRef<() => void>(() => {});

  const refreshCachedDirSnapshot = () => {
    const latest = optionsRef.current;
    if (!latest.authenticated) {
      cachedDirEntriesRef.current = [];
      return;
    }
    const readCache = latest.readCachedSessions
      ?? ((serverId: string, scope: { accountUserId: string | null }) => (
        readCachedServerSessions(serverId, undefined, scope)
      ));
    const entries: CaptureDirectoryEntryLike[] = [];
    for (const server of latest.servers) {
      if (!server?.id || server.id === latest.selectedServerId) continue;
      const serverAccount = resolvePrimaryServerAccountUserId(server, latest.authUserId, null);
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
    cachedDirEntriesRef.current = entries;
  };

  const buildCurrentTargets = () => {
    const latest = optionsRef.current;
    const aggregateTabs = mapAggregateTabsForCapture(
      latest.resolvedAggregateTabs,
      latest.servers,
      latest.authUserId,
    );
    const directoryEntries: CaptureDirectoryEntryLike[] = [...cachedDirEntriesRef.current];
    if (Array.isArray(latest.sharedEntries)) {
      for (const entry of latest.sharedEntries) {
        if (!isWritableCaptureSharedEntry(entry)) continue;
        const entryAccount = resolveSharedEntryEffectiveAccountUserId(entry, latest.authUserId);
        if (entry.target.kind === 'main' && entry.target.sessionName) {
          directoryEntries.push({
            serverId: entry.serverId,
            serverName: entry.serverName || entry.serverId,
            sessionName: entry.target.sessionName,
            label: entry.targetLabel || entry.target.sessionName,
            state: entry.sessionState ?? 'unknown',
            isSub: false,
            relayOrigin: null,
            accountUserId: entryAccount,
          });
        } else if (entry.target.kind === 'subsession' && entry.target.subSessionId) {
          directoryEntries.push({
            serverId: entry.serverId,
            serverName: entry.serverName || entry.serverId,
            sessionName: `deck_sub_${entry.target.subSessionId}`,
            label: entry.targetLabel || entry.target.subSessionId,
            state: entry.sessionState ?? 'unknown',
            isSub: true,
            parentSessionName: entry.parentSessionName ?? null,
            relayOrigin: null,
            accountUserId: entryAccount,
          });
        }
      }
    }
    for (const server of latest.servers) {
      if (!server?.id || server.id === latest.selectedServerId) continue;
      const fetched = fetchedDirByServerRef.current.get(server.id);
      if (fetched) {
        directoryEntries.push(...fetched.entries);
      }
    }
    try {
      const gState = globalTaskModeStore.getState();
      for (const brain of gState.brains) {
        if (!brain?.serverId || !brain.sessionName) continue;
        if (brain.serverId === latest.selectedServerId) continue;
        const server = latest.servers.find((s) => s.id === brain.serverId);
        const serverAccount = resolvePrimaryServerAccountUserId(server, latest.authUserId, null);
        directoryEntries.push({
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

  const pushNowRef = useRef<() => void>(() => {});
  pushNowRef.current = () => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    if (!bridge?.syncTargetSessions) return;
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

  const scheduleSyncRef = useRef<(forceImmediate?: boolean) => void>(() => {});
  scheduleSyncRef.current = (forceImmediate = false) => {
    if (!bridge?.syncTargetSessions) return;
    const lightIdentity = computeLightActiveIdentity(optionsRef.current);
    const immediate =
      forceImmediate
      || lastFingerprintRef.current === null
      || !optionsRef.current.authenticated
      || lightIdentity !== lastActiveIdentityRef.current;
    const elapsed = Date.now() - lastPushAtRef.current;

    if (immediate || elapsed >= PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS) {
      pushNowRef.current();
      return;
    }
    if (throttleTimerRef.current === null) {
      const delay = Math.max(16, PC_SCREEN_CAPTURE_SYNC_THROTTLE_MS - elapsed);
      throttleTimerRef.current = setTimeout(() => {
        pushNowRef.current();
      }, delay);
    }
  };

  // Only subscribe / compute when bridge exists — zero overhead in browser/iOS/Android.
  const active = Boolean(bridge);
  const sessionsLen = active ? options.sessions.length : 0;
  const subSessionsLen = active ? options.subSessions.length : 0;
  const openSubsLen = active ? options.openSubIds.size : 0;
  const serversLen = active ? options.servers.length : 0;
  const aggLen = active ? (options.resolvedAggregateTabs?.length ?? 0) : 0;
  const sharedLen = active ? (options.sharedEntries?.length ?? 0) : 0;

  // Refresh localStorage cache snapshot only when servers / auth / selected server changes.
  useEffect(() => {
    if (!bridge?.syncTargetSessions) return;
    const nextCacheScope = `${options.authenticated ? '1' : '0'}|${options.authUserId ?? ''}|${options.selectedServerId ?? ''}|${options.servers.map((s) => `${s.id}:${s.accountUserId ?? ''}`).join(',')}`;
    if (nextCacheScope !== cacheScopeRef.current) {
      cacheScopeRef.current = nextCacheScope;
      refreshCachedDirSnapshot();
    }
    scheduleSyncRef.current(false);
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
    options.sharedEntries,
    sessionsLen,
    subSessionsLen,
    openSubsLen,
    serversLen,
    aggLen,
    sharedLen,
  ]);

  // Bounded background fetch + periodic refresh for non-selected primary servers' main & sub-sessions.
  useEffect(() => {
    if (!bridge?.syncTargetSessions || !options.authenticated) {
      for (const ctrl of inFlightDirRef.current.values()) ctrl.abort();
      inFlightDirRef.current.clear();
      fetchedDirByServerRef.current.clear();
      authScopeTokenRef.current = '';
      return undefined;
    }

    const nextAuthToken = `${options.authUserId ?? ''}\u0000${options.selectedAccountUserId ?? ''}`;
    if (nextAuthToken !== authScopeTokenRef.current) {
      authScopeTokenRef.current = nextAuthToken;
      for (const ctrl of inFlightDirRef.current.values()) ctrl.abort();
      inFlightDirRef.current.clear();
      fetchedDirByServerRef.current.clear();
    }

    const refreshAll = (force = false) => {
      const latest = optionsRef.current;
      if (!latest.authenticated) return;
      const scopeAtStart = authScopeTokenRef.current;
      const validServerIds = new Set(latest.servers.map((s) => s.id));
      for (const [srvId, ctrl] of [...inFlightDirRef.current.entries()]) {
        if (!validServerIds.has(srvId) || srvId === latest.selectedServerId) {
          ctrl.abort();
          inFlightDirRef.current.delete(srvId);
        }
      }
      for (const srvId of [...fetchedDirByServerRef.current.keys()]) {
        if (!validServerIds.has(srvId)) {
          fetchedDirByServerRef.current.delete(srvId);
        }
      }

      const fetchSessionsFn = latest.fetchRemoteSessions
        ?? (async (serverId: string, opts: { accountUserId: string | null; signal: AbortSignal }) => {
          const rows = await fetchServerSessions(serverId, {
            signal: opts.signal,
            ...(opts.accountUserId ? { accountUserId: opts.accountUserId } : {}),
          });
          return rows.map((r) => ({
            name: r.name,
            label: r.label ?? r.name,
            state: r.state ?? 'unknown',
          }));
        });
      const fetchSubsFn = latest.fetchRemoteSubSessions
        ?? (async (serverId: string, opts: { accountUserId: string | null; signal: AbortSignal }) => {
          const rows = await listSubSessions(
            serverId,
            opts.accountUserId ? { accountUserId: opts.accountUserId } : undefined,
          );
          return rows.map((s) => ({
            id: s.id,
            sessionName: `deck_sub_${s.id}`,
            label: s.label ?? s.id,
            parentSession: s.parentSession ?? null,
            state: 'unknown',
            closedAt: s.closedAt ?? null,
          }));
        });

      const now = Date.now();
      for (const server of latest.servers) {
        if (!server?.id || server.id === latest.selectedServerId) continue;
        const serverAccount = resolvePrimaryServerAccountUserId(server, latest.authUserId, null);
        const scopeKey = `${server.id}\u0000${serverAccount ?? ''}`;
        const existing = fetchedDirByServerRef.current.get(server.id);
        if (!force && existing && existing.scopeKey === scopeKey && now - existing.fetchedAt < DIRECTORY_REFRESH_TTL_MS) {
          continue;
        }
        if (inFlightDirRef.current.has(server.id)) continue;

        const ctrl = new AbortController();
        inFlightDirRef.current.set(server.id, ctrl);
        const serverName = server.name ?? server.id;
        void Promise.allSettled([
          fetchSessionsFn(server.id, { accountUserId: serverAccount, signal: ctrl.signal }),
          fetchSubsFn(server.id, { accountUserId: serverAccount, signal: ctrl.signal }),
        ]).then(([mainsRes, subsRes]) => {
          if (ctrl.signal.aborted || scopeAtStart !== authScopeTokenRef.current) return;
          inFlightDirRef.current.delete(server.id);
          const entries: CaptureDirectoryEntryLike[] = [];
          if (mainsRes.status === 'fulfilled') {
            for (const s of mainsRes.value) {
              if (!s?.name || isSubSessionName(s.name)) continue;
              entries.push({
                serverId: server.id,
                serverName,
                sessionName: s.name,
                label: s.label ?? s.name,
                state: s.state ?? 'unknown',
                isSub: false,
                relayOrigin: null,
                accountUserId: serverAccount,
              });
            }
          }
          if (subsRes.status === 'fulfilled') {
            for (const sub of subsRes.value) {
              if (!sub?.sessionName || sub.closedAt) continue;
              entries.push({
                serverId: server.id,
                serverName,
                sessionName: sub.sessionName,
                label: sub.label ?? sub.sessionName,
                state: sub.state ?? 'unknown',
                isSub: true,
                parentSessionName: sub.parentSession ?? null,
                relayOrigin: null,
                accountUserId: serverAccount,
              });
            }
          }
          if (mainsRes.status === 'fulfilled' || subsRes.status === 'fulfilled') {
            fetchedDirByServerRef.current.set(server.id, {
              fetchedAt: Date.now(),
              scopeKey,
              entries,
            });
            scheduleSyncRef.current(false);
          }
        });
      }
    };

    refreshRemoteDirRef.current = () => refreshAll(false);
    refreshAll(false);

    const intervalMs = options.directoryRefreshIntervalMs ?? DIRECTORY_REFRESH_TTL_MS;
    const refreshTimer = setInterval(() => {
      refreshAll(true);
    }, intervalMs);

    return () => {
      clearInterval(refreshTimer);
    };
  }, [
    bridge,
    options.authenticated,
    options.authUserId,
    options.selectedAccountUserId,
    options.selectedServerId,
    options.servers,
    options.directoryRefreshIntervalMs,
    serversLen,
  ]);

  // Unified throttled sync for globalTaskModeStore updates (no direct cache re-parse or unthrottled IPC).
  useEffect(() => {
    if (!bridge?.syncTargetSessions) return undefined;
    let prevBrains = globalTaskModeStore.getState().brains;
    return globalTaskModeStore.subscribe((next) => {
      if (next.brains === prevBrains) return;
      prevBrains = next.brains;
      scheduleSyncRef.current(false);
    });
  }, [bridge]);

  useEffect(() => {
    if (!bridge?.syncTargetSessions) return undefined;
    return subscribePcPrimaryAccountSynced((userId) => {
      if (!userId || !optionsRef.current.authenticated) return;
      lastFingerprintRef.current = null;
      scheduleSyncRef.current(true);
    });
  }, [bridge]);

  useEffect(() => () => {
    if (throttleTimerRef.current !== null) {
      clearTimeout(throttleTimerRef.current);
      throttleTimerRef.current = null;
    }
    for (const ctrl of inFlightDirRef.current.values()) {
      ctrl.abort();
    }
    inFlightDirRef.current.clear();
  }, []);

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
          sharedEntries: latest.sharedEntries,
          knownTargets: lastTargetsRef.current,
        };
      },
      getSubSessions: () => optionsRef.current.subSessions,
      onEnqueueUpload: (upload) => optionsRef.current.onEnqueueUpload(upload),
      onRemoveUpload: (uploadId) => optionsRef.current.onRemoveUpload(uploadId),
      onFocusSubSession: (subId) => optionsRef.current.onFocusSubSession?.(subId),
      ackTimeoutMs: optionsRef.current.ackTimeoutMs,
      progressTimeoutMs: optionsRef.current.progressTimeoutMs,
      maxUploadMs: optionsRef.current.maxUploadMs,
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
