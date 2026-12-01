import type { PushPlatform } from '@shared/push-notifications.js';
import {
  normalizeCredentialServerUrl,
  readStoredValue,
  removeStoredValue,
  scopedAccountCredentialKey,
  scopedCredentialKey,
  writeStoredValue,
} from './biometric-auth-storage.js';

export interface RegisteredPushTarget {
  token: string;
  platform: PushPlatform;
  apiKey?: string | null;
  serverUrl: string;
  userId?: string | null;
  generation: number;
  confirmed?: boolean;
  revokeKeyId?: string | null;
}

export interface PendingPushUnregister {
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  apiKey: string;
  revokeKeyId?: string | null;
  updatedAt: number;
}

interface PersistedPushTarget {
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  updatedAt: number;
  confirmed?: boolean;
}

const PUSH_TARGET_STORAGE_PREFIX = 'deck_push_target_v1:';
const PUSH_USERS_INDEX_PREFIX = 'deck_push_users_v1:';
const PENDING_PUSH_UNREGISTER_PREFIX = 'deck_push_pending_unregister_v1:';
const UNKNOWN_USER_BUCKET = '__active__';

const inMemoryTargets = new Map<string, RegisteredPushTarget>();
const inMemoryPendingUnregisters = new Map<string, PendingPushUnregister[]>();
const inFlightPushRegisters = new Set<Promise<void>>();

function pushUsersIndexKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PUSH_USERS_INDEX_PREFIX, normalized);
}

function pendingUnregisterKey(serverUrl: string): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  return scopedCredentialKey(PENDING_PUSH_UNREGISTER_PREFIX, normalized);
}

async function readKnownPushUsers(serverUrl: string): Promise<string[]> {
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return [];
  try {
    const raw = await readStoredValue(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

async function addKnownPushUser(serverUrl: string, userId: string | null): Promise<void> {
  if (!userId) return;
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return;
  const current = await readKnownPushUsers(serverUrl);
  if (current.includes(userId)) return;
  try {
    await writeStoredValue(key, JSON.stringify([...current, userId]));
  } catch {
    // Best-effort durable persistence
  }
}

async function removeKnownPushUser(serverUrl: string, userId: string | null): Promise<void> {
  if (!userId) return;
  const key = pushUsersIndexKey(serverUrl);
  if (!key) return;
  const current = await readKnownPushUsers(serverUrl);
  if (!current.includes(userId)) return;
  const next = current.filter((id) => id !== userId);
  try {
    if (next.length === 0) {
      await removeStoredValue(key);
    } else {
      await writeStoredValue(key, JSON.stringify(next));
    }
  } catch {
    // Best-effort durable persistence
  }
}

export async function recordPendingPushUnregister(input: {
  serverUrl: string;
  userId?: string | null;
  token: string;
  platform: PushPlatform;
  apiKey: string;
  revokeKeyId?: string | null;
}): Promise<void> {
  const normalized = normalizeCredentialServerUrl(input.serverUrl) ?? input.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;
  if (!normalized || !input.token || !input.apiKey) return;

  const entry: PendingPushUnregister = {
    token: input.token,
    platform: input.platform,
    serverUrl: normalized,
    userId: cleanUserId,
    apiKey: input.apiKey,
    revokeKeyId: input.revokeKeyId ?? null,
    updatedAt: Date.now(),
  };

  const existing = await getPendingPushUnregisters(normalized);
  const next = [
    entry,
    ...existing.filter((item) => !(item.token === entry.token && (item.userId ?? null) === cleanUserId)),
  ];
  inMemoryPendingUnregisters.set(normalized, next);
  const key = pendingUnregisterKey(normalized);
  if (key) {
    try {
      await writeStoredValue(key, JSON.stringify(next));
    } catch {
      // Best-effort durable persistence
    }
  }
}

export async function getPendingPushUnregisters(serverUrl: string): Promise<PendingPushUnregister[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return [];
  const key = pendingUnregisterKey(normalized);
  const fromStorage: PendingPushUnregister[] = [];
  if (key) {
    try {
      const raw = await readStoredValue(key);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (
              item
              && typeof item === 'object'
              && typeof (item as PendingPushUnregister).token === 'string'
              && typeof (item as PendingPushUnregister).apiKey === 'string'
              && typeof (item as PendingPushUnregister).serverUrl === 'string'
            ) {
              fromStorage.push(item as PendingPushUnregister);
            }
          }
        }
      }
    } catch {
      // Ignore malformed storage entry
    }
  }
  const merged = new Map<string, PendingPushUnregister>();
  for (const item of [...(inMemoryPendingUnregisters.get(normalized) ?? []), ...fromStorage]) {
    merged.set(`${item.userId ?? ''}|${item.token}`, item);
  }
  return [...merged.values()];
}

