/** Device-local tab snapshot helpers.  Server ids are part of the key so a
 * session/tab from one server can never become the default for another, and
 * owned servers live in a separate storage/MRU namespace from shared servers.
 *
 * The snapshot is the user's last deliberately opened tab on that server. It is
 * only ever written from an explicit user choice (see `setActiveSession`'s
 * `remember` option in app.tsx), never from an unresolved selection or from an
 * automatic fallback, so "nothing selected yet" or "the saved tab no longer
 * exists" cannot erase or replace it.
 *
 * Storage is bounded: separate MRU indexes for owned vs shared servers cap how
 * many snapshots are kept per scope, evicting the least recently used key. */
import { writeCriticalStorageItemDetailed } from './local-storage-quota.js';
import { getCurrentAuthScopeKey, getCurrentAuthUserId, registerAuthScopedCleanup } from './stores/auth-scope.js';

export interface ServerTabStateScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
}

export const SERVER_SESSION_INDEX_STORAGE_KEY = 'rcc_session_index_v1';
export const SHARED_SERVER_SESSION_INDEX_STORAGE_KEY = 'rcc_shared_session_index_v1';
/** Far above any realistic server count; bounds stale keys left by deleted servers. */
export const MAX_REMEMBERED_SERVER_SESSIONS = 64;
const MAX_REMEMBERED_VALUE_LENGTH = 1_024;
const MAX_SERVER_ID_LENGTH = 512;
const OWNED_SESSION_STORAGE_PREFIX = 'rcc_session_';
const SHARED_SESSION_STORAGE_PREFIX = 'rcc_shared_session_';
let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    clearServerTabState();
  });
}

export type ServerTabScope = 'owned' | 'shared';

interface ScopeStorageSpec {
  readonly scope: ServerTabScope;
  readonly keyPrefix: string;
  readonly indexKey: string;
  readonly allowLegacyUnencoded: boolean;
}

const OWNED_SCOPE_SPEC: ScopeStorageSpec = {
  scope: 'owned',
  keyPrefix: OWNED_SESSION_STORAGE_PREFIX,
  indexKey: SERVER_SESSION_INDEX_STORAGE_KEY,
  allowLegacyUnencoded: true,
};

const SHARED_SCOPE_SPEC: ScopeStorageSpec = {
  scope: 'shared',
  keyPrefix: SHARED_SESSION_STORAGE_PREFIX,
  indexKey: SHARED_SERVER_SESSION_INDEX_STORAGE_KEY,
  allowLegacyUnencoded: false,
};

interface PendingScopeFallback {
  tabs: Map<string, string | null>;
  index?: string[];
}

interface PendingTabFallback {
  owned: PendingScopeFallback;
  shared: PendingScopeFallback;
  storageLengthWhenStored: number;
}

const pendingFallbackByStorage = new WeakMap<Storage, PendingTabFallback>();

function safeStorageLength(storage: Storage): number {
  try {
    return typeof storage.length === 'number' ? storage.length : 0;
  } catch {
    return 0;
  }
}

function isStorageReadable(storage: Storage, probeKey: string): boolean {
  try {
    storage.getItem(probeKey);
    return true;
  } catch {
    return false;
  }
}

function getReadableFallback(storage: Storage): PendingTabFallback | undefined {
  const pending = pendingFallbackByStorage.get(storage);
  if (!pending) return undefined;
  if (pending.storageLengthWhenStored > 0 && safeStorageLength(storage) === 0) {
    pendingFallbackByStorage.delete(storage);
    return undefined;
  }
  return pending;
}

function ensureFallback(storage: Storage): PendingTabFallback {
  let pending = getReadableFallback(storage);
  if (!pending) {
    pending = {
      owned: { tabs: new Map() },
      shared: { tabs: new Map() },
      storageLengthWhenStored: safeStorageLength(storage),
    };
    pendingFallbackByStorage.set(storage, pending);
  }
  return pending;
}

function pruneFallbackIfEmpty(storage: Storage, pending: PendingTabFallback): void {
  if (
    pending.owned.tabs.size === 0 && pending.owned.index === undefined
    && pending.shared.tabs.size === 0 && pending.shared.index === undefined
  ) {
    pendingFallbackByStorage.delete(storage);
  }
}

function scopedSessionStorageKey(spec: ScopeStorageSpec, serverId: string, scope?: ServerTabStateScope): string {
  if (scope?.externalRelayOrigin || scope?.accountUserId) {
    const authPrefix = encodeURIComponent(getCurrentAuthScopeKey(scope.externalRelayOrigin, scope.accountUserId));
    return `${spec.keyPrefix}scope_${authPrefix}_${encodeURIComponent(serverId)}`;
  }
  return `${spec.keyPrefix}${encodeURIComponent(serverId)}`;
}

