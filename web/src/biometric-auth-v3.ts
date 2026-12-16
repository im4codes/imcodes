import type { EnterpriseUserSummary } from '../../shared/enterprise-contract.js';
import { MAX_MULTI_ACCOUNTS, type SavedAccountInfo } from '../../shared/multi-account.js';
import {
  AUTH_ACCOUNTS_V3_PREFIX,
  AUTH_ACTIVE_ACCOUNT_V3_PREFIX,
  AUTH_KEY,
  AUTH_KEY_ID,
  AUTH_KEY_ID_V2_PREFIX,
  AUTH_KEY_ID_V3_PREFIX,
  AUTH_KEY_V2_PREFIX,
  AUTH_KEY_V3_PREFIX,
  normalizeCredentialServerUrl,
  readStoredValue,
  readStoredValueWithStatus,
  removeStoredValue,
  scopedAccountCredentialKey,
  scopedCredentialKey,
  writeStoredValue,
} from './biometric-auth-storage.js';

interface StoredAccountEntryV3 {
  userId: string;
  username: string | null;
  displayName: string | null;
  enterprise?: EnterpriseUserSummary | null;
  updatedAt: number;
}

function parseAccountEntriesV3(raw: string | null): StoredAccountEntryV3[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const entries: StoredAccountEntryV3[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rawUserId = (item as { userId?: unknown }).userId;
    if (typeof rawUserId !== 'string' || !rawUserId.trim() || seen.has(rawUserId)) continue;
    seen.add(rawUserId);
    const username = typeof (item as { username?: unknown }).username === 'string'
      ? (item as { username: string }).username
      : null;
    const displayName = typeof (item as { displayName?: unknown }).displayName === 'string'
      ? (item as { displayName: string }).displayName
      : null;
    const enterpriseRaw = (item as { enterprise?: unknown }).enterprise;
    const enterprise = enterpriseRaw && typeof enterpriseRaw === 'object'
      ? (enterpriseRaw as EnterpriseUserSummary)
      : null;
    const updatedAt = typeof (item as { updatedAt?: unknown }).updatedAt === 'number'
      ? (item as { updatedAt: number }).updatedAt
      : 0;
    entries.push({ userId: rawUserId, username, displayName, enterprise, updatedAt });
    if (entries.length >= MAX_MULTI_ACCOUNTS) break;
  }
  return entries;
}

async function readAccountEntriesV3Status(
  serverUrl: string | null | undefined,
): Promise<{ status: 'ok'; entries: StoredAccountEntryV3[] } | { status: 'unavailable' }> {
  const indexKey = scopedCredentialKey(AUTH_ACCOUNTS_V3_PREFIX, serverUrl);
  if (!indexKey) return { status: 'ok', entries: [] };
  const res = await readStoredValueWithStatus(indexKey);
  if (res.status === 'unavailable') return { status: 'unavailable' };
  return { status: 'ok', entries: parseAccountEntriesV3(res.value) };
}

async function readAccountEntriesV3(serverUrl: string | null | undefined): Promise<StoredAccountEntryV3[]> {
  const res = await readAccountEntriesV3Status(serverUrl);
  return res.status === 'ok' ? res.entries : [];
}

async function writeAccountEntriesV3(
  serverUrl: string | null | undefined,
  entries: StoredAccountEntryV3[],
): Promise<void> {
  const indexKey = scopedCredentialKey(AUTH_ACCOUNTS_V3_PREFIX, serverUrl);
  if (!indexKey) return;
  const bounded = entries.slice(0, MAX_MULTI_ACCOUNTS);
  if (bounded.length === 0) {
    await removeStoredValue(indexKey);
  } else {
    await writeStoredValue(indexKey, JSON.stringify(bounded));
  }
}

async function syncV2ActiveSlot(
  serverUrl: string,
  apiKey: string | null,
  keyId: string | null,
): Promise<void> {
  const v2Key = scopedCredentialKey(AUTH_KEY_V2_PREFIX, serverUrl) ?? AUTH_KEY;
  const v2KeyId = scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, serverUrl) ?? AUTH_KEY_ID;
  if (apiKey) {
    await writeStoredValue(v2Key, apiKey);
  } else {
    await removeStoredValue(v2Key);
  }
  if (keyId) {
    await writeStoredValue(v2KeyId, keyId);
  } else {
    await removeStoredValue(v2KeyId);
  }
}

