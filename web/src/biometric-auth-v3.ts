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

const PENDING_ACCOUNT_CLEANUP_PREFIX = 'deck_pending_account_cleanup_v1:';
const AUTH_COMMIT_SEQ_V3_PREFIX = 'deck_auth_commit_seq_v3:';
const ACCOUNT_CLEANUP_RETRY_BASE_MS = 300;
const ACCOUNT_CLEANUP_RETRY_MAX_MS = 5_000;

interface StoredAccountEntryV3 {
  userId: string;
  username: string | null;
  displayName: string | null;
  enterprise?: EnterpriseUserSummary | null;
  updatedAt: number;
  commitSeq?: number;
}

export interface PendingAccountCleanupRecord {
  opId: string;
  serverUrl: string;
  mode: 'all' | 'single';
  targetUserId: string | null;
  cutoffCommitSeq: number;
  cutoffAt: number;
  snapshots: Array<{
    userId: string;
    apiKeyStatus: 'present' | 'missing' | 'unavailable';
    keyFingerprint: string | null;
    updatedAt: number | null;
    commitSeq: number | null;
  }>;
  preservedUsers: Record<string, { commitSeq: number; updatedAt: number; keyFingerprint: string }>;
  updatedAt: number;
}

const inMemoryPendingAccountCleanups = new Map<string, Map<string, PendingAccountCleanupRecord>>();
const completedCleanupOpIds = new Map<string, Set<string>>();
const activeInProcessCleanupOps = new Map<string, Set<string>>();
const reservingCleanupOps = new Map<string, Set<string>>();
let nextCleanupOpSeq = 0;
const authSeqQueues = new Map<string, Promise<void>>();
const pendingCleanupMutationQueues = new Map<string, Promise<void>>();
const lastAuthCommitSeqByServer = new Map<string, number>();
let lastAuthEntryUpdatedAt = 0;
const pendingCleanupRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingCleanupDrainedListeners = new Set<(serverUrl: string) => void>();

function enqueueNormalizedOp<T>(
  map: Map<string, Promise<void>>,
  normalized: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = map.get(normalized) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const cleanup = next.then(
    () => {
      if (map.get(normalized) === cleanup) map.delete(normalized);
    },
    () => {
      if (map.get(normalized) === cleanup) map.delete(normalized);
    },
  );
  map.set(normalized, cleanup);
  return next;
}

