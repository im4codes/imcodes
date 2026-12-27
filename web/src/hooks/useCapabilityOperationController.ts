import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  CAPABILITY_CONFIRMATION_DECISION,
  CAPABILITY_INSTALL_STATE,
  isCapabilityInstallCancellable,
  isCapabilityInstallTerminal,
} from '@shared/capability-management.js';
import {
  cancelCapabilityOperation,
  decideCapabilityOperation,
  getCapabilityOperation,
  listCapabilities,
  type CapabilityOperationView,
} from '../api/capabilities.js';
import {
  setCapabilityOperationSnapshot,
  setCapabilityOperationSnapshots,
  useCapabilityOperationSnapshot,
} from '../capability-operation-store.js';

const STATUS_POLL_MS = 2_000;
const DISCOVERY_POLL_MS = 4_000;
const STORAGE_PREFIX = 'imcodes_capability_last_operation_v2:';
const DISMISSED_STORAGE_PREFIX = 'imcodes_capability_dismissed_operations_v1:';
const MAX_DISMISSED_OPERATIONS = 50;

function storageKey(serverId: string): string {
  return `${STORAGE_PREFIX}${serverId}`;
}

function dismissedStorageKey(serverId: string): string {
  return `${DISMISSED_STORAGE_PREFIX}${serverId}`;
}

function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (private mode / quota exceeded).
  }
}

function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors (private mode).
  }
}

function isOperationTerminal(operation: Pick<CapabilityOperationView, 'terminal' | 'state'>): boolean {
  return Boolean(operation.terminal) || isCapabilityInstallTerminal(operation.state);
}

function loadDismissedMap(serverId: string): Map<string, number> {
  const map = new Map<string, number>();
  const raw = safeGetItem(dismissedStorageKey(serverId));
  if (!raw) return map;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
    for (const [id, revision] of Object.entries(parsed as Record<string, unknown>)) {
      if (id && typeof revision === 'number' && Number.isFinite(revision)) {
        map.set(id, revision);
      }
    }
    while (map.size > MAX_DISMISSED_OPERATIONS) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  } catch {
    // Corrupted JSON — degrade cleanly to empty dismissed set.
  }
  return map;
}