/** Read currently active account userId for the given normalized server URL. */
export async function getActiveAccountId(serverUrl?: string | null): Promise<string | null> {
  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, serverUrl);
  if (!activeKey) return null;
  const value = await readStoredValue(activeKey);
  return value && value.trim() ? value.trim() : null;
}

/** Read active v3 key if an active account slot exists on that server URL. */
export async function getActiveV3AuthKey(serverUrl?: string | null): Promise<string | null> {
  const activeUserId = await getActiveAccountId(serverUrl);
  if (!activeUserId) return null;
  const v3Key = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, serverUrl, activeUserId);
  return v3Key ? readStoredValue(v3Key) : null;
}

/** Read active v3 keyId if an active account slot exists on that server URL. */
export async function getActiveV3AuthKeyId(serverUrl?: string | null): Promise<string | null> {
  const activeUserId = await getActiveAccountId(serverUrl);
  if (!activeUserId) return null;
  const v3KeyId = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, serverUrl, activeUserId);
  return v3KeyId ? readStoredValue(v3KeyId) : null;
}

/** List all saved v3 accounts for a single server URL (filtering orphaned metadata). */
export async function listSavedAccounts(serverUrl?: string | null): Promise<SavedAccountInfo[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return [];
  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') return [];
  const entries = entriesRes.entries;
  if (entries.length === 0) return [];
  const activeUserId = await getActiveAccountId(normalized);
  const validEntries: StoredAccountEntryV3[] = [];
  let hasUnavailableSlot = false;
  for (const entry of entries) {
    const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, entry.userId);
    if (!keySlot) continue;
    const keyRes = await readStoredValueWithStatus(keySlot);
    if (keyRes.status === 'unavailable') {
      // Never prune an account whose slot only timed out waiting on native Preferences.
      hasUnavailableSlot = true;
      validEntries.push(entry);
    } else if (keyRes.value) {
      validEntries.push(entry);
    }
  }
  if (!hasUnavailableSlot && validEntries.length !== entries.length) {
    await writeAccountEntriesV3(normalized, validEntries);
  }
  return validEntries.map((entry) => ({
    userId: entry.userId,
    username: entry.username,
    displayName: entry.displayName,
    isActive: entry.userId === activeUserId,
    enterprise: entry.enterprise ?? null,
  }));
}

/** Persist a multi-account v3 credential slot (max 5 per serverUrl) and optionally make it active. */
export async function storeAccountCredentials(input: {
  serverUrl?: string | null;
  userId: string;
  apiKey: string;
  keyId?: string | null;
  username?: string | null;
  displayName?: string | null;
  enterprise?: EnterpriseUserSummary | null;
  makeActive?: boolean;
}): Promise<void> {
  const normalized = normalizeCredentialServerUrl(input.serverUrl);
  const userId = input.userId.trim();
  if (!normalized || !userId || !input.apiKey) {
    return;
  }

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, userId)!;
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, userId)!;
  await writeStoredValue(keySlot, input.apiKey);
  if (input.keyId) {
    await writeStoredValue(keyIdSlot, input.keyId);
  } else {
    await removeStoredValue(keyIdSlot);
  }

  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'ok') {
    const existing = entriesRes.entries;
    const prev = existing.find((entry) => entry.userId === userId);
    const updatedEntry: StoredAccountEntryV3 = {
      userId,
      username: input.username !== undefined ? input.username : (prev?.username ?? null),
      displayName: input.displayName !== undefined ? input.displayName : (prev?.displayName ?? null),
      enterprise: input.enterprise !== undefined ? input.enterprise : (prev?.enterprise ?? null),
      updatedAt: Date.now(),
    };
    const nextAll = [updatedEntry, ...existing.filter((entry) => entry.userId !== userId)];
    const kept = nextAll.slice(0, MAX_MULTI_ACCOUNTS);
    const evicted = nextAll.slice(MAX_MULTI_ACCOUNTS);
    for (const drop of evicted) {
      const dropKey = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, drop.userId);
      const dropKeyId = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, drop.userId);
      if (dropKey) await removeStoredValue(dropKey);
      if (dropKeyId) await removeStoredValue(dropKeyId);
    }
    await writeAccountEntriesV3(normalized, kept);
  }

  if (input.makeActive !== false) {
    const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized)!;
    await writeStoredValue(activeKey, userId);
    await syncV2ActiveSlot(normalized, input.apiKey, input.keyId ?? null);
  }
}