function fingerprintAuthSecret(secret: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < secret.length; i += 1) {
    const ch = secret.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function nextMonotonicAuthTimestamp(prevUpdatedAt = 0): number {
  lastAuthEntryUpdatedAt = Math.max(Date.now(), prevUpdatedAt + 1, lastAuthEntryUpdatedAt + 1);
  return lastAuthEntryUpdatedAt;
}

async function allocateAuthCommitSeqUnlocked(normalized: string, extraFloor = 0): Promise<number> {
  let base = Math.max(lastAuthCommitSeqByServer.get(normalized) ?? 0, extraFloor);
  const seqKey = scopedCredentialKey(AUTH_COMMIT_SEQ_V3_PREFIX, normalized);
  if (seqKey) {
    const seqRes = await readStoredValueWithStatus(seqKey).catch(() => ({ status: 'unavailable' as const }));
    if (seqRes.status === 'ok' && seqRes.value) {
      const parsed = Number.parseInt(seqRes.value, 10);
      if (Number.isFinite(parsed) && parsed > base) {
        base = parsed;
      }
    }
  }
  const nextSeq = base + 1;
  lastAuthCommitSeqByServer.set(normalized, nextSeq);
  if (seqKey) {
    await writeStoredValue(seqKey, String(nextSeq)).catch(() => {});
  }
  return nextSeq;
}

async function allocateAuthCommitSeq(normalized: string, extraFloor = 0): Promise<number> {
  return enqueueNormalizedOp(authSeqQueues, normalized, () => allocateAuthCommitSeqUnlocked(normalized, extraFloor));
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
    const commitSeq = typeof (item as { commitSeq?: unknown }).commitSeq === 'number'
      ? (item as { commitSeq: number }).commitSeq
      : undefined;
    entries.push({
      userId: rawUserId,
      username,
      displayName,
      enterprise,
      updatedAt,
      ...(commitSeq !== undefined ? { commitSeq } : {}),
    });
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
async function listSavedAccountsInternal(normalized: string): Promise<SavedAccountInfo[]> {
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

/** List all saved v3 accounts for a single server URL (filtering orphaned metadata and draining recovered cleanups). */
export async function listSavedAccounts(serverUrl?: string | null): Promise<SavedAccountInfo[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return [];
  if (!serverStorageMutexTails.has(normalized)) {
    const pending = await readPendingAccountCleanupRecordsStatus(normalized);
    const owned = activeInProcessCleanupOps.get(normalized);
    const reserving = reservingCleanupOps.get(normalized);
    const hasUnownedPending = pending.status === 'ok'
      && pending.records.some((rec) => !owned?.has(rec.opId) && !reserving?.has(rec.opId));
    if (hasUnownedPending) {
      await drainPendingAccountCleanups(normalized).catch(() => {});
    }
  }
  return listSavedAccountsInternal(normalized);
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
  const maxEntrySeq = entriesRes.status === 'ok'
    ? entriesRes.entries.reduce((max, e) => Math.max(max, e.commitSeq ?? 0), 0)
    : 0;
  const maxEntryUpdatedAt = entriesRes.status === 'ok'
    ? entriesRes.entries.reduce((max, e) => Math.max(max, e.updatedAt ?? 0), 0)
    : 0;
  const commitSeq = await allocateAuthCommitSeq(normalized, maxEntrySeq);
  const prev = entriesRes.status === 'ok' ? entriesRes.entries.find((entry) => entry.userId === userId) : undefined;
  const monotonicUpdatedAt = nextMonotonicAuthTimestamp(Math.max(prev?.updatedAt ?? 0, maxEntryUpdatedAt));

  await markUserPreservedInPendingCleanup(normalized, userId, {
    commitSeq,
    updatedAt: monotonicUpdatedAt,
    keyFingerprint: fingerprintAuthSecret(input.apiKey),
  });

  if (entriesRes.status === 'ok') {
    const existing = entriesRes.entries;
    const updatedEntry: StoredAccountEntryV3 = {
      userId,
      username: input.username !== undefined ? input.username : (prev?.username ?? null),
      displayName: input.displayName !== undefined ? input.displayName : (prev?.displayName ?? null),
      enterprise: input.enterprise !== undefined ? input.enterprise : (prev?.enterprise ?? null),
      updatedAt: monotonicUpdatedAt,
      commitSeq,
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
    ...(prev?.commitSeq !== undefined ? { commitSeq: prev.commitSeq } : {}),
  };
  const next = entries.some((e) => e.userId === profile.userId)
    ? entries.map((e) => (e.userId === profile.userId ? nextEntry : e))
    : [nextEntry, ...entries].slice(0, MAX_MULTI_ACCOUNTS);
  await writeAccountEntriesV3(normalized, next);
}

export type SavedAccountCredentialsStatus =
  | { status: 'ok'; credentials: { apiKey: string; keyId: string | null; account: SavedAccountInfo; updatedAt: number | null } | null }
  | { status: 'unavailable' };

/** Read saved v3 credentials with explicit storage-unavailable distinction. */
export async function getSavedAccountCredentialsStatus(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<SavedAccountCredentialsStatus> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = userId.trim();
  if (!normalized || !cleanUserId) return { status: 'ok', credentials: null };

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  if (!keySlot || !keyIdSlot) return { status: 'ok', credentials: null };

  const apiKeyRes = await readStoredValueWithStatus(keySlot);
  if (apiKeyRes.status === 'unavailable') return { status: 'unavailable' };
  const apiKey = apiKeyRes.value;
  if (!apiKey) return { status: 'ok', credentials: null };

  const keyId = await readStoredValue(keyIdSlot);
  const entriesRes = await readAccountEntriesV3Status(normalized);
  const existing = entriesRes.status === 'ok'
    ? entriesRes.entries.find((entry) => entry.userId === cleanUserId)
    : undefined;
  const activeId = await getActiveAccountId(normalized);

  return {
    status: 'ok',
    credentials: {
      apiKey,
      keyId,
      updatedAt: existing?.updatedAt ?? null,
      account: {
        userId: cleanUserId,
        username: existing?.username ?? null,
        displayName: existing?.displayName ?? null,
        isActive: cleanUserId === activeId,
        enterprise: existing?.enterprise ?? null,
      },
    },
  };
}

/** Read saved v3 credentials for a user on a server WITHOUT changing active state or v2 mirrors. */
export async function getSavedAccountCredentials(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<{ apiKey: string; keyId: string | null; account: SavedAccountInfo } | null> {
  const res = await getSavedAccountCredentialsStatus(serverUrl, userId);
  if (res.status !== 'ok' || !res.credentials) return null;
  const { apiKey, keyId, account } = res.credentials;
  return { apiKey, keyId, account };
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
    updatedAt: nextMonotonicAuthTimestamp(existing?.updatedAt ?? 0),
    ...(existing?.commitSeq !== undefined ? { commitSeq: existing.commitSeq } : {}),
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

export interface SavedAccountSlotSnapshot {
  userId: string;
  apiKey: string | null;
  apiKeyStatus?: 'present' | 'missing' | 'unavailable';
  keyFingerprint?: string | null;
  updatedAt: number | null;
  commitSeq?: number | null;
}

/** Capture point-in-time snapshots for one or more accounts before slow async cleanup begins. */
export async function captureSavedAccountSnapshots(
  serverUrl: string | null | undefined,
  explicitUserIds?: ReadonlyArray<string | null | undefined>,
): Promise<SavedAccountSlotSnapshot[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return [];
  const entriesRes = await readAccountEntriesV3Status(normalized);
  const entryMap = new Map<string, StoredAccountEntryV3>();
  if (entriesRes.status === 'ok') {
    for (const e of entriesRes.entries) entryMap.set(e.userId, e);
  }
  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
  const activeRes = activeKey ? await readStoredValueWithStatus(activeKey) : { status: 'ok' as const, value: null };
  const userIds = new Set<string>(entryMap.keys());
  if (activeRes.status === 'ok' && activeRes.value?.trim()) userIds.add(activeRes.value.trim());
  for (const uid of explicitUserIds ?? []) {
    if (typeof uid === 'string' && uid.trim()) userIds.add(uid.trim());
  }
  const snapshots: SavedAccountSlotSnapshot[] = [];
  for (const userId of userIds) {
    const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, userId);
    const keyRes = keySlot ? await readStoredValueWithStatus(keySlot) : { status: 'ok' as const, value: null };
    const apiKeyStatus: 'present' | 'missing' | 'unavailable' = keyRes.status === 'unavailable'
      ? 'unavailable'
      : keyRes.value
        ? 'present'
        : 'missing';
    snapshots.push({
      userId,
      apiKey: keyRes.status === 'ok' ? keyRes.value : null,
      apiKeyStatus,
      keyFingerprint: keyRes.status === 'ok' && keyRes.value ? fingerprintAuthSecret(keyRes.value) : null,
      updatedAt: entryMap.get(userId)?.updatedAt ?? null,
      commitSeq: entryMap.get(userId)?.commitSeq ?? null,
    });
  }
  return snapshots;
}

/**
 * Remove a departing user's saved slot ONLY if its stored credentials/updatedAt still
 * match the captured snapshot (never deleting a fresh re-login or different active user).
 */
export async function removeSavedAccountIfSnapshotMatches(
  serverUrl: string | null | undefined,
  snapshot: SavedAccountSlotSnapshot,
): Promise<'removed' | 'changed' | 'unavailable'> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = snapshot.userId.trim();
  if (!normalized || !cleanUserId) return 'removed';

  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') return 'unavailable';

  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
  const activeRes = activeKey ? await readStoredValueWithStatus(activeKey) : { status: 'ok' as const, value: null };
  if (activeRes.status === 'unavailable') return 'unavailable';

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  const keyRes = keySlot ? await readStoredValueWithStatus(keySlot) : { status: 'ok' as const, value: null };
  if (keyRes.status === 'unavailable') return 'unavailable';

  const pendingRes = await readPendingAccountCleanupRecordsStatus(normalized);
  const preserved = pendingRes.status === 'ok'
    ? pendingRes.records
      .map((rec) => rec.preservedUsers[cleanUserId])
      .find((entry) => Boolean(entry && (
        entry.commitSeq > (snapshot.commitSeq ?? 0)
        || entry.updatedAt > (snapshot.updatedAt ?? 0)
      )))
    : undefined;
  if (preserved) {
    return 'changed';
  }

  const currentEntry = entriesRes.entries.find((e) => e.userId === cleanUserId);
  const snapApiStatus = snapshot.apiKeyStatus ?? (snapshot.apiKey ? 'present' : 'missing');
  const keyChanged = (() => {
    if (snapApiStatus === 'unavailable') return false;
    if (snapApiStatus === 'missing') return keyRes.value !== null;
    if (keyRes.value === null) return false;
    if (snapshot.keyFingerprint) return fingerprintAuthSecret(keyRes.value) !== snapshot.keyFingerprint;
    return snapshot.apiKey === null || keyRes.value !== snapshot.apiKey;
  })();
  const updatedChanged = currentEntry !== undefined && (
    (snapshot.updatedAt !== null && currentEntry.updatedAt > snapshot.updatedAt)
    || (snapshot.commitSeq != null && (currentEntry.commitSeq ?? 0) > snapshot.commitSeq)
    || (snapshot.updatedAt === null && snapshot.commitSeq == null && snapApiStatus !== 'unavailable')
  );
  if (keyChanged || updatedChanged) {
    return 'changed';
  }

  if (keySlot) await removeStoredValue(keySlot);
  if (keyIdSlot) await removeStoredValue(keyIdSlot);
  const remaining = entriesRes.entries.filter((entry) => entry.userId !== cleanUserId);
  await writeAccountEntriesV3(normalized, remaining);

  if (activeRes.value?.trim() === cleanUserId && activeKey) {
    await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  }
  return 'removed';
}

/** Remove one saved account from a server URL; preserves other saved accounts on that server. */
export async function removeSavedAccount(
  serverUrl: string | null | undefined,
  userId: string,
): Promise<SavedAccountInfo[]> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = userId.trim();
  if (!normalized || !cleanUserId) return [];

  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') {
    throw new Error('account_storage_unavailable');
  }
  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
  const activeRes = activeKey ? await readStoredValueWithStatus(activeKey) : { status: 'ok' as const, value: null };
  if (activeRes.status === 'unavailable') {
    throw new Error('account_storage_unavailable');
  }

  const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, cleanUserId);
  const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, cleanUserId);
  if (keySlot) await removeStoredValue(keySlot);
  if (keyIdSlot) await removeStoredValue(keyIdSlot);

  const remaining = entriesRes.entries.filter((entry) => entry.userId !== cleanUserId);
  await writeAccountEntriesV3(normalized, remaining);

  const activeUserId = activeRes.value?.trim() || null;
  if (activeUserId === cleanUserId && activeKey) {
    await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  }

  return listSavedAccountsInternal(normalized);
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
  if (!normalized) return;
  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') {
    throw new Error('account_storage_unavailable');
  }
  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
  const activeRes = activeKey ? await readStoredValueWithStatus(activeKey) : { status: 'ok' as const, value: null };
  if (activeRes.status === 'unavailable') {
    throw new Error('account_storage_unavailable');
  }
  const activeId = activeRes.value?.trim() || null;
  const userIds = new Set<string>(entriesRes.entries.map((entry) => entry.userId));
  if (activeId) userIds.add(activeId);
  for (const uid of userIds) {
    const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, uid);
    const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, uid);
    if (keySlot) await removeStoredValue(keySlot);
    if (keyIdSlot) await removeStoredValue(keyIdSlot);
  }
  const indexKey = scopedCredentialKey(AUTH_ACCOUNTS_V3_PREFIX, normalized);
  if (indexKey) await removeStoredValue(indexKey);
  if (activeKey) await removeStoredValue(activeKey);
  await syncV2ActiveSlot(normalized, null, null);
}