export function serverSessionStorageKey(serverId: string): string {
  return scopedSessionStorageKey(OWNED_SCOPE_SPEC, serverId);
}

export function sharedServerSessionStorageKey(serverId: string): string {
  return scopedSessionStorageKey(SHARED_SCOPE_SPEC, serverId);
}

function isSafeUnencodedLegacyKey(serverId: string, encodedKey: string, legacyKey: string): boolean {
  if (legacyKey === encodedKey) return false;
  try {
    return encodeURIComponent(decodeURIComponent(serverId)) !== serverId;
  } catch {
    return true;
  }
}

function readScopedServerSession(
  spec: ScopeStorageSpec,
  serverId: string,
  storage: Storage = localStorage,
  scope?: ServerTabStateScope,
): string | null {
  ensureAuthCleanup();
  if (!serverId) return null;
  try {
    const hasExplicitScope = Boolean(scope?.externalRelayOrigin || scope?.accountUserId);
    const key = scopedSessionStorageKey(spec, serverId, scope);
    // For owned servers without an explicit scope, read the pre-scoped
    // unencoded spelling once for backwards compatibility when unauthenticated
    // (authenticated switches always purge via registerAuthScopedCleanup).
    const legacyKey = `${spec.keyPrefix}${serverId}`;
    const allowLegacy = !hasExplicitScope && spec.allowLegacyUnencoded && getCurrentAuthUserId() === null;
    const value = storage.getItem(key)
      ?? (allowLegacy && isSafeUnencodedLegacyKey(serverId, key, legacyKey)
        ? storage.getItem(legacyKey)
        : null);
    const pendingScope = getReadableFallback(storage)?.[spec.scope];
    if (pendingScope?.tabs.has(serverId)) {
      const fallback = pendingScope.tabs.get(serverId) ?? null;
      return fallback && fallback.length <= MAX_REMEMBERED_VALUE_LENGTH ? fallback : null;
    }
    return value && value.length <= MAX_REMEMBERED_VALUE_LENGTH ? value : null;
  } catch {
    return null;
  }
}

function readScopedIndex(spec: ScopeStorageSpec, storage: Storage): string[] {
  try {
    const raw = storage.getItem(spec.indexKey);
    const pendingScope = getReadableFallback(storage)?.[spec.scope];
    if (pendingScope?.index !== undefined) {
      return pendingScope.index.slice(0, MAX_REMEMBERED_SERVER_SESSIONS);
    }
    const parsed = JSON.parse(raw ?? '[]') as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is string => (
      typeof entry === 'string' && entry.length > 0 && entry.length <= MAX_SERVER_ID_LENGTH
    )).slice(0, MAX_REMEMBERED_SERVER_SESSIONS);
  } catch {
    return [];
  }
}

function writeScopedIndex(
  spec: ScopeStorageSpec,
  storage: Storage,
  index: readonly string[],
  preferredServerId?: string,
): void {
  const bounded = index.slice(0, MAX_REMEMBERED_SERVER_SESSIONS);
  if (bounded.length === 0) {
    try {
      storage.removeItem(spec.indexKey);
    } catch {
      // Never establish a fallback on non-quota removal failures.
    }
    const pending = getReadableFallback(storage);
    if (pending) {
      pending[spec.scope].index = undefined;
      pruneFallbackIfEmpty(storage, pending);
    }
    return;
  }
  const serialized = JSON.stringify(bounded);
  const status = writeCriticalStorageItemDetailed(
    storage,
    spec.indexKey,
    serialized,
    preferredServerId ? { preferredServerId } : undefined,
  );
  if (status === 'ok') {
    const pending = getReadableFallback(storage);
    if (pending) {
      pending[spec.scope].index = undefined;
      pruneFallbackIfEmpty(storage, pending);
    }
    return;
  }
  if (status === 'quota' && isStorageReadable(storage, spec.indexKey)) {
    const pending = ensureFallback(storage);
    pending[spec.scope].index = bounded;
    pending.storageLengthWhenStored = safeStorageLength(storage);
  }
}

