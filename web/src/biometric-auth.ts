import {
  AUTH_KEY,
  AUTH_KEY_ID,
  AUTH_KEY_ID_V2_PREFIX,
  AUTH_KEY_V2_PREFIX,
  normalizeCredentialServerUrl,
  readStoredValue,
  readStoredValueWithStatus,
  removeStoredValue,
  scopedCredentialKey,
  writeStoredValue,
} from './biometric-auth-storage.js';
import {
  drainPendingAccountCleanups,
  getActiveV3AuthKey,
  getActiveV3AuthKeyId,
} from './biometric-auth-v3.js';

export {
  attachPendingAccountCleanupSnapshots,
  beginPendingAccountCleanupWithSnapshots,
  captureSavedAccountSnapshots,
  clearActiveAccountSession,
  clearAllSavedAccounts,
  drainPendingAccountCleanups,
  executePendingAccountCleanup,
  getActiveAccountId,
  getSavedAccountCredentials,
  getSavedAccountCredentialsStatus,
  listSavedAccounts,
  onPendingAccountCleanupDrained,
  preparePendingAccountCleanup,
  removeSavedAccount,
  removeSavedAccountIfSnapshotMatches,
  reservePendingAccountCleanup,
  resetPendingAccountCleanupsForTests,
  runWithServerAuthStorageLock,
  schedulePendingAccountCleanupRetry,
  storeAccountCredentials,
  switchActiveAccount,
  syncSavedAccountProfile,
  type PendingAccountCleanupRecord,
  type SavedAccountCredentialsStatus,
  type SavedAccountSlotSnapshot,
} from './biometric-auth-v3.js';

const AUTH_SCOPE_MIGRATION_OWNER = 'deck_auth_scope_migration_owner_v1';
const AUTH_SCOPE_MIGRATION_COMPLETE = 'deck_auth_scope_migration_complete_v1';

/**
 * Upgrade the legacy single-server slots exactly once.
 *
 * Only the server URL already persisted by the old app is trusted to own those
 * ambiguous credentials. If there is no selected server, discarding them is
 * safer than ever sending one Cloud Server's bearer token to another. The
 * owner marker makes a crash between the two scoped writes resumable.
 */
export async function initializeServerScopedAuth(serverUrl?: string | null): Promise<void> {
  let drainTarget: string | null | undefined = serverUrl;
  let alreadyMigrated = false;
  try {
    const completeRes = await readStoredValueWithStatus(AUTH_SCOPE_MIGRATION_COMPLETE);
    alreadyMigrated = completeRes.status === 'ok' && Boolean(completeRes.value);
    if (completeRes.status === 'unavailable' || alreadyMigrated) return;

    const ownerRes = await readStoredValueWithStatus(AUTH_SCOPE_MIGRATION_OWNER);
    if (ownerRes.status === 'unavailable') return;
    const recordedOwner = normalizeCredentialServerUrl(ownerRes.value);
    const selectedOwner = recordedOwner ?? normalizeCredentialServerUrl(serverUrl);
    if (selectedOwner) drainTarget = selectedOwner;
    if (!selectedOwner) {
      // Only discard legacy global slots when migration keys were genuinely readable.
      await removeStoredValue(AUTH_KEY);
      await removeStoredValue(AUTH_KEY_ID);
      await writeStoredValue(AUTH_SCOPE_MIGRATION_COMPLETE, '1');
      await removeStoredValue(AUTH_SCOPE_MIGRATION_OWNER);
      return;
    }

    if (!recordedOwner) {
      await writeStoredValue(AUTH_SCOPE_MIGRATION_OWNER, selectedOwner);
    }
    const scopedAuthKey = scopedCredentialKey(AUTH_KEY_V2_PREFIX, selectedOwner)!;
    const scopedKeyId = scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, selectedOwner)!;
    // Keep native Preferences reads serialized. Some bridge implementations
    // multiplex calls through one callback channel during cold startup.
    const legacyAuthRes = await readStoredValueWithStatus(AUTH_KEY);
    if (legacyAuthRes.status === 'unavailable') return;
    const legacyKeyIdRes = await readStoredValueWithStatus(AUTH_KEY_ID);
    if (legacyKeyIdRes.status === 'unavailable') return;
    const existingAuthRes = await readStoredValueWithStatus(scopedAuthKey);
    if (existingAuthRes.status === 'unavailable') return;
    const existingKeyIdRes = await readStoredValueWithStatus(scopedKeyId);
    if (existingKeyIdRes.status === 'unavailable') return;

    if (!existingAuthRes.value && legacyAuthRes.value) await writeStoredValue(scopedAuthKey, legacyAuthRes.value);
    if (!existingKeyIdRes.value && legacyKeyIdRes.value) await writeStoredValue(scopedKeyId, legacyKeyIdRes.value);
    await removeStoredValue(AUTH_KEY);
    await removeStoredValue(AUTH_KEY_ID);
    await writeStoredValue(AUTH_SCOPE_MIGRATION_COMPLETE, '1');
    await removeStoredValue(AUTH_SCOPE_MIGRATION_OWNER);
  } finally {
    if (drainTarget) {
      if (alreadyMigrated) {
        // Postpone recovery housekeeping until the startup credential read can run.
        const target = drainTarget;
        setTimeout(() => { void drainPendingAccountCleanups(target).catch(() => {}); }, 0);
      } else {
        await drainPendingAccountCleanups(drainTarget).catch(() => {});
      }
    }
  }
}

/** Store API key — Preferences on native (encrypted by iOS), localStorage on web */
export async function storeAuthKey(apiKey: string, serverUrl?: string | null): Promise<void> {
  const scopedKey = scopedCredentialKey(AUTH_KEY_V2_PREFIX, serverUrl);
  await writeStoredValue(scopedKey ?? AUTH_KEY, apiKey);
}

/** Retrieve active API key (v3 active account slot first, with v2 fallback) */
export async function getAuthKey(serverUrl?: string | null): Promise<string | null> {
  const v3Value = await getActiveV3AuthKey(serverUrl);
  if (v3Value) return v3Value;
  const scopedKey = scopedCredentialKey(AUTH_KEY_V2_PREFIX, serverUrl);
  return readStoredValue(scopedKey ?? AUTH_KEY);
}

/** Clear stored legacy/v2 auth key */
export async function clearAuthKey(serverUrl?: string | null): Promise<void> {
  const scopedKey = scopedCredentialKey(AUTH_KEY_V2_PREFIX, serverUrl);
  await removeStoredValue(scopedKey ?? AUTH_KEY);
}

export async function storeAuthKeyId(keyId: string, serverUrl?: string | null): Promise<void> {
  const scopedKey = scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, serverUrl);
  await writeStoredValue(scopedKey ?? AUTH_KEY_ID, keyId);
}

export async function getAuthKeyId(serverUrl?: string | null): Promise<string | null> {
  const v3Value = await getActiveV3AuthKeyId(serverUrl);
  if (v3Value) return v3Value;
  const scopedKey = scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, serverUrl);
  return readStoredValue(scopedKey ?? AUTH_KEY_ID);
}

export async function clearAuthKeyId(serverUrl?: string | null): Promise<void> {
  const scopedKey = scopedCredentialKey(AUTH_KEY_ID_V2_PREFIX, serverUrl);
  await removeStoredValue(scopedKey ?? AUTH_KEY_ID);
}