function pendingCleanupStorageKey(normalized: string): string | null {
  return scopedCredentialKey(PENDING_ACCOUNT_CLEANUP_PREFIX, normalized);
}

function parsePendingCleanupRecord(
  raw: unknown,
  normalized: string,
): PendingAccountCleanupRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Partial<PendingAccountCleanupRecord>;
  if (parsed.serverUrl !== normalized || (parsed.mode !== 'all' && parsed.mode !== 'single')) {
    return null;
  }
  const opId = typeof parsed.opId === 'string' && parsed.opId.trim() ? parsed.opId.trim() : 'legacy';
  return {
    opId,
    serverUrl: normalized,
    mode: parsed.mode,
    targetUserId: typeof parsed.targetUserId === 'string' && parsed.targetUserId.trim() ? parsed.targetUserId.trim() : null,
    cutoffCommitSeq: typeof parsed.cutoffCommitSeq === 'number' ? parsed.cutoffCommitSeq : 0,
    cutoffAt: typeof parsed.cutoffAt === 'number' ? parsed.cutoffAt : 0,
    snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
    preservedUsers: parsed.preservedUsers && typeof parsed.preservedUsers === 'object' ? parsed.preservedUsers : {},
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
  };
}

function mergePendingCleanupRecords(
  a: PendingAccountCleanupRecord,
  b: PendingAccountCleanupRecord,
): PendingAccountCleanupRecord {
  const mergedPreserved = a.updatedAt >= b.updatedAt
    ? { ...b.preservedUsers, ...a.preservedUsers }
    : { ...a.preservedUsers, ...b.preservedUsers };
  const newer = a.updatedAt >= b.updatedAt ? a : b;
  const higherSeq = a.cutoffCommitSeq >= b.cutoffCommitSeq ? a : b;
  return {
    ...higherSeq,
    ...newer,
    cutoffCommitSeq: Math.max(a.cutoffCommitSeq, b.cutoffCommitSeq),
    cutoffAt: Math.max(a.cutoffAt, b.cutoffAt),
    preservedUsers: mergedPreserved,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

async function readPendingAccountCleanupRecordsStatus(
  normalized: string,
): Promise<{ status: 'ok'; records: PendingAccountCleanupRecord[] } | { status: 'unavailable' }> {
  const memMap = inMemoryPendingAccountCleanups.get(normalized);
  const completed = completedCleanupOpIds.get(normalized);
  const key = pendingCleanupStorageKey(normalized);
  if (!key) return { status: 'ok', records: memMap ? [...memMap.values()] : [] };
  try {
    const res = await readStoredValueWithStatus(key);
    if (res.status === 'unavailable') {
      return memMap && memMap.size > 0
        ? { status: 'ok', records: [...memMap.values()] }
        : { status: 'unavailable' };
    }
    const mergedMap = new Map<string, PendingAccountCleanupRecord>();
    if (memMap) {
      for (const [opId, rec] of memMap.entries()) {
        if (!completed?.has(opId)) mergedMap.set(opId, rec);
      }
    }
    if (res.value) {
      const parsedJson: unknown = JSON.parse(res.value);
      const rawItems = Array.isArray(parsedJson) ? parsedJson : [parsedJson];
      for (const item of rawItems) {
        const storedRecord = parsePendingCleanupRecord(item, normalized);
        if (!storedRecord || completed?.has(storedRecord.opId)) continue;
        const existingMem = mergedMap.get(storedRecord.opId);
        mergedMap.set(
          storedRecord.opId,
          existingMem ? mergePendingCleanupRecords(existingMem, storedRecord) : storedRecord,
        );
      }
    }
    if (mergedMap.size > 0) {
      inMemoryPendingAccountCleanups.set(normalized, mergedMap);
    } else {
      inMemoryPendingAccountCleanups.delete(normalized);
    }
    return { status: 'ok', records: [...mergedMap.values()] };
  } catch {
    return { status: 'ok', records: memMap ? [...memMap.values()] : [] };
  }
}

async function writePendingAccountCleanupRecords(
  normalized: string,
  records: PendingAccountCleanupRecord[],
): Promise<void> {
  const bounded = records.slice(-32);
  if (bounded.length === 0) {
    inMemoryPendingAccountCleanups.delete(normalized);
  } else {
    const map = new Map<string, PendingAccountCleanupRecord>();
    for (const rec of bounded) map.set(rec.opId, rec);
    inMemoryPendingAccountCleanups.set(normalized, map);
  }
  const key = pendingCleanupStorageKey(normalized);
  if (!key) return;
  try {
    if (bounded.length === 0) {
      await removeStoredValue(key);
    } else {
      await writeStoredValue(key, JSON.stringify(bounded));
    }
  } catch {
    // Best-effort durable persistence
  }
}

function recordCompletedCleanupOpId(normalized: string, opId: string): void {
  let set = completedCleanupOpIds.get(normalized);
  if (!set) {
    set = new Set<string>();
    completedCleanupOpIds.set(normalized, set);
  }
  set.add(opId);
  if (set.size > 64) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

async function markUserPreservedInPendingCleanup(
  normalized: string,
  userId: string,
  info: { commitSeq: number; updatedAt: number; keyFingerprint: string },
): Promise<void> {
  await enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
    const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
    if (existingRes.status !== 'ok' || existingRes.records.length === 0) return;
    const updated = existingRes.records.map((record) => ({
      ...record,
      preservedUsers: {
        ...record.preservedUsers,
        [userId]: info,
      },
      updatedAt: nextMonotonicAuthTimestamp(record.updatedAt),
    }));
    await writePendingAccountCleanupRecords(normalized, updated);
  });
}

function sanitizeSnapshotsForStorage(
  snapshots: ReadonlyArray<SavedAccountSlotSnapshot> | undefined,
): PendingAccountCleanupRecord['snapshots'] {
  return (snapshots ?? []).map((s) => ({
    userId: s.userId,
    apiKeyStatus: s.apiKeyStatus ?? (s.apiKey ? 'present' : 'missing'),
    keyFingerprint: s.keyFingerprint ?? (s.apiKey ? fingerprintAuthSecret(s.apiKey) : null),
    updatedAt: s.updatedAt ?? null,
    commitSeq: s.commitSeq ?? null,
  }));
}

function registerActiveInProcessCleanupOp(normalized: string, opId: string): void {
  let set = activeInProcessCleanupOps.get(normalized);
  if (!set) {
    set = new Set<string>();
    activeInProcessCleanupOps.set(normalized, set);
  }
  set.add(opId);
}

function releaseActiveInProcessCleanupOp(normalized: string, opId: string): void {
  const set = activeInProcessCleanupOps.get(normalized);
  if (!set) return;
  set.delete(opId);
  if (set.size === 0) activeInProcessCleanupOps.delete(normalized);
}

function registerReservingCleanupOp(normalized: string, opId: string): void {
  let set = reservingCleanupOps.get(normalized);
  if (!set) {
    set = new Set<string>();
    reservingCleanupOps.set(normalized, set);
  }
  set.add(opId);
}

function releaseReservingCleanupOp(normalized: string, opId: string): void {
  const set = reservingCleanupOps.get(normalized);
  if (!set) return;
  set.delete(opId);
  if (set.size === 0) reservingCleanupOps.delete(normalized);
}

export async function reservePendingAccountCleanup(
  serverUrl: string | null | undefined,
  options: {
    mode: 'all' | 'single';
    targetUserId?: string | null;
  },
): Promise<PendingAccountCleanupRecord | null> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const opId = `cleanup_${Date.now()}_${++nextCleanupOpSeq}`;
  registerActiveInProcessCleanupOp(normalized, opId);
  registerReservingCleanupOp(normalized, opId);
  const targetUserId = options.targetUserId?.trim() || null;

  try {
    return await enqueueNormalizedOp(authSeqQueues, normalized, async () => {
      const entriesRes = await readAccountEntriesV3Status(normalized).catch(() => ({ status: 'unavailable' as const }));
      const maxEntrySeq = entriesRes.status === 'ok'
        ? entriesRes.entries.reduce((max, e) => Math.max(max, e.commitSeq ?? 0), 0)
        : 0;
      const maxEntryAt = entriesRes.status === 'ok'
        ? entriesRes.entries.reduce((max, e) => Math.max(max, e.updatedAt ?? 0), 0)
        : 0;
      const cutoffCommitSeq = await allocateAuthCommitSeqUnlocked(normalized, maxEntrySeq);
      const cutoffAt = nextMonotonicAuthTimestamp(maxEntryAt);
      const initialRecord: PendingAccountCleanupRecord = {
        opId,
        serverUrl: normalized,
        mode: options.mode,
        targetUserId,
        cutoffCommitSeq,
        cutoffAt,
        snapshots: [],
        preservedUsers: {},
        updatedAt: cutoffAt,
      };
      return enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
        if (completedCleanupOpIds.get(normalized)?.has(opId)) {
          releaseActiveInProcessCleanupOp(normalized, opId);
          return initialRecord;
        }
        const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
        const existingRecords = existingRes.status === 'ok'
          ? existingRes.records
          : [...(inMemoryPendingAccountCleanups.get(normalized)?.values() ?? [])];
        const existingSameOp = existingRecords.find((r) => r.opId === opId);
        const mergedRecord: PendingAccountCleanupRecord = existingSameOp
          ? {
              ...initialRecord,
              preservedUsers: existingSameOp.preservedUsers,
              updatedAt: nextMonotonicAuthTimestamp(existingSameOp.updatedAt),
            }
          : initialRecord;
        const others = existingRecords.filter((r) => r.opId !== opId);
        await writePendingAccountCleanupRecords(normalized, [...others, mergedRecord]);
        return mergedRecord;
      });
    });
  } finally {
    releaseReservingCleanupOp(normalized, opId);
  }
}

