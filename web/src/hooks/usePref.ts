import { useSyncExternalStore } from 'preact/compat';
import { useEffect, useMemo } from 'preact/hooks';
import { getUserPref, onUserPrefChanged, saveUserPref, type UserPrefChangedMeta } from '../api.js';
import { registerAuthScopedCleanup } from '../stores/auth-scope.js';
import { createSharedResource, type SharedResource } from '../stores/shared-resource.js';
import { registerTestCacheReset } from '../test-cache-reset-registry.js';

export interface UsePrefOptions<T> {
  legacyKey?: string | readonly string[];
  parse?: (raw: unknown) => T | null;
  serialize?: (value: T) => unknown;
}

export interface UsePrefSaveOptions {
  rollbackOnError?: boolean;
}

export interface UsePrefResult<T> {
  value: T | null;
  rawValue: unknown | null;
  loaded: boolean;
  loading: boolean;
  stale: boolean;
  error: unknown | null;
  save: (value: T, options?: UsePrefSaveOptions) => Promise<void>;
  set: (value: T) => void;
  reload: () => Promise<T | null>;
}

type PrefEntry = {
  key: string;
  legacyKeys: string[];
  resource: SharedResource<unknown>;
  migrationAttempted: boolean;
  primaryAuthoritative: boolean;
  localWriteVersion: number;
  authoritativeWriteVersion: number;
  lastConfirmedWriteVersion: number;
  confirmedValue: unknown;
  hasConfirmedValue: boolean;
  confirmedPrimaryAuthoritative: boolean;
  confirmedHasLocalPrimaryWrite: boolean;
  pendingRollbackSaves: number;
  disposeGeneration: number;
  hasLocalPrimaryWrite: boolean;
  needsLegacyRetry: boolean;
  recentLocalWrites: Array<{ version: number; raw: unknown; source: 'set' | 'save' | 'migration' }>;
  consumerCount: number;
  retryAttempt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  recoveryListenersCleanup: (() => void) | null;
  lastErrorRetryable: boolean;
};

function recordConfirmedValue(entry: PrefEntry, raw: unknown, writeVersion = entry.authoritativeWriteVersion): void {
  if (writeVersion < entry.lastConfirmedWriteVersion) return;
  entry.lastConfirmedWriteVersion = writeVersion;
  entry.confirmedValue = raw;
  entry.hasConfirmedValue = true;
  entry.confirmedPrimaryAuthoritative = entry.primaryAuthoritative;
  entry.confirmedHasLocalPrimaryWrite = entry.hasLocalPrimaryWrite;
}

const MAX_RECENT_LOCAL_WRITES = 20;
const PREF_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;

function isInvalidUrlTypeError(error: TypeError): boolean {
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === 'ERR_INVALID_URL') return true;
  const message = typeof error.message === 'string' ? error.message : '';
  if (/failed to parse url|invalid url/i.test(message)) return true;
  const cause = 'cause' in error ? (error as { cause?: unknown }).cause : undefined;
  if (cause && typeof cause === 'object') {
    const causeCode = 'code' in cause ? (cause as { code?: unknown }).code : undefined;
    if (causeCode === 'ERR_INVALID_URL') return true;
    const causeMessage = 'message' in cause && typeof (cause as { message?: unknown }).message === 'string'
      ? (cause as { message: string }).message
      : '';
    if (/failed to parse url|invalid url/i.test(causeMessage)) return true;
  }
  return false;
}

function isRetryablePrefError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('name' in error && (error as { name?: unknown }).name === 'AbortError') return false;
  if ('status' in error && typeof (error as { status?: unknown }).status === 'number') {
    const status = (error as { status: number }).status;
    if (status >= 500 && status < 600) return true;
    if (status === 0 && 'body' in error && (error as { body?: unknown }).body === 'request_timeout') {
      return true;
    }
    return false;
  }
  return error instanceof TypeError && !isInvalidUrlTypeError(error);
}

function clearPrefRetry(entry: PrefEntry): void {
  if (entry.retryTimer !== null) {
    clearTimeout(entry.retryTimer);
    entry.retryTimer = null;
  }
  if (entry.recoveryListenersCleanup) {
    try { entry.recoveryListenersCleanup(); } catch { /* ignore */ }
    entry.recoveryListenersCleanup = null;
  }
}

function clearPrefRetryState(entry: PrefEntry): void {
  clearPrefRetry(entry);
  entry.retryAttempt = 0;
  entry.lastErrorRetryable = false;
}

