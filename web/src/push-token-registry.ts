import type { LiveActivityTokenKind, PushPlatform } from '@shared/push-notifications.js';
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
  unregisterToken?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered?: boolean;
  keyRevoked?: boolean;
}

export interface PendingPushUnregister {
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  unregisterToken?: string | null;
  apiKey?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered: boolean;
  keyRevoked: boolean;
  updatedAt: number;
}

interface PersistedPushTarget {
  token: string;
  platform: PushPlatform;
  serverUrl: string;
  userId: string | null;
  updatedAt: number;
  confirmed?: boolean;
  unregisterToken?: string | null;
}

export interface RegisteredLiveActivityTarget {
  token: string;
  tokenKind: LiveActivityTokenKind;
  bundleId?: string | null;
  apiKey?: string | null;
  serverUrl: string;
  userId?: string | null;
  generation: number;
}

const PUSH_TARGET_STORAGE_PREFIX = 'deck_push_target_v1:';
const LIVE_ACTIVITY_TARGET_STORAGE_PREFIX = 'deck_live_activity_target_v1:';
const PUSH_USERS_INDEX_PREFIX = 'deck_push_users_v1:';
const PENDING_PUSH_UNREGISTER_PREFIX = 'deck_push_pending_unregister_v1:';
const UNKNOWN_USER_BUCKET = '__active__';

const inMemoryTargets = new Map<string, RegisteredPushTarget>();
const inMemoryLiveActivityTargets = new Map<string, RegisteredLiveActivityTarget>();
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

async function writePendingPushUnregisters(normalized: string, items: PendingPushUnregister[]): Promise<void> {
  if (items.length === 0) {
    inMemoryPendingUnregisters.delete(normalized);
  } else {
    inMemoryPendingUnregisters.set(normalized, items);
  }
  const key = pendingUnregisterKey(normalized);
  if (key) {
    try {
      if (items.length === 0) {
        await removeStoredValue(key);
      } else {
        await writeStoredValue(key, JSON.stringify(items));
      }
    } catch {
      // Best-effort durable persistence
    }
  }
}

export async function recordPendingPushUnregister(input: {
  serverUrl: string;
  userId?: string | null;
  token: string;
  platform: PushPlatform;
  unregisterToken?: string | null;
  apiKey?: string | null;
  revokeKeyId?: string | null;
  pushUnregistered?: boolean;
  keyRevoked?: boolean;
}): Promise<void> {
  const normalized = normalizeCredentialServerUrl(input.serverUrl) ?? input.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof input.userId === 'string' && input.userId.trim() ? input.userId.trim() : null;
  const cleanUnregToken = typeof input.unregisterToken === 'string' && input.unregisterToken.trim() ? input.unregisterToken.trim() : null;
  const cleanApiKey = typeof input.apiKey === 'string' && input.apiKey.trim() ? input.apiKey.trim() : null;
  const cleanKeyId = typeof input.revokeKeyId === 'string' && input.revokeKeyId.trim() ? input.revokeKeyId.trim() : null;
  if (!normalized) return;
  if (!cleanUnregToken && !cleanApiKey) return;
  if (!input.token && (!cleanKeyId || input.keyRevoked === true)) return;

  const entry: PendingPushUnregister = {
    token: input.token,
    platform: input.platform,
    serverUrl: normalized,
    userId: cleanUserId,
    unregisterToken: cleanUnregToken,
    apiKey: cleanApiKey,
    revokeKeyId: cleanKeyId,
    pushUnregistered: input.pushUnregistered === true || !input.token,
    keyRevoked: typeof input.keyRevoked === 'boolean' ? input.keyRevoked : !cleanKeyId,
    updatedAt: Date.now(),
  };
  if (entry.pushUnregistered && entry.keyRevoked) return;

  const existing = await getPendingPushUnregisters(normalized);
  const entryIdentity = `${entry.userId ?? ''}|${entry.token}|${entry.revokeKeyId ?? ''}`;
  const next = [
    entry,
    ...existing.filter((item) => `${item.userId ?? ''}|${item.token}|${item.revokeKeyId ?? ''}` !== entryIdentity),
  ];
  await writePendingPushUnregisters(normalized, next);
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
            if (!item || typeof item !== 'object') continue;
            const rec = item as Partial<PendingPushUnregister>;
            const hasTokenStr = typeof rec.token === 'string';
            const hasCred = (typeof rec.apiKey === 'string' && rec.apiKey.length > 0)
              || (typeof rec.unregisterToken === 'string' && rec.unregisterToken.length > 0);
            if (!hasTokenStr || !hasCred || typeof rec.serverUrl !== 'string') continue;
            const revokeKeyId = typeof rec.revokeKeyId === 'string' && rec.revokeKeyId.trim() ? rec.revokeKeyId.trim() : null;
            fromStorage.push({
              token: rec.token!,
              platform: (rec.platform ?? 'android') as PushPlatform,
              serverUrl: rec.serverUrl,
              userId: typeof rec.userId === 'string' ? rec.userId : null,
              unregisterToken: typeof rec.unregisterToken === 'string' ? rec.unregisterToken : null,
              apiKey: typeof rec.apiKey === 'string' ? rec.apiKey : null,
              revokeKeyId,
              pushUnregistered: rec.pushUnregistered === true || !rec.token,
              keyRevoked: typeof rec.keyRevoked === 'boolean' ? rec.keyRevoked : !revokeKeyId,
              updatedAt: typeof rec.updatedAt === 'number' ? rec.updatedAt : 0,
            });
          }
        }
      }
    } catch {
      // Ignore malformed storage entry
    }
  }
  const merged = new Map<string, PendingPushUnregister>();
  for (const item of [...fromStorage, ...(inMemoryPendingUnregisters.get(normalized) ?? [])]) {
    merged.set(`${item.userId ?? ''}|${item.token}|${item.revokeKeyId ?? ''}`, item);
  }
  return [...merged.values()].filter((item) => !(item.pushUnregistered && item.keyRevoked));
}