export async function attachPendingAccountCleanupSnapshots(
  serverUrl: string | null | undefined,
  opId: string | null | undefined,
  snapshots: ReadonlyArray<SavedAccountSlotSnapshot>,
): Promise<void> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized || !opId) return;
  const sanitized = sanitizeSnapshotsForStorage(snapshots);
  await enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
    if (completedCleanupOpIds.get(normalized)?.has(opId)) return;
    const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
    if (existingRes.status !== 'ok') return;
    const target = existingRes.records.find((r) => r.opId === opId);
    if (!target) return;
    const filteredSnaps = sanitized.filter((snap) => {
      if (target.preservedUsers[snap.userId]) return false;
      if ((snap.commitSeq ?? 0) > target.cutoffCommitSeq) return false;
      if ((snap.updatedAt ?? 0) > target.cutoffAt) return false;
      return true;
    });
    const updated = existingRes.records.map((rec) => (
      rec.opId === opId
        ? {
            ...rec,
            snapshots: filteredSnaps,
            updatedAt: nextMonotonicAuthTimestamp(rec.updatedAt),
          }
        : rec
    ));
    await writePendingAccountCleanupRecords(normalized, updated);
  });
}

export async function beginPendingAccountCleanupWithSnapshots(
  serverUrl: string | null | undefined,
  options: {
    mode: 'all' | 'single';
    targetUserId?: string | null;
    explicitUserIds?: ReadonlyArray<string | null | undefined>;
    filterSnapshots?: (snap: SavedAccountSlotSnapshot) => boolean;
  },
): Promise<{ cleanupOpId: string | null; snapshots: SavedAccountSlotSnapshot[] }> {
  const reserved = await reservePendingAccountCleanup(serverUrl, {
    mode: options.mode,
    targetUserId: options.targetUserId,
  }).catch(() => null);
  const rawSnapshots = await captureSavedAccountSnapshots(serverUrl, options.explicitUserIds).catch(() => []);
  const snapshots = options.filterSnapshots ? rawSnapshots.filter(options.filterSnapshots) : rawSnapshots;
  if (reserved) {
    await attachPendingAccountCleanupSnapshots(serverUrl, reserved.opId, snapshots).catch(() => {});
  }
  return {
    cleanupOpId: reserved?.opId ?? null,
    snapshots,
  };
}

