import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  validateSessionInstallAgentProgressMessage,
  type AgentAvailabilityMap,
  type AgentInstallStage,
  type AgentInstallStatus,
} from '@shared/agent-availability.js';
import { MSG_DAEMON_OFFLINE, MSG_DAEMON_ONLINE } from '@shared/ack-protocol.js';
import type { SessionAgentType } from '@shared/agent-types.js';
import type { WsClient } from '../ws-client.js';

export type AgentInstallClientErrorCode = 'unauthorized' | 'rejected' | 'offline' | 'ack_timeout';

export interface AgentInstallState {
  status: AgentInstallStatus;
  stage: AgentInstallStage;
  percent?: number;
  detail?: string;
  error?: string;
  errorCode?: AgentInstallClientErrorCode;
  /** Daemon-reported wall-clock timestamp; compared only against prior remote timestamps, never client Date.now(). */
  remoteUpdatedAt?: number;
  updatedAt: number;
  /** True after user clicked Install until first remote progress/error frame arrives. */
  awaitingRemoteAck?: boolean;
  /** Monotonic store.detectSeq when local request was sent or last remote running snapshot was seen. */
  detectSeqSnapshot: number;
}

interface AvailabilityStoreEntry {
  agents: AgentAvailabilityMap | null;
  checkedAt: number;
  lastRequestedAt: number;
  detectSeq: number;
  resultSeq: number;
  detecting: boolean;
  lastProbeFailed: boolean;
  detectTimer: ReturnType<typeof setTimeout> | null;
  installStates: Partial<Record<string, AgentInstallState>>;
  ackTimers: Map<string, ReturnType<typeof setTimeout>>;
  needsInstallSync: boolean;
  subscribers: Set<() => void>;
  wsUnsub: (() => void) | null;
}

const DEFAULT_STALE_MS = 60_000;
const DEFAULT_DETECT_TIMEOUT_MS = 10_000;
const DEFAULT_INSTALL_ACK_TIMEOUT_MS = 15_000;
const wsAvailabilityStore = new WeakMap<object, AvailabilityStoreEntry>();

function getOrCreateStore(ws: WsClient): AvailabilityStoreEntry {
  let entry = wsAvailabilityStore.get(ws);
  if (!entry) {
    entry = {
      agents: null,
      checkedAt: 0,
      lastRequestedAt: 0,
      detectSeq: 0,
      resultSeq: 0,
      detecting: false,
      lastProbeFailed: false,
      detectTimer: null,
      installStates: {},
      ackTimers: new Map(),
      needsInstallSync: false,
      subscribers: new Set(),
      wsUnsub: null,
    };
    wsAvailabilityStore.set(ws, entry);
  }
  return entry;
}

function notifyStore(entry: AvailabilityStoreEntry): void {
  for (const listener of entry.subscribers) {
    listener();
  }
}

function clearDetectTimer(store: AvailabilityStoreEntry): void {
  if (store.detectTimer) {
    clearTimeout(store.detectTimer);
    store.detectTimer = null;
  }
}

function clearAckTimer(store: AvailabilityStoreEntry, agentId: string): void {
  const timer = store.ackTimers.get(agentId);
  if (timer) {
    clearTimeout(timer);
    store.ackTimers.delete(agentId);
  }
}

function clearInstallState(store: AvailabilityStoreEntry, agentId: string): void {
  clearAckTimer(store, agentId);
  delete store.installStates[agentId];
}

function hasActiveRunningInstall(store: AvailabilityStoreEntry): boolean {
  return Object.values(store.installStates).some((s) => s?.status === AGENT_INSTALL_STATUS.RUNNING);
}

function cleanupWsSubscriptionIfIdle(store: AvailabilityStoreEntry): void {
  if (
    store.subscribers.size === 0
    && !hasActiveRunningInstall(store)
    && !store.detecting
    && !store.needsInstallSync
    && store.wsUnsub
  ) {
    const unsub = store.wsUnsub;
    store.wsUnsub = null;
    unsub();
  }
}

