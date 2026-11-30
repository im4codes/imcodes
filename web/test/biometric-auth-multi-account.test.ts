/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preferenceState = vi.hoisted(() => ({
  store: new Map<string, string>(),
}));

vi.mock('@capacitor/preferences', () => ({
  Preferences: {
    get: vi.fn(async ({ key }: { key: string }) => ({
      value: preferenceState.store.get(key) ?? null,
    })),
    set: vi.fn(async ({ key, value }: { key: string; value: string }) => {
      preferenceState.store.set(key, value);
    }),
    remove: vi.fn(async ({ key }: { key: string }) => {
      preferenceState.store.delete(key);
    }),
  },
}));

describe('multi-account v3 native biometric/preferences storage', () => {
  beforeEach(() => {
    preferenceState.store.clear();
    localStorage.clear();
    vi.stubGlobal('Capacitor', { isNativePlatform: () => true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stores up to 5 accounts per server, switches active account, and isolates keys across servers', async () => {
    const {
      getActiveAccountId,
      getAuthKey,
      getAuthKeyId,
      listSavedAccounts,
      storeAccountCredentials,
      switchActiveAccount,
    } = await import('../src/biometric-auth.js');

    const serverA = 'https://cloud-a.example/';
    const serverB = 'https://cloud-b.example';

    for (let i = 1; i <= 6; i += 1) {
      await storeAccountCredentials({
        serverUrl: serverA,
        userId: `u_${i}`,
        apiKey: `key_${i}`,
        keyId: `kid_${i}`,
        username: `user${i}`,
        displayName: `User ${i}`,
      });
    }

    await storeAccountCredentials({
      serverUrl: serverB,
      userId: 'u_b1',
      apiKey: 'key_b1',
      keyId: 'kid_b1',
      username: 'bob_server_b',
      displayName: 'Bob B',
    });

    const accountsA = await listSavedAccounts(serverA);
    expect(accountsA).toHaveLength(5);
    expect(accountsA.map((a) => a.userId)).toEqual(['u_6', 'u_5', 'u_4', 'u_3', 'u_2']);
    expect(accountsA[0]?.isActive).toBe(true);
    await expect(getActiveAccountId('https://cloud-a.example')).resolves.toBe('u_6');
    await expect(getAuthKey('https://cloud-a.example')).resolves.toBe('key_6');

    // Oldest evicted slot's secret keys were also cleaned up
    expect(preferenceState.store.has('deck_auth_key_v3:https%3A%2F%2Fcloud-a.example:u_1')).toBe(false);

    // Server B stays completely isolated
    const accountsB = await listSavedAccounts(serverB);
    expect(accountsB).toHaveLength(1);
    expect(accountsB[0]?.userId).toBe('u_b1');
    await expect(getAuthKey(serverB)).resolves.toBe('key_b1');

    // Switch active account on server A to u_3
    const switched = await switchActiveAccount(serverA, 'u_3');
    expect(switched?.apiKey).toBe('key_3');
    expect(switched?.keyId).toBe('kid_3');
    await expect(getActiveAccountId(serverA)).resolves.toBe('u_3');
    await expect(getAuthKey(serverA)).resolves.toBe('key_3');
    await expect(getAuthKeyId(serverA)).resolves.toBe('kid_3');
    // Server B untouched
    await expect(getActiveAccountId(serverB)).resolves.toBe('u_b1');
    await expect(getAuthKey(serverB)).resolves.toBe('key_b1');
  });

  it('auto-adopts existing v2 credential on profile sync and supports per-account vs clear-all removal', async () => {
    const {
      clearAllSavedAccounts,
      getActiveAccountId,
      getAuthKey,
      listSavedAccounts,
      removeSavedAccount,
      storeAccountCredentials,
      storeAuthKey,
      storeAuthKeyId,
      syncSavedAccountProfile,
    } = await import('../src/biometric-auth.js');

    const url = 'https://legacy-upgrade.example';
    await storeAuthKey('v2-key-1', url);
    await storeAuthKeyId('v2-kid-1', url);

    await syncSavedAccountProfile(url, {
      userId: 'u_legacy',
      username: 'legacy_user',
      displayName: 'Legacy User',
      enterprise: {
        enterpriseId: 'ent-1',
        enterpriseName: 'Acme Corp',
        slug: 'acme',
        role: 'owner',
      },
    });

    const adopted = await listSavedAccounts(url);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.userId).toBe('u_legacy');
    expect(adopted[0]?.enterprise?.enterpriseName).toBe('Acme Corp');
    await expect(getAuthKey(url)).resolves.toBe('v2-key-1');

    // Add second account, then remove only inactive u_legacy
    await storeAccountCredentials({
      serverUrl: url,
      userId: 'u_second',
      apiKey: 'key-second',
      keyId: 'kid-second',
      username: 'second',
      displayName: 'Second User',
    });

    const afterRemoveOne = await removeSavedAccount(url, 'u_legacy');
    expect(afterRemoveOne.map((a) => a.userId)).toEqual(['u_second']);
    await expect(getActiveAccountId(url)).resolves.toBe('u_second');
    await expect(getAuthKey(url)).resolves.toBe('key-second');

    await clearAllSavedAccounts(url);
    await expect(listSavedAccounts(url)).resolves.toEqual([]);
    await expect(getActiveAccountId(url)).resolves.toBeNull();
    await expect(getAuthKey(url)).resolves.toBeNull();
  });
});