export async function preparePendingAccountCleanup(
  serverUrl: string | null | undefined,
  options: {
    mode: 'all' | 'single';
    targetUserId?: string | null;
    snapshots?: ReadonlyArray<SavedAccountSlotSnapshot>;
  },
): Promise<PendingAccountCleanupRecord | null> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return null;
  const snapshots = sanitizeSnapshotsForStorage(options.snapshots);
  const maxSnapSeq = snapshots.reduce((max, s) => Math.max(max, s.commitSeq ?? 0), 0);
  const maxSnapUpdatedAt = snapshots.reduce((max, s) => Math.max(max, s.updatedAt ?? 0), 0);
  const cutoffCommitSeq = await allocateAuthCommitSeq(normalized, maxSnapSeq);
  const cutoffAt = nextMonotonicAuthTimestamp(maxSnapUpdatedAt);
  const opId = `cleanup_${cutoffAt}_${++nextCleanupOpSeq}`;
  registerActiveInProcessCleanupOp(normalized, opId);
  const record: PendingAccountCleanupRecord = {
    opId,
    serverUrl: normalized,
    mode: options.mode,
    targetUserId: options.targetUserId?.trim() || null,
    cutoffCommitSeq,
    cutoffAt,
    snapshots,
    preservedUsers: {},
    updatedAt: cutoffAt,
  };
  await enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
    const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
    const existingRecords = existingRes.status === 'ok'
      ? existingRes.records
      : [...(inMemoryPendingAccountCleanups.get(normalized)?.values() ?? [])];
    await writePendingAccountCleanupRecords(normalized, [...existingRecords, record]);
  });
  return record;
}

