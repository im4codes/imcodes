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
  getCapabilityOperationSnapshots,
  setCapabilityOperationSnapshot,
  setCapabilityOperationSnapshots,
  useCapabilityOperationSnapshots,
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
  const snapshots = useCapabilityOperationSnapshots(serverId);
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

  // Filter BEFORE selecting the displayed card so a newer historical terminal
  // or a dismissed revision never shadows an open session-local terminal result
  // or another independent active operation awaiting confirmation.
  const activeOperations = serverId
    ? snapshots.filter((candidate) => !isOperationTerminal(candidate))
    : [];
  const operation = (() => {
    if (!serverId) return null;
    const dismissedMap = getDismissedMap(serverId);
    const observedActive = getObservedActiveIds(serverId);
    const visibleCandidates = snapshots.filter((candidate) => {
      const dismissedRev = dismissedMap.get(candidate.id);
      if (dismissedRev !== undefined && candidate.revision <= dismissedRev) return false;
      if (isOperationTerminal(candidate) && !observedActive.has(candidate.id)) return false;
      return true;
    });
    return visibleCandidates.find((candidate) => !isOperationTerminal(candidate))
      ?? visibleCandidates[0]
      ?? null;
  })();

  const syncAcceptedMetadata = useCallback((
    sid: string,
    accepted: CapabilityOperationView,
  ): void => {
    if (isOperationTerminal(accepted)) {
      if (safeGetItem(storageKey(sid)) === accepted.id) safeRemoveItem(storageKey(sid));
    } else {
      getObservedActiveIds(sid).add(accepted.id);
      safeSetItem(storageKey(sid), accepted.id);
    }
  }, [getObservedActiveIds]);

  const publish = useCallback((next: CapabilityOperationView | null): CapabilityOperationView | null => {
    setCapabilityOperationSnapshot(serverId, next);
    if (!serverId || !next) return null;
    // Always derive observedActive & persistence from the authoritative
    // post-merge snapshot in the store so stale lower-revision responses rejected
    // by monotonic merging can NEVER resurrect historical terminal cards.
    const accepted = getCapabilityOperationSnapshots(serverId).find((item) => item.id === next.id) ?? null;
    if (!accepted) return null;
    syncAcceptedMetadata(serverId, accepted);
    return accepted;
  }, [serverId, syncAcceptedMetadata]);

  const discover = useCallback(async () => {
    if (!serverId || !online) return;
    try {
      const response = await listCapabilities(serverId);
      let acceptedList = getCapabilityOperationSnapshots(serverId);
      if (response.operations) {
        // Merge FIRST, then inspect the authoritative accepted snapshots.
        setCapabilityOperationSnapshots(serverId, response.operations, true);
        acceptedList = getCapabilityOperationSnapshots(serverId);
        const observedActive = getObservedActiveIds(serverId);
        const acceptedActiveIds: string[] = [];
        const savedId = safeGetItem(storageKey(serverId));
        for (const accepted of acceptedList) {
          if (isOperationTerminal(accepted)) {
            if (savedId === accepted.id) safeRemoveItem(storageKey(serverId));
          } else {
            observedActive.add(accepted.id);
            acceptedActiveIds.push(accepted.id);
          }
        }
        if (acceptedActiveIds.length > 0) {
          safeSetItem(storageKey(serverId), acceptedActiveIds[0]!);
          for (const id of acceptedActiveIds) verifiedOperationIdsRef.current.add(id);
          setError(null);
          return;
        }
      }
      const unverified = acceptedList.find((item) => !verifiedOperationIdsRef.current.has(item.id));
      if (unverified && !isOperationTerminal(unverified)) {
        try {
          const verified = await getCapabilityOperation(unverified.id, serverId);
          const accepted = publish(verified);
          if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
        } catch {
          publish(null);
          safeRemoveItem(storageKey(serverId));
        }
      }
      const hasAnyActive = acceptedList.some((item) => !isOperationTerminal(item));
      if (!hasAnyActive) {
        const savedId = safeGetItem(storageKey(serverId));
        if (savedId) {
          try {
            const restored = await getCapabilityOperation(savedId, serverId);
            const accepted = publish(restored);
            if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
            if (!accepted || isOperationTerminal(accepted)) {
              if (safeGetItem(storageKey(serverId)) === savedId) safeRemoveItem(storageKey(serverId));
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
  }, [getObservedActiveIds, online, publish, serverId]);

  const refresh = useCallback(async () => {
    if (!serverId || !online || activeOperations.length === 0) return;
    let sawError = false;
    await Promise.all(activeOperations.map(async (activeOp) => {
      try {
        const next = await getCapabilityOperation(activeOp.id, serverId);
        const accepted = publish(next);
        if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
      } catch {
        sawError = true;
      }
    }));
    setError(sawError ? 'status' : null);
  }, [activeOperations, online, publish, serverId]);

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
    if (!serverId) return;
    const observedActive = getObservedActiveIds(serverId);
    const firstActive = snapshots.find((item) => !isOperationTerminal(item));
    const savedId = safeGetItem(storageKey(serverId));
    for (const item of snapshots) {
      if (!isOperationTerminal(item)) {
        observedActive.add(item.id);
      } else if (savedId === item.id) {
        safeRemoveItem(storageKey(serverId));
      }
    }
    if (firstActive) safeSetItem(storageKey(serverId), firstActive.id);
  }, [getObservedActiveIds, serverId, snapshots]);

  useEffect(() => {
    if (online) void discover();
  }, [online, serverId]);

  useEffect(() => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    if (!serverId || !online) return;
    const hasActive = activeOperations.length > 0;
    let cancelled = false;
    timerRef.current = window.setTimeout(() => {
      const work = hasActive ? refresh() : discover();
      void work.finally(() => {
        if (!cancelled) setPollTick((tick) => tick + 1);
      });
    }, hasActive ? STATUS_POLL_MS : DISCOVERY_POLL_MS);
    return () => {
      cancelled = true;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [activeOperations.length, discover, online, pollTick, refresh, serverId]);

  const install = useCallback(async () => {
    if (!operation || !serverId || !online) return;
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
  }, [online, operation, publish, serverId]);

  const cancel = useCallback(async () => {
    if (!operation || !serverId || !isCapabilityInstallCancellable(operation.state)) return;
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
  }, [operation, publish, serverId]);

  const visibleOperation = operation && installing ? {
    ...operation,
    state: CAPABILITY_INSTALL_STATE.INSTALLING,
    canConfirm: false,
    canCancel: false,
  } : operation;
  return { operation: visibleOperation, busy, error, online, install, cancel, refresh, discover, publish, dismiss };
}