export async function clearPendingPushUnregister(
  serverUrl: string,
  userId?: string | null,
  token?: string,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const existing = await getPendingPushUnregisters(normalized);
  const remaining = existing.filter((item) => {
    const userMatch = !cleanUserId || item.userId === cleanUserId;
    const tokenMatch = !token || item.token === token;
    return !(userMatch && tokenMatch);
  });
  if (remaining.length === 0) {
    inMemoryPendingUnregisters.delete(normalized);
  } else {
    inMemoryPendingUnregisters.set(normalized, remaining);
  }
  const key = pendingUnregisterKey(normalized);
  if (key) {
    try {
      if (remaining.length === 0) {
        await removeStoredValue(key);
      } else {
        await writeStoredValue(key, JSON.stringify(remaining));
      }
    } catch {
      // Ignore storage cleanup error
    }
  }
}

function targetBucketKey(serverUrl: string, userId?: string | null): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const uid = typeof userId === 'string' && userId.trim() ? userId.trim() : UNKNOWN_USER_BUCKET;
  return scopedAccountCredentialKey(PUSH_TARGET_STORAGE_PREFIX, normalized, uid)
    ?? scopedCredentialKey(PUSH_TARGET_STORAGE_PREFIX, normalized);
}

export function trackInFlightPushRegistration(promise: Promise<void>): Promise<void> {
  inFlightPushRegisters.add(promise);
  void promise.finally(() => {
    inFlightPushRegisters.delete(promise);
  });
  return promise;
}

export async function waitForInFlightPushRegistrations(): Promise<void> {
  while (inFlightPushRegisters.size > 0) {
    await Promise.allSettled([...inFlightPushRegisters]);
  }
}

export async function recordRegisteredPushTarget(target: RegisteredPushTarget): Promise<void> {
  const normalized = normalizeCredentialServerUrl(target.serverUrl) ?? target.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof target.userId === 'string' && target.userId.trim() ? target.userId.trim() : null;
  const bucketKey = targetBucketKey(normalized, cleanUserId);
  let confirmed = target.confirmed !== false;
  if (bucketKey && target.confirmed !== true) {
    const existingMem = inMemoryTargets.get(bucketKey);
    if (existingMem && existingMem.token === target.token && existingMem.confirmed !== false) {
      confirmed = true;
    } else if (!existingMem) {
      try {
        const raw = await readStoredValue(bucketKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedPushTarget> | null;
          if (parsed?.token === target.token && parsed.confirmed !== false) {
            confirmed = true;
          }
        }
      } catch {
        // Ignore storage read failure
      }
    }
  }
  const entry: RegisteredPushTarget = {
    ...target,
    serverUrl: normalized,
    userId: cleanUserId,
    confirmed,
  };
  if (bucketKey) {
    inMemoryTargets.set(bucketKey, entry);
    const persisted: PersistedPushTarget = {
      token: entry.token,
      platform: entry.platform,
      serverUrl: normalized,
      userId: cleanUserId,
      updatedAt: Date.now(),
      confirmed,
    };
    try {
      await writeStoredValue(bucketKey, JSON.stringify(persisted));
    } catch {
      // Best-effort durable persistence
    }
    await addKnownPushUser(normalized, cleanUserId);
  }
}