function writeScopedServerSession(
  spec: ScopeStorageSpec,
  serverId: string,
  sessionName: string | null,
  storage: Storage = localStorage,
): void {
  if (!serverId || serverId.length > MAX_SERVER_ID_LENGTH) return;
  ensureAuthCleanup();
  const key = scopedSessionStorageKey(spec, serverId);
  const legacyKey = `${spec.keyPrefix}${serverId}`;
  if (sessionName && sessionName.length <= MAX_REMEMBERED_VALUE_LENGTH) {
    const currentIndex = readScopedIndex(spec, storage);
    const index = [serverId, ...currentIndex.filter((id) => id !== serverId)];
    const evicted = index.splice(MAX_REMEMBERED_SERVER_SESSIONS);
    for (const evictedId of evicted) {
      const evictedKey = scopedSessionStorageKey(spec, evictedId);
      const evictedLegacyKey = `${spec.keyPrefix}${evictedId}`;
      try {
        storage.removeItem(evictedKey);
        if (spec.allowLegacyUnencoded && isSafeUnencodedLegacyKey(evictedId, evictedKey, evictedLegacyKey)) {
          storage.removeItem(evictedLegacyKey);
        }
      } catch { /* ignore */ }
      const pending = getReadableFallback(storage);
      pending?.[spec.scope].tabs.delete(evictedId);
    }

    const status = writeCriticalStorageItemDetailed(
      storage,
      key,
      sessionName,
      { preferredServerId: serverId },
    );
    if (status === 'ok') {
      if (spec.allowLegacyUnencoded && isSafeUnencodedLegacyKey(serverId, key, legacyKey)) {
        try { storage.removeItem(legacyKey); } catch { /* ignore */ }
      }
      const pending = getReadableFallback(storage);
      if (pending) {
        pending[spec.scope].tabs.delete(serverId);
        pruneFallbackIfEmpty(storage, pending);
      }
    } else if (status === 'quota' && isStorageReadable(storage, key)) {
      const pending = ensureFallback(storage);
      pending[spec.scope].tabs.set(serverId, sessionName);
      pending.storageLengthWhenStored = safeStorageLength(storage);
    }
    writeScopedIndex(spec, storage, index, serverId);
    return;
  }

  let removed = false;
  try {
    storage.removeItem(key);
    if (spec.allowLegacyUnencoded && isSafeUnencodedLegacyKey(serverId, key, legacyKey)) {
      storage.removeItem(legacyKey);
    }
    removed = true;
  } catch {
    removed = false;
  }
  const pending = getReadableFallback(storage);
  if (removed && pending) {
    pending[spec.scope].tabs.delete(serverId);
    pruneFallbackIfEmpty(storage, pending);
  }
  writeScopedIndex(spec, storage, readScopedIndex(spec, storage).filter((id) => id !== serverId));
}

export function readServerSession(serverId: string, storage: Storage = localStorage): string | null {
  return readScopedServerSession(OWNED_SCOPE_SPEC, serverId, storage);
}

/** The owned server whose tab was remembered most recently (the last one used), or null. */
export function readLastRememberedServerId(storage: Storage = localStorage): string | null {
  return readScopedIndex(OWNED_SCOPE_SPEC, storage)[0] ?? null;
}

/**
 * Remember `sessionName` as the last tab of owned `serverId`. A null/empty name
 * deliberately forgets it (only used for an explicit "this server has no tab").
 * Callers must not pass a fallback or an unresolved selection here.
 */
export function writeServerSession(serverId: string, sessionName: string | null, storage: Storage = localStorage): void {
  writeScopedServerSession(OWNED_SCOPE_SPEC, serverId, sessionName, storage);
}

export function readSharedServerSession(serverId: string, storage: Storage = localStorage): string | null {
  return readScopedServerSession(SHARED_SCOPE_SPEC, serverId, storage);
}

/** The shared server whose tab was remembered most recently, or null. */
export function readLastRememberedSharedServerId(storage: Storage = localStorage): string | null {
  return readScopedIndex(SHARED_SCOPE_SPEC, storage)[0] ?? null;
}

/**
 * Remember `sessionName` as the last tab of a `server`-kind shared `serverId`.
 * Stored in an isolated shared namespace so shared server memory never pollutes
 * owned server snapshots or `readLastRememberedServerId`.
 */
export function writeSharedServerSession(serverId: string, sessionName: string | null, storage: Storage = localStorage): void {
  writeScopedServerSession(SHARED_SCOPE_SPEC, serverId, sessionName, storage);
}

/** Clear both durable and in-memory owned and shared server tab snapshots (e.g. on logout). */
export function clearServerTabState(storage: Storage = localStorage): void {
  pendingFallbackByStorage.delete(storage);
  try {
    storage.removeItem(SERVER_SESSION_INDEX_STORAGE_KEY);
    storage.removeItem(SHARED_SERVER_SESSION_INDEX_STORAGE_KEY);
  } catch { /* ignore */ }
  try {
    const keys: string[] = [];
    const len = typeof storage.length === 'number' ? storage.length : 0;
    if (typeof storage.key === 'function') {
      for (let i = 0; i < len; i += 1) {
        const k = storage.key(i);
        if (k && (k.startsWith(OWNED_SESSION_STORAGE_PREFIX) || k.startsWith(SHARED_SESSION_STORAGE_PREFIX))) {
          keys.push(k);
        }
      }
    }
    for (const k of keys) {
      try { storage.removeItem(k); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
