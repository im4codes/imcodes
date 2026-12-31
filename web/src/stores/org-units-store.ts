/**
 * Fine-grained external store for the recursive Organization Unit tree.
 * Keeps org-unit data outside App() root state with strict account-switch
 * isolation, stale-response fencing, referential stability, and live WS refresh.
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  ORG_UNIT_WS,
  validateOrgUnitTreeOperation,
  type OrgUnitBinding,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '@shared/org-units.js';
import { fetchOrgUnitTreeSnapshot } from '../org-units-api.js';
import { extractOrgUnitErrorCode } from '../components/org-unit-errors.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './auth-scope.js';

export interface OrgUnitsStoreScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

export interface OrgUnitsStoreState {
  snapshot: OrgUnitTreeSnapshot | null;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  accountKey: string;
}

export interface OrgUnitTreeNode {
  unit: OrgUnitRecord;
  depth: number;
  children: OrgUnitTreeNode[];
}

interface InternalStoreEntry {
  state: OrgUnitsStoreState;
  generation: number;
  fetchSeq: number;
  inFlight: Promise<OrgUnitTreeSnapshot | null> | null;
  pendingRefetch: boolean;
  /** Highest version announced by WS notifications so older writes never cancel newer refreshes. */
  maxNotifiedVersion: number;
  pendingVersionlessRefetch: boolean;
}

const EMPTY_UNITS: readonly OrgUnitRecord[] = Object.freeze([]);
const EMPTY_BINDINGS: readonly OrgUnitBinding[] = Object.freeze([]);

const entries = new Map<string, InternalStoreEntry>();
const listeners = new Map<string, Set<() => void>>();
let globalGeneration = 0;
let cleanupRegistered = false;

function resolveAccountKey(scope?: OrgUnitsStoreScope): string {
  return getCurrentAuthScopeKey(scope?.relayOrigin ?? null, scope?.accountUserId);
}

function makeInitialState(accountKey: string): OrgUnitsStoreState {
  return {
    snapshot: null,
    loading: false,
    loaded: false,
    error: null,
    accountKey,
  };
}

function ensureCleanupRegistered(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    resetOrgUnitsStore();
  });
}

function getOrCreateEntry(accountKey: string): InternalStoreEntry {
  let entry = entries.get(accountKey);
  if (!entry) {
    entry = {
      state: makeInitialState(accountKey),
      generation: globalGeneration,
      fetchSeq: 0,
      inFlight: null,
      pendingRefetch: false,
      maxNotifiedVersion: -1,
      pendingVersionlessRefetch: false,
    };
    entries.set(accountKey, entry);
  }
  return entry;
}

function emitKey(accountKey: string): void {
  const subs = listeners.get(accountKey);
  if (!subs || subs.size === 0) return;
  for (const listener of [...subs]) {
    listener();
  }
}

function updateEntryState(entry: InternalStoreEntry, patch: Partial<OrgUnitsStoreState>): void {
  const prev = entry.state;
  const nextSnapshot = patch.snapshot !== undefined ? patch.snapshot : prev.snapshot;
  const nextLoading = patch.loading !== undefined ? patch.loading : prev.loading;
  const nextLoaded = patch.loaded !== undefined ? patch.loaded : prev.loaded;
  const nextError = patch.error !== undefined ? patch.error : prev.error;
  if (
    prev.snapshot === nextSnapshot
    && prev.loading === nextLoading
    && prev.loaded === nextLoaded
    && prev.error === nextError
  ) {
    return;
  }
  entry.state = {
    snapshot: nextSnapshot,
    loading: nextLoading,
    loaded: nextLoaded,
    error: nextError,
    accountKey: prev.accountKey,
  };
  emitKey(prev.accountKey);
}

export function getOrgUnitsStoreState(scope?: OrgUnitsStoreScope): OrgUnitsStoreState {
  ensureCleanupRegistered();
  const accountKey = resolveAccountKey(scope);
  return getOrCreateEntry(accountKey).state;
}