export async function getRegisteredPushTargets(
  serverUrl?: string | null,
  userId?: string | null,
): Promise<RegisteredPushTarget[]> {
  const normalized = serverUrl ? normalizeCredentialServerUrl(serverUrl) : null;
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const results = new Map<string, RegisteredPushTarget>();

  for (const [key, item] of inMemoryTargets.entries()) {
    if (normalized && item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    results.set(`${item.serverUrl}|${item.userId ?? ''}|${item.token}`, item);
    void key;
  }

  if (normalized) {
    const candidateKeys = new Set<string>();
    if (cleanUserId) {
      const k = targetBucketKey(normalized, cleanUserId);
      if (k) candidateKeys.add(k);
    } else {
      // Logged-out / cold-restart path: include every persisted user bucket on this server
      // so a previous account's uncleaned token is never skipped when another account signs in.
      const knownUsers = await readKnownPushUsers(normalized);
      for (const uid of knownUsers) {
        const k = targetBucketKey(normalized, uid);
        if (k) candidateKeys.add(k);
      }
    }
    const fallbackKey = targetBucketKey(normalized, UNKNOWN_USER_BUCKET);
    if (fallbackKey) candidateKeys.add(fallbackKey);

    for (const pending of await getPendingPushUnregisters(normalized)) {
      if (cleanUserId && pending.userId && pending.userId !== cleanUserId) continue;
      const dedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}`;
      results.set(dedup, {
        token: pending.token,
        platform: pending.platform,
        apiKey: pending.apiKey,
        serverUrl: pending.serverUrl,
        userId: pending.userId,
        generation: 0,
        confirmed: true,
        revokeKeyId: pending.revokeKeyId ?? null,
      });
    }

    for (const storageKey of candidateKeys) {
      try {
        const raw = await readStoredValue(storageKey);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Partial<PersistedPushTarget> | null;
        if (!parsed || typeof parsed.token !== 'string' || !parsed.token || typeof parsed.serverUrl !== 'string') {
          continue;
        }
        const entry: RegisteredPushTarget = {
          token: parsed.token,
          platform: (parsed.platform ?? 'android-fcm') as PushPlatform,
          serverUrl: parsed.serverUrl,
          userId: typeof parsed.userId === 'string' ? parsed.userId : cleanUserId,
          generation: 0,
          confirmed: parsed.confirmed !== false,
        };
        const dedup = `${entry.serverUrl}|${entry.userId ?? ''}|${entry.token}`;
        if (!results.has(dedup)) {
          results.set(dedup, entry);
        }
      } catch {
        // Ignore malformed storage entry
      }
    }
  }

  return [...results.values()];
}

export async function clearRegisteredPushTarget(
  serverUrl: string,
  userId?: string | null,
  token?: string,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;

  for (const [key, item] of [...inMemoryTargets.entries()]) {
    if (item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    if (token && item.token !== token) continue;
    inMemoryTargets.delete(key);
  }

  const keysToClear = new Set<string>();
  const specific = targetBucketKey(normalized, cleanUserId);
  if (specific) keysToClear.add(specific);
  const unknownBucket = targetBucketKey(normalized, UNKNOWN_USER_BUCKET);
  if (unknownBucket) {
    try {
      const raw = await readStoredValue(unknownBucket);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<PersistedPushTarget> | null;
        const matchesUser = !cleanUserId || !parsed?.userId || parsed.userId === cleanUserId;
        if (matchesUser && (!token || parsed?.token === token)) {
          keysToClear.add(unknownBucket);
        }
      }
    } catch {
      if (!cleanUserId) keysToClear.add(unknownBucket);
    }
  }
  for (const key of keysToClear) {
    try {
      await removeStoredValue(key);
    } catch {
      // Ignore storage cleanup error
    }
  }
  if (cleanUserId) {
    await removeKnownPushUser(normalized, cleanUserId);
  }
  await clearPendingPushUnregister(normalized, cleanUserId, token);
}

export function resetPushTokenRegistryForTests(): void {
  inMemoryTargets.clear();
  inMemoryPendingUnregisters.clear();
}
