/**
 * Ref-counted remote server runtime watcher used by `OrgDispatchChatStrip`.
 *
 * Only watches remote servers referenced by currently visible active dispatches
 * (never polls the whole account). Ties remote snapshot validity to active
 * observation and connection generation:
 * - On every `0 -> 1` watcher mount, always re-reconciles BOTH main sessions
 *   and sub-sessions over HTTP using per-entity mutation overlay tokens, and
 *   requests a live WS `session_list` + sub-session reconciliation once the WS
 *   listener is attached.
 * - On every disconnect/reconnect generation bump (`daemon.disconnected` ->
 *   `daemon.reconnected`, `daemon.offline` -> `daemon.online`, or `connected`),
 *   re-reconciles immediately (deduplicated per epoch).
 * - When the last observer unmounts (`refs === 0`), releases WS/listeners and
 *   invalidates the non-active remote slice so remounting never reuses stale cache.
 */
import { useEffect } from 'preact/hooks';
import { registerAuthScopedCleanup } from './auth-scope.js';
import { getOpcAppBridge, type AcquiredOpcRemoteWs } from './opc-hub-store.js';
import {
  abortOpcRemoteSnapshot,
  applyOpcRemoteServerMessage,
  beginOpcRemoteMainSnapshot,
  beginOpcRemoteSubSnapshot,
  commitOpcRemoteMainSessionSnapshot,
  commitOpcRemoteSubSessionSnapshot,
  getOpcServerRuntimeEpoch,
  invalidateOpcRemoteServerSnapshot,
  isOpcServerRuntimeListKnown,
  isOpcServerRuntimeOnline,
  isOpcServerRuntimeSubListKnown,
  subscribeOpcSessionRuntimes,
} from './opc-session-runtime-store.js';

interface RemoteWatchEntry {
  serverId: string;
  refs: number;
  disposed: boolean;
  acquired: AcquiredOpcRemoteWs | null;
  unsubMsg: (() => void) | null;
  unsubStore: (() => void) | null;
  lastRefreshedEpoch: number;
  acquiring: boolean;
}

const activeWatches = new Map<string, RemoteWatchEntry>();
let cleanupRegistered = false;

function disposeEntry(entry: RemoteWatchEntry, invalidate: boolean): void {
  if (entry.disposed) return;
  entry.disposed = true;
  try { entry.unsubMsg?.(); } catch { /* best-effort */ }
  try { entry.unsubStore?.(); } catch { /* best-effort */ }
  try { entry.acquired?.release(); } catch { /* best-effort */ }
  entry.unsubMsg = null;
  entry.unsubStore = null;
  entry.acquired = null;
  if (invalidate && getOpcAppBridge().getActiveServerId?.() !== entry.serverId) {
    invalidateOpcRemoteServerSnapshot(entry.serverId);
  }
}

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    for (const entry of [...activeWatches.values()]) {
      disposeEntry(entry, false);
    }
    activeWatches.clear();
  });
}

function fetchSubSessionsSnapshot(entry: RemoteWatchEntry): void {
  if (entry.disposed) return;
  if (isOpcServerRuntimeOnline(entry.serverId) === false) return;
  const fetchSub = getOpcAppBridge().fetchRemoteServerSubSessions;
  if (!fetchSub) return;

  const token = beginOpcRemoteSubSnapshot(entry.serverId);
  void fetchSub(entry.serverId)
    .then((rows) => {
      if (entry.disposed || !Array.isArray(rows)) {
        abortOpcRemoteSnapshot(token);
        return;
      }
      commitOpcRemoteSubSessionSnapshot(
        token,
        rows.map((r) => ({ sessionName: r.sessionName, state: r.state ?? null })),
      );
    })
    .catch(() => {
      abortOpcRemoteSnapshot(token);
    });
}