/**
 * Clear all cached org-unit state and advance the generation fence so any
 * in-flight responses from the previous account/auth scope are discarded.
 */
export function resetOrgUnitsStore(): void {
  globalGeneration += 1;
  const keys = new Set<string>([...entries.keys(), ...listeners.keys()]);
  for (const entry of entries.values()) {
    entry.fetchSeq += 1;
    entry.generation = globalGeneration;
    entry.inFlight = null;
    entry.pendingRefetch = false;
    entry.maxNotifiedVersion = -1;
    entry.pendingVersionlessRefetch = false;
    entry.state = makeInitialState(entry.state.accountKey);
  }
  entries.clear();
  for (const key of keys) {
    emitKey(key);
  }
}

export function applyOrgUnitsSnapshot(
  snapshot: OrgUnitTreeSnapshot | null | undefined,
  scope?: OrgUnitsStoreScope,
): boolean {
  ensureCleanupRegistered();
  if (!snapshot || typeof snapshot !== 'object') return false;
  const accountKey = resolveAccountKey(scope);
  const entry = getOrCreateEntry(accountKey);
  const currentVersion = entry.state.snapshot?.version ?? -1;
  const nextVersion = typeof snapshot.version === 'number' && Number.isFinite(snapshot.version)
    ? snapshot.version
    : 0;
  if (entry.state.snapshot && nextVersion < currentVersion) {
    return false;
  }
  const hasNewerNotification = entry.pendingVersionlessRefetch || entry.maxNotifiedVersion > nextVersion;
  if (hasNewerNotification) {
    // Keep any in-flight GET eligible to land the newer notified version, and
    // ensure a follow-up GET runs if the in-flight response returns an older one.
    entry.pendingRefetch = true;
  } else {
    entry.fetchSeq += 1;
    entry.pendingRefetch = false;
  }
  const normalized: OrgUnitTreeSnapshot = {
    ...snapshot,
    version: nextVersion,
    updatedAt: typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt)
      ? snapshot.updatedAt
      : Date.now(),
    units: Array.isArray(snapshot.units) ? snapshot.units : [],
    bindings: Array.isArray(snapshot.bindings) ? snapshot.bindings : [],
  };
  updateEntryState(entry, {
    snapshot: normalized,
    loading: false,
    loaded: true,
    error: null,
  });
  return true;
}

