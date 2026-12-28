/**
 * Safe auth-scope helpers for module-level stores and caches.
 *
 * Uses a namespace import + defensive guards so partial `vi.mock('../api.js')`
 * test doubles that omit auth-identity exports never throw at import/run time,
 * while production builds automatically purge caches and bump epochs on every
 * login, logout, account switch, or primary relay URL change.
 */
import * as api from '../api.js';
import { getFileRelayUser } from '../r2-relay-preference.js';
import {
  AUTH_SCOPED_LOCAL_STORAGE_EXACT_KEYS,
  AUTH_SCOPED_LOCAL_STORAGE_PREFIXES,
  AUTH_SCOPED_SESSION_STORAGE_PREFIXES,
  PENDING_UPLOAD_DB_NAME,
} from './auth-storage-keys.js';

export interface CurrentAuthScope {
  origin: string;
  userId: string | null;
  scopeKey: string;
}

export type AuthScopedCleanupScope = 'memory' | 'storage';

export interface AuthScopedCleanupOptions {
  /**
   * - `'memory'` (default): resets on every auth identity transition, including
   *   cold-start hydration (`null -> userId`) and unauthenticated `configure()`.
   * - `'storage'`: only runs on real logout (`userId -> null`), account switch
   *   (`userA -> userB`), signed-in primary origin switch, or explicit test trigger.
   */
  scope?: AuthScopedCleanupScope;
  /** Optional stable owner identifier so fallback sweeps skip resources already owned by a live module. */
  owner?: string;
}

interface RegisteredCleanupEntry {
  scope: AuthScopedCleanupScope;
  owner?: string;
}

const cleanupListeners = new Map<() => void, RegisteredCleanupEntry>();
let apiSubscription: (() => void) | null = null;
let fallbackEpoch = 0;
let lastOrigin = '';
let lastUserId: string | null = null;
let hasTrackedAuthState = false;

