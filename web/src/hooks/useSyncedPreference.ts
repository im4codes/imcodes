import { useState, useEffect, useRef, useCallback } from 'preact/hooks';
import {
  SYNCED_PREF_ANONYMOUS_SCOPE,
  SYNCED_PREF_OWNER_STORAGE_KEY,
  SYNCED_PREF_STORAGE_PREFIX,
  parseSyncedPreference,
  type SyncedPreferencePayload,
} from '@shared/synced-preference.js';
import * as api from '../api.js';
import { getCurrentAuthEpoch, getCurrentAuthScope, registerAuthScopedCleanup } from '../stores/auth-scope.js';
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
function writeLocal<T>(storageKey: string, payload: SyncedPreferencePayload<T>, ownerScopeKey: string | null): boolean {
  if (ownerScopeKey) {
    try {
      const existing = localStorage.getItem(SYNCED_PREF_OWNER_STORAGE_KEY);
      if (existing && existing !== ownerScopeKey) return false;
      if (!existing) localStorage.setItem(SYNCED_PREF_OWNER_STORAGE_KEY, ownerScopeKey);
    } catch {
      return false;
    }
  }
  // Preferences are durable intent: quota recovery evicts volatile snapshots first.
  safeLocalStorageSetItem(storageKey, JSON.stringify(payload));
  return true;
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

let claimedAuthEpoch: number | null = null;
let claimedOwnerScopeKey: string | null = null;
let ownerClaimCleanupRegistered = false;

/**
 * Claim `SYNCED_PREF_OWNER_STORAGE_KEY` once per authenticated `(authEpoch, ownerScopeKey)`
 * initialization (cold start, login, or SPA account switch in this tab).
 *
 * - If another authenticated owner already stamped disk, purge all `rcc_sync_*`
 *   keys before reading or reconciling so stale preferences can never be read
 *   or uploaded into the new account's server DB.
 * - Subsequent renders, mounts, writes, or reconnects under the same already-
 *   initialized `(authEpoch, ownerScopeKey)` NEVER purge or reclaim disk — if
 *   another tab switched owner in the meantime, this tab stands down instead
 *   of wiping the new owner's offline edits.
 */
function claimSyncedPrefOwnerOnce(authEpoch: number, ownerScopeKey: string | null): void {
  if (!ownerScopeKey) return;
  if (!ownerClaimCleanupRegistered) {
    ownerClaimCleanupRegistered = true;
    registerAuthScopedCleanup(() => {
      claimedAuthEpoch = null;
      claimedOwnerScopeKey = null;
    }, { scope: 'storage' });
  }
  if (claimedAuthEpoch === authEpoch && claimedOwnerScopeKey === ownerScopeKey) return;
  claimedAuthEpoch = authEpoch;
  claimedOwnerScopeKey = ownerScopeKey;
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

  // Claim owner ONCE per authenticated (authEpoch, ownerScopeKey) initialization.
  // Subsequent renders under the same identity do zero localStorage reads and
  // never reclaim ownership after a cross-tab switch.
  if (enabled && ownerScopeKey) {
    claimSyncedPrefOwnerOnce(authEpoch, ownerScopeKey);
  }

  const storageKey = lsKey(key, localScope);
  const owner = useRef<SyncedPrefIdentity>({ storageKey, key, enabled, authEpoch, ownerScopeKey });
  const identityChanged = (
    owner.current.storageKey !== storageKey
    || owner.current.key !== key
    || owner.current.enabled !== enabled
    || owner.current.authEpoch !== authEpoch
    || owner.current.ownerScopeKey !== ownerScopeKey
  );
  if (identityChanged) {
    owner.current = { storageKey, key, enabled, authEpoch, ownerScopeKey };
  }
  const identity = owner.current;

  const readInitialLocal = () => (
    enabled && (!ownerScopeKey || doesDiskOwnerMatch(ownerScopeKey))
      ? readLocal<T>(storageKey)
      : null
  );
  const [state, setState] = useState(() => {
    const initial = readInitialLocal();
    return {
      identity,
      value: initial === null ? defaultValue : initial.v,
    };
  });
  const [hydratedOwner, setHydratedOwner] = useState<SyncedPrefIdentity | null>(null);
  const latest = useRef<{ identity: SyncedPrefIdentity; payload: SyncedPreferencePayload<T> | null } | null>(null);
  if (latest.current?.identity !== identity) {
    latest.current = { identity, payload: readInitialLocal() };
  }
  const debounceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const invalidateCurrentInstance = (target: SyncedPrefIdentity) => {
    controller.current?.abort();
    if (debounceTimer.current !== null) {
      clearTimeout(debounceTimer.current);
      debounceTimer.current = null;
    }
    if (latest.current?.identity === target) {
      latest.current = { identity: target, payload: null };
    }
  };
  const isIdentityLive = (target: SyncedPrefIdentity, onInvalid?: () => void): boolean => {
    if (
      owner.current !== target
      || !target.enabled
      || getCurrentAuthEpoch() !== target.authEpoch
      || !isApiAuthStillAuthenticated()
    ) {
      onInvalid?.();
      return false;
    }
    if (target.ownerScopeKey && !doesDiskOwnerMatch(target.ownerScopeKey)) {
      invalidateCurrentInstance(target);
      onInvalid?.();
      return false;
    }
    return true;
  };
  const readLatest = (onInvalid?: () => void) => {
    if (!isIdentityLive(identity, onInvalid)) return null;
    const local = readLocal<T>(storageKey);
    const memory = latest.current?.identity === identity ? latest.current.payload : null;
    return local && (!memory || local.t >= memory.t) ? local : memory;
  };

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
    const cancelInstance = () => {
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
    const active = () => !cancelled && isIdentityLive(identity, cancelInstance);
    const cancelForAuthTransition = () => {
      if (getCurrentAuthEpoch() === identity.authEpoch && isApiAuthStillAuthenticated()) return;
      cancelInstance();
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
        if (!writeLocal(storageKey, payload, ownerScopeKey)) {
          cancelInstance();
          return;
        }
      }
      if (matchesPrev) return;
      setState((prev) => (
        prev.identity === identity && samePrefValue(prev.value, payload.v)
          ? prev
          : { identity, value: payload.v }
      ));
    };
    setState((prev) => {
      if (prev.identity === identity) return prev;
      const initial = latest.current?.identity === identity ? latest.current.payload : readInitialLocal();
      return { identity, value: initial === null ? defaultValue : initial.v };
    });

    const reconcile = async () => {
      if (!active()) return;
      if (running) { queued = true; return; }
      running = true;
      do {
        queued = false;
        try {
          const raw = await api.getUserPref(key, { strict: true, signal: abort.signal });
          if (!active()) return;
          const remote = parseSyncedPreference<T>(raw);
          const local = readLatest(cancelInstance);
          if (!active()) return;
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
      if (event.storageArea !== null && event.storageArea !== localStorage) return;
      if (event.key === SYNCED_PREF_OWNER_STORAGE_KEY) {
        if (ownerScopeKey && !doesDiskOwnerMatch(ownerScopeKey)) cancelInstance();
        return;
      }
      if (!active() || event.key !== storageKey) return;
      // Treat StorageEvent strictly as a refresh signal: never ingest unverified
      // event.newValue (e.g. a queued event from before an account switch).
      const disk = readLocal<T>(storageKey);
      if (!disk) return;
      const memory = latest.current?.identity === identity ? latest.current.payload : null;
      if (!memory || disk.t >= memory.t) apply(disk, false);
      else if (!samePrefValue(disk.v, memory.v) && active()) {
        // An older tab of the same owner may have overwritten the shared storage row already.
        // Restore known intent too, so an offline reload cannot resurrect it.
        if (!writeLocal(storageKey, memory, ownerScopeKey)) cancelInstance();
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
    const previous = readLatest();
    if (!isIdentityLive(identity)) return;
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
    if (!writeLocal(storageKey, payload, ownerScopeKey)) {
      invalidateCurrentInstance(identity);
      return;
    }
    latest.current = { identity, payload };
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
    : (state.identity === identity
      ? state.value
      : (() => {
        const initial = readInitialLocal();
        return initial === null ? defaultValue : initial.v;
      })());
  return [currentValue, setValue, enabled && hydratedOwner === identity];
}
