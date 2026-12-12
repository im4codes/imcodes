import { WsClient } from './ws-client.js';
import {
  doesPendingCloseScopeMatchAuthUser,
  listPendingMachineTerminalCloseBucketsForAuthUser,
  readPendingMachineTerminalCloses,
  removePendingMachineTerminalClose,
  resolveMachineTerminalAccountScope,
} from './controlled-node-terminal.js';

export interface PendingCloseWsLike {
  readonly connected: boolean;
  readonly connecting?: boolean;
  connect(): void;
  disconnect(): void;
  closeMachineTerminal(terminalId: string, reason?: string): boolean;
  consumeFlushedMachineTerminalCloseIds?: () => string[];
  onSessionMessage(
    session: string,
    fn: (msg: { type: string; event?: unknown; reason?: unknown }) => void,
  ): () => void;
}

interface DelivererEntry {
  key: string;
  serverId: string;
  accountScope: string;
  authUserId: string | null;
  ws: PendingCloseWsLike;
  cleanup: () => void;
}

const MAX_PENDING_CLOSE_DELIVERERS = 16;
const PENDING_CLOSE_DELIVERER_TTL_MS = 15 * 60 * 1000;

const deliverers = new Map<string, DelivererEntry>();
const activeAppWsByKey = new Map<string, { ws: PendingCloseWsLike; authUserId: string | null }>();

function makeDelivererKey(serverId: string, accountScope: string): string {
  return `${accountScope}\0${serverId}`;
}

function flushPendingClosesWithWs(params: {
  ws: PendingCloseWsLike;
  serverId: string;
  accountScope: string;
}): number {
  const { ws, serverId, accountScope } = params;
  const alreadyFlushed = typeof ws.consumeFlushedMachineTerminalCloseIds === 'function'
    ? ws.consumeFlushedMachineTerminalCloseIds()
    : [];
  for (const terminalId of alreadyFlushed) {
    removePendingMachineTerminalClose({ terminalId, serverId, accountScope });
  }
  const pending = readPendingMachineTerminalCloses({ serverId, accountScope });
  if (pending.length === 0) return 0;
  if (!ws.connected) return pending.length;
  let remaining = 0;
  for (const item of pending) {
    if (ws.closeMachineTerminal(item.terminalId, item.reason)) {
      removePendingMachineTerminalClose({
        terminalId: item.terminalId,
        serverId,
        accountScope,
      });
    } else {
      remaining += 1;
    }
  }
  return remaining;
}

