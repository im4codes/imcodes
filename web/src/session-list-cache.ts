import { sanitizeProviderQuotaMeta, type ProviderQuotaMeta } from '@shared/provider-quota.js';
import type { SessionInfo } from './types.js';
import { isNavigableMainSession } from './session-list-merge.js';
import { writeCriticalStorageItemDetailed } from './local-storage-quota.js';
import { getCurrentAuthScopeKey, getCurrentAuthUserId, registerAuthScopedCleanup } from './stores/auth-scope.js';
import { SESSION_LIST_CACHE_STORAGE_KEY } from './stores/auth-storage-keys.js';

export { SESSION_LIST_CACHE_STORAGE_KEY };
export const MAX_CACHED_SERVERS = 16;

let authCleanupRegistered = false;

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(() => {
    clearCachedServerSessions();
  }, { scope: 'storage' });
}
ensureAuthCleanup();

function scopedServerBucketKey(
  serverId: string,
  opts?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
): string {
  const authKey = getCurrentAuthScopeKey(opts?.externalRelayOrigin, opts?.accountUserId);
  return `${authKey}\0${serverId}`;
}

interface PendingCacheFallback {
  payload: SessionListCachePayload;
  storageLengthWhenStored: number;
}

const pendingCacheFallbackByStorage = new WeakMap<Storage, PendingCacheFallback>();

function safeCacheStorageLength(storage: Storage): number {
  try {
    return typeof storage.length === 'number' ? storage.length : 0;
  } catch {
    return 0;
  }
}

interface CachedSessionSnapshot {
  name: string;
  project: string;
  role: SessionInfo['role'];
  agentType: string;
  agentVersion?: string;
  label?: string | null;
  description?: string | null;
  projectDir?: string;
  runtimeType?: SessionInfo['runtimeType'];
  providerId?: string;
  ccPreset?: string | null;
  modelDisplay?: string;
  activeModel?: string;
  requestedModel?: string;
  qwenModel?: string;
  qwenAuthType?: string;
  qwenAuthLimit?: string;
  qwenAvailableModels?: string[];
  codexAvailableModels?: string[];
  copilotAvailableModels?: string[];
  cursorAvailableModels?: string[];
  planLabel?: string;
  quotaLabel?: string;
  quotaUsageLabel?: string;
  quotaMeta?: ProviderQuotaMeta | null;
  codexCreditsBalance?: string;
  codexCreditsHasCredits?: boolean;
  codexCreditsUnlimited?: boolean;
}

interface CachedServerBucket {
  updatedAt: number;
  sessions: CachedSessionSnapshot[];
}

type SessionListCachePayload = Record<string, CachedServerBucket>;

