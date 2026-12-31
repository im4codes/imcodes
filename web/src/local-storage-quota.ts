import { TIMELINE_OPTIMISTIC_EVENT_ID_PREFIX } from '@shared/timeline-send-identity.js';
import {
  PENDING_SETTLED_STORAGE_PREFIX,
  compactOversizedPendingSettledStorage,
} from './util/pending-optimistic-store.js';

export const TIMELINE_SNAPSHOT_STORAGE_PREFIX = 'rcc_timeline_snapshot:';
export const FILE_BROWSER_SNAPSHOT_KEY_PREFIX = 'rcc_fb_snapshot_v1';
export const TERMINAL_FRAME_STORAGE_PREFIX = 'deck_frame_';
export const MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT = 12;
export const MAX_LOCAL_TIMELINE_SNAPSHOT_TOTAL_CHARS = 1_536 * 1024;
/** Keep a single composer draft bounded so one paste cannot consume the tab's entire session store. */
export const COMPOSER_DRAFT_MAX_CHARS = 64 * 1024;

function isQuotaExceededError(error: unknown): boolean {
  if (!(error instanceof DOMException)) return false;
  return error.name === 'QuotaExceededError'
    || error.name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || error.code === 22
    || error.code === 1014;
}

function isReclaimableStorageKey(key: string): boolean {
  return key.startsWith(FILE_BROWSER_SNAPSHOT_KEY_PREFIX)
    || key.startsWith(TERMINAL_FRAME_STORAGE_PREFIX);
}

/**
 * Lower values are reclaimed first.
 *
 * Timeline snapshots are deliberately absent from this eviction list. They are
 * the only synchronous first-paint source after a page reload and belong to
 * independent chat windows: a write for one window (or an unrelated setting)
 * must never make another window blank. Terminal/file-browser frames are the
 * only caches cheap enough to reclaim automatically.
 */
function evictionPriority(key: string): number {
  if (key.startsWith(TERMINAL_FRAME_STORAGE_PREFIX)) return 0;
  return 1;
}

function collectReclaimableStorageKeys(storage: Storage, retainKey: string): string[] {
  const keys: string[] = [];
  let len = 0;
  try { len = typeof storage.length === 'number' ? storage.length : 0; } catch { return keys; }
  if (typeof storage.key !== 'function') return keys;
  for (let i = 0; i < len; i += 1) {
    let key: string | null = null;
    try { key = storage.key(i); } catch { continue; }
    if (!key || key === retainKey || !isReclaimableStorageKey(key)) continue;
    keys.push(key);
  }
  return keys.sort((left, right) => {
    const priorityDelta = evictionPriority(left) - evictionPriority(right);
    if (priorityDelta !== 0) return priorityDelta;
    let leftSize = 0;
    let rightSize = 0;
    try { leftSize = storage.getItem(left)?.length ?? 0; } catch { leftSize = 0; }
    try { rightSize = storage.getItem(right)?.length ?? 0; } catch { rightSize = 0; }
    return rightSize - leftSize;
  });
}

function readTimelineSnapshotTimestamp(raw: string | null): number {
  if (!raw) return 0;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return 0;
    const last = parsed[parsed.length - 1] as { ts?: unknown } | null | undefined;
    return typeof last?.ts === 'number' && Number.isFinite(last.ts) ? last.ts : 0;
  } catch {
    return 0;
  }
}

export function collectTimelineSnapshotEvictionCandidates(
  storage: Storage,
  retainKey: string,
  preferredServerId?: string,
): Array<{ key: string; ts: number; length: number }> {
  const candidates: Array<{ key: string; ts: number; length: number; isPreferredServer: boolean }> = [];
  let len = 0;
  try { len = typeof storage.length === 'number' ? storage.length : 0; } catch { return []; }
  if (typeof storage.key !== 'function') return [];
  const preferredPrefix = preferredServerId ? `${TIMELINE_SNAPSHOT_STORAGE_PREFIX}${preferredServerId}:` : null;
  for (let i = 0; i < len; i += 1) {
    let key: string | null = null;
    try { key = storage.key(i); } catch { continue; }
    if (!key || key === retainKey || !key.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) continue;
    let raw: string | null = null;
    try { raw = storage.getItem(key); } catch { raw = null; }
    candidates.push({
      key,
      ts: readTimelineSnapshotTimestamp(raw),
      length: raw?.length ?? 0,
      isPreferredServer: Boolean(preferredPrefix && key.startsWith(preferredPrefix)),
    });
  }
  candidates.sort((left, right) => {
    if (left.isPreferredServer !== right.isPreferredServer) {
      return left.isPreferredServer ? 1 : -1;
    }
    if (left.ts !== right.ts) return left.ts - right.ts;
    return right.length - left.length;
  });
  return candidates.map(({ key, ts, length }) => ({ key, ts, length }));
}