export async function executePendingAccountCleanup(
  serverUrl: string | null | undefined,
  options?: {
    cleanupOpId?: string | null;
    mode?: 'all' | 'single';
    targetUserId?: string | null;
    snapshots?: ReadonlyArray<SavedAccountSlotSnapshot>;
    clearActiveSession?: boolean;
    allowIndexClear?: boolean;
  },
): Promise<{ outcome: 'cleaned' | 'unavailable'; preservedCount: number }> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return { outcome: 'cleaned', preservedCount: 0 };
  if (options?.cleanupOpId && reservingCleanupOps.get(normalized)?.has(options.cleanupOpId)) {
    await (authSeqQueues.get(normalized) ?? Promise.resolve());
  }

  const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
  if (existingRes.status === 'unavailable') {
    return { outcome: 'unavailable', preservedCount: 0 };
  }
  const hasExplicitOpId = options !== undefined && Object.prototype.hasOwnProperty.call(options, 'cleanupOpId');
  const reservingSet = reservingCleanupOps.get(normalized);
  const matchedRecord = hasExplicitOpId
    ? (options?.cleanupOpId ? existingRes.records.find((r) => r.opId === options.cleanupOpId) ?? null : null)
    : (existingRes.records.find((r) => !reservingSet?.has(r.opId)) ?? null);

  if (hasExplicitOpId && !matchedRecord) {
    if (options?.cleanupOpId) releaseActiveInProcessCleanupOp(normalized, options.cleanupOpId);
    // This cleanup operation was already drained/completed earlier (or failed to allocate);
    // never fabricate a fresh un-scoped cleanup record after a later user may have logged in.
    const survivingRes = await readAccountEntriesV3Status(normalized);
    return {
      outcome: 'cleaned',
      preservedCount: survivingRes.status === 'ok' ? survivingRes.entries.length : 0,
    };
  }

  const activeRecord: PendingAccountCleanupRecord = matchedRecord ?? {
    opId: `inline_${Date.now()}_${++nextCleanupOpSeq}`,
    serverUrl: normalized,
    mode: options?.mode ?? 'all',
    targetUserId: options?.targetUserId?.trim() || null,
    cutoffCommitSeq: lastAuthCommitSeqByServer.get(normalized) ?? 0,
    cutoffAt: nextMonotonicAuthTimestamp(),
    snapshots: sanitizeSnapshotsForStorage(options?.snapshots),
    preservedUsers: {},
    updatedAt: Date.now(),
  };

  const upsertOrKeepRecords = async (): Promise<void> => {
    await enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
      if (completedCleanupOpIds.get(normalized)?.has(activeRecord.opId)) return;
      const latestRes = await readPendingAccountCleanupRecordsStatus(normalized);
      const baseRecords = latestRes.status === 'ok' ? latestRes.records : existingRes.records;
      const others = baseRecords.filter((r) => r.opId !== activeRecord.opId);
      await writePendingAccountCleanupRecords(normalized, [...others, activeRecord]);
    });
  };

  const entriesRes = await readAccountEntriesV3Status(normalized);
  if (entriesRes.status === 'unavailable') {
    await upsertOrKeepRecords();
    return { outcome: 'unavailable', preservedCount: Object.keys(activeRecord.preservedUsers).length };
  }
  const activeKey = scopedCredentialKey(AUTH_ACTIVE_ACCOUNT_V3_PREFIX, normalized);
  const activeRes = activeKey ? await readStoredValueWithStatus(activeKey) : { status: 'ok' as const, value: null };
  if (activeRes.status === 'unavailable') {
    await upsertOrKeepRecords();
    return { outcome: 'unavailable', preservedCount: Object.keys(activeRecord.preservedUsers).length };
  }

  const activeId = activeRes.value?.trim() || null;
  const entryMap = new Map<string, StoredAccountEntryV3>();
  for (const e of entriesRes.entries) entryMap.set(e.userId, e);
  const snapMap = new Map(activeRecord.snapshots.map((s) => [s.userId, s]));

  const candidateUsers = new Set<string>();
  if (activeRecord.mode === 'all') {
    for (const e of entriesRes.entries) candidateUsers.add(e.userId);
    for (const s of activeRecord.snapshots) candidateUsers.add(s.userId);
    if (activeId) candidateUsers.add(activeId);
    for (const preservedUid of Object.keys(activeRecord.preservedUsers)) candidateUsers.add(preservedUid);
  } else {
    const target = activeRecord.targetUserId ?? options?.targetUserId?.trim() ?? null;
    if (target) candidateUsers.add(target);
  }

  let hasUnavailable = false;
  const removedUsers = new Set<string>();
  const preservedUsers = new Set<string>();

  for (const uid of candidateUsers) {
    const preserved = activeRecord.preservedUsers[uid];
    const currentEntry = entryMap.get(uid);
    const snap = snapMap.get(uid);
    const keySlot = scopedAccountCredentialKey(AUTH_KEY_V3_PREFIX, normalized, uid);
    const keyIdSlot = scopedAccountCredentialKey(AUTH_KEY_ID_V3_PREFIX, normalized, uid);
    const keyRes = keySlot ? await readStoredValueWithStatus(keySlot) : { status: 'ok' as const, value: null };
    if (keyRes.status === 'unavailable') {
      hasUnavailable = true;
      continue;
    }

    const preservedBySeq = Boolean(preserved && (
      preserved.commitSeq > activeRecord.cutoffCommitSeq
      || preserved.updatedAt > activeRecord.cutoffAt
    ));
    const entryNewer = currentEntry !== undefined && (
      (currentEntry.commitSeq ?? 0) > activeRecord.cutoffCommitSeq
      || currentEntry.updatedAt > activeRecord.cutoffAt
    );
    const keyChangedFromPresentSnap = Boolean(
      snap
      && snap.apiKeyStatus === 'present'
      && snap.keyFingerprint
      && keyRes.value
      && fingerprintAuthSecret(keyRes.value) !== snap.keyFingerprint,
    );
    const keyChangedFromMissingSnap = Boolean(
      snap
      && snap.apiKeyStatus === 'missing'
      && keyRes.value !== null,
    );

    if (preservedBySeq || entryNewer || keyChangedFromPresentSnap || keyChangedFromMissingSnap) {
      preservedUsers.add(uid);
      continue;
    }

    if (keySlot) await removeStoredValue(keySlot);
    if (keyIdSlot) await removeStoredValue(keyIdSlot);
    removedUsers.add(uid);
  }

  const remainingEntries = entriesRes.entries.filter((e) => !removedUsers.has(e.userId));
  if (hasUnavailable) {
    if (removedUsers.size > 0) {
      await writeAccountEntriesV3(normalized, remainingEntries);
    }
    await upsertOrKeepRecords();
    return { outcome: 'unavailable', preservedCount: preservedUsers.size };
  }

  if (activeRecord.mode === 'all' && preservedUsers.size === 0 && options?.allowIndexClear !== false && remainingEntries.length === 0) {
    const indexKey = scopedCredentialKey(AUTH_ACCOUNTS_V3_PREFIX, normalized);
    if (indexKey) await removeStoredValue(indexKey);
  } else {
    await writeAccountEntriesV3(normalized, remainingEntries);
  }

  if (
    (activeId && removedUsers.has(activeId))
    || (options?.clearActiveSession && !preservedUsers.has(activeRecord.targetUserId ?? '') && !activeId)
    || (activeRecord.mode === 'all' && preservedUsers.size === 0 && options?.clearActiveSession !== false)
  ) {
    if (activeKey) await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  } else if (options?.clearActiveSession && activeRecord.mode === 'single' && !preservedUsers.has(activeRecord.targetUserId ?? '')) {
    if (activeKey) await removeStoredValue(activeKey);
    await syncV2ActiveSlot(normalized, null, null);
  }

  if (matchedRecord) {
    recordCompletedCleanupOpId(normalized, matchedRecord.opId);
  }
  releaseActiveInProcessCleanupOp(normalized, activeRecord.opId);
  await enqueueNormalizedOp(pendingCleanupMutationQueues, normalized, async () => {
    const latestRes = await readPendingAccountCleanupRecordsStatus(normalized);
    const remainingPending = (latestRes.status === 'ok' ? latestRes.records : existingRes.records)
      .filter((r) => r.opId !== activeRecord.opId);
    await writePendingAccountCleanupRecords(normalized, remainingPending);
  });
  return { outcome: 'cleaned', preservedCount: preservedUsers.size };
}