function markInstallFailed(
  store: AvailabilityStoreEntry,
  agentId: string,
  opts: {
    error?: string;
    errorCode?: AgentInstallClientErrorCode;
    detectSeqSnapshot?: number;
  } = {},
): void {
  clearAckTimer(store, agentId);
  const prev = store.installStates[agentId];
  store.installStates[agentId] = {
    status: AGENT_INSTALL_STATUS.FAILED,
    stage: AGENT_INSTALL_STAGE.FAILED,
    ...(opts.error ? { error: opts.error } : {}),
    ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
    ...(prev?.remoteUpdatedAt !== undefined ? { remoteUpdatedAt: prev.remoteUpdatedAt } : {}),
    updatedAt: Date.now(),
    detectSeqSnapshot: opts.detectSeqSnapshot ?? store.detectSeq,
  };
}

function failUnackedInstalls(
  store: AvailabilityStoreEntry,
  opts: { error?: string; errorCode?: AgentInstallClientErrorCode; targetAgentId?: string } = {},
): boolean {
  let changed = false;
  for (const [agentId, state] of Object.entries(store.installStates)) {
    if (!state || state.status !== AGENT_INSTALL_STATUS.RUNNING || !state.awaitingRemoteAck) continue;
    if (opts.targetAgentId && agentId !== opts.targetAgentId) continue;
    markInstallFailed(store, agentId, {
      ...(opts.error ? { error: opts.error } : {}),
      ...(opts.errorCode ? { errorCode: opts.errorCode } : {}),
      detectSeqSnapshot: state.detectSeqSnapshot,
    });
    changed = true;
  }
  return changed;
}

function requestDetect(store: AvailabilityStoreEntry, ws: WsClient, forceRefresh: boolean): void {
  if (typeof ws.detectAgents !== 'function') return;
  store.detectSeq += 1;
  store.lastRequestedAt = Date.now();
  store.detecting = true;
  store.lastProbeFailed = false;
  store.needsInstallSync = false;
  clearDetectTimer(store);
  store.detectTimer = setTimeout(() => {
    store.detectTimer = null;
    if (!store.detecting) return;
    store.detecting = false;
    store.lastProbeFailed = true;
    notifyStore(store);
    cleanupWsSubscriptionIfIdle(store);
  }, DEFAULT_DETECT_TIMEOUT_MS);
  notifyStore(store);
  try {
    ws.detectAgents(forceRefresh);
  } catch {
    clearDetectTimer(store);
    store.detecting = false;
    store.lastProbeFailed = true;
    notifyStore(store);
  }
}

function ensureWsSubscription(store: AvailabilityStoreEntry, ws: WsClient): void {
  if (store.wsUnsub || typeof ws.onMessage !== 'function') return;
  store.wsUnsub = ws.onMessage((msg) => {
    if (msg.type === AGENT_AVAILABILITY_MSG.RESULT) {
      if (typeof msg.checkedAt === 'number' && msg.checkedAt < store.checkedAt) {
        return;
      }
      if (typeof msg.checkedAt === 'number') {
        store.checkedAt = msg.checkedAt;
      }
      const nextAgents = msg.agents ?? {};
      store.agents = nextAgents;
      store.resultSeq += 1;
      clearDetectTimer(store);
      store.detecting = false;
      store.lastProbeFailed = false;
      store.needsInstallSync = false;

      for (const [agentId, state] of Object.entries(store.installStates)) {
        if (!state) continue;
        const entry = nextAgents[agentId];
        // Authoritative capability check: clear completed, non-installable, or legacy-daemon states.
        if (!entry || entry.installed === true || entry.installable !== true) {
          clearInstallState(store, agentId);
          continue;
        }
        // Reconcile lost terminal state when a newer DETECT round completes without an active snapshot.
        if (
          state.status === AGENT_INSTALL_STATUS.RUNNING
          && store.detectSeq > state.detectSeqSnapshot
        ) {
          markInstallFailed(store, agentId, { detectSeqSnapshot: store.detectSeq });
        }
      }
      notifyStore(store);
      cleanupWsSubscriptionIfIdle(store);
      return;
    }

    if (msg.type === AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS) {
      const parsed = validateSessionInstallAgentProgressMessage(msg);
      if (!parsed) return;
      const prev = store.installStates[parsed.agentId];
      // Never compare remote daemon timestamps to local browser Date.now(); compare remote-to-remote only.
      if (prev?.remoteUpdatedAt !== undefined && parsed.updatedAt < prev.remoteUpdatedAt) {
        return;
      }
      clearAckTimer(store, parsed.agentId);
      if (parsed.status === AGENT_INSTALL_STATUS.INSTALLED && store.agents?.[parsed.agentId]?.installed) {
        clearInstallState(store, parsed.agentId);
      } else {
        store.installStates[parsed.agentId] = {
          status: parsed.status,
          stage: parsed.stage,
          ...(parsed.percent !== undefined ? { percent: parsed.percent } : {}),
          ...(parsed.detail ? { detail: parsed.detail } : {}),
          ...(parsed.error ? { error: parsed.error } : {}),
          remoteUpdatedAt: parsed.updatedAt,
          updatedAt: parsed.updatedAt,
          awaitingRemoteAck: false,
          detectSeqSnapshot: store.detectSeq,
        };
      }
      notifyStore(store);
      cleanupWsSubscriptionIfIdle(store);
      return;
    }

    if (msg.type === 'error' && msg.originalType === AGENT_AVAILABILITY_MSG.INSTALL) {
      const errorCode: AgentInstallClientErrorCode = msg.code === 'unauthorized' ? 'unauthorized' : 'rejected';
      if (failUnackedInstalls(store, { error: msg.message, errorCode, targetAgentId: msg.agentId })) {
        notifyStore(store);
        cleanupWsSubscriptionIfIdle(store);
      }
      return;
    }

    if (msg.type === MSG_DAEMON_OFFLINE) {
      let changed = failUnackedInstalls(store, { errorCode: 'offline' });
      if (store.detecting) {
        clearDetectTimer(store);
        store.detecting = false;
        store.lastProbeFailed = true;
        changed = true;
      }
      if (hasActiveRunningInstall(store)) {
        store.needsInstallSync = true;
        changed = true;
      }
      if (changed) notifyStore(store);
      cleanupWsSubscriptionIfIdle(store);
      return;
    }

    if (msg.type === MSG_DAEMON_ONLINE) {
      if (store.subscribers.size > 0 && (store.needsInstallSync || hasActiveRunningInstall(store))) {
        requestDetect(store, ws, true);
      }
    }
  });
}