export function pruneOverflowTimelineSnapshots(
  storage: Storage,
  retainKey: string,
  incomingLength: number,
  preferredServerId?: string,
): void {
  let len = 0;
  try { len = typeof storage.length === 'number' ? storage.length : 0; } catch { return; }
  if (typeof storage.key !== 'function') return;
  let totalCount = 0;
  let totalOtherChars = 0;
  let hasRetainKey = false;
  for (let i = 0; i < len; i += 1) {
    let key: string | null = null;
    try { key = storage.key(i); } catch { continue; }
    if (!key || !key.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) continue;
    totalCount += 1;
    if (key === retainKey) {
      hasRetainKey = true;
      continue;
    }
    try { totalOtherChars += storage.getItem(key)?.length ?? 0; } catch { /* ignore */ }
  }
  const effectiveCount = hasRetainKey ? totalCount : totalCount + 1;
  const effectiveChars = totalOtherChars + incomingLength;
  if (
    effectiveCount <= MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT
    && effectiveChars <= MAX_LOCAL_TIMELINE_SNAPSHOT_TOTAL_CHARS
  ) {
    return;
  }
  const candidates = collectTimelineSnapshotEvictionCandidates(storage, retainKey, preferredServerId);
  let remainingCount = effectiveCount;
  let remainingChars = effectiveChars;
  for (const candidate of candidates) {
    if (
      remainingCount <= MAX_LOCAL_TIMELINE_SNAPSHOT_COUNT
      && remainingChars <= MAX_LOCAL_TIMELINE_SNAPSHOT_TOTAL_CHARS
    ) {
      break;
    }
    try {
      storage.removeItem(candidate.key);
      remainingCount -= 1;
      remainingChars = Math.max(incomingLength, remainingChars - candidate.length);
    } catch {
      break;
    }
  }
}

let pendingSettledStartupCompacted = false;

/**
 * Compact legacy oversized `imcodes:pending-settled:v1:*` keys once per boot.
 * Never throws and never touches active `imcodes:pending-optimistic:v1:*` queues.
 */
export function compactPendingSettledStorageOnStartup(storage?: Storage): number {
  if (!storage && pendingSettledStartupCompacted) return 0;
  try {
    const compacted = compactOversizedPendingSettledStorage(storage);
    if (!storage) pendingSettledStartupCompacted = true;
    return compacted;
  } catch {
    return 0;
  }
}

function snapshotContainsPendingOptimisticRow(raw: string | null): boolean {
  if (!raw) return false;
  let parsed: unknown;
  try { parsed = JSON.parse(raw) as unknown; } catch { return true; }
  if (!Array.isArray(parsed)) return true;
  return parsed.some((ev) => {
    if (!ev || typeof ev !== 'object') return false;
    const rec = ev as { type?: unknown; eventId?: unknown; payload?: Record<string, unknown> };
    if (rec.type !== 'user.message') return false;
    if (typeof rec.eventId !== 'string' || !rec.eventId.startsWith(TIMELINE_OPTIMISTIC_EVENT_ID_PREFIX)) return false;
    const payload = rec.payload;
    if (!payload) return false;
    return payload.pending === true && payload.failed !== true && payload.acked !== true && payload.queued !== true;
  });
}

function hasPendingSnapshotInStorage(
  storage: Storage,
  settledKey: string,
  protectedCacheKeys?: ReadonlySet<string>,
): boolean {
  const cacheKey = settledKey.slice(PENDING_SETTLED_STORAGE_PREFIX.length);
  if (protectedCacheKeys?.has(cacheKey)) return true;
  try {
    return snapshotContainsPendingOptimisticRow(storage.getItem(`${TIMELINE_SNAPSHOT_STORAGE_PREFIX}${cacheKey}`));
  } catch {
    return true;
  }
}

