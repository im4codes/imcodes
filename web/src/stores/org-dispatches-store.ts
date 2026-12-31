/**
 * Fine-grained external store for minimal durable cross-department dispatch
 * attribution (`org_dispatches`). Keeps live dispatch rows outside App() root
 * state with strict account-switch isolation and WS-driven incremental updates.
 */
import { useCallback, useEffect, useState } from 'preact/hooks';
import {
  ORG_DISPATCH_WS_MSG,
  type OrgDispatchRecord,
} from '@shared/org-dispatches.js';
import { fetchOrgDispatches } from '../api/org-dispatches.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './auth-scope.js';

export interface OrgDispatchesStoreScope {
  relayOrigin?: string | null;
  accountUserId?: string | null;
}

export interface OrgDispatchesStoreState {
  dispatches: readonly OrgDispatchRecord[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  accountKey: string;
}

interface InternalEntry {
  state: OrgDispatchesStoreState;
  generation: number;
  fetchSeq: number;
  inFlight: Promise<readonly OrgDispatchRecord[]> | null;
}

const EMPTY_LIST: readonly OrgDispatchRecord[] = Object.freeze([]);
const entries = new Map<string, InternalEntry>();
const listeners = new Map<string, Set<() => void>>();
let globalGeneration = 0;
let cleanupRegistered = false;

function resolveAccountKey(scope?: OrgDispatchesStoreScope): string {
  return getCurrentAuthScopeKey(scope?.relayOrigin ?? null, scope?.accountUserId);
}

function makeInitialState(accountKey: string): OrgDispatchesStoreState {
  return {
    dispatches: EMPTY_LIST,
    loading: false,
    loaded: false,
    error: null,
    accountKey,
  };
}

function ensureCleanup(): void {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    resetOrgDispatchesStore();
  });
}

