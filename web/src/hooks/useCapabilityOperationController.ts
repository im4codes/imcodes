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

function opKey(serverId: string, operationId: string): string {
  return `${serverId}\0${operationId}`;
}

export function useCapabilityOperationController(serverId?: string | null) {
  const snapshots = useCapabilityOperationSnapshots(serverId);
  const [pendingActions, setPendingActions] = useState<Record<string, { installing: boolean }>>({});
  const [errorState, setErrorState] = useState<{ serverId: string; operationId: string | null; code: string } | null>(null);
  const [online, setOnline] = useState(() => typeof navigator === 'undefined' || navigator.onLine);
  const [, setDismissedVersion] = useState(0);
  const [pollTick, setPollTick] = useState(0);
  const timerRef = useRef<number | null>(null);
  const verifiedOperationIdsRef = useRef(new Set<string>());
  const observedActiveByServerRef = useRef(new Map<string, Set<string>>());
  const retainedTerminalByServerRef = useRef(new Map<string, Map<string, CapabilityOperationView>>());
  const dismissedByServerRef = useRef(new Map<string, Map<string, number>>());
  const discoverSeqByServerRef = useRef(new Map<string, number>());
  const appliedDiscoverSeqByServerRef = useRef(new Map<string, number>());

  const getObservedActiveIds = useCallback((sid: string): Set<string> => {
    let set = observedActiveByServerRef.current.get(sid);
    if (!set) {
      set = new Set<string>();
      observedActiveByServerRef.current.set(sid, set);
    }
    return set;
  }, []);

  const getRetainedTerminals = useCallback((sid: string): Map<string, CapabilityOperationView> => {
    let map = retainedTerminalByServerRef.current.get(sid);
    if (!map) {
      map = new Map<string, CapabilityOperationView>();
      retainedTerminalByServerRef.current.set(sid, map);
    }
    return map;
  }, []);

  const getDismissedMap = useCallback((sid: string): Map<string, number> => {
    let map = dismissedByServerRef.current.get(sid);
    if (!map) {
      map = loadDismissedMap(sid);
      dismissedByServerRef.current.set(sid, map);
    }
    return map;
  }, []);

  const retainIfSessionTerminal = useCallback((sid: string, op: CapabilityOperationView): void => {
    if (!isOperationTerminal(op)) return;
    if (!getObservedActiveIds(sid).has(op.id)) return;
    const dismissedRev = getDismissedMap(sid).get(op.id);
    if (dismissedRev !== undefined && op.revision <= dismissedRev) return;
    const retained = getRetainedTerminals(sid);
    const existing = retained.get(op.id);
    if (!existing || op.revision >= existing.revision) {
      retained.set(op.id, op);
    }
  }, [getDismissedMap, getObservedActiveIds, getRetainedTerminals]);

  // Filter BEFORE selecting the displayed card, and merge any undismissed
  // session-local terminal results that rolled off the server's bounded
  // recent-history window so they stay visible until explicitly dismissed.
  const activeOperations = serverId
    ? snapshots.filter((candidate) => !isOperationTerminal(candidate))
    : [];
  const operation = (() => {
    if (!serverId) return null;
    const dismissedMap = getDismissedMap(serverId);
    const observedActive = getObservedActiveIds(serverId);
    const mergedById = new Map<string, CapabilityOperationView>();
    for (const candidate of snapshots) mergedById.set(candidate.id, candidate);
    const retained = retainedTerminalByServerRef.current.get(serverId);
    if (retained) {
      for (const [id, retainedOp] of retained.entries()) {
        const current = mergedById.get(id);
        if (!current || retainedOp.revision > current.revision) {
          mergedById.set(id, retainedOp);
        }
      }
    }
    const candidatePool = [...mergedById.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const visibleCandidates = candidatePool.filter((candidate) => {
      const dismissedRev = dismissedMap.get(candidate.id);
      if (dismissedRev !== undefined && candidate.revision <= dismissedRev) return false;
      if (isOperationTerminal(candidate) && !observedActive.has(candidate.id)) return false;
      return true;
    });
    return visibleCandidates.find((candidate) => !isOperationTerminal(candidate))
      ?? visibleCandidates[0]
      ?? null;
  })();

  const highestKnownOperation = useCallback((
    sid: string,
    candidate: CapabilityOperationView,
  ): CapabilityOperationView => {
    const storeMatch = getCapabilityOperationSnapshots(sid).find((item) => item.id === candidate.id);
    const retainedMatch = retainedTerminalByServerRef.current.get(sid)?.get(candidate.id);
    let best = candidate;
    if (storeMatch && storeMatch.revision >= best.revision) best = storeMatch;
    if (retainedMatch && retainedMatch.revision >= best.revision) best = retainedMatch;
    return best;
  }, []);

  const syncAcceptedMetadata = useCallback((
    sid: string,
    accepted: CapabilityOperationView,
  ): void => {
    const retainedMap = getRetainedTerminals(sid);
    const retained = retainedMap.get(accepted.id);
    if (retained && accepted.revision <= retained.revision && !isOperationTerminal(accepted)) {
      // Never let a stale lower/equal-revision non-terminal snapshot clear a retained terminal.
      if (safeGetItem(storageKey(sid)) === accepted.id) safeRemoveItem(storageKey(sid));
      return;
    }
    if (isOperationTerminal(accepted)) {
      if (safeGetItem(storageKey(sid)) === accepted.id) safeRemoveItem(storageKey(sid));
      retainIfSessionTerminal(sid, accepted);
    } else {
      getObservedActiveIds(sid).add(accepted.id);
      if (retained && accepted.revision > retained.revision) retainedMap.delete(accepted.id);
      safeSetItem(storageKey(sid), accepted.id);
    }
  }, [getObservedActiveIds, getRetainedTerminals, retainIfSessionTerminal]);

  const publishFor = useCallback((
    sid: string | null | undefined,
    next: CapabilityOperationView | null,
  ): CapabilityOperationView | null => {
    if (!sid || !next) {
      setCapabilityOperationSnapshot(sid, next);
      return null;
    }
    // Compare against BOTH the store and retained session terminals before
    // writing so a lower-revision response arriving after bounded-list eviction
    // can NEVER downgrade a retained terminal back to active.
    const effective = highestKnownOperation(sid, next);
    setCapabilityOperationSnapshot(sid, effective);
    const accepted = getCapabilityOperationSnapshots(sid).find((item) => item.id === effective.id) ?? effective;
    syncAcceptedMetadata(sid, accepted);
    return accepted;
  }, [highestKnownOperation, syncAcceptedMetadata]);

  const publish = useCallback(
    (next: CapabilityOperationView | null): CapabilityOperationView | null => publishFor(serverId, next),
    [publishFor, serverId],
  );

  const discover = useCallback(async () => {
    if (!serverId || !online) return;
    const sid = serverId;
    const reqSeq = (discoverSeqByServerRef.current.get(sid) ?? 0) + 1;
    discoverSeqByServerRef.current.set(sid, reqSeq);
    const isStaleList = (): boolean => reqSeq < (appliedDiscoverSeqByServerRef.current.get(sid) ?? 0);
    try {
      const response = await listCapabilities(sid);
      // Drop out-of-order full-page list responses once a newer list has been
      // applied, before touching store, observedActive, or recovery pointers.
      if (isStaleList()) return;
      appliedDiscoverSeqByServerRef.current.set(sid, reqSeq);
      let acceptedList = getCapabilityOperationSnapshots(sid);
      if (response.operations) {
        // Normalize against BOTH store and retained terminals before replacing
        // the store snapshot so stale delayed responses never regress revision.
        const normalized = response.operations.map((item) => highestKnownOperation(sid, item));
        setCapabilityOperationSnapshots(sid, normalized, true);
        acceptedList = getCapabilityOperationSnapshots(sid);
        const observedActive = getObservedActiveIds(sid);
        const retainedMap = getRetainedTerminals(sid);
        const acceptedActiveIds: string[] = [];
        const savedId = safeGetItem(storageKey(sid));
        for (const accepted of acceptedList) {
          const retained = retainedMap.get(accepted.id);
          if (isOperationTerminal(accepted) || (retained && accepted.revision <= retained.revision)) {
            if (savedId === accepted.id) safeRemoveItem(storageKey(sid));
            retainIfSessionTerminal(sid, retained && retained.revision > accepted.revision ? retained : accepted);
          } else {
            observedActive.add(accepted.id);
            if (retained && accepted.revision > retained.revision) retainedMap.delete(accepted.id);
            acceptedActiveIds.push(accepted.id);
          }
        }
        if (acceptedActiveIds.length > 0) {
          safeSetItem(storageKey(sid), acceptedActiveIds[0]!);
          for (const id of acceptedActiveIds) verifiedOperationIdsRef.current.add(id);
          setErrorState((prev) => (prev && prev.serverId === sid && prev.operationId === null ? null : prev));
          return;
        }
      }
      const unverified = acceptedList.find((item) => !verifiedOperationIdsRef.current.has(item.id));
      if (unverified && !isOperationTerminal(unverified)) {
        try {
          const verified = await getCapabilityOperation(unverified.id, sid);
          if (isStaleList()) return;
          const accepted = publishFor(sid, verified);
          if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
        } catch {
          if (isStaleList()) return;
          publishFor(sid, null);
          safeRemoveItem(storageKey(sid));
        }
      }
      const hasAnyActive = acceptedList.some((item) => !isOperationTerminal(item));
      if (!hasAnyActive) {
        const savedId = safeGetItem(storageKey(sid));
        if (savedId) {
          try {
            const restored = await getCapabilityOperation(savedId, sid);
            if (isStaleList()) return;
            const accepted = publishFor(sid, restored);
            if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
            if (!accepted || isOperationTerminal(accepted)) {
              if (safeGetItem(storageKey(sid)) === savedId) safeRemoveItem(storageKey(sid));
            }
          } catch {
            if (isStaleList()) return;
            safeRemoveItem(storageKey(sid));
          }
        }
      }
      if (isStaleList()) return;
      setErrorState((prev) => (prev && prev.serverId === sid && prev.operationId === null ? null : prev));
    } catch {
      if (isStaleList()) return;
      setErrorState({ serverId: sid, operationId: null, code: 'load' });
    }
  }, [getObservedActiveIds, getRetainedTerminals, highestKnownOperation, online, publishFor, retainIfSessionTerminal, serverId]);

  const refresh = useCallback(async () => {
    if (!serverId || !online || activeOperations.length === 0) return;
    const sid = serverId;
    await Promise.all(activeOperations.map(async (activeOp) => {
      try {
        const next = await getCapabilityOperation(activeOp.id, sid);
        const accepted = publishFor(sid, next);
        if (accepted) verifiedOperationIdsRef.current.add(accepted.id);
        setErrorState((prev) => (prev && prev.serverId === sid && prev.operationId === activeOp.id && prev.code === 'status' ? null : prev));
      } catch {
        setErrorState({ serverId: sid, operationId: activeOp.id, code: 'status' });
      }
    }));
  }, [activeOperations, online, publishFor, serverId]);

  const dismiss = useCallback(() => {
    if (!serverId || !operation) return;
    const map = getDismissedMap(serverId);
    // Re-insert so the entry moves to the newest slot for bounded LRU pruning.
    map.delete(operation.id);
    map.set(operation.id, operation.revision);
    persistDismissedMap(serverId, map);
    retainedTerminalByServerRef.current.get(serverId)?.delete(operation.id);
    if (isOperationTerminal(operation) && safeGetItem(storageKey(serverId)) === operation.id) {
      safeRemoveItem(storageKey(serverId));
    }
    setErrorState((prev) => (
      prev && prev.serverId === serverId && (prev.operationId === null || prev.operationId === operation.id)
        ? null
        : prev
    ));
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
  }, [serverId]);

  useEffect(() => {
    if (!serverId) return;
    const observedActive = getObservedActiveIds(serverId);
    const firstActive = snapshots.find((item) => !isOperationTerminal(item));
    const savedId = safeGetItem(storageKey(serverId));
    for (const item of snapshots) {
      if (!isOperationTerminal(item)) {
        observedActive.add(item.id);
        getRetainedTerminals(serverId).delete(item.id);
      } else {
        if (savedId === item.id) safeRemoveItem(storageKey(serverId));
        retainIfSessionTerminal(serverId, item);
      }
    }
    if (firstActive) safeSetItem(storageKey(serverId), firstActive.id);
  }, [getObservedActiveIds, getRetainedTerminals, retainIfSessionTerminal, serverId, snapshots]);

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
    const sid = serverId;
    const targetOp = operation;
    const actionKey = opKey(sid, targetOp.id);
    setPendingActions((prev) => ({ ...prev, [actionKey]: { installing: true } }));
    setErrorState((prev) => (prev && prev.serverId === sid && prev.operationId === targetOp.id ? null : prev));
    try {
      publishFor(sid, await decideCapabilityOperation(targetOp, CAPABILITY_CONFIRMATION_DECISION.INSTALL, sid));
    } catch {
      try { publishFor(sid, await getCapabilityOperation(targetOp.id, sid)); } catch { /* Status polling retains the uncertain irreversible boundary. */ }
      setErrorState({ serverId: sid, operationId: targetOp.id, code: 'confirmation' });
    } finally {
      setPendingActions((prev) => {
        if (!(actionKey in prev)) return prev;
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    }
  }, [online, operation, publishFor, serverId]);

  const cancel = useCallback(async () => {
    if (!operation || !serverId || !isCapabilityInstallCancellable(operation.state)) return;
    const sid = serverId;
    const targetOp = operation;
    const actionKey = opKey(sid, targetOp.id);
    setPendingActions((prev) => ({ ...prev, [actionKey]: { installing: false } }));
    setErrorState((prev) => (prev && prev.serverId === sid && prev.operationId === targetOp.id ? null : prev));
    try {
      publishFor(sid, await cancelCapabilityOperation(targetOp, sid));
    } catch {
      try { publishFor(sid, await getCapabilityOperation(targetOp.id, sid)); } catch { /* Keep the last authoritative server snapshot. */ }
      setErrorState({ serverId: sid, operationId: targetOp.id, code: 'confirmation' });
    } finally {
      setPendingActions((prev) => {
        if (!(actionKey in prev)) return prev;
        const next = { ...prev };
        delete next[actionKey];
        return next;
      });
    }
  }, [operation, publishFor, serverId]);

  const activePending = serverId && operation ? pendingActions[opKey(serverId, operation.id)] : undefined;
  const busy = Boolean(activePending);
  const installing = Boolean(activePending?.installing);
  const error = errorState && serverId && errorState.serverId === serverId
    && (errorState.operationId === null || errorState.operationId === operation?.id)
    ? errorState.code
    : null;
  const visibleOperation = operation && installing ? {
    ...operation,
    state: CAPABILITY_INSTALL_STATE.INSTALLING,
    canConfirm: false,
    canCancel: false,
  } : operation;
  return { operation: visibleOperation, busy, error, online, install, cancel, refresh, discover, publish, dismiss };
}
