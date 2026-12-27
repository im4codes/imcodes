import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import {
  SYNCED_PREF_ANONYMOUS_SCOPE,
  SYNCED_PREF_OWNER_STORAGE_KEY,
  SYNCED_PREF_STORAGE_PREFIX,
  parseSyncedPreference,
  type SyncedPreferencePayload,
} from '@shared/synced-preference.js';
import * as api from '../api.js';
import { getCurrentAuthEpoch, getCurrentAuthScope } from '../stores/auth-scope.js';
import { safeLocalStorageSetItem } from '../local-storage-quota.js';

export interface UseSyncedPreferenceOptions {
  /** Override whether syncing and local cache access are enabled (default: auth-derived). */
  enabled?: boolean;
}

function lsKey(key: string, scope?: string): string {
  return `${SYNCED_PREF_STORAGE_PREFIX}${scope ? `${encodeURIComponent(scope)}:` : ''}${key}`;
}
function readLocal<T>(storageKey: string): SyncedPreferencePayload<T> | null {
  try { return parseSyncedPreference<T>(localStorage.getItem(storageKey)); } catch { return null; }
}
function localValue<T>(storageKey: string, fallback: T): T {
  const local = readLocal<T>(storageKey);
  return local === null ? fallback : local.v;
}
function writeLocal<T>(storageKey: string, payload: SyncedPreferencePayload<T>, ownerScopeKey: string | null): void {
  if (ownerScopeKey) {
    ensureSyncedPrefOwnerFence(ownerScopeKey);
  }
  // Preferences are durable intent: quota recovery evicts volatile snapshots first.
  safeLocalStorageSetItem(storageKey, JSON.stringify(payload));
}
function samePrefValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function readApiAuthState(): { hasFn: boolean; userId: string | null } {
  let fn: (() => string | null) | undefined;
  try {
    fn = (api as { getExpectedUserId?: () => string | null }).getExpectedUserId;
  } catch {
    // Partial vi.mock('../api.js') omits getExpectedUserId (Vitest proxy throws on access).
    return { hasFn: false, userId: null };
  }
  if (typeof fn !== 'function') return { hasFn: false, userId: null };
  try {
    const raw = fn();
    return { hasFn: true, userId: typeof raw === 'string' && raw.trim() ? raw.trim() : null };
  } catch {
    return { hasFn: true, userId: null };
  }
}

function subscribeApiAuthIdentityChange(listener: () => void): (() => void) | undefined {
  let sub: ((cb: () => void) => () => void) | undefined;
  try {
    sub = (api as { subscribeAuthIdentityChange?: (cb: () => void) => () => void }).subscribeAuthIdentityChange;
  } catch {
    // Partial vi.mock('../api.js') omits subscribeAuthIdentityChange.
    return undefined;
  }
  if (typeof sub !== 'function') return undefined;
  return sub(listener);
}

function isApiAuthStillAuthenticated(): boolean {
  const state = readApiAuthState();
  return !state.hasFn || state.userId !== null;
}

/**
 * Detect out-of-band account swaps on cold start (e.g. session cookie replaced
 * without clicking UI Logout). If a different authenticated owner stamped
 * `SYNCED_PREF_OWNER_STORAGE_KEY`, purge all `rcc_sync_*` keys before reading
 * or reconciling so the previous account's preferences can never be read or
 * uploaded into the new account's server DB.
 */
function ensureSyncedPrefOwnerFence(ownerScopeKey: string | null): void {
  if (!ownerScopeKey) return;
  try {
    const existing = localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY);
    if (existing && existing !== ownerScopeKey) {
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(SYNCED_PREF_STORAGE_PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) localStorage.removeItem(k);
    }
    if (existing !== ownerScopeKey) {
      localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, ownerScopeKey);
    }
  } catch {
    // Ignore restricted/unavailable storage.
  }
}

function doesDiskOwnerMatch(ownerScopeKey: string | null): boolean {
  if (!ownerScopeKey) return true;
  try {
    const existing = localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY);
    return !existing || existing === ownerScopeKey;
  } catch {
    return false;
  }
}

interface SyncedPrefIdentity {
  storageKey: string;
  key: string;
  enabled: boolean;
  authEpoch: number;
  ownerScopeKey: string | null;
}

/** Whole-value LWW cache. Inventory/render projections must never be saved here.
 * Reconcile on mount/resume/reconnect; a failed read is not a missing preference.
 * Scope and auth-identity changes cancel pending requests/timers, reset in-memory
 * state, and fence old render callbacks so preferences never cross accounts.
 */
