import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  AGENT_AVAILABILITY_MSG,
  AGENT_INSTALL_STAGE,
  AGENT_INSTALL_STATUS,
  validateSessionInstallAgentProgressMessage,
  type AgentAvailabilityMap,
  type AgentInstallStage,
  type AgentInstallStatus,
} from '@shared/agent-availability.js';
import type { SessionAgentType } from '@shared/agent-types.js';
import type { WsClient } from '../ws-client.js';

export interface AgentInstallState {
  status: AgentInstallStatus;
  stage: AgentInstallStage;
  percent?: number;
  detail?: string;
  error?: string;
  updatedAt: number;
}

interface AvailabilityStoreEntry {
  agents: AgentAvailabilityMap | null;
  checkedAt: number;
  lastRequestedAt: number;
  detecting: boolean;
  installStates: Partial<Record<string, AgentInstallState>>;
  subscribers: Set<() => void>;
}

const DEFAULT_STALE_MS = 60_000;
const wsAvailabilityStore = new WeakMap<object, AvailabilityStoreEntry>();

function getOrCreateStore(ws: WsClient): AvailabilityStoreEntry {
  let entry = wsAvailabilityStore.get(ws);
  if (!entry) {
    entry = {
      agents: null,
      checkedAt: 0,
      lastRequestedAt: 0,
      detecting: false,
      installStates: {},
      subscribers: new Set(),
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

export interface UseAgentAvailabilityOptions {
  enabled?: boolean;
  staleMs?: number;
}

export interface UseAgentAvailabilityResult {
  availability: AgentAvailabilityMap | null;
  detecting: boolean;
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
  const [, setTick] = useState(0);
  const bump = useCallback(() => setTick((v) => v + 1), []);

  const store = ws ? getOrCreateStore(ws) : null;

  useEffect(() => {
    if (!ws || !store) return;
    store.subscribers.add(bump);

    const unsub = typeof ws.onMessage === 'function'
      ? ws.onMessage((msg) => {
          if (msg.type === AGENT_AVAILABILITY_MSG.RESULT) {
            if (typeof msg.checkedAt === 'number' && msg.checkedAt < store.checkedAt) {
              return;
            }
            if (typeof msg.checkedAt === 'number') {
              store.checkedAt = msg.checkedAt;
            }
            const nextAgents = msg.agents ?? {};
            store.agents = nextAgents;
            store.detecting = false;
            // Clear completed or stale install states once availability confirms installed.
            for (const [agentId, entry] of Object.entries(nextAgents)) {
              if (entry?.installed) {
                delete store.installStates[agentId];
              }
            }
            notifyStore(store);
            return;
          }
          if (msg.type === AGENT_AVAILABILITY_MSG.INSTALL_PROGRESS) {
            const parsed = validateSessionInstallAgentProgressMessage(msg);
            if (!parsed) return;
            const prev = store.installStates[parsed.agentId];
            if (prev && parsed.updatedAt < prev.updatedAt) {
              return;
            }
            if (parsed.status === AGENT_INSTALL_STATUS.INSTALLED && store.agents?.[parsed.agentId]?.installed) {
              delete store.installStates[parsed.agentId];
            } else {
              store.installStates[parsed.agentId] = {
                status: parsed.status,
                stage: parsed.stage,
                ...(parsed.percent !== undefined ? { percent: parsed.percent } : {}),
                ...(parsed.detail ? { detail: parsed.detail } : {}),
                ...(parsed.error ? { error: parsed.error } : {}),
                updatedAt: parsed.updatedAt,
              };
            }
            notifyStore(store);
          }
        })
      : undefined;

    if (enabled && typeof ws.detectAgents === 'function') {
      const now = Date.now();
      const isStale = store.agents === null
        ? (now - store.lastRequestedAt > staleMs)
        : (now - Math.max(store.checkedAt, store.lastRequestedAt) > staleMs);
      if (isStale) {
        store.lastRequestedAt = now;
        store.detecting = true;
        notifyStore(store);
        try {
          ws.detectAgents(false);
        } catch {
          store.detecting = false;
          notifyStore(store);
        }
      }
    }

    return () => {
      store.subscribers.delete(bump);
      unsub?.();
    };
  }, [ws, store, enabled, staleMs, bump]);

  const refresh = useCallback((forceRefresh = true) => {
    if (!ws || !store || typeof ws.detectAgents !== 'function') return;
    store.lastRequestedAt = Date.now();
    store.detecting = true;
    notifyStore(store);
    try {
      ws.detectAgents(forceRefresh);
    } catch {
      store.detecting = false;
      notifyStore(store);
    }
  }, [ws, store]);

  const installAgent = useCallback((agentId: SessionAgentType) => {
    if (!ws || !store || typeof ws.installAgent !== 'function') return;
    if (store.installStates[agentId]?.status === AGENT_INSTALL_STATUS.RUNNING) {
      return;
    }
    const now = Date.now();
    store.installStates[agentId] = {
      status: AGENT_INSTALL_STATUS.RUNNING,
      stage: AGENT_INSTALL_STAGE.STARTING,
      updatedAt: now,
    };
    notifyStore(store);
    try {
      ws.installAgent(agentId);
    } catch (err) {
      store.installStates[agentId] = {
        status: AGENT_INSTALL_STATUS.FAILED,
        stage: AGENT_INSTALL_STAGE.FAILED,
        error: err instanceof Error ? err.message : String(err),
        updatedAt: Date.now(),
      };
      notifyStore(store);
    }
  }, [ws, store]);

  return {
    availability: store?.agents ?? null,
    detecting: store?.detecting ?? false,
    installStates: store?.installStates ?? {},
    refresh,
    installAgent,
  };
}