export interface UseAgentAvailabilityOptions {
  enabled?: boolean;
  staleMs?: number;
  ackTimeoutMs?: number;
}

export interface UseAgentAvailabilityResult {
  availability: AgentAvailabilityMap | null;
  detecting: boolean;
  probeFailed: boolean;
  installStates: Partial<Record<string, AgentInstallState>>;
  refresh: (forceRefresh?: boolean) => void;
  installAgent: (agentId: SessionAgentType) => void;
}

export function useAgentAvailability(
  ws: WsClient | null | undefined,
  options: UseAgentAvailabilityOptions = {},
): UseAgentAvailabilityResult {
  const enabled = options.enabled ?? true;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_INSTALL_ACK_TIMEOUT_MS;
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick((v) => v + 1), []);

  const store = ws ? getOrCreateStore(ws) : null;
  const isConnected = ws ? ws.connected !== false : false;
  const prevConnectedRef = useRef<boolean>(isConnected);

  useEffect(() => {
    if (!ws || !store) return;
    store.subscribers.add(bump);
    ensureWsSubscription(store, ws);

    if (enabled && typeof ws.detectAgents === 'function') {
      const now = Date.now();
      const needsSync = store.needsInstallSync || hasActiveRunningInstall(store);
      const isStale = store.agents === null
        ? (store.lastRequestedAt === 0 || now - store.lastRequestedAt > staleMs)
        : (now - Math.max(store.checkedAt, store.lastRequestedAt) > staleMs);
      if (needsSync && ws.connected !== false && !store.detecting) {
        requestDetect(store, ws, true);
      } else if (isStale) {
        requestDetect(store, ws, false);
      }
    }

    return () => {
      store.subscribers.delete(bump);
      if (store.subscribers.size === 0) {
        // Keep persistent ws subscription alive while an install/probe is active,
        // and mark for forced resync on next open in case the socket drops frames while closed.
        if (store.detecting || hasActiveRunningInstall(store)) {
          store.needsInstallSync = true;
          store.detecting = false;
        }
        cleanupWsSubscriptionIfIdle(store);
      }
    };
  }, [ws, store, enabled, staleMs, bump]);

  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = isConnected;
    if (!ws || !store) return;

    if (!isConnected) {
      let changed = failUnackedInstalls(store, { errorCode: 'offline' });
      if (store.detecting) {
        clearDetectTimer(store);
        store.detecting = false;
        store.lastProbeFailed = true;
        changed = true;
      }
      if (hasActiveRunningInstall(store)) {
        store.needsInstallSync = true;
        changed = true;
      }
      if (changed) notifyStore(store);
      return;
    }

    if (enabled && !wasConnected && isConnected && (store.needsInstallSync || hasActiveRunningInstall(store))) {
      requestDetect(store, ws, true);
    }
  }, [ws, store, enabled, isConnected]);

  const refresh = useCallback((forceRefresh = true) => {
    if (!ws || !store) return;
    ensureWsSubscription(store, ws);
    requestDetect(store, ws, forceRefresh);
  }, [ws, store]);

  const installAgent = useCallback((agentId: SessionAgentType) => {
    if (!ws || !store || typeof ws.installAgent !== 'function') return;
    if (store.agents && store.agents[agentId]?.installable !== true) return;
    if (store.installStates[agentId]?.status === AGENT_INSTALL_STATUS.RUNNING) {
      return;
    }
    ensureWsSubscription(store, ws);

    const sentSeq = store.detectSeq;
    clearAckTimer(store, agentId);
    store.installStates[agentId] = {
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.STARTING,
      updatedAt: Date.now(),
      awaitingRemoteAck: true,
      detectSeqSnapshot: sentSeq,
    };

    if (ackTimeoutMs > 0) {
      const timer = setTimeout(() => {
        store.ackTimers.delete(agentId);
        const cur = store.installStates[agentId];
        if (cur?.status === AGENT_INSTALL_STATUS.RUNNING && cur.awaitingRemoteAck) {
          if (store.subscribers.size === 0) {
            store.needsInstallSync = true;
          }
          markInstallFailed(store, agentId, {
            errorCode: 'ack_timeout',
            detectSeqSnapshot: cur.detectSeqSnapshot,
          });
          notifyStore(store);
          cleanupWsSubscriptionIfIdle(store);
        }
      }, ackTimeoutMs);
      store.ackTimers.set(agentId, timer);
    }
    notifyStore(store);

    try {
      const sent = ws.installAgent(agentId);
      if (sent === false) {
        markInstallFailed(store, agentId, {
          errorCode: 'offline',
          detectSeqSnapshot: sentSeq,
        });
        notifyStore(store);
        cleanupWsSubscriptionIfIdle(store);
      }
    } catch (err) {
      markInstallFailed(store, agentId, {
        error: err instanceof Error ? err.message : String(err),
        detectSeqSnapshot: sentSeq,
      });
      notifyStore(store);
      cleanupWsSubscriptionIfIdle(store);
    }
  }, [ws, store, ackTimeoutMs]);

  return {
    availability: store?.agents ?? null,
    detecting: store?.detecting ?? false,
    probeFailed: store?.lastProbeFailed ?? false,
    installStates: store?.installStates ?? {},
    refresh,
    installAgent,
  };
}