/**
 * Update metadata for an existing v3 slot, or auto-adopt a legacy v2 credential
 * into v3 on first startup after upgrading.
 */
export async function syncSavedAccountProfile(
  serverUrl: string | null | undefined,
  profile: {
    userId: string;
    username?: string | null;
    displayName?: string | null;
    enterprise?: EnterpriseUserSummary | null;
  },
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized || !profile.userId) return;
  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') return;
  const entries = entriesRes.entries;
  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, profile.userId)!;
  const v3KeyRes = await readStoredValueWithStatus(keySlot);
  if (v3KeyRes.status === 'unavailable') return;
  const v3Key = v3KeyRes.value;
  if (!v3Key) {
    // Auto-adopt legacy v2 only when no v3 account or active slot already exists for this server
    const activeKeySlot = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
    const activeRes = activeKeySlot ? await readStoredValueWithStatus(activeKeySlot) : { status: 'ok' as const, value: null };
    if (activeRes.status === 'unavailable') return;
    const activeId = activeRes.value?.trim() || null;
    if (entries.length > 0 || (activeId && activeId !== profile.userId)) {
      return;
    }
    const v2Key = await readStoredValue(scopedCredentialKey(AUTH_KEY_V2_PREFIX, normalized)!);
    if (!v2Key) return;
    const v2KeyId = await readStoredValue(scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, normalized)!);
    await storeAccountCredentials({
      serverUrl: normalized,
      userId: profile.userId,
      apiKey: v2Key,
      keyId: v2KeyId,
      username: profile.username ?? null,
      displayName: profile.displayName ?? null,
      enterprise: profile.enterprise ?? null,
      makeActive: true,
    });
    return;
  }

  const prev = entries.find((e) => e.userId === profile.userId);
  const nextEntry: StoredAccountEntryV3 = {
    userId: profile.userId,
    username: profile.username !== undefined ? profile.username : (prev?.username ?? null),
    displayName: profile.displayName !== undefined ? profile.displayName : (prev?.displayName ?? null),
    enterprise: profile.enterprise !== undefined ? profile.enterprise : (prev?.enterprise ?? null),
    updatedAt: prev?.updatedAt ?? Date.now(),
  };
  const next = entries.some((e) => e.userId === profile.userId)
    ? entries.map((e) => (e.userId === profile.userId ? nextEntry : e))
    : [nextEntry, ...entries].slice(0, MAX_MULTI_ACCOUNTS);
  await writeAccountEntriesV3(normalized, next);
}

/** Read saved v3 credentials for a user on a server WITHOUT changing active state or v2 mirrors. */
export async function getSavedAccountCredentials(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<{ apiKey: string; keyId: string | null; account: SavedAccountInfo } | null> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = userId.trim();
  if (!normalized || !cleanUserId) return null;

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  if (!keySlot || !keyIdSlot) return null;

  const apiKey = await readStoredValue(keySlot);
  if (!apiKey) return null;
  const keyId = await readStoredValue(keyIdSlot);
  const entries = await readAccountEntriesV3(normalized);
  const existing = entries.find((entry) => entry.userId === cleanUserId);
  const activeId = await getActiveAccountId(normalized);

  return {
    apiKey,
    keyId,
    account: {
      userId: cleanUserId,
      username: existing?.username ?? null,
      displayName: existing?.displayName ?? null,
      isActive: cleanUserId === activeId,
      enterprise: existing?.enterprise ?? null,
    },
  };
}