function ensureRecoveryListeners(entry: PrefEntry): void {
  if (entry.recoveryListenersCleanup) return;
  const triggerRecovery = () => {
    if (entry.consumerCount <= 0 || !entry.lastErrorRetryable) return;
    const snap = entry.resource.peek();
    if (snap.loading || !snap.error) return;
    clearPrefRetry(entry);
    entry.retryAttempt = 0;
    void entry.resource.reload().catch(() => undefined);
  };
  const cleanups: Array<() => void> = [];
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', triggerRecovery);
    cleanups.push(() => {
      window.removeEventListener('online', triggerRecovery);
    });
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onVisibility = () => {
      if (document.visibilityState === 'visible') triggerRecovery();
    };
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => {
      document.removeEventListener('visibilitychange', onVisibility);
    });
  }
  if (cleanups.length === 0) return;
  entry.recoveryListenersCleanup = () => {
    for (const cleanup of cleanups) {
      try { cleanup(); } catch { /* ignore */ }
    }
  };
}

function schedulePrefRetry(entry: PrefEntry, error: unknown): void {
  if (!isRetryablePrefError(error)) {
    clearPrefRetryState(entry);
    return;
  }
  entry.lastErrorRetryable = true;
  if (entry.consumerCount <= 0) return;
  ensureRecoveryListeners(entry);
  if (entry.retryTimer !== null) return;
  if (entry.retryAttempt >= PREF_RETRY_DELAYS_MS.length) return;
  const delayMs = PREF_RETRY_DELAYS_MS[entry.retryAttempt]!;
  entry.retryAttempt += 1;
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (entry.consumerCount <= 0) {
      clearPrefRetry(entry);
      return;
    }
    const snap = entry.resource.peek();
    if (snap.loading || !snap.error) return;
    void entry.resource.reload().catch(() => undefined);
  }, delayMs);
}

const prefEntries = new Map<string, PrefEntry>();
let prefDispatcherUnsubscribe: (() => void) | null = null;
let prefAuthCleanupRegistered = false;

function resetPrefCacheForAuthChange(): void {
  const entries = Array.from(prefEntries.entries());
  for (const [key, entry] of entries) {
    entry.disposeGeneration += 1;
    clearPrefRetryState(entry);
    entry.primaryAuthoritative = false;
    entry.hasLocalPrimaryWrite = false;
    entry.migrationAttempted = false;
    entry.needsLegacyRetry = false;
    entry.lastConfirmedWriteVersion = 0;
    entry.confirmedValue = null;
    entry.hasConfirmedValue = false;
    entry.confirmedPrimaryAuthoritative = false;
    entry.confirmedHasLocalPrimaryWrite = false;
    entry.pendingRollbackSaves = 0;
    entry.recentLocalWrites.length = 0;
    if (entry.resource.hasSubscribers()) {
      // Keep actively subscribed entries registered so synchronous remote pref
      // updates arriving right after an auth transition are not dropped before
      // Preact re-renders (matching SharedResource.reset() semantics).
      entry.resource.reset();
    } else {
      entry.consumerCount = 0;
      prefEntries.delete(key);
      entry.resource.reset();
    }
  }
}

function ensurePrefAuthCleanup(): void {
  if (prefAuthCleanupRegistered) return;
  prefAuthCleanupRegistered = true;
  registerAuthScopedCleanup(resetPrefCacheForAuthChange);
}

const noopSubscribe = () => () => undefined;
const nullSnapshot = { value: null, loaded: false, loading: false, stale: false, error: null };
const noopSave = async () => undefined;
const noopSet = () => undefined;
const noopReload = async () => null;

export function parseString(raw: unknown): string | null {
  return typeof raw === 'string' && raw ? raw : null;
}

export function parseOptionalString(raw: unknown): string | null {
  return typeof raw === 'string' ? raw : null;
}

export function parseBooleanish(raw: unknown): boolean | null {
  if (raw === true || raw === 'true') return true;
  if (raw === false || raw === 'false') return false;
  return null;
}

export function parseJsonValue<T>(raw: unknown, normalize?: (value: unknown) => T | null): T | null {
  if (typeof raw !== 'string') return normalize ? normalize(raw) : null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return normalize ? normalize(parsed) : parsed as T;
  } catch {
    return null;
  }
}