/**
 * Imperatively probe live agent availability for a specific connected WS.
 * - Never returns stale cached availability after disconnect, error, or timeout.
 * - Defaults to `force: true` so activation always validates live login state.
 * - Coalesces onto an already in-flight probe without sending a duplicate request.
 */
export function probeAgentAvailability(
  ws: WsClient | null | undefined,
  options?: { force?: boolean; timeoutMs?: number },
): Promise<AgentAvailabilityMap | null> {
  if (!ws || ws.connected === false) return Promise.resolve(null);
  const store = getOrCreateStore(ws);
  const force = options?.force !== false;
  if (!force && store.agents && Date.now() - store.checkedAt <= DEFAULT_STALE_MS) {
    return Promise.resolve(store.agents);
  }
  if (typeof ws.detectAgents !== 'function') {
    return Promise.resolve(store.agents ?? null);
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS;
  const startResultSeq = store.resultSeq;
  return new Promise<AgentAvailabilityMap | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: AgentAvailabilityMap | null) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      store.subscribers.delete(onChange);
      cleanupWsSubscriptionIfIdle(store);
      resolve(result);
    };
    const onChange = () => {
      if (ws.connected === false) {
        finish(null);
        return;
      }
      if (!store.detecting) {
        finish(store.resultSeq > startResultSeq ? (store.agents ?? null) : null);
      }
    };
    store.subscribers.add(onChange);
    ensureWsSubscription(store, ws);
    timer = setTimeout(() => {
      finish(null);
    }, timeoutMs);
    if (!store.detecting) {
      requestDetect(store, ws, force);
    }
  });
}