function persistDismissedMap(serverId: string, map: Map<string, number>): void {
  while (map.size > MAX_DISMISSED_OPERATIONS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  const obj: Record<string, number> = {};
  for (const [id, revision] of map.entries()) obj[id] = revision;
  safeSetItem(dismissedStorageKey(serverId), JSON.stringify(obj));
}

export function useCapabilityOperationController(serverId?: string | null) {
  const operation = useCapabilityOperationSnapshot(serverId);
  const [busy, setBusy] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [, setDismissedVersion] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const timerRef = useRef<number | null>(null);
  const verifiedOperationIdsRef = useRef(new Set<string>());
  const observedActiveByServerRef = useRef(new Map<string, Set<string>>());
  const dismissedByServerRef = useRef(new Map<string, Map<string, number>>());

  const getObservedActiveIds = useCallback((sid: string): Set<string> => {
    let set = observedActiveByServerRef.current.get(sid);
    if (!set) {
      set = new Set<string>();
      observedActiveByServerRef.current.set(sid, set);
    }
    return set;
  }, []);

  const getDismissedMap = useCallback((sid: string): Map<string, number> => {
    let map = dismissedByServerRef.current.get(sid);
    if (!map) {
      map = loadDismissedMap(sid);
      dismissedByServerRef.current.set(sid, map);
    }
    return map;
  }, []);

  const publish = useCallback((next: typeof operation) => {
    if (serverId && next?.id) {
      if (isOperationTerminal(next)) {
        if (safeGetItem(storageKey(serverId)) === next.id) safeRemoveItem(storageKey(serverId));
      } else {
        getObservedActiveIds(serverId).add(next.id);
        safeSetItem(storageKey(serverId), next.id);
      }
    }
    setCapabilityOperationSnapshot(serverId, next);
  }, [getObservedActiveIds, serverId]);

  const discover = useCallback(async () => {
    if (!serverId || !online) return;
    try {
      const response = await listCapabilities(serverId);
      if (response.operations) {
        const observedActive = getObservedActiveIds(serverId);
        for (const candidate of response.operations) {
          if (!isOperationTerminal(candidate)) observedActive.add(candidate.id);
        }
        setCapabilityOperationSnapshots(serverId, response.operations, true);
      }
      const active = response.operations?.find((candidate) => !isOperationTerminal(candidate));
      if (active) {
        verifiedOperationIdsRef.current.add(active.id);
        publish(active);
        setError(null);
        return;
      }
      if (operation && !verifiedOperationIdsRef.current.has(operation.id)) {
        try {
          const verified = await getCapabilityOperation(operation.id, serverId);
          verifiedOperationIdsRef.current.add(verified.id);
          publish(verified);
        } catch {
          publish(null);
          safeRemoveItem(storageKey(serverId));
        }
      }
      if (!operation) {
        const savedId = safeGetItem(storageKey(serverId));
        if (savedId) {
          try {
            const restored = await getCapabilityOperation(savedId, serverId);
            verifiedOperationIdsRef.current.add(restored.id);
            if (isOperationTerminal(restored)) {
              if (safeGetItem(storageKey(serverId)) === savedId) safeRemoveItem(storageKey(serverId));
            } else {
              publish(restored);
            }
          } catch {
            safeRemoveItem(storageKey(serverId));
          }
        }
      }
      setError(null);
    } catch {
      setError('load');
    }
  }, [getObservedActiveIds, online, operation, publish, serverId]);

  const refresh = useCallback(async () => {
    if (!serverId || !operation || !online) return;
    try {
      const next = await getCapabilityOperation(operation.id, serverId);
      publish(next);
      verifiedOperationIdsRef.current.add(operation.id);
      setError(null);
    } catch {
      setError('status');
    }
  }, [online, operation, publish, serverId]);

  const dismiss = useCallback(() => {
    if (!serverId || !operation) return;
    const map = getDismissedMap(serverId);
    // Re-insert so the entry moves to the newest slot for bounded LRU pruning.
    map.delete(operation.id);
    map.set(operation.id, operation.revision);
    persistDismissedMap(serverId, map);
    if (isOperationTerminal(operation) && safeGetItem(storageKey(serverId)) === operation.id) {
      safeRemoveItem(storageKey(serverId));
    }
    setError(null);
    setDismissedVersion((v) => v + 1);
  }, [getDismissedMap, operation, serverId]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);

  useEffect(() => {
    verifiedOperationIdsRef.current.clear();
    setError(null);
  }, [serverId]);

  useEffect(() => {
    if (!serverId || !operation?.id) return;
    if (isOperationTerminal(operation)) {
      if (safeGetItem(storageKey(serverId)) === operation.id) safeRemoveItem(storageKey(serverId));
    } else {
      getObservedActiveIds(serverId).add(operation.id);
      safeSetItem(storageKey(serverId), operation.id);
    }
  }, [getObservedActiveIds, operation?.id, operation?.state, operation?.terminal, serverId]);

  useEffect(() => {
    if (online) void discover();
  }, [online, serverId]);

  useEffect(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (!serverId || !online) return;
    const active = operation && !isOperationTerminal(operation);
    let cancelled = false;
    timerRef.current = window.setTimeout(() => {
      const work = active ? refresh() : discover();
      void work.finally(() => {
        if (!cancelled) setPollTick((tick) => tick + 1);
      });
    }, active ? STATUS_POLL_MS : DISCOVERY_POLL_MS);
    return () => {
      cancelled = true;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [discover, online, operation, pollTick, refresh, serverId]);

  const install = useCallback(async () => {
    if (!operation || !serverId || !online) return;
    getObservedActiveIds(serverId).add(operation.id);
    setBusy(true);
    setInstalling(true);
    setError(null);
    try {
      publish(await decideCapabilityOperation(operation, CAPABILITY_CONFIRMATION_DECISION.INSTALL, serverId));
    } catch {
      try { publish(await getCapabilityOperation(operation.id, serverId)); } catch { /* Status polling retains the uncertain irreversible boundary. */ }
      setError('confirmation');
    } finally {
      setInstalling(false);
      setBusy(false);
    }
  }, [getObservedActiveIds, online, operation, publish, serverId]);

  const cancel = useCallback(async () => {
    if (!operation || !serverId || !isCapabilityInstallCancellable(operation.state)) return;
    getObservedActiveIds(serverId).add(operation.id);
    setBusy(true);
    setError(null);
    try {
      publish(await cancelCapabilityOperation(operation, serverId));
    } catch {
      try { publish(await getCapabilityOperation(operation.id, serverId)); } catch { /* Keep the last authoritative server snapshot. */ }
      setError('confirmation');
    } finally {
      setBusy(false);
    }
  }, [getObservedActiveIds, operation, publish, serverId]);

  const dismissedRev = serverId && operation ? getDismissedMap(serverId).get(operation.id) : undefined;
  const isDismissed = Boolean(operation && dismissedRev !== undefined && operation.revision <= dismissedRev);
  const isHistoricalTerminal = Boolean(
    serverId
    && operation
    && isOperationTerminal(operation)
    && !getObservedActiveIds(serverId).has(operation.id),
  );
  const visibleBase = !operation || isDismissed || isHistoricalTerminal ? null : operation;
  const visibleOperation = visibleBase && installing ? {
    ...visibleBase,
    state: CAPABILITY_INSTALL_STATE.INSTALLING,
    canConfirm: false,
    canCancel: false,
  } : visibleBase;
  return { operation: visibleOperation, busy, error, online, install, cancel, refresh, discover, publish, dismiss };
}