function ensurePrefDispatcher(): void {
  if (prefDispatcherUnsubscribe) return;
  try {
    prefDispatcherUnsubscribe = onUserPrefChanged((changedKey, rawValue, meta) => {
      for (const entry of prefEntries.values()) {
        if (changedKey === entry.key) {
          applyPrimaryEvent(entry, rawValue, meta);
        } else if (entry.legacyKeys.includes(changedKey)) {
          applyLegacyEvent(entry, rawValue);
        }
      }
    });
  } catch {
    // Some focused component tests mock only get/save preference helpers. In
    // production api.ts always exports onUserPrefChanged; without it, cache
    // sharing still works for direct loads/saves but external event fan-out is disabled.
    prefDispatcherUnsubscribe = () => undefined;
  }
}

function rawEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function recordLocalWrite(
  entry: PrefEntry,
  raw: unknown,
  source: 'set' | 'save' | 'migration',
): number {
  entry.localWriteVersion += 1;
  const version = entry.localWriteVersion;
  entry.recentLocalWrites.push({ version, raw, source });
  if (entry.recentLocalWrites.length > MAX_RECENT_LOCAL_WRITES) {
    entry.recentLocalWrites.splice(0, entry.recentLocalWrites.length - MAX_RECENT_LOCAL_WRITES);
  }
  return version;
}

function findRecentLocalWrite(entry: PrefEntry, rawValue: unknown): { version: number; raw: unknown; source: 'set' | 'save' | 'migration' } | null {
  for (let index = entry.recentLocalWrites.length - 1; index >= 0; index -= 1) {
    const candidate = entry.recentLocalWrites[index];
    if (candidate && rawEquals(candidate.raw, rawValue)) return candidate;
  }
  return null;
}

function applyPrimaryEvent(entry: PrefEntry, rawValue: unknown, meta?: UserPrefChangedMeta): void {
  const source = meta?.source ?? 'local';
  if (source === 'local') {
    const matchingLocalWrite = findRecentLocalWrite(entry, rawValue);
    if (matchingLocalWrite && matchingLocalWrite.version < entry.localWriteVersion) return;
    if (!matchingLocalWrite && entry.recentLocalWrites.length >= MAX_RECENT_LOCAL_WRITES) {
      return;
    }
  }
  entry.primaryAuthoritative = true;
  entry.authoritativeWriteVersion += 1;
  if (source !== 'local') {
    recordConfirmedValue(entry, rawValue, entry.authoritativeWriteVersion);
  }
  clearPrefRetryState(entry);
  entry.resource.mutate(rawValue);
}

function applyLegacyEvent(entry: PrefEntry, rawValue: unknown): void {
  if (entry.primaryAuthoritative || entry.hasLocalPrimaryWrite) return;
  entry.migrationAttempted = true;
  if (rawValue == null) return;
  if (entry.legacyKeys.length > 0) {
    entry.primaryAuthoritative = true;
    entry.authoritativeWriteVersion += 1;
    recordLocalWrite(entry, rawValue, 'migration');
    clearPrefRetryState(entry);
    entry.resource.mutate(rawValue);
    void saveUserPref(entry.key, rawValue).catch(() => undefined);
  }
}

function normalizeLegacyKeys(key: string, legacyKey?: string | readonly string[]): string[] {
  const raw = Array.isArray(legacyKey) ? legacyKey : legacyKey ? [legacyKey] : [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const candidate of raw) {
    if (!candidate || candidate === key || seen.has(candidate)) continue;
    seen.add(candidate);
    result.push(candidate);
  }
  return result;
}