function normalizeOrigin(raw: string | null | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function getCurrentPrimaryOrigin(): string {
  try {
    const fn = (api as { getApiBaseUrl?: () => string }).getApiBaseUrl;
    if (typeof fn === 'function') {
      const origin = normalizeOrigin(fn());
      if (origin) return origin;
    }
  } catch {
    // Partial mock or missing window.location.
  }
  try {
    if (typeof window !== 'undefined' && window.location?.origin) {
      return normalizeOrigin(window.location.origin);
    }
  } catch {
    // Ignore inaccessible location.
  }
  return '';
}

export function getCurrentAuthUserId(): string | null {
  try {
    const fn = (api as { getExpectedUserId?: () => string | null }).getExpectedUserId;
    if (typeof fn === 'function') {
      const raw = fn();
      if (typeof raw === 'string' && raw.trim()) return raw.trim();
      return null;
    }
  } catch {
    // Fall back to r2-relay-preference user mirror when api.ts is partially mocked.
  }
  try {
    const raw = getFileRelayUser();
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

export function resolveRelayOriginScope(explicitRelayOrigin?: string | null): string {
  const raw = typeof explicitRelayOrigin === 'string' ? explicitRelayOrigin.trim() : '';
  if (raw) {
    const normalized = normalizeOrigin(raw);
    if (normalized) return normalized;
    return '__invalid_relay__';
  }
  return getCurrentPrimaryOrigin();
}

export function getCurrentAuthScope(explicitRelayOrigin?: string | null, explicitUserId?: string | null): CurrentAuthScope {
  const origin = resolveRelayOriginScope(explicitRelayOrigin);
  const userId = explicitUserId !== undefined
    ? (typeof explicitUserId === 'string' && explicitUserId.trim() ? explicitUserId.trim() : null)
    : getCurrentAuthUserId();
  return {
    origin,
    userId,
    scopeKey: `${encodeURIComponent(origin)}|${encodeURIComponent(userId ?? '')}`,
  };
}

export function getCurrentAuthScopeKey(explicitRelayOrigin?: string | null, explicitUserId?: string | null): string {
  return getCurrentAuthScope(explicitRelayOrigin, explicitUserId).scopeKey;
}

/**
 * Resolve the explicit `accountUserId` passed into cache/ledger scopes:
 * - A non-empty string (companion/secondary account) is preserved trimmed.
 * - `null` (primary WS sentinel) and `undefined` (WS absent/disconnected) both
 *   return `undefined` so `getCurrentAuthScope` consistently resolves to the
 *   signed-in primary account (`getCurrentAuthUserId()`).
 */
export function resolveWsCacheAccountUserId(
  matchedWs: { getExplicitAccountUserId?: () => string | null | undefined } | null | undefined,
): string | undefined {
  const explicit = matchedWs?.getExplicitAccountUserId?.();
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  return undefined;
}

export interface StickyTargetAccountEntry {
  targetKey: string;
  authEpoch: number;
  accountUserId: string | undefined;
}

export interface StickyTargetAccountResult {
  accountUserId: string | undefined;
  resolved: boolean;
}

export function buildTargetAccountKey(
  externalRelayOrigin: string | null | undefined,
  serverId: string | null | undefined,
  sessionName: string | null | undefined,
): string {
  return `${externalRelayOrigin ?? ''}\0${serverId ?? ''}\0${sessionName ?? ''}`;
}

/**
 * Resolve the effective cache/ledger `accountUserId` for a target across
 * live, disconnected (`ws == null`), and temporarily mismatched WS renders.
 *
 * - When `matchedWs` matches the target, store `{ targetKey, authEpoch, accountUserId }`
 *   (normalizing primary `null` to `undefined` while preserving trimmed companion IDs)
 *   and return `resolved: true`.
 * - When `matchedWs` is absent (disconnected or wrong-server WS) and the sticky slot
 *   matches the exact same `(targetKey, authEpoch)`, keep the last verified account
 *   (`resolved: true`) so a companion target never flips back to primary.
 * - When `ws` is non-null but mismatched and no verified match exists for this
 *   `(targetKey, authEpoch)`, return `resolved: false` so callers avoid reading,
 *   deleting, or displaying another account's cache/cost data.
 * - When `ws` is absent/null and no verified match exists yet (cold start on primary),
 *   return `{ accountUserId: undefined, resolved: true }`.
 */
export function resolveStickyTargetAccountUserId(
  ref: { current: StickyTargetAccountEntry | null },
  params: {
    targetKey: string;
    ws: unknown;
    matchedWs: { getExplicitAccountUserId?: () => string | null | undefined } | null | undefined;
  },
): StickyTargetAccountResult {
  const authEpoch = getCurrentAuthEpoch();
  if (params.matchedWs) {
    const accountUserId = resolveWsCacheAccountUserId(params.matchedWs);
    ref.current = { targetKey: params.targetKey, authEpoch, accountUserId };
    return { accountUserId, resolved: true };
  }
  const last = ref.current;
  if (last && last.targetKey === params.targetKey && last.authEpoch === authEpoch) {
    return { accountUserId: last.accountUserId, resolved: true };
  }
  if (last && last.authEpoch !== authEpoch) {
    ref.current = null;
  }
  if (params.ws) {
    return { accountUserId: undefined, resolved: false };
  }
  return { accountUserId: undefined, resolved: true };
}

export function getCurrentAuthEpoch(): number {
  try {
    const fn = (api as { getAuthIdentityEpoch?: () => number }).getAuthIdentityEpoch;
    if (typeof fn === 'function') {
      const epoch = fn();
      if (typeof epoch === 'number' && Number.isFinite(epoch)) return epoch;
    }
  } catch {
    // Fall back to local counter.
  }
  return fallbackEpoch;
}

function sweepStorageByKeysAndPrefixes(
  storage: Storage | null | undefined,
  exactKeys: readonly string[],
  prefixes: readonly string[],
): void {
  if (!storage) return;
  try {
    for (const key of exactKeys) {
      try { storage.removeItem(key); } catch { /* ignore */ }
    }
    const keysToRemove: string[] = [];
    const len = typeof storage.length === 'number' ? storage.length : 0;
    if (typeof storage.key === 'function') {
      for (let i = 0; i < len; i += 1) {
        const key = storage.key(i);
        if (key && prefixes.some((prefix) => key.startsWith(prefix))) {
          keysToRemove.push(key);
        }
      }
    }
    for (const key of keysToRemove) {
      try { storage.removeItem(key); } catch { /* ignore */ }
    }
  } catch {
    // Ignore restricted/unavailable storage.
  }
}

function purgeAuthScopedPersistentStorage(registeredOwners: ReadonlySet<string>): void {
  try {
    const ls = typeof localStorage !== 'undefined' ? localStorage : null;
    sweepStorageByKeysAndPrefixes(ls, AUTH_SCOPED_LOCAL_STORAGE_EXACT_KEYS, AUTH_SCOPED_LOCAL_STORAGE_PREFIXES);
  } catch { /* ignore */ }
  try {
    const ss = typeof window !== 'undefined' && window.sessionStorage
      ? window.sessionStorage
      : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    sweepStorageByKeysAndPrefixes(ss, [], AUTH_SCOPED_SESSION_STORAGE_PREFIXES);
  } catch { /* ignore */ }
  // When pending-upload-store has not been imported yet in this runtime, no live
  // DB handle exists here, so deleting the database clears unvisited user files
  // cleanly without blocking on an active connection.
  if (!registeredOwners.has(PENDING_UPLOAD_DB_NAME)) {
    try {
      if (typeof indexedDB !== 'undefined' && typeof indexedDB.deleteDatabase === 'function') {
        const req = indexedDB.deleteDatabase(PENDING_UPLOAD_DB_NAME);
        req.onerror = () => undefined;
        req.onblocked = () => undefined;
      }
    } catch { /* ignore */ }
  }
}

function runCleanupListeners(mode: AuthScopedCleanupScope): void {
  fallbackEpoch += 1;
  const registeredOwners = new Set<string>();
  for (const [listener, entry] of Array.from(cleanupListeners.entries())) {
    if (mode === 'memory' && entry.scope === 'storage') continue;
    if (entry.owner) registeredOwners.add(entry.owner);
    try {
      listener();
    } catch {
      // Never let one cache cleanup block the rest.
    }
  }
  if (mode === 'storage') {
    purgeAuthScopedPersistentStorage(registeredOwners);
  }
}

function handleAuthIdentityChange(): void {
  const nextOrigin = getCurrentPrimaryOrigin();
  const nextUserId = getCurrentAuthUserId();
  const prevOrigin = lastOrigin;
  const prevUserId = lastUserId;
  const wasTracked = hasTrackedAuthState;

  lastOrigin = nextOrigin;
  lastUserId = nextUserId;
  hasTrackedAuthState = true;

  if (!wasTracked) {
    runCleanupListeners('memory');
    return;
  }

  const isLogout = prevUserId !== null && nextUserId === null;
  const isAccountSwitch = prevUserId !== null && nextUserId !== null && prevUserId !== nextUserId;
  const isSignedInOriginSwitch = (
    prevUserId !== null
    && prevOrigin !== ''
    && nextOrigin !== ''
    && prevOrigin !== nextOrigin
  );

  if (isLogout || isAccountSwitch || isSignedInOriginSwitch) {
    runCleanupListeners('storage');
    return;
  }

  if (prevOrigin === nextOrigin && prevUserId === nextUserId) {
    return;
  }

  // Cold-start hydration (null -> userId) or unauthenticated initial configure()
  // (originA + null -> originB + null): reset memory-only caches & bump epoch,
  // never wipe persistent localStorage / IndexedDB data.
  runCleanupListeners('memory');
}

function ensureApiSubscription(): void {
  if (apiSubscription) return;
  lastOrigin = getCurrentPrimaryOrigin();
  lastUserId = getCurrentAuthUserId();
  hasTrackedAuthState = true;
  try {
    const fn = (api as { subscribeAuthIdentityChange?: (listener: () => void) => () => void }).subscribeAuthIdentityChange;
    if (typeof fn === 'function') {
      apiSubscription = fn(handleAuthIdentityChange);
      return;
    }
  } catch {
    // Partial mock without subscribeAuthIdentityChange.
  }
  apiSubscription = () => undefined;
}

/**
 * Subscribe a module-level cache reset to auth identity transitions.
 * Defaults to `scope: 'memory'` (runs on every transition including cold-start
 * hydration); pass `{ scope: 'storage' }` for cleanups that delete persistent
 * `localStorage`, `sessionStorage`, or `IndexedDB` state so they only run on
 * logout, account switch, or signed-in primary relay origin change.
 */
export function registerAuthScopedCleanup(
  cleanup: () => void,
  opts?: AuthScopedCleanupOptions,
): () => void {
  ensureApiSubscription();
  cleanupListeners.set(cleanup, { scope: opts?.scope ?? 'memory', ...(opts?.owner ? { owner: opts.owner } : {}) });
  return () => {
    cleanupListeners.delete(cleanup);
  };
}

/** Check whether an auth identity change happened since `capturedEpoch`. */
export function isAuthEpochCurrent(capturedEpoch: number): boolean {
  return getCurrentAuthEpoch() === capturedEpoch;
}

export function __triggerAuthScopedCleanupsForTests(): void {
  lastOrigin = getCurrentPrimaryOrigin();
  lastUserId = getCurrentAuthUserId();
  hasTrackedAuthState = true;
  runCleanupListeners('storage');
}