export async function refreshOrgUnitsSnapshot(
  scope?: OrgUnitsStoreScope,
  options?: { force?: boolean },
): Promise<OrgUnitTreeSnapshot | null> {
  ensureCleanupRegistered();
  const accountKey = resolveAccountKey(scope);
  const entry = getOrCreateEntry(accountKey);
  if (entry.state.loaded && !options?.force && entry.state.snapshot) {
    return entry.state.snapshot;
  }
  if (entry.inFlight) {
    if (options?.force) {
      entry.pendingRefetch = true;
    }
    return entry.inFlight;
  }

  const capturedGlobalGen = globalGeneration;
  const capturedSeq = ++entry.fetchSeq;
  // Clear versionless marker when this GET actually starts; any versionless WS
  // arriving while this GET is in flight will set pendingRefetch / marker again.
  entry.pendingVersionlessRefetch = false;
  updateEntryState(entry, { loading: true, error: null });

  let run: Promise<OrgUnitTreeSnapshot | null> | null = null;
  run = (async (): Promise<OrgUnitTreeSnapshot | null> => {
    try {
      const snapshot = await fetchOrgUnitTreeSnapshot();
      // Discard response only if account switched or a mutation already caught up
      // to/past all known notifications (superseding this request).
      if (capturedGlobalGen !== globalGeneration) {
        return null;
      }
      const currentVersion = entry.state.snapshot?.version ?? -1;
      const incomingVersion = typeof snapshot?.version === 'number' && Number.isFinite(snapshot.version)
        ? snapshot.version
        : 0;
      const supersededWithoutNewerVersion = entry.fetchSeq !== capturedSeq
        && incomingVersion <= currentVersion;
      if (supersededWithoutNewerVersion) {
        return null;
      }
      if (entry.state.snapshot && incomingVersion < currentVersion) {
        updateEntryState(entry, { loading: false, loaded: true, error: null });
        return entry.state.snapshot;
      }
      if (incomingVersion >= entry.maxNotifiedVersion && !entry.pendingVersionlessRefetch) {
        entry.pendingRefetch = false;
      }
      const normalized: OrgUnitTreeSnapshot = {
        ...snapshot,
        version: incomingVersion,
        updatedAt: typeof snapshot?.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt)
          ? snapshot.updatedAt
          : Date.now(),
        units: Array.isArray(snapshot?.units) ? snapshot.units : [],
        bindings: Array.isArray(snapshot?.bindings) ? snapshot.bindings : [],
      };
      updateEntryState(entry, {
        snapshot: normalized,
        loading: false,
        loaded: true,
        error: null,
      });
      return normalized;
    } catch (err) {
      if (capturedGlobalGen !== globalGeneration || entry.fetchSeq !== capturedSeq) {
        return null;
      }
      updateEntryState(entry, {
        loading: false,
        loaded: true,
        error: extractOrgUnitErrorCode(err),
      });
      return null;
    } finally {
      if (capturedGlobalGen === globalGeneration && entries.get(accountKey) === entry && entry.inFlight === run) {
        entry.inFlight = null;
        if (entry.pendingRefetch) {
          entry.pendingRefetch = false;
          void refreshOrgUnitsSnapshot(scope, { force: true });
        }
      }
    }
  })();

  entry.inFlight = run;
  return run;
}

export function handleOrgUnitsWsChanged(
  msg: { type?: unknown; version?: unknown; updatedAt?: unknown } | null | undefined,
  scope?: OrgUnitsStoreScope,
): boolean {
  if (!msg || msg.type !== ORG_UNIT_WS.CHANGED) return false;
  ensureCleanupRegistered();
  const accountKey = resolveAccountKey(scope);
  const entry = entries.get(accountKey);
  // Ignore WS invalidation if no listener is mounted and no snapshot has been loaded yet.
  const hasListeners = (listeners.get(accountKey)?.size ?? 0) > 0;
  if (!entry?.state.snapshot && !hasListeners) {
    return false;
  }
  const incomingVersion = typeof msg.version === 'number' && Number.isFinite(msg.version)
    ? msg.version
    : null;
  const currentVersion = entry?.state.snapshot?.version ?? -1;
  if (incomingVersion !== null && entry?.state.snapshot && incomingVersion <= currentVersion) {
    return false;
  }
  const targetEntry = entry ?? getOrCreateEntry(accountKey);
  if (incomingVersion !== null) {
    if (incomingVersion > targetEntry.maxNotifiedVersion) {
      targetEntry.maxNotifiedVersion = incomingVersion;
    }
  } else {
    targetEntry.pendingVersionlessRefetch = true;
  }
  void refreshOrgUnitsSnapshot(scope, { force: true });
  return true;
}

export interface UseOrgUnitsSnapshotResult extends OrgUnitsStoreState {
  units: readonly OrgUnitRecord[];
  bindings: readonly OrgUnitBinding[];
  refresh: (options?: { force?: boolean }) => Promise<OrgUnitTreeSnapshot | null>;
}

/**
 * Subscribe a leaf component to the current account's org-unit snapshot.
 * Auto-hydrates on first mount when `autoFetch` is enabled (default true).
 */