function createPrefEntry(key: string, legacyKeys: string[]): PrefEntry {
  const entry: PrefEntry = {
    key,
    legacyKeys,
    resource: undefined as unknown as SharedResource<unknown>,
    migrationAttempted: false,
    primaryAuthoritative: false,
    localWriteVersion: 0,
    authoritativeWriteVersion: 0,
    lastConfirmedWriteVersion: 0,
    confirmedValue: null,
    hasConfirmedValue: false,
    confirmedPrimaryAuthoritative: false,
    confirmedHasLocalPrimaryWrite: false,
    pendingRollbackSaves: 0,
    disposeGeneration: 0,
    hasLocalPrimaryWrite: false,
    needsLegacyRetry: false,
    recentLocalWrites: [],
    consumerCount: 0,
    retryAttempt: 0,
    retryTimer: null,
    recoveryListenersCleanup: null,
    lastErrorRetryable: false,
  };
  entry.resource = createSharedResource<unknown>({
    fetcher: async () => {
      const startWriteVersion = entry.authoritativeWriteVersion;
      const startDisposeGen = entry.disposeGeneration;
      const isStale = () => (
        entry.disposeGeneration !== startDisposeGen
        || prefEntries.get(key) !== entry
        || entry.authoritativeWriteVersion !== startWriteVersion
      );
      try {
        const primary = await getUserPref(key, { strict: true });
        if (isStale()) return entry.resource.peek().value ?? null;
        if (primary !== null) {
          entry.primaryAuthoritative = true;
          recordConfirmedValue(entry, primary, startWriteVersion);
          clearPrefRetryState(entry);
          return primary;
        }
        if (entry.legacyKeys.length === 0 || entry.migrationAttempted) {
          recordConfirmedValue(entry, null, startWriteVersion);
          clearPrefRetryState(entry);
          return null;
        }
        for (const legacyKey of entry.legacyKeys) {
          const legacy = await getUserPref(legacyKey, { strict: true });
          if (isStale()) return entry.resource.peek().value ?? null;
          if (entry.primaryAuthoritative || entry.hasLocalPrimaryWrite) {
            clearPrefRetryState(entry);
            return entry.resource.peek().value ?? null;
          }
          if (legacy !== null) {
            entry.migrationAttempted = true;
            entry.authoritativeWriteVersion += 1;
            recordLocalWrite(entry, legacy, 'migration');
            entry.primaryAuthoritative = true;
            clearPrefRetryState(entry);
            void saveUserPref(key, legacy).catch(() => undefined);
            return legacy;
          }
        }
        entry.migrationAttempted = true;
        clearPrefRetryState(entry);
        return null;
      } catch (error) {
        if (isStale()) {
          return entry.resource.peek().value ?? null;
        }
        schedulePrefRetry(entry, error);
        throw error;
      }
    },
    subscribeInvalidation: () => () => {
      entry.disposeGeneration += 1;
      clearPrefRetryState(entry);
      entry.consumerCount = 0;
      if (prefEntries.get(key) === entry) {
        prefEntries.delete(key);
      }
    },
  });
  return entry;
}

function getPrefEntry(key: string, legacyKey?: string | readonly string[]): PrefEntry {
  ensurePrefAuthCleanup();
  ensurePrefDispatcher();
  const legacyKeys = normalizeLegacyKeys(key, legacyKey);
  let entry = prefEntries.get(key);
  if (!entry) {
    entry = createPrefEntry(key, legacyKeys);
    prefEntries.set(key, entry);
  } else {
    const previousCount = entry.legacyKeys.length;
    for (const candidate of legacyKeys) {
      if (!entry.legacyKeys.includes(candidate)) entry.legacyKeys.push(candidate);
    }
    if (entry.legacyKeys.length > previousCount) entry.migrationAttempted = false;
    const snapshot = entry.resource.peek();
    if (
      entry.legacyKeys.length > previousCount
      && snapshot.loaded
      && snapshot.value == null
      && !entry.migrationAttempted
      && !entry.primaryAuthoritative
      && !entry.hasLocalPrimaryWrite
    ) {
      entry.needsLegacyRetry = true;
    }
  }
  return entry;
}

function parseForConsumer<T>(raw: unknown, parse?: (raw: unknown) => T | null): T | null {
  if (raw == null) return null;
  if (!parse) return raw as T;
  try {
    return parse(raw);
  } catch {
    return null;
  }
}

function serializeForSave<T>(value: T, serialize?: (value: T) => unknown): unknown {
  return serialize ? serialize(value) : value;
}

