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

export interface CurrentAuthScope {
  origin: string;
  userId: string | null;
  scopeKey: string;
}

const cleanupListeners = new Set<() => void>();
let apiSubscription: (() => void) | null = null;
let fallbackEpoch = 0;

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

function runCleanupListeners(): void {
  fallbackEpoch += 1;
  for (const listener of Array.from(cleanupListeners)) {
    try {
      listener();
    } catch {
      // Never let one cache cleanup block the rest.
    }
  }
}

function ensureApiSubscription(): void {
  if (apiSubscription) return;
  try {
    const fn = (api as { subscribeAuthIdentityChange?: (listener: () => void) => () => void }).subscribeAuthIdentityChange;
    if (typeof fn === 'function') {
      apiSubscription = fn(runCleanupListeners);
      return;
    }
  } catch {
    // Partial mock without subscribeAuthIdentityChange.
  }
  apiSubscription = () => undefined;
}

/**
 * Subscribe a module-level cache reset to every auth identity transition
 * (logout, login, account switch, or primary relay baseUrl change).
 */
export function registerAuthScopedCleanup(cleanup: () => void): () => void {
  ensureApiSubscription();
  cleanupListeners.add(cleanup);
  return () => {
    cleanupListeners.delete(cleanup);
  };
}

/** Check whether an auth identity change happened since `capturedEpoch`. */
export function isAuthEpochCurrent(capturedEpoch: number): boolean {
  return getCurrentAuthEpoch() === capturedEpoch;
}

export function __triggerAuthScopedCleanupsForTests(): void {
  runCleanupListeners();
}