function disposeDeliverer(key: string, disconnectWs = true): void {
  const entry = deliverers.get(key);
  if (!entry) return;
  deliverers.delete(key);
  entry.cleanup();
  if (disconnectWs) {
    try {
      entry.ws.disconnect();
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Hand off an offline MachineTerminalSession WebSocket when the panel/tab unmounts with
 * undelivered resumable CLOSE intents, so recovery delivers CLOSE even if no terminal panel
 * is ever reopened. Bounded per (accountScope, serverId), isolated per account, and auto-tears
 * down on flush completion, auth rejection, logout, or TTL expiry.
 */
export function handoffWsForPendingMachineTerminalCloses(params: {
  ws: PendingCloseWsLike;
  serverId: string;
  accountScope: string;
  authUserId?: string | null;
}): boolean {
  const { ws, serverId, accountScope } = params;
  const authUserId = params.authUserId ?? null;
  const key = makeDelivererKey(serverId, accountScope);
  const existingRemaining = readPendingMachineTerminalCloses({ serverId, accountScope });
  if (existingRemaining.length === 0) {
    ws.disconnect();
    return false;
  }

  // If App already holds a live connected WS for this exact (serverId, accountScope),
  // deliver immediately on that connection and tear down the panel socket.
  const activeApp = activeAppWsByKey.get(key);
  if (activeApp && activeApp.ws.connected && activeApp.ws !== ws) {
    const rem = flushPendingClosesWithWs({ ws: activeApp.ws, serverId, accountScope });
    if (rem === 0) {
      disposeDeliverer(key, true);
      ws.disconnect();
      return false;
    }
  }

  const prev = deliverers.get(key);
  if (prev) {
    disposeDeliverer(key, prev.ws !== ws);
  }
  while (deliverers.size >= MAX_PENDING_CLOSE_DELIVERERS) {
    const oldestKey = deliverers.keys().next().value;
    if (!oldestKey) break;
    disposeDeliverer(oldestKey, true);
  }

  let settled = false;
  const attemptFlushOrDone = () => {
    if (settled) return;
    const rem = flushPendingClosesWithWs({ ws, serverId, accountScope });
    if (rem === 0) {
      settled = true;
      disposeDeliverer(key, true);
    }
  };

  const unsubSession = ws.onSessionMessage('*', (msg) => {
    if (settled || msg.type !== 'session.event') return;
    if (msg.event === 'connected') {
      attemptFlushOrDone();
      return;
    }
    if (msg.event === 'connect_error' && (msg.reason === 'ws_auth_401' || msg.reason === 'ws_auth_403')) {
      settled = true;
      disposeDeliverer(key, true);
    }
  });

  const handleOnline = () => {
    if (settled) return;
    const pending = readPendingMachineTerminalCloses({ serverId, accountScope });
    if (pending.length === 0) {
      settled = true;
      disposeDeliverer(key, true);
      return;
    }
    if (ws.connected) {
      attemptFlushOrDone();
      return;
    }
    if (!ws.connecting) {
      ws.connect();
      attemptFlushOrDone();
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('online', handleOnline);
    window.addEventListener('pageshow', handleOnline);
  }

  const ttlTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    disposeDeliverer(key, true);
  }, PENDING_CLOSE_DELIVERER_TTL_MS);

  deliverers.set(key, {
    key,
    serverId,
    accountScope,
    authUserId,
    ws,
    cleanup: () => {
      clearTimeout(ttlTimer);
      unsubSession();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('pageshow', handleOnline);
      }
    },
  });

  if (ws.connected) {
    attemptFlushOrDone();
  }
  return true;
}

/**
 * Registers the App-level WsClient so reconnect/online events flush matching pending closes
 * directly on the active connection and dispatch bounded transient delivery for any other
 * servers under the same authenticated account.
 */
export function registerAppWsForPendingMachineTerminalCloses(params: {
  ws: PendingCloseWsLike;
  serverId: string;
  authUserId: string | null;
  accountUserId?: string | null;
  baseUrl: string;
  createWs?: (serverId: string, accountUserId: string | null) => PendingCloseWsLike;
}): () => void {
  const { ws, serverId, authUserId, baseUrl, createWs } = params;
  const accountUserId = params.accountUserId ?? null;
  const accountScope = resolveMachineTerminalAccountScope(accountUserId, authUserId);
  const activeKey = makeDelivererKey(serverId, accountScope);
  const entry = { ws, authUserId };
  activeAppWsByKey.set(activeKey, entry);

  const drain = () => {
    if (activeAppWsByKey.get(activeKey) !== entry) return;
    if (ws.connected) {
      const rem = flushPendingClosesWithWs({ ws, serverId, accountScope });
      if (rem === 0) {
        disposeDeliverer(activeKey, true);
      }
    }
    const buckets = listPendingMachineTerminalCloseBucketsForAuthUser(authUserId);
    for (const bucket of buckets) {
      const bucketKey = makeDelivererKey(bucket.serverId, bucket.accountScope);
      if (bucketKey === activeKey) continue;
      if (deliverers.has(bucketKey)) continue;
      const transientWs = createWs
        ? createWs(bucket.serverId, bucket.accountUserId)
        : new WsClient(baseUrl, bucket.serverId, { accountUserId: bucket.accountUserId });
      const retained = handoffWsForPendingMachineTerminalCloses({
        ws: transientWs,
        serverId: bucket.serverId,
        accountScope: bucket.accountScope,
        authUserId,
      });
      if (retained && !transientWs.connected && !transientWs.connecting) {
        transientWs.connect();
      }
    }
  };

  const unsub = ws.onSessionMessage('*', (msg) => {
    if (msg.type === 'session.event' && msg.event === 'connected') {
      drain();
    }
  });
  const onOnline = () => {
    drain();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
  }

  drain();

  return () => {
    unsub();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
    }
    if (activeAppWsByKey.get(activeKey) === entry) {
      activeAppWsByKey.delete(activeKey);
    }
  };
}

/** Dispose any retained close-only socket once another caller has flushed all pending closes. */
export function disposePendingCloseDelivererIfEmpty(serverId: string, accountScope: string): void {
  if (readPendingMachineTerminalCloses({ serverId, accountScope }).length === 0) {
    disposeDeliverer(makeDelivererKey(serverId, accountScope), true);
  }
}

/** Tear down pending-close deliverers (on logout / account change or test cleanup). */
export function clearPendingMachineTerminalCloseDeliverers(authUserId?: string | null): void {
  for (const [key, entry] of [...deliverers]) {
    if (authUserId === undefined || doesPendingCloseScopeMatchAuthUser(entry.accountScope, authUserId)) {
      disposeDeliverer(key, true);
    }
  }
}