export function usePref<T = unknown>(key: string | null, opts?: UsePrefOptions<T>): UsePrefResult<T> {
  if (!key) {
    useSyncExternalStore(noopSubscribe, () => nullSnapshot);
    useEffect(() => undefined, []);
    useMemo(() => null, []);
    useEffect(() => undefined, []);
    useEffect(() => undefined, []);
    return {
      value: null,
      rawValue: null,
      loaded: false,
      loading: false,
      stale: false,
      error: null,
      save: noopSave,
      set: noopSet,
      reload: noopReload,
    };
  }

  const entry = getPrefEntry(key, opts?.legacyKey);
  const snapshot = entry.resource.use();
  const parsed = useMemo(
    () => parseForConsumer(snapshot.value, opts?.parse),
    [snapshot.value, opts?.parse],
  );
  useEffect(() => {
    const wasUnmounted = entry.consumerCount === 0;
    entry.consumerCount += 1;
    const latest = entry.resource.peek();
    if (latest.error && isRetryablePrefError(latest.error) && !latest.loading) {
      if (wasUnmounted && entry.retryAttempt >= PREF_RETRY_DELAYS_MS.length) {
        clearPrefRetryState(entry);
        void entry.resource.reload().catch(() => undefined);
      } else {
        schedulePrefRetry(entry, latest.error);
      }
    }
    return () => {
      entry.consumerCount = Math.max(0, entry.consumerCount - 1);
      if (entry.consumerCount === 0) {
        clearPrefRetry(entry);
      }
    };
  }, [entry]);
  useEffect(() => {
    if (!entry.needsLegacyRetry) return;
    entry.needsLegacyRetry = false;
    void entry.resource.reload().catch(() => undefined);
  }, [entry, opts?.legacyKey, snapshot.loaded, snapshot.value]);

  const set = (value: T) => {
    const raw = serializeForSave(value, opts?.serialize);
    recordLocalWrite(entry, raw, 'set');
    entry.authoritativeWriteVersion += 1;
    if (raw != null) {
      entry.primaryAuthoritative = true;
      entry.hasLocalPrimaryWrite = true;
    }
    clearPrefRetryState(entry);
    entry.resource.mutate(raw);
  };

  const save = async (value: T, saveOptions?: UsePrefSaveOptions) => {
    const startDisposeGen = entry.disposeGeneration;
    const raw = serializeForSave(value, opts?.serialize);
    const previousPrimaryAuthoritative = entry.primaryAuthoritative;
    const previousHasLocalPrimaryWrite = entry.hasLocalPrimaryWrite;
    const trackRollback = Boolean(saveOptions?.rollbackOnError);
    recordLocalWrite(entry, raw, 'save');
    entry.authoritativeWriteVersion += 1;
    const saveWriteVersion = entry.authoritativeWriteVersion;
    if (trackRollback) {
      entry.pendingRollbackSaves += 1;
    }
    entry.primaryAuthoritative = true;
    entry.hasLocalPrimaryWrite = true;
    clearPrefRetryState(entry);
    entry.resource.mutate(raw);
    const settleRollbackSave = () => {
      entry.pendingRollbackSaves = Math.max(0, entry.pendingRollbackSaves - 1);
      if (
        entry.pendingRollbackSaves === 0
        && entry.hasConfirmedValue
        && entry.lastConfirmedWriteVersion < entry.authoritativeWriteVersion
      ) {
        entry.primaryAuthoritative = entry.confirmedPrimaryAuthoritative;
        entry.hasLocalPrimaryWrite = entry.confirmedHasLocalPrimaryWrite;
        entry.resource.mutate(entry.confirmedValue);
      }
    };
    try {
      await saveUserPref(key, raw);
      if (prefEntries.get(key) === entry && entry.disposeGeneration === startDisposeGen) {
        recordConfirmedValue(entry, raw, saveWriteVersion);
        if (trackRollback) settleRollbackSave();
      }
    } catch (error) {
      if (prefEntries.get(key) === entry && entry.disposeGeneration === startDisposeGen) {
        if (trackRollback) {
          settleRollbackSave();
        } else {
          entry.primaryAuthoritative = previousPrimaryAuthoritative;
          entry.hasLocalPrimaryWrite = previousHasLocalPrimaryWrite;
        }
      }
      throw error;
    }
  };

  const reload = async () => {
    clearPrefRetryState(entry);
    const raw = await entry.resource.reload();
    return parseForConsumer(raw, opts?.parse);
  };

  return {
    value: parsed,
    rawValue: snapshot.value,
    loaded: snapshot.loaded,
    loading: snapshot.loading,
    stale: snapshot.stale,
    error: snapshot.error,
    save,
    set,
    reload,
  };
}

export function __resetPrefCacheForTests(): void {
  for (const entry of Array.from(prefEntries.values())) {
    entry.disposeGeneration += 1;
    clearPrefRetryState(entry);
    entry.consumerCount = 0;
    entry.resource.disposeForTests();
  }
  prefEntries.clear();
  try { prefDispatcherUnsubscribe?.(); } catch { /* ignore */ }
  prefDispatcherUnsubscribe = null;
}

registerTestCacheReset('usePref', __resetPrefCacheForTests);