export function collectPendingSettledEvictionCandidates(
  storage: Storage,
  retainKey: string,
  preferredServerId?: string,
  protectedCacheKeys?: ReadonlySet<string>,
): Array<{ key: string; length: number }> {
  const candidates: Array<{ key: string; length: number; isPreferredServer: boolean }> = [];
  let len = 0;
  try { len = typeof storage.length === 'number' ? storage.length : 0; } catch { return []; }
  if (typeof storage.key !== 'function') return [];
  const preferredPrefix = preferredServerId ? `${PENDING_SETTLED_STORAGE_PREFIX}${preferredServerId}:` : null;
  for (let i = 0; i < len; i += 1) {
    let key: string | null = null;
    try { key = storage.key(i); } catch { continue; }
    if (!key || key === retainKey || !key.startsWith(PENDING_SETTLED_STORAGE_PREFIX)) continue;
    // Only reclaim settled tombstones when the same-storage snapshot has no
    // pending optimistic user message row relying on them.
    if (hasPendingSnapshotInStorage(storage, key, protectedCacheKeys)) continue;
    let length = 0;
    try { length = storage.getItem(key)?.length ?? 0; } catch { length = 0; }
    candidates.push({
      key,
      length,
      isPreferredServer: Boolean(preferredPrefix && key.startsWith(preferredPrefix)),
    });
  }
  candidates.sort((left, right) => {
    if (left.isPreferredServer !== right.isPreferredServer) {
      return left.isPreferredServer ? 1 : -1;
    }
    return right.length - left.length;
  });
  return candidates.map(({ key, length }) => ({ key, length }));
}

export type CriticalStorageWriteStatus = 'ok' | 'quota' | 'error';

/**
 * Persist critical small navigation/routing keys (`rcc_session_*`, `rcc_server`,
 * `imcodes_session_list_cache_v1`) even when `localStorage` has been saturated
 * by per-session `rcc_timeline_snapshot:*` caches (which remain backed in IDB).
 * Preserves the stricter non-eviction contract of `safeLocalStorageSetItem` for
 * general keys, and distinguishes `'quota'` from `'error'` (`SecurityError`, etc.)
 * so callers never build an in-memory fallback on non-quota failures.
 */
export function writeCriticalStorageItemDetailed(
  storage: Storage,
  key: string,
  value: string,
  options?: { preferredServerId?: string },
): CriticalStorageWriteStatus {
  try {
    storage.setItem(key, value);
    return 'ok';
  } catch (error) {
    if (!isQuotaExceededError(error)) return 'error';
  }

  if (compactOversizedPendingSettledStorage(storage) > 0) {
    try {
      storage.setItem(key, value);
      return 'ok';
    } catch (error) {
      if (!isQuotaExceededError(error)) return 'error';
    }
  }

  for (const candidate of collectReclaimableStorageKeys(storage, key)) {
    try {
      storage.removeItem(candidate);
      storage.setItem(key, value);
      return 'ok';
    } catch (error) {
      if (!isQuotaExceededError(error)) return 'error';
    }
  }

  const protectedSettledCacheKeys = new Set<string>();
  for (const candidate of collectTimelineSnapshotEvictionCandidates(storage, key, options?.preferredServerId)) {
    const cacheKey = candidate.key.slice(TIMELINE_SNAPSHOT_STORAGE_PREFIX.length);
    try {
      if (snapshotContainsPendingOptimisticRow(storage.getItem(candidate.key))) {
        protectedSettledCacheKeys.add(cacheKey);
      }
    } catch {
      protectedSettledCacheKeys.add(cacheKey);
    }
    try {
      storage.removeItem(candidate.key);
      storage.setItem(key, value);
      return 'ok';
    } catch (error) {
      if (!isQuotaExceededError(error)) return 'error';
    }
  }

  for (const candidate of collectPendingSettledEvictionCandidates(storage, key, options?.preferredServerId, protectedSettledCacheKeys)) {
    try {
      storage.removeItem(candidate.key);
      storage.setItem(key, value);
      return 'ok';
    } catch (error) {
      if (!isQuotaExceededError(error)) return 'error';
    }
  }

  return 'quota';
}

export function writeCriticalStorageItem(
  storage: Storage,
  key: string,
  value: string,
  options?: { preferredServerId?: string },
): boolean {
  return writeCriticalStorageItemDetailed(storage, key, value, options) === 'ok';
}

export function safeCriticalLocalStorageSetItem(
  key: string,
  value: string,
  options?: { preferredServerId?: string },
): boolean {
  try {
    return writeCriticalStorageItem(window.localStorage, key, value, options);
  } catch {
    return false;
  }
}

