/** Device-local tab snapshot helpers.  Server ids are part of the key so a
 * session/tab from one server can never become the default for another.
 *
 * The snapshot is the user's last deliberately opened tab on that server. It is
 * only ever written from an explicit user choice (see `setActiveSession`'s
 * `remember` option in app.tsx), never from an unresolved selection or from an
 * automatic fallback, so "nothing selected yet" or "the saved tab no longer
 * exists" cannot erase or replace it.
 *
 * Storage is bounded: an MRU index of server ids caps how many snapshots are
 * kept, evicting the least recently used one's key. */
import { writeCriticalStorageItem } from './local-storage-quota.js';

export const SERVER_SESSION_INDEX_STORAGE_KEY = 'rcc_session_index_v1';
/** Far above any realistic server count; bounds stale keys left by deleted servers. */
export const MAX_REMEMBERED_SERVER_SESSIONS = 64;
const MAX_REMEMBERED_VALUE_LENGTH = 1_024;
const MAX_SERVER_ID_LENGTH = 512;

interface PendingTabFallback {
  tabs: Map<string, string | null>;
  index?: string[];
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
    pending = { tabs: new Map(), storageLengthWhenStored: safeStorageLength(storage) };
    pendingFallbackByStorage.set(storage, pending);
  }
  return pending;
}

function pruneFallbackIfEmpty(storage: Storage, pending: PendingTabFallback): void {
  if (pending.tabs.size === 0 && pending.index === undefined) {
    pendingFallbackByStorage.delete(storage);
  }
}

export function serverSessionStorageKey(serverId: string): string {
  return `rcc_session_${encodeURIComponent(serverId)}`;
}

export function readServerSession(serverId: string, storage: Storage = localStorage): string | null {
  if (!serverId) return null;
  try {
    const key = serverSessionStorageKey(serverId);
    // Read the pre-scoped spelling once for backwards compatibility with
    // older builds; all new writes use the encoded key.
    const legacyKey = `rcc_session_${serverId}`;
    const value = storage.getItem(key) ?? (legacyKey === key ? null : storage.getItem(legacyKey));
    const pending = getReadableFallback(storage);
    if (pending?.tabs.has(serverId)) {
      const fallback = pending.tabs.get(serverId) ?? null;
      return fallback && fallback.length <= MAX_REMEMBERED_VALUE_LENGTH ? fallback : null;
    }
    return value && value.length <= MAX_REMEMBERED_VALUE_LENGTH ? value : null;
  } catch {
    return null;
  }
}

function readIndex(storage: Storage): string[] {
  try {
    const raw = storage.getItem(SERVER_SESSION_INDEX_STORAGE_KEY);
    const pending = getReadableFallback(storage);
    if (pending?.index !== undefined) {
      return pending.index.slice(0, MAX_REMEMBERED_SERVER_SESSIONS);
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

function writeIndex(storage: Storage, index: readonly string[], preferredServerId?: string): void {
  const bounded = index.slice(0, MAX_REMEMBERED_SERVER_SESSIONS);
  try {
    if (bounded.length === 0) {
      storage.removeItem(SERVER_SESSION_INDEX_STORAGE_KEY);
      const pending = getReadableFallback(storage);
      if (pending) {
        pending.index = undefined;
        pruneFallbackIfEmpty(storage, pending);
      }
      return;
    }
    const serialized = JSON.stringify(bounded);
    const persisted = writeCriticalStorageItem(
      storage,
      SERVER_SESSION_INDEX_STORAGE_KEY,
      serialized,
      preferredServerId ? { preferredServerId } : undefined,
    );
    if (persisted) {
      const pending = getReadableFallback(storage);
      if (pending) {
        pending.index = undefined;
        pruneFallbackIfEmpty(storage, pending);
      }
    } else {
      const pending = ensureFallback(storage);
      pending.index = bounded;
      pending.storageLengthWhenStored = safeStorageLength(storage);
    }
  } catch {
    const pending = ensureFallback(storage);
    pending.index = bounded;
    pending.storageLengthWhenStored = safeStorageLength(storage);
  }
}

/** The server whose tab was remembered most recently (the last one used), or null. */
export function readLastRememberedServerId(storage: Storage = localStorage): string | null {
  return readIndex(storage)[0] ?? null;
}

/**
 * Remember `sessionName` as the last tab of `serverId`. A null/empty name
 * deliberately forgets it (only used for an explicit "this server has no tab").
 * Callers must not pass a fallback or an unresolved selection here.
 */
export function writeServerSession(serverId: string, sessionName: string | null, storage: Storage = localStorage): void {
  if (!serverId || serverId.length > MAX_SERVER_ID_LENGTH) return;
  const key = serverSessionStorageKey(serverId);
  if (sessionName && sessionName.length <= MAX_REMEMBERED_VALUE_LENGTH) {
    const currentIndex = readIndex(storage);
    const index = [serverId, ...currentIndex.filter((id) => id !== serverId)];
    const evicted = index.splice(MAX_REMEMBERED_SERVER_SESSIONS);
    for (const evictedId of evicted) {
      try {
        storage.removeItem(serverSessionStorageKey(evictedId));
      } catch { /* ignore */ }
      const pending = getReadableFallback(storage);
      pending?.tabs.delete(evictedId);
    }

    const persisted = writeCriticalStorageItem(
      storage,
      key,
      sessionName,
      { preferredServerId: serverId },
    );
    if (persisted) {
      const pending = getReadableFallback(storage);
      if (pending) {
        pending.tabs.delete(serverId);
        pruneFallbackIfEmpty(storage, pending);
      }
    } else {
      const pending = ensureFallback(storage);
      pending.tabs.set(serverId, sessionName);
      pending.storageLengthWhenStored = safeStorageLength(storage);
    }
    writeIndex(storage, index, serverId);
    return;
  }

  let removed = false;
  try {
    storage.removeItem(key);
    removed = true;
  } catch {
    removed = false;
  }
  const pending = getReadableFallback(storage);
  if (removed) {
    if (pending) {
      pending.tabs.delete(serverId);
      pruneFallbackIfEmpty(storage, pending);
    }
  } else {
    const ensured = ensureFallback(storage);
    ensured.tabs.set(serverId, null);
    ensured.storageLengthWhenStored = safeStorageLength(storage);
  }
  writeIndex(storage, readIndex(storage).filter((id) => id !== serverId));
}

/** Clear both durable and in-memory server tab snapshots (e.g. on logout). */
export function clearServerTabState(storage: Storage = localStorage): void {
  pendingFallbackByStorage.delete(storage);
  try {
    storage.removeItem(SERVER_SESSION_INDEX_STORAGE_KEY);
  } catch { /* ignore */ }
  try {
    const keys: string[] = [];
    const len = typeof storage.length === 'number' ? storage.length : 0;
    if (typeof storage.key === 'function') {
      for (let i = 0; i < len; i += 1) {
        const k = storage.key(i);
        if (k && k.startsWith('rcc_session_')) keys.push(k);
      }
    }
    for (const k of keys) {
      try { storage.removeItem(k); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}
