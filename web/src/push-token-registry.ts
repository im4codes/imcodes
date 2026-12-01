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
const UNKNOWN_USER_BUCKET = '__active__';

const inMemoryTargets = new Map<string, RegisteredPushTarget>();
const inFlightPushRegisters = new Set<Promise<void>>();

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
    }
    const fallbackKey = targetBucketKey(normalized, UNKNOWN_USER_BUCKET);
    if (fallbackKey) candidateKeys.add(fallbackKey);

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
}

export function resetPushTokenRegistryForTests(): void {
  inMemoryTargets.clear();
}