function resolveStorage(explicit?: Storage): Storage | null {
  if (explicit !== undefined) return explicit;
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function sanitizeCachedQuotaMeta(value: unknown): ProviderQuotaMeta | null | undefined {
  if (value === null) return null;
  if (value === undefined) return undefined;
  return sanitizeProviderQuotaMeta(value);
}

function readCacheStore(storage: Storage): SessionListCachePayload {
  try {
    const raw = storage.getItem(SESSION_LIST_CACHE_STORAGE_KEY);
    const pending = pendingCacheFallbackByStorage.get(storage);
    if (pending) {
      if (pending.storageLengthWhenStored > 0 && safeCacheStorageLength(storage) === 0) {
        pendingCacheFallbackByStorage.delete(storage);
      } else {
        return pending.payload;
      }
    }
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SessionListCachePayload = {};
    for (const [serverId, bucket] of Object.entries(parsed as Record<string, unknown>)) {
      if (!serverId || !bucket || typeof bucket !== 'object' || Array.isArray(bucket)) continue;
      const b = bucket as { updatedAt?: unknown; sessions?: unknown };
      if (!Array.isArray(b.sessions)) continue;
      out[serverId] = {
        updatedAt: typeof b.updatedAt === 'number' && Number.isFinite(b.updatedAt) ? b.updatedAt : 0,
        sessions: b.sessions as CachedSessionSnapshot[],
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writeCacheStore(
  storage: Storage,
  payload: SessionListCachePayload,
  preferredServerId?: string,
): void {
  try {
    const entries = Object.entries(payload);
    if (entries.length === 0) {
      pendingCacheFallbackByStorage.delete(storage);
      try {
        storage.removeItem(SESSION_LIST_CACHE_STORAGE_KEY);
      } catch {
        // Best-effort clear; never resurrect cleared entries.
      }
      return;
    }
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    if (entries.length > MAX_CACHED_SERVERS) {
      entries.length = MAX_CACHED_SERVERS;
    }
    const fullBounded: SessionListCachePayload = Object.fromEntries(entries);
    try {
      storage.getItem(SESSION_LIST_CACHE_STORAGE_KEY);
    } catch {
      return;
    }
    const diskEntries = [...entries];
    while (diskEntries.length > 0) {
      const serialized = JSON.stringify(Object.fromEntries(diskEntries));
      const status = writeCriticalStorageItemDetailed(
        storage,
        SESSION_LIST_CACHE_STORAGE_KEY,
        serialized,
        preferredServerId ? { preferredServerId } : undefined,
      );
      if (status === 'error') {
        return;
      }
      if (status === 'ok') {
        if (diskEntries.length === entries.length) {
          pendingCacheFallbackByStorage.delete(storage);
        } else {
          // Only a trimmed subset fit on disk; retain the full MRU logical
          // multi-server directory in memory so switching back keeps A & B.
          pendingCacheFallbackByStorage.set(storage, {
            payload: fullBounded,
            storageLengthWhenStored: safeCacheStorageLength(storage),
          });
        }
        return;
      }
      if (diskEntries.length === 1) {
        pendingCacheFallbackByStorage.set(storage, {
          payload: fullBounded,
          storageLengthWhenStored: safeCacheStorageLength(storage),
        });
        return;
      }
      let dropIndex = diskEntries.length - 1;
      for (let i = diskEntries.length - 1; i >= 0; i -= 1) {
        if (diskEntries[i]![0] !== preferredServerId) {
          dropIndex = i;
          break;
        }
      }
      diskEntries.splice(dropIndex, 1);
    }
  } catch {
    // Storage quota exceeded or unavailable — degrade gracefully without throwing.
  }
}

function toLightweightSnapshot(session: SessionInfo): CachedSessionSnapshot | null {
  if (!isNavigableMainSession(session) || session.incognito === true) return null;
  if (!session.name || !session.project || !session.agentType) return null;
  const sanitizedQuotaMeta = sanitizeCachedQuotaMeta(session.quotaMeta);
  return {
    name: session.name,
    project: session.project,
    role: session.role,
    agentType: session.agentType,
    ...(session.agentVersion !== undefined ? { agentVersion: session.agentVersion } : {}),
    ...(session.label !== undefined ? { label: session.label } : {}),
    ...(session.description !== undefined ? { description: session.description } : {}),
    ...(session.projectDir !== undefined ? { projectDir: session.projectDir } : {}),
    ...(session.runtimeType !== undefined ? { runtimeType: session.runtimeType } : {}),
    ...(session.providerId !== undefined ? { providerId: session.providerId } : {}),
    ...(session.ccPreset !== undefined ? { ccPreset: session.ccPreset } : {}),
    ...(session.modelDisplay !== undefined ? { modelDisplay: session.modelDisplay } : {}),
    ...(session.activeModel !== undefined ? { activeModel: session.activeModel } : {}),
    ...(session.requestedModel !== undefined ? { requestedModel: session.requestedModel } : {}),
    ...(session.qwenModel !== undefined ? { qwenModel: session.qwenModel } : {}),
    ...(session.qwenAuthType !== undefined ? { qwenAuthType: session.qwenAuthType } : {}),
    ...(session.qwenAuthLimit !== undefined ? { qwenAuthLimit: session.qwenAuthLimit } : {}),
    ...(Array.isArray(session.qwenAvailableModels) ? { qwenAvailableModels: session.qwenAvailableModels } : {}),
    ...(Array.isArray(session.codexAvailableModels) ? { codexAvailableModels: session.codexAvailableModels } : {}),
    ...(Array.isArray(session.copilotAvailableModels) ? { copilotAvailableModels: session.copilotAvailableModels } : {}),
    ...(Array.isArray(session.cursorAvailableModels) ? { cursorAvailableModels: session.cursorAvailableModels } : {}),
    ...(session.planLabel !== undefined ? { planLabel: session.planLabel } : {}),
    ...(session.quotaLabel !== undefined ? { quotaLabel: session.quotaLabel } : {}),
    ...(session.quotaUsageLabel !== undefined ? { quotaUsageLabel: session.quotaUsageLabel } : {}),
    ...(sanitizedQuotaMeta !== undefined ? { quotaMeta: sanitizedQuotaMeta } : {}),
    ...(session.codexCreditsBalance !== undefined ? { codexCreditsBalance: session.codexCreditsBalance } : {}),
    ...(session.codexCreditsHasCredits !== undefined ? { codexCreditsHasCredits: session.codexCreditsHasCredits } : {}),
    ...(session.codexCreditsUnlimited !== undefined ? { codexCreditsUnlimited: session.codexCreditsUnlimited } : {}),
  };
}

function hydrateCachedSnapshot(raw: unknown): SessionInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const s = raw as Record<string, unknown>;
  if (s.incognito === true) return null;
  if (
    typeof s.name !== 'string' || !s.name
    || typeof s.project !== 'string' || !s.project
    || typeof s.role !== 'string'
    || typeof s.agentType !== 'string' || !s.agentType
  ) {
    return null;
  }
  if (!isNavigableMainSession({ name: s.name, role: s.role })) return null;
  const sanitizedQuotaMeta = sanitizeCachedQuotaMeta(s.quotaMeta);
  return {
    name: s.name,
    project: s.project,
    role: s.role as SessionInfo['role'],
    agentType: s.agentType,
    // Always restore cached tabs as 'unknown' until authoritative WS/REST confirms live state.
    state: 'unknown',
    ...(typeof s.agentVersion === 'string' ? { agentVersion: s.agentVersion } : {}),
    ...(typeof s.label === 'string' || s.label === null ? { label: s.label as string | null } : {}),
    ...(typeof s.description === 'string' || s.description === null ? { description: s.description as string | null } : {}),
    ...(typeof s.projectDir === 'string' ? { projectDir: s.projectDir } : {}),
    ...(typeof s.runtimeType === 'string' ? { runtimeType: s.runtimeType as SessionInfo['runtimeType'] } : {}),
    ...(typeof s.providerId === 'string' ? { providerId: s.providerId } : {}),
    ...(typeof s.ccPreset === 'string' || s.ccPreset === null ? { ccPreset: s.ccPreset } : {}),
    ...(typeof s.modelDisplay === 'string' ? { modelDisplay: s.modelDisplay } : {}),
    ...(typeof s.activeModel === 'string' ? { activeModel: s.activeModel } : {}),
    ...(typeof s.requestedModel === 'string' ? { requestedModel: s.requestedModel } : {}),
    ...(typeof s.qwenModel === 'string' ? { qwenModel: s.qwenModel } : {}),
    ...(typeof s.qwenAuthType === 'string' ? { qwenAuthType: s.qwenAuthType } : {}),
    ...(typeof s.qwenAuthLimit === 'string' ? { qwenAuthLimit: s.qwenAuthLimit } : {}),
    ...(Array.isArray(s.qwenAvailableModels) ? { qwenAvailableModels: s.qwenAvailableModels.filter((m): m is string => typeof m === 'string') } : {}),
    ...(Array.isArray(s.codexAvailableModels) ? { codexAvailableModels: s.codexAvailableModels.filter((m): m is string => typeof m === 'string') } : {}),
    ...(Array.isArray(s.copilotAvailableModels) ? { copilotAvailableModels: s.copilotAvailableModels.filter((m): m is string => typeof m === 'string') } : {}),
    ...(Array.isArray(s.cursorAvailableModels) ? { cursorAvailableModels: s.cursorAvailableModels.filter((m): m is string => typeof m === 'string') } : {}),
    ...(typeof s.planLabel === 'string' ? { planLabel: s.planLabel } : {}),
    ...(typeof s.quotaLabel === 'string' ? { quotaLabel: s.quotaLabel } : {}),
    ...(typeof s.quotaUsageLabel === 'string' ? { quotaUsageLabel: s.quotaUsageLabel } : {}),
    ...(sanitizedQuotaMeta !== undefined ? { quotaMeta: sanitizedQuotaMeta } : {}),
    ...(typeof s.codexCreditsBalance === 'string' ? { codexCreditsBalance: s.codexCreditsBalance } : {}),
    ...(typeof s.codexCreditsHasCredits === 'boolean' ? { codexCreditsHasCredits: s.codexCreditsHasCredits } : {}),
    ...(typeof s.codexCreditsUnlimited === 'boolean' ? { codexCreditsUnlimited: s.codexCreditsUnlimited } : {}),
  };
}

/**
 * Read lightweight cached main tabs for an owned server.
 * Never throws on missing, restricted, or corrupt storage; returns `[]` on fallback.
 */
export function readCachedServerSessions(
  serverId: string | null | undefined,
  storage?: Storage,
  scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
): SessionInfo[] {
  ensureAuthCleanup();
  if (!serverId) return [];
  const target = resolveStorage(storage);
  if (!target) return [];
  const store = readCacheStore(target);
  const scopedKey = scopedServerBucketKey(serverId, scope);
  const hasExplicitScope = Boolean(scope?.externalRelayOrigin || scope?.accountUserId);
  const unauthScopedKey = scopedServerBucketKey(serverId, { externalRelayOrigin: undefined, accountUserId: null });
  const bucket = store[scopedKey]
    ?? (!hasExplicitScope && getCurrentAuthUserId() !== null ? store[unauthScopedKey] : undefined)
    ?? (!hasExplicitScope ? store[serverId] : undefined);
  if (!bucket || !Array.isArray(bucket.sessions)) return [];
  const hydrated: SessionInfo[] = [];
  for (const item of bucket.sessions) {
    const next = hydrateCachedSnapshot(item);
    if (next) hydrated.push(next);
  }
  return hydrated;
}

/**
 * Persist all lightweight navigable main tabs for an owned server (excluding
 * incognito sessions), bounded to `MAX_CACHED_SERVERS` servers.
 */
export function writeCachedServerSessions(
  serverId: string | null | undefined,
  sessions: readonly SessionInfo[],
  storage?: Storage,
  scope?: { externalRelayOrigin?: string | null; accountUserId?: string | null },
): void {
  ensureAuthCleanup();
  if (!serverId) return;
  const target = resolveStorage(storage);
  if (!target) return;
  const snapshots: CachedSessionSnapshot[] = [];
  const seen = new Set<string>();
  for (const session of sessions) {
    const snap = toLightweightSnapshot(session);
    if (!snap || seen.has(snap.name)) continue;
    seen.add(snap.name);
    snapshots.push(snap);
  }
  const bucketKey = scopedServerBucketKey(serverId, scope);
  const store = readCacheStore(target);
  const existing = store[bucketKey];
  if (snapshots.length === 0) {
    if (!existing) return;
    delete store[bucketKey];
  } else {
    // Skip redundant localStorage writes when the persisted session directory fields
    // are identical (ignoring updatedAt churn during idle session_list replays).
    if (existing && Array.isArray(existing.sessions) && JSON.stringify(existing.sessions) === JSON.stringify(snapshots)) {
      return;
    }
    store[bucketKey] = { updatedAt: Date.now(), sessions: snapshots };
  }
  writeCacheStore(target, store, bucketKey);
}

/** Clear all cached owned-server session lists (e.g. on logout). */
export function clearCachedServerSessions(storage?: Storage): void {
  try {
    const target = resolveStorage(storage);
    if (target) {
      pendingCacheFallbackByStorage.delete(target);
      target.removeItem(SESSION_LIST_CACHE_STORAGE_KEY);
    }
  } catch {
    // Ignore restricted/unavailable storage.
  }
}