export async function drainPendingAccountCleanups(serverUrl: string | null | undefined): Promise<'cleaned' | 'unavailable'> {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized) return 'cleaned';
  const existingRes = await readPendingAccountCleanupRecordsStatus(normalized);
  if (existingRes.status === 'unavailable') {
    schedulePendingAccountCleanupRetry(normalized);
    return 'unavailable';
  }
  const initialReady = existingRes.records.filter((rec) => !reservingCleanupOps.get(normalized)?.has(rec.opId));
  if (initialReady.length === 0) return 'cleaned';
  const result = await runWithServerAuthStorageLock(normalized, async () => {
    const recheck = await readPendingAccountCleanupRecordsStatus(normalized);
    if (recheck.status === 'unavailable') return { outcome: 'unavailable' as const, preservedCount: 0 };
    const readyRecords = recheck.records.filter((rec) => !reservingCleanupOps.get(normalized)?.has(rec.opId));
    if (readyRecords.length === 0) return { outcome: 'cleaned' as const, preservedCount: 0 };
    let totalPreserved = 0;
    for (const rec of readyRecords) {
      const res = await executePendingAccountCleanup(normalized, {
        cleanupOpId: rec.opId,
        mode: rec.mode,
        targetUserId: rec.targetUserId,
        allowIndexClear: Object.keys(rec.preservedUsers).length === 0,
      });
      totalPreserved += res.preservedCount;
      if (res.outcome === 'unavailable') {
        return { outcome: 'unavailable' as const, preservedCount: totalPreserved };
      }
    }
    return { outcome: 'cleaned' as const, preservedCount: totalPreserved };
  });
  if (result.outcome === 'unavailable') {
    schedulePendingAccountCleanupRetry(normalized);
    return 'unavailable';
  }
  const timer = pendingCleanupRetryTimers.get(normalized);
  if (timer) {
    clearTimeout(timer);
    pendingCleanupRetryTimers.delete(normalized);
  }
  for (const listener of pendingCleanupDrainedListeners) {
    try { listener(normalized); } catch { /* ignore */ }
  }
  return 'cleaned';
}