export function safeLocalStorageSetItem(
  key: string,
  value: string,
  options?: { clearOwnTimelineSnapshotOnFailure?: boolean },
): boolean {
  const storage = window.localStorage;
  try {
    storage.setItem(key, value);
    return true;
  } catch (error) {
    if (!isQuotaExceededError(error)) return false;
  }

  // Reclaim the minimum necessary space. The previous implementation removed
  // every volatile entry before a single retry, so one full-store write erased
  // all other sessions' synchronous timeline seeds. Switching back to any of
  // those sessions then had to wait for IndexedDB and painted a blank pane.
  // A timeline write belongs to one chat window. It may self-shrink/self-clear
  // below, but it must not reclaim terminal or file snapshots that may belong
  // to another window. Non-timeline settings may still reclaim those cheaper
  // caches, while timeline snapshots remain protected in every case.
  if (compactOversizedPendingSettledStorage(storage) > 0) {
    try {
      storage.setItem(key, value);
      return true;
    } catch (error) {
      if (!isQuotaExceededError(error)) return false;
    }
  }

  const isTimelineWrite = key.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX);
  const reclaimable = isTimelineWrite
    ? []
    : collectReclaimableStorageKeys(storage, key);
  for (const candidate of reclaimable) {
    try {
      storage.removeItem(candidate);
      storage.setItem(key, value);
      return true;
    } catch (error) {
      if (!isQuotaExceededError(error)) return false;
    }
  }
  if (!isTimelineWrite) {
    for (const candidate of collectPendingSettledEvictionCandidates(storage, key)) {
      try {
        storage.removeItem(candidate.key);
        storage.setItem(key, value);
        return true;
      } catch (error) {
        if (!isQuotaExceededError(error)) return false;
      }
    }
  }
  // Timeline windows own only their own bounded cache. If even the smallest
  // self-budgeted tail cannot be stored, the caller may discard THIS key — but
  // never another window's snapshot — before falling back to IDB/daemon.
  if (options?.clearOwnTimelineSnapshotOnFailure
    && key.startsWith(TIMELINE_SNAPSHOT_STORAGE_PREFIX)) {
    try { storage.removeItem(key); } catch { /* ignore */ }
  }
  return false;
}

export function safeLocalStorageRemoveItem(key: string): boolean {
  try {
    window.localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) return window.sessionStorage;
  } catch { /* fall through to the global shim/implementation */ }
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

// Keep a bounded in-memory copy when a browser refuses all sessionStorage
// writes. This survives composer unmount/remount during a tab switch without
// evicting any other session's persisted draft.
const sessionDraftFallback = new Map<string, string>();
// A fallback value is authoritative only while the corresponding storage
// write is known to be unavailable.  Once storage is readable and has no key,
// do not resurrect a stale value from an earlier component instance.
const sessionDraftFallbackPending = new Set<string>();
const sessionDraftFallbackStorage = new Map<string, Storage | null>();

/** Session-storage counterpart used by transient composer state. */
export function safeSessionStorageGetItem(key: string): string | null {
  const storage = getSessionStorage();
  if (storage) {
    try {
      const persisted = storage.getItem(key);
      if (persisted !== null) return persisted;
      if (!sessionDraftFallbackPending.has(key)) return null;
      if (sessionDraftFallbackStorage.get(key) !== storage) return null;
    } catch { /* use the in-memory copy below */ }
  }
  return sessionDraftFallback.get(key) ?? null;
}

/**
 * Persist a draft without allowing a large paste or a full tab store to take
 * down a tab during a React unmount.  Only the current draft key may be
 * removed on retry; other sessions' drafts are never evicted.
 */
export function safeSessionStorageSetItem(
  key: string,
  value: string,
  maxLength = COMPOSER_DRAFT_MAX_CHARS,
): boolean {
  const bounded = value.length > maxLength ? value.slice(0, maxLength) : value;
  // Keep the latest bounded value before touching storage, so quota/security
  // failures leave a recoverable draft for a same-page remount.
  sessionDraftFallback.set(key, bounded);
  sessionDraftFallbackPending.add(key);
  const storage = getSessionStorage();
  sessionDraftFallbackStorage.set(key, storage);
  if (!storage) return false;
  try {
    // Bound before the first write as well as on quota retry. A successful
    // write must never allow one paste to consume the entire session store.
    storage.setItem(key, bounded);
    sessionDraftFallbackPending.delete(key);
    return true;
  } catch (error) {
    if (!isQuotaExceededError(error)) return false;
  }
  try {
    storage.setItem(key, bounded);
    sessionDraftFallbackPending.delete(key);
    return true;
  } catch (error) {
    if (!isQuotaExceededError(error)) return false;
  }
  // Replacing a very large value can itself exceed a strict implementation's
  // temporary quota. Removing only this key makes the compact retry possible
  // without deleting another session's data.
  try { storage.removeItem(key); } catch { return false; }
  try {
    storage.setItem(key, bounded);
    sessionDraftFallbackPending.delete(key);
    return true;
  } catch { return false; }
}

export function safeSessionStorageRemoveItem(key: string): boolean {
  sessionDraftFallback.delete(key);
  sessionDraftFallbackPending.delete(key);
  sessionDraftFallbackStorage.delete(key);
  const storage = getSessionStorage();
  if (!storage) return false;
  try { storage.removeItem(key); return true; } catch { return false; }
}