/** Switch active v3 account on the specified server URL and synchronize v2 active keys. */
export async function switchActiveAccount(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<{ apiKey: string; keyId: string | null; account: SavedAccountInfo } | null> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = userId.trim();
  if (!normalized || !cleanUserId) return null;

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  if (!keySlot || !keyIdSlot) return null;

  const apiKeyRes = await readStoredValueWithStatus(keySlot);
  if (apiKeyRes.status === 'unavailable') {
    throw new Error('account_storage_unavailable');
  }
  const apiKey = apiKeyRes.value;
  if (!apiKey) {
    await removeSavedAccount(normalized, cleanUserId);
    return null;
  }
  const keyId = await readStoredValue(keyIdSlot);

  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized)!;
  await writeStoredValue(activeKey, cleanUserId);
  await syncV2ActiveSlot(normalized, apiKey, keyId);

  const entriesRes = await readAccountEntriesV3Status(normalized);
  const entries = entriesRes.status === 'ok' ? entriesRes.entries : [];
  const existing = entries.find((entry) => entry.userId === cleanUserId);
  const updated: StoredAccountEntryV3 = {
    userId: cleanUserId,
    username: existing?.username ?? null,
    displayName: existing?.displayName ?? null,
    enterprise: existing?.enterprise ?? null,
    updatedAt: Date.now(),
  };
  if (entriesRes.status === 'ok') {
    const reordered = [updated, ...entries.filter((entry) => entry.userId !== cleanUserId)].slice(0, MAX_MULTI_ACCOUNTS);
    await writeAccountEntriesV3(normalized, reordered);
  }

  return {
    apiKey,
    keyId,
    account: {
      userId: updated.userId,
      username: updated.username,
      displayName: updated.displayName,
      isActive: true,
      enterprise: updated.enterprise ?? null,
    },
  };
}

/** Remove one saved account from a server URL; preserves other saved accounts on that server. */
export async function removeSavedAccount(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<SavedAccountInfo[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = userId.trim();
  if (!normalized || !cleanUserId) return [];

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  if (keySlot) await removeStoredValue(keySlot);
  if (keyIdSlot) await removeStoredValue(keyIdSlot);

  const entries = await readAccountEntriesV3(normalized);
  const remaining = entries.filter((entry) => entry.userId !== cleanUserId);
  await writeAccountEntriesV3(normalized, remaining);

  const activeUserId = await getActiveAccountId(normalized);
  if (activeUserId === cleanUserId) {
    const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized)!;
    await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  }

  return listSavedAccounts(normalized);
}

const serverStorageMutexTails = new Map<string, Promise<void>>();

/**
 * Serialize native credential reads/writes/clears for the same serverUrl so
 * concurrent add/switch/logout/signOutAll/clear operations never interleave.
 */
export async function runWithServerAuthStorageLock<T>(
  serverUrl: string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeCredentialServerUrl(serverUrl) ?? '__default__';
  const prev = serverStorageMutexTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate, () => gate);
  serverStorageMutexTails.set(key, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (serverStorageMutexTails.get(key) === next) {
      serverStorageMutexTails.delete(key);
    }
  }
}

/** Clear active v3 account pointer and mirrored v2 session keys while preserving saved v3 slots. */
export async function clearActiveAccountSession(serverUrl?: string | null): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (normalized) {
    const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
    if (activeKey) await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
    return;
  }
  await removeStoredValue(AUTH_KEY);
  await removeStoredValue(AUTH_KEY_ID);
}

/** Remove all saved accounts and v2 credentials for a single server URL. */
export async function clearAllSavedAccounts(serverUrl?: string | null): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (normalized) {
    const entries = await readAccountEntriesV3(normalized);
    const activeId = await getActiveAccountId(normalized);
    const userIds = new Set<string>(entries.map((entry) => entry.userId));
    if (activeId) userIds.add(activeId);
    for (const uid of userIds) {
      const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, uid);
      const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, uid);
      if (keySlot) await removeStoredValue(keySlot);
      if (keyIdSlot) await removeStoredValue(keyIdSlot);
    }
    const indexKey = scopedCredentialKey(AUTH_ACCOUNTS_V3_PREFIX, normalized);
    const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
    if (indexKey) await removeStoredValue(indexKey);
    if (activeKey) await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  }
}