export function useOrgUnitsSnapshot(
  scope?: OrgUnitsStoreScope,
  options?: { autoFetch?: boolean },
): UseOrgUnitsSnapshotResult {
  const relayOrigin = scope?.relayOrigin ?? null;
  const accountUserId = scope?.accountUserId;
  const autoFetch = options?.autoFetch !== false;
  const accountKey = resolveAccountKey({ relayOrigin, accountUserId });

  const [state, setState] = useState<OrgUnitsStoreState>(() => getOrgUnitsStoreState({ relayOrigin, accountUserId }));

  useEffect(() => {
    ensureCleanupRegistered();
    const resolvedScope: OrgUnitsStoreScope = { relayOrigin, accountUserId };
    const nextState = getOrgUnitsStoreState(resolvedScope);
    setState(nextState);

    let subs = listeners.get(accountKey);
    if (!subs) {
      subs = new Set();
      listeners.set(accountKey, subs);
    }
    const listener = () => {
      setState(getOrgUnitsStoreState(resolvedScope));
    };
    subs.add(listener);

    if (autoFetch && !nextState.loaded && !nextState.loading) {
      void refreshOrgUnitsSnapshot(resolvedScope);
    }

    return () => {
      subs?.delete(listener);
      if (subs && subs.size === 0) {
        listeners.delete(accountKey);
      }
    };
  }, [accountKey, accountUserId, autoFetch, relayOrigin]);

  const refresh = useCallback(
    (refreshOpts?: { force?: boolean }) => refreshOrgUnitsSnapshot({ relayOrigin, accountUserId }, refreshOpts),
    [accountUserId, relayOrigin],
  );

  return {
    ...state,
    units: state.snapshot?.units ?? EMPTY_UNITS,
    bindings: state.snapshot?.bindings ?? EMPTY_BINDINGS,
    refresh,
  };
}

export function sortOrgUnits(units: readonly OrgUnitRecord[]): OrgUnitRecord[] {
  return [...units].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Build a cycle-safe, deterministically ordered recursive tree from flat org units.
 * Orphaned units (missing parentId target) are safely promoted to root level so UI never drops nodes.
 */
export function buildOrgUnitTreeNodes(units: readonly OrgUnitRecord[]): OrgUnitTreeNode[] {
  const sorted = sortOrgUnits(units);
  const byId = new Set(sorted.map((u) => u.id));
  const childrenByParent = new Map<string | null, OrgUnitRecord[]>();

  for (const unit of sorted) {
    const parentKey = unit.parentId && byId.has(unit.parentId) ? unit.parentId : null;
    const list = childrenByParent.get(parentKey);
    if (list) list.push(unit);
    else childrenByParent.set(parentKey, [unit]);
  }

  const visited = new Set<string>();
  const build = (parentKey: string | null, depth: number): OrgUnitTreeNode[] => {
    const list = childrenByParent.get(parentKey) ?? [];
    const nodes: OrgUnitTreeNode[] = [];
    for (const unit of list) {
      if (visited.has(unit.id)) continue;
      visited.add(unit.id);
      nodes.push({
        unit,
        depth,
        children: build(unit.id, depth + 1),
      });
    }
    return nodes;
  };

  return build(null, 1);
}

/**
 * Return valid parent unit options for creating a new child or reparenting `editingUnitId`.
 * Excludes self, descendants, and any parent that would exceed ORG_UNIT_MAX_DEPTH.
 */
export function getSelectableParentUnits(
  units: readonly OrgUnitRecord[],
  editingUnitId?: string | null,
): OrgUnitRecord[] {
  const ordered = sortOrgUnits(units);
  return ordered.filter((candidate) => {
    if (editingUnitId) {
      return validateOrgUnitTreeOperation(units, {
        type: 'reparent',
        unitId: editingUnitId,
        newParentId: candidate.id,
      }).ok;
    }
    return validateOrgUnitTreeOperation(units, {
      type: 'create',
      parentId: candidate.id,
    }).ok;
  });
}

export function __resetOrgUnitsStoreForTests(): void {
  resetOrgUnitsStore();
}