function refreshRemoteServer(entry: RemoteWatchEntry): void {
  if (entry.disposed) return;
  if (isOpcServerRuntimeOnline(entry.serverId) === false) return;

  entry.lastRefreshedEpoch = getOpcServerRuntimeEpoch(entry.serverId);

  try {
    if (entry.acquired?.ws?.connected !== false) {
      entry.acquired?.ws?.requestSessionList?.();
    }
  } catch { /* best-effort */ }

  const bridge = getOpcAppBridge();
  if (bridge.fetchRemoteServerSessions) {
    const mainToken = beginOpcRemoteMainSnapshot(entry.serverId);
    void bridge.fetchRemoteServerSessions(entry.serverId)
      .then((rows) => {
        if (entry.disposed || !Array.isArray(rows)) {
          abortOpcRemoteSnapshot(mainToken);
          return;
        }
        commitOpcRemoteMainSessionSnapshot(
          mainToken,
          rows.map((r) => ({ name: r.name, state: r.state })),
        );
      })
      .catch(() => {
        abortOpcRemoteSnapshot(mainToken);
      });
  }

  fetchSubSessionsSnapshot(entry);
}

function ensureWsAttached(entry: RemoteWatchEntry): void {
  if (entry.disposed || entry.acquired || entry.acquiring) return;
  const acquireFn = getOpcAppBridge().acquireServerWs;
  if (!acquireFn) return;
  entry.acquiring = true;
  void acquireFn(entry.serverId)
    .then((acquired) => {
      entry.acquiring = false;
      if (entry.disposed || !acquired.ws) {
        try { acquired.release(); } catch { /* best-effort */ }
        return;
      }
      entry.acquired = acquired;
      entry.unsubMsg = acquired.ws.onMessage((msg) => {
        if (entry.disposed) return;
        const { needsRefresh } = applyOpcRemoteServerMessage(entry.serverId, msg);
        if (needsRefresh && entry.lastRefreshedEpoch !== getOpcServerRuntimeEpoch(entry.serverId)) {
          refreshRemoteServer(entry);
        }
      });
      // Reconcile both main and sub-sessions once the WS listener is attached
      // so no event between initial mount and listener install can be missed.
      if (isOpcServerRuntimeOnline(entry.serverId) !== false) {
        try { acquired.ws.requestSessionList?.(); } catch { /* best-effort */ }
        fetchSubSessionsSnapshot(entry);
      }
    })
    .catch(() => {
      entry.acquiring = false;
    });
}

function acquireWatch(serverId: string): () => void {
  ensureCleanup();
  const cleanId = serverId.trim();
  if (!cleanId) return () => {};

  let entry = activeWatches.get(cleanId);
  if (!entry) {
    entry = {
      serverId: cleanId,
      refs: 0,
      disposed: false,
      acquired: null,
      unsubMsg: null,
      unsubStore: null,
      lastRefreshedEpoch: -1,
      acquiring: false,
    };
    activeWatches.set(cleanId, entry);

    const watch = entry;
    watch.unsubStore = subscribeOpcSessionRuntimes(() => {
      if (watch.disposed) return;
      if (isOpcServerRuntimeOnline(watch.serverId) === false) return;
      const currentEpoch = getOpcServerRuntimeEpoch(watch.serverId);
      const missingSnapshot = !isOpcServerRuntimeListKnown(watch.serverId)
        || !isOpcServerRuntimeSubListKnown(watch.serverId);
      if (currentEpoch !== watch.lastRefreshedEpoch && missingSnapshot) {
        ensureWsAttached(watch);
        refreshRemoteServer(watch);
      }
    });

    ensureWsAttached(watch);
    if (isOpcServerRuntimeOnline(cleanId) !== false) {
      refreshRemoteServer(watch);
    } else {
      watch.lastRefreshedEpoch = getOpcServerRuntimeEpoch(cleanId);
    }
  }

  entry.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = activeWatches.get(cleanId);
    if (!current) return;
    current.refs -= 1;
    if (current.refs <= 0) {
      activeWatches.delete(cleanId);
      disposeEntry(current, true);
    }
  };
}

/**
 * Subscribe to live runtime updates for the remote servers currently targeted by
 * visible active dispatches.
 */
export function useOpcRemoteServerRuntimes(remoteServerIds: readonly string[]): void {
  const key = [...new Set(remoteServerIds.map((s) => s.trim()).filter(Boolean))].sort().join('\0');
  useEffect(() => {
    if (!key) return;
    const ids = key.split('\0').filter(Boolean);
    const releases = ids.map((sid) => acquireWatch(sid));
    return () => {
      for (const release of releases) release();
    };
  }, [key]);
}

export function __resetOpcRemoteRuntimeWatcherForTests(): void {
  for (const entry of [...activeWatches.values()]) {
    disposeEntry(entry, false);
  }
  activeWatches.clear();
}