export function useSyncedPreference<T>(
  key: string,
  defaultValue: T,
  debounceMs = 300,
  localScope?: string,
  options?: UseSyncedPreferenceOptions,
): [T, (value: T | ((prev: T) => T)) => void, boolean] {
  const [, bumpAuthTick] = useState(0);
  useEffect(() => {
    return subscribeApiAuthIdentityChange(() => bumpAuthTick((n) => n + 1));
  }, []);

  const apiAuth = readApiAuthState();
  const enabled = options?.enabled !== false
    && localScope !== SYNCED_PREF_ANONYMOUS_SCOPE
    && (!apiAuth.hasFn || apiAuth.userId !== null);
  const authEpoch = getCurrentAuthEpoch();
  const ownerScopeKey = enabled && apiAuth.hasFn && apiAuth.userId
    ? getCurrentAuthScope(undefined, apiAuth.userId).scopeKey
    : null;

  // Enforce cold-start out-of-band owner fence BEFORE reading localStorage.
  if (enabled && ownerScopeKey) {
    ensureSyncedPrefOwnerFence(ownerScopeKey);
  }

  const storageKey = lsKey(key, localScope);
  const owner = useRef<SyncedPrefIdentity>({ storageKey, key, enabled, authEpoch, ownerScopeKey });
  if (
    owner.current.storageKey !== storageKey
    || owner.current.key !== key
    || owner.current.enabled !== enabled
    || owner.current.authEpoch !== authEpoch
    || owner.current.ownerScopeKey !== ownerScopeKey
  ) {
    owner.current = { storageKey, key, enabled, authEpoch, ownerScopeKey };
  }
  const identity = owner.current;

  const [state, setState] = useState(() => ({
    identity,
    value: enabled ? localValue(storageKey, defaultValue) : defaultValue,
  }));
  const [hydratedOwner, setHydratedOwner] = useState<SyncedPrefIdentity | null>(null);
  const latest = useRef<{ identity: SyncedPrefIdentity; payload: SyncedPreferencePayload<T> | null } | null>(null);
  if (latest.current?.identity !== identity) {
    latest.current = { identity, payload: enabled ? readLocal<T>(storageKey) : null };
  }
  const isIdentityLive = (target: SyncedPrefIdentity): boolean => (
    owner.current === target
    && target.enabled
    && getCurrentAuthEpoch() === target.authEpoch
    && isApiAuthStillAuthenticated()
    && (!target.ownerScopeKey || doesDiskOwnerMatch(target.ownerScopeKey))
  );
  const readLatest = () => {
    if (!isIdentityLive(identity)) return null;
    const local = readLocal<T>(storageKey);
    const memory = latest.current?.identity === identity ? latest.current.payload : null;
    return local && (!memory || local.t >= memory.t) ? local : memory;
  };
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controller = useRef<AbortController | null>(null);

  useEffect(() => {
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    if (!enabled) {
      controller.current?.abort();
      controller.current = null;
      latest.current = { identity, payload: null };
      setHydratedOwner(null);
      setState((prev) => (prev.identity === identity ? prev : { identity, value: defaultValue }));
      return undefined;
    }

    const abort = new AbortController();
    controller.current = abort;
    let cancelled = false;
    let running = false;
    let queued = false;
    const active = () => !cancelled && isIdentityLive(identity);
    const cancelForAuthTransition = () => {
      if (getCurrentAuthEpoch() === identity.authEpoch && isApiAuthStillAuthenticated()) return;
      cancelled = true;
      abort.abort();
      if (debounceTimer.current !== null) {
        clearTimeout(debounceTimer.current);
        debounceTimer.current = null;
      }
      if (latest.current?.identity === identity) {
        latest.current = { identity, payload: null };
      }
    };
    const unsubscribeAuthCancel = subscribeApiAuthIdentityChange(cancelForAuthTransition);
    const apply = (payload: SyncedPreferencePayload<T>, writeToDisk: boolean) => {
      if (!active()) return;
      const prevPayload = latest.current?.identity === identity ? latest.current.payload : null;
      const diskLocal = readLocal<T>(storageKey);
      const matchesPrev = prevPayload !== null && samePrefValue(payload.v, prevPayload.v);
      const matchesDisk = diskLocal !== null && samePrefValue(payload.v, diskLocal.v);
      latest.current = { identity, payload };
      if (writeToDisk && !matchesDisk) {
        writeLocal(storageKey, payload, ownerScopeKey);
      }
      if (matchesPrev) return;
      setState((prev) => (
        prev.identity === identity && samePrefValue(prev.value, payload.v)
          ? prev
          : { identity, value: payload.v }
      ));
    };
    setState((prev) => (prev.identity === identity ? prev : { identity, value: localValue(storageKey, defaultValue) }));

    const reconcile = async () => {
      if (!active()) return;
      if (ownerScopeKey) ensureSyncedPrefOwnerFence(ownerScopeKey);
      if (running) { queued = true; return; }
      running = true;
      do {
        queued = false;
        try {
          const raw = await api.getUserPref(key, { strict: true, signal: abort.signal });
          if (!active()) return;
          const remote = parseSyncedPreference<T>(raw);
          const local = readLatest();
          if (raw != null && !remote) continue; // corrupt/legacy data is not a reset
          if (remote && (!local || remote.t >= local.t)) apply(remote, true);
          else if (local && active()) await api.saveUserPref(key, JSON.stringify(local), { signal: abort.signal });
        } catch (error) {
          if (active()) console.warn(`[useSyncedPreference] failed to reconcile pref "${key}":`, error);
        } finally {
          if (active()) setHydratedOwner(identity);
        }
      } while (queued && active());
      running = false;
    };
    const wake = () => { void reconcile(); };
    const visible = () => { if (document.visibilityState === 'visible') wake(); };
    const storage = (event: StorageEvent) => {
      if (!active() || event.key !== storageKey) return;
      const incoming = parseSyncedPreference<T>(event.newValue);
      const local = readLatest();
      if (incoming && (!local || incoming.t >= local.t)) apply(incoming, false);
      else if (local && incoming && incoming.t < local.t && active()) {
        // An older tab may have overwritten the shared storage row already.
        // Restore known intent too, so an offline reload cannot resurrect it.
        writeLocal(storageKey, local, ownerScopeKey);
      }
    };
    wake();
    window.addEventListener('online', wake);
    window.addEventListener('focus', wake);
    window.addEventListener('storage', storage);
    document.addEventListener('visibilitychange', visible);
    return () => {
      cancelled = true;
      unsubscribeAuthCancel?.();
      abort.abort();
      if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
      window.removeEventListener('online', wake);
      window.removeEventListener('focus', wake);
      window.removeEventListener('storage', storage);
      document.removeEventListener('visibilitychange', visible);
    };
  // Default objects/arrays are often inline; scope/key/auth identity define ownership.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identity]);

  const setValue = useCallback((updater: T | ((prev: T) => T)): void => {
    if (!isIdentityLive(identity)) return;
    if (ownerScopeKey) ensureSyncedPrefOwnerFence(ownerScopeKey);
    const previous = readLatest();
    const priorValue = previous ? previous.v : (state.identity === identity ? state.value : defaultValue);
    const next = typeof updater === 'function' ? (updater as (prev: T) => T)(priorValue) : updater;
    if (previous && samePrefValue(next, previous.v)) {
      latest.current = { identity, payload: previous };
      setState((prev) => (
        prev.identity === identity && samePrefValue(prev.value, next)
          ? prev
          : { identity, value: next }
      ));
      return;
    }
    const payload: SyncedPreferencePayload<T> = { v: next, t: Math.max(Date.now(), (previous?.t ?? 0) + 1) };
    latest.current = { identity, payload };
    writeLocal(storageKey, payload, ownerScopeKey);
    setState({ identity, value: next });
    if (debounceTimer.current !== null) clearTimeout(debounceTimer.current);
    const savedIdentity = identity;
    const save = () => {
      debounceTimer.current = null;
      if (!isIdentityLive(savedIdentity) || controller.current?.signal.aborted) return;
      void api.saveUserPref(key, JSON.stringify(payload), { signal: controller.current?.signal }).catch((error) => {
        if (isIdentityLive(savedIdentity)) console.warn(`[useSyncedPreference] failed to save pref "${key}":`, error);
      });
    };
    if (debounceMs <= 0) save();
    else debounceTimer.current = setTimeout(save, debounceMs);
  }, [enabled, identity, ownerScopeKey, storageKey, key, state, defaultValue, debounceMs]);

  const currentValue = !enabled
    ? defaultValue
    : (state.identity === identity ? state.value : localValue(storageKey, defaultValue));
  return [currentValue, setValue, enabled && hydratedOwner === identity];
}