export function schedulePendingAccountCleanupRetry(serverUrl: string | null | undefined, attempt = 0): void {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  if (!normalized || pendingCleanupRetryTimers.has(normalized)) return;
  const delay = Math.min(ACCOUNT_CLEANUP_RETRY_BASE_MS * Math.pow(2, attempt), ACCOUNT_CLEANUP_RETRY_MAX_MS);
  const timer = setTimeout(() => {
    pendingCleanupRetryTimers.delete(normalized);
    void (async () => {
      const outcome = await drainPendingAccountCleanups(normalized).catch(() => 'unavailable' as const);
      if (outcome === 'unavailable' && attempt < 6) {
        schedulePendingAccountCleanupRetry(normalized, attempt + 1);
      }
    })();
  }, delay);
  pendingCleanupRetryTimers.set(normalized, timer);
}

export function onPendingAccountCleanupDrained(listener: (serverUrl: string) => void): () => void {
  pendingCleanupDrainedListeners.add(listener);
  return () => { pendingCleanupDrainedListeners.delete(listener); };
}

export function resetPendingAccountCleanupsForTests(): void {
  for (const timer of pendingCleanupRetryTimers.values()) {
    clearTimeout(timer);
  }
  pendingCleanupRetryTimers.clear();
  inMemoryPendingAccountCleanups.clear();
  completedCleanupOpIds.clear();
  activeInProcessCleanupOps.clear();
  reservingCleanupOps.clear();
  authSeqQueues.clear();
  pendingCleanupMutationQueues.clear();
  lastAuthCommitSeqByServer.clear();
  lastAuthEntryUpdatedAt = 0;
  pendingCleanupDrainedListeners.clear();
}