export async function markPendingPushUnregistered(
  serverUrl: string,
  userId?: string | null,
  token?: string,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  await removeRegisteredTargetBuckets(normalized, cleanUserId, token);
  const existing = await getPendingPushUnregisters(normalized);
  const remaining: PendingPushUnregister[] = [];
  for (const item of existing) {
    const userMatch = !cleanUserId || item.userId === cleanUserId;
    const tokenMatch = token === undefined || item.token === token;
    if (!userMatch || !tokenMatch) {
      remaining.push(item);
      continue;
    }
    const nextItem: PendingPushUnregister = {
      ...item,
      pushUnregistered: true,
      updatedAt: Date.now(),
    };
    if (!nextItem.keyRevoked) {
      remaining.push(nextItem);
    }
  }
  await writePendingPushUnregisters(normalized, remaining);
}

export async function markPendingKeyRevoked(
  serverUrl: string,
  userId?: string | null,
  token?: string,
  keyId?: string | null,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const cleanKeyId = typeof keyId === 'string' && keyId.trim() ? keyId.trim() : null;
  const existing = await getPendingPushUnregisters(normalized);
  const remaining: PendingPushUnregister[] = [];
  for (const item of existing) {
    const userMatch = !cleanUserId || item.userId === cleanUserId;
    const tokenMatch = token === undefined || item.token === token;
    const keyMatch = !cleanKeyId || item.revokeKeyId === cleanKeyId;
    if (!userMatch || !tokenMatch || !keyMatch) {
      remaining.push(item);
      continue;
    }
    const nextItem: PendingPushUnregister = {
      ...item,
      keyRevoked: true,
      updatedAt: Date.now(),
    };
    if (!nextItem.pushUnregistered) {
      remaining.push(nextItem);
    }
  }
  await writePendingPushUnregisters(normalized, remaining);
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
  await writePendingPushUnregisters(normalized, remaining);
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
  let preservedUnregisterToken = typeof target.unregisterToken === 'string' && target.unregisterToken.trim()
    ? target.unregisterToken.trim()
    : null;
  if (bucketKey) {
    const existingMem = inMemoryTargets.get(bucketKey);
    if (existingMem && existingMem.token === target.token) {
      if (target.confirmed !== true && existingMem.confirmed !== false) {
        confirmed = true;
      }
      if (!preservedUnregisterToken && existingMem.unregisterToken) {
        preservedUnregisterToken = existingMem.unregisterToken;
      }
    } else if (!existingMem) {
      try {
        const raw = await readStoredValue(bucketKey);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PersistedPushTarget> | null;
          if (parsed?.token === target.token) {
            if (target.confirmed !== true && parsed.confirmed !== false) {
              confirmed = true;
            }
            if (!preservedUnregisterToken && typeof parsed.unregisterToken === 'string' && parsed.unregisterToken) {
              preservedUnregisterToken = parsed.unregisterToken;
            }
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
    unregisterToken: preservedUnregisterToken,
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
      ...(preservedUnregisterToken ? { unregisterToken: preservedUnregisterToken } : {}),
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
    results.set(`${item.serverUrl}|${item.userId ?? ''}|${item.token}|`, item);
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
          platform: (parsed.platform ?? 'android') as PushPlatform,
          serverUrl: parsed.serverUrl,
          userId: typeof parsed.userId === 'string' ? parsed.userId : cleanUserId,
          generation: 0,
          confirmed: parsed.confirmed !== false,
          unregisterToken: typeof parsed.unregisterToken === 'string' ? parsed.unregisterToken : null,
        };
        const dedup = `${entry.serverUrl}|${entry.userId ?? ''}|${entry.token}|`;
        if (!results.has(dedup)) {
          results.set(dedup, entry);
        }
      } catch {
        // Ignore malformed storage entry
      }
    }

    for (const pending of await getPendingPushUnregisters(normalized)) {
      if (cleanUserId && pending.userId && pending.userId !== cleanUserId) continue;
      // Preserve in-memory credentials/unregisterToken when a matching bucket record also exists.
      const bucketDedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}|`;
      const bucketEntry = results.get(bucketDedup);
      if (bucketEntry) results.delete(bucketDedup);
      const pendingDedup = `${pending.serverUrl}|${pending.userId ?? ''}|${pending.token}|${pending.revokeKeyId ?? ''}`;
      results.set(pendingDedup, {
        token: pending.token,
        platform: pending.platform,
        apiKey: pending.apiKey ?? bucketEntry?.apiKey ?? null,
        serverUrl: pending.serverUrl,
        userId: pending.userId,
        generation: 0,
        confirmed: true,
        unregisterToken: pending.unregisterToken ?? bucketEntry?.unregisterToken ?? null,
        revokeKeyId: pending.revokeKeyId ?? null,
        pushUnregistered: pending.pushUnregistered,
        keyRevoked: pending.keyRevoked,
      });
    }
  }

  return [...results.values()];
}

async function removeRegisteredTargetBuckets(
  normalized: string,
  cleanUserId: string | null,
  token?: string,
): Promise<void> {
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
}

export async function clearRegisteredPushTarget(
  serverUrl: string,
  userId?: string | null,
  token?: string,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  await removeRegisteredTargetBuckets(normalized, cleanUserId, token);
  await clearPendingPushUnregister(normalized, cleanUserId, token);
}

function liveActivityBucketKey(serverUrl: string, userId?: string | null): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const bucketUser = typeof userId === 'string' && userId.trim() ? userId.trim() : UNKNOWN_USER_BUCKET;
  return scopedAccountCredentialKey(LIVE_ACTIVITY_TARGET_STORAGE_PREFIX, normalized, bucketUser);
}

export async function recordRegisteredLiveActivityTarget(target: RegisteredLiveActivityTarget): Promise<void> {
  const normalized = normalizeCredentialServerUrl(target.serverUrl) ?? target.serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof target.userId === 'string' && target.userId.trim() ? target.userId.trim() : null;
  const memKey = `${normalized}|${cleanUserId ?? ''}|${target.token}`;
  inMemoryLiveActivityTargets.set(memKey, { ...target, serverUrl: normalized, userId: cleanUserId });
  await addKnownPushUser(normalized, cleanUserId);
  const storageKey = liveActivityBucketKey(normalized, cleanUserId);
  if (!storageKey) return;
  try {
    const existingRaw = await readStoredValue(storageKey);
    const parsed = existingRaw ? (JSON.parse(existingRaw) as unknown) : [];
    const list = Array.isArray(parsed)
      ? parsed.filter((item): item is RegisteredLiveActivityTarget => Boolean(item && typeof item === 'object' && (item as RegisteredLiveActivityTarget).token !== target.token))
      : [];
    list.push({
      token: target.token,
      tokenKind: target.tokenKind,
      bundleId: target.bundleId ?? null,
      serverUrl: normalized,
      userId: cleanUserId,
      generation: target.generation,
    });
    await writeStoredValue(storageKey, JSON.stringify(list));
  } catch {
    // Best-effort durable persistence
  }
}

export async function getRegisteredLiveActivityTargets(
  serverUrl?: string | null,
  userId?: string | null,
): Promise<RegisteredLiveActivityTarget[]> {
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  const normalizedFilter = serverUrl ? (normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '')) : null;
  const results = new Map<string, RegisteredLiveActivityTarget>();
  const serversToCheck = new Set<string>();
  if (normalizedFilter) serversToCheck.add(normalizedFilter);

  for (const item of inMemoryLiveActivityTargets.values()) {
    serversToCheck.add(item.serverUrl);
    if (normalizedFilter && item.serverUrl !== normalizedFilter) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    results.set(`${item.serverUrl}|${item.userId ?? ''}|${item.token}`, item);
  }

  for (const srv of serversToCheck) {
    const candidateKeys = new Set<string>();
    if (cleanUserId) {
      const k = liveActivityBucketKey(srv, cleanUserId);
      if (k) candidateKeys.add(k);
    } else {
      for (const uid of await readKnownPushUsers(srv)) {
        const k = liveActivityBucketKey(srv, uid);
        if (k) candidateKeys.add(k);
      }
    }
    const fallbackKey = liveActivityBucketKey(srv, UNKNOWN_USER_BUCKET);
    if (fallbackKey) candidateKeys.add(fallbackKey);

    for (const storageKey of candidateKeys) {
      try {
        const raw = await readStoredValue(storageKey);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) continue;
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Partial<RegisteredLiveActivityTarget>;
          if (typeof rec.token !== 'string' || !rec.token || (rec.tokenKind !== 'update' && rec.tokenKind !== 'push_to_start')) continue;
          const entryUserId = typeof rec.userId === 'string' ? rec.userId : null;
          if (cleanUserId && entryUserId && entryUserId !== cleanUserId) continue;
          const dedup = `${srv}|${entryUserId ?? ''}|${rec.token}`;
          if (!results.has(dedup)) {
            results.set(dedup, {
              token: rec.token,
              tokenKind: rec.tokenKind,
              bundleId: typeof rec.bundleId === 'string' ? rec.bundleId : null,
              serverUrl: srv,
              userId: entryUserId,
              generation: 0,
            });
          }
        }
      } catch {
        // Ignore malformed storage
      }
    }
  }

  return [...results.values()];
}

export async function clearRegisteredLiveActivityTarget(
  serverUrl: string,
  userId?: string | null,
  token?: string,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl) ?? serverUrl.replace(/\/+$/, '');
  const cleanUserId = typeof userId === 'string' && userId.trim() ? userId.trim() : null;
  for (const [key, item] of [...inMemoryLiveActivityTargets.entries()]) {
    if (item.serverUrl !== normalized) continue;
    if (cleanUserId && item.userId && item.userId !== cleanUserId) continue;
    if (token && item.token !== token) continue;
    inMemoryLiveActivityTargets.delete(key);
  }

  const keysToCheck = [
    liveActivityBucketKey(normalized, cleanUserId),
    liveActivityBucketKey(normalized, UNKNOWN_USER_BUCKET),
  ].filter((k): k is string => Boolean(k));
  for (const storageKey of keysToCheck) {
    try {
      const raw = await readStoredValue(storageKey);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        await removeStoredValue(storageKey);
        continue;
      }
      const remaining = token
        ? parsed.filter((item) => {
            if (!item || typeof item !== 'object') return false;
            const rec = item as Partial<RegisteredLiveActivityTarget>;
            const matchesUser = !cleanUserId || !rec.userId || rec.userId === cleanUserId;
            return !(matchesUser && rec.token === token);
          })
        : [];
      if (remaining.length === 0) {
        await removeStoredValue(storageKey);
      } else {
        await writeStoredValue(storageKey, JSON.stringify(remaining));
      }
    } catch {
      // Ignore storage error
    }
  }
}

export function resetPushTokenRegistryForTests(): void {
  inMemoryTargets.clear();
  inMemoryLiveActivityTargets.clear();
  inMemoryPendingUnregisters.clear();
}