function getOrCreateEntry(accountKey: string): InternalEntry {
  let entry = entries.get(accountKey);
  if (!entry) {
    entry = {
      state: makeInitialState(accountKey),
      generation: globalGeneration,
      fetchSeq: 0,
      inFlight: null,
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

function compositeKey(record: Pick<OrgDispatchRecord, 'dispatchId' | 'targetUnitId'>): string {
  return `${record.dispatchId.length}:${record.dispatchId}|${record.targetUnitId}`;
}

function sortDispatches(list: OrgDispatchRecord[]): readonly OrgDispatchRecord[] {
  return [...list].sort((a, b) => (b.updatedAt - a.updatedAt) || (b.createdAt - a.createdAt));
}

function updateState(entry: InternalEntry, patch: Partial<OrgDispatchesStoreState>): void {
  const prev = entry.state;
  const next: OrgDispatchesStoreState = {
    dispatches: patch.dispatches !== undefined ? patch.dispatches : prev.dispatches,
    loading: patch.loading !== undefined ? patch.loading : prev.loading,
    loaded: patch.loaded !== undefined ? patch.loaded : prev.loaded,
    error: patch.error !== undefined ? patch.error : prev.error,
    accountKey: prev.accountKey,
  };
  if (
    prev.dispatches === next.dispatches
    && prev.loading === next.loading
    && prev.loaded === next.loaded
    && prev.error === next.error
  ) {
    return;
  }
  entry.state = next;
  emitKey(prev.accountKey);
}

export function resetOrgDispatchesStore(): void {
  globalGeneration += 1;
  const keys = new Set<string>([...entries.keys(), ...listeners.keys()]);
  entries.clear();
  for (const key of keys) {
    emitKey(key);
  }
}

export function applyOrgDispatchesSnapshot(
  dispatches: readonly OrgDispatchRecord[],
  scope?: OrgDispatchesStoreScope,
): void {
  ensureCleanup();
  const accountKey = resolveAccountKey(scope);
  const entry = getOrCreateEntry(accountKey);
  updateState(entry, {
    dispatches: sortDispatches([...dispatches]),
    loading: false,
    loaded: true,
    error: null,
  });
}

export function upsertOrgDispatchRecord(
  record: OrgDispatchRecord,
  scope?: OrgDispatchesStoreScope,
): void {
  ensureCleanup();
  const accountKey = resolveAccountKey(scope);
  const entry = getOrCreateEntry(accountKey);
  const key = compositeKey(record);
  const map = new Map<string, OrgDispatchRecord>();
  for (const item of entry.state.dispatches) {
    map.set(compositeKey(item), item);
  }
  const existing = map.get(key);
  if (existing && existing.updatedAt > record.updatedAt) {
    return;
  }
  map.set(key, record);
  updateState(entry, {
    dispatches: sortDispatches([...map.values()]),
    loaded: true,
    error: null,
  });
}

export function handleOrgDispatchesWsUpdated(
  msg: { type?: string; dispatch?: OrgDispatchRecord },
  scope?: OrgDispatchesStoreScope,
): boolean {
  if (!msg || msg.type !== ORG_DISPATCH_WS_MSG) return false;
  if (msg.dispatch && typeof msg.dispatch === 'object' && msg.dispatch.dispatchId && msg.dispatch.targetUnitId) {
    upsertOrgDispatchRecord(msg.dispatch, scope);
    return true;
  }
  void refreshOrgDispatches(scope);
  return true;
}

export async function refreshOrgDispatches(
  scope?: OrgDispatchesStoreScope & { serverId?: string | null },
): Promise<readonly OrgDispatchRecord[]> {
  ensureCleanup();
  const accountKey = resolveAccountKey(scope);
  const entry = getOrCreateEntry(accountKey);
  if (entry.inFlight) return entry.inFlight;
  const seq = ++entry.fetchSeq;
  const gen = entry.generation;
  updateState(entry, { loading: true, error: null });
  let promise: Promise<readonly OrgDispatchRecord[]>;
  promise = (async () => {
    try {
      const items = await fetchOrgDispatches({ serverId: scope?.serverId, limit: 100 });
      if (gen !== globalGeneration || entry.generation !== gen || entry.fetchSeq !== seq) {
        return entry.state.dispatches;
      }
      updateState(entry, {
        dispatches: sortDispatches(items),
        loading: false,
        loaded: true,
        error: null,
      });
      return entry.state.dispatches;
    } catch (err) {
      if (gen === globalGeneration && entry.generation === gen && entry.fetchSeq === seq) {
        updateState(entry, {
          loading: false,
          loaded: true,
          error: err instanceof Error ? err.message : 'org_dispatches_load_failed',
        });
      }
      return entry.state.dispatches;
    } finally {
      if (entry.fetchSeq === seq) {
        entry.inFlight = null;
      }
    }
  })();
  entry.inFlight = promise;
  return promise;
}

export function useOrgDispatches(
  scope?: OrgDispatchesStoreScope & { serverId?: string | null; autoFetch?: boolean },
): OrgDispatchesStoreState & { refresh: () => Promise<readonly OrgDispatchRecord[]> } {
  const accountKey = resolveAccountKey(scope);
  const autoFetch = scope?.autoFetch !== false;
  const serverId = scope?.serverId ?? null;
  const [snap, setSnap] = useState<OrgDispatchesStoreState>(
    () => entries.get(accountKey)?.state ?? makeInitialState(accountKey),
  );

  useEffect(() => {
    ensureCleanup();
    const entry = getOrCreateEntry(accountKey);
    setSnap(entry.state);
    let set = listeners.get(accountKey);
    if (!set) {
      set = new Set();
      listeners.set(accountKey, set);
    }
    const listener = () => {
      const current = entries.get(accountKey)?.state ?? makeInitialState(accountKey);
      setSnap(current);
    };
    set.add(listener);
    if (autoFetch && !entry.state.loaded && !entry.inFlight) {
      void refreshOrgDispatches({ relayOrigin: scope?.relayOrigin, accountUserId: scope?.accountUserId, serverId });
    }
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) listeners.delete(accountKey);
    };
  }, [accountKey, autoFetch, scope?.accountUserId, scope?.relayOrigin, serverId]);

  const refresh = useCallback(
    () => refreshOrgDispatches({ relayOrigin: scope?.relayOrigin, accountUserId: scope?.accountUserId, serverId }),
    [scope?.accountUserId, scope?.relayOrigin, serverId],
  );

  return { ...snap, refresh };
}

export function __resetOrgDispatchesStoreForTests(): void {
  entries.clear();
  listeners.clear();
  globalGeneration += 1;
}
