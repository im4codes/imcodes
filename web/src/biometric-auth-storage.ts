/**
 * Shared storage primitives for server-scoped and multi-account native credentials.
 */
import { raceWithTimeout } from './util/async-timeout.js';

const NATIVE_PREFS_TIMEOUT_MS = 2_500;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const isBiometricNative = (): boolean => typeof (globalThis as any).Capacitor?.isNativePlatform === 'function' && (globalThis as any).Capacitor.isNativePlatform();

export const AUTH_KEY = 'deck_auth_key';
export const AUTH_KEY_ID = 'deck_api_key_id';
export const AUTH_KEY_V2_PREFIX = 'deck_auth_key_v2:';
export const AUTH_KEY_ID_V2_PREFIX = 'deck_api_key_id_v2:';
export const AUTH_ACCOUNTS_V3_PREFIX = 'deck_accounts_v3:';
export const AUTH_ACTIVE_ACCOUNT_V3_PREFIX = 'deck_active_account_v3:';
export const AUTH_KEY_V3_PREFIX = 'deck_auth_key_v3:';
export const AUTH_KEY_ID_V3_PREFIX = 'deck_api_key_id_v3:';

export function normalizeCredentialServerUrl(serverUrl: string | null | undefined): string | null {
  const trimmed = String(serverUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return null;
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function scopedCredentialKey(prefix: string, serverUrl: string | null | undefined): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  return normalized ? `${prefix}${encodeURIComponent(normalized)}` : null;
}

export function scopedAccountCredentialKey(
  prefix: string,
  serverUrl: string | null | undefined,
  userId: string | null | undefined,
): string | null {
  const normalized = normalizeCredentialServerUrl(serverUrl);
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  if (!normalized || !cleanUserId) return null;
  return `${prefix}${encodeURIComponent(normalized)}:${encodeURIComponent(cleanUserId)}`;
}

export async function readStoredValue(key: string): Promise<string | null> {
  if (!isBiometricNative()) return localStorage.getItem(key);
  try {
    const { Preferences } = await import('@capacitor/preferences');
    const { value } = await raceWithTimeout(
      Preferences.get({ key }),
      NATIVE_PREFS_TIMEOUT_MS,
      () => ({ value: null }),
    );
    return value ?? localStorage.getItem(key);
  } catch {
    return localStorage.getItem(key);
  }
}

export async function writeStoredValue(key: string, value: string): Promise<void> {
  if (!isBiometricNative()) {
    localStorage.setItem(key, value);
    return;
  }
  let completed = false;
  try {
    const { Preferences } = await import('@capacitor/preferences');
    completed = await raceWithTimeout(
      Preferences.set({ key, value }).then(() => true),
      NATIVE_PREFS_TIMEOUT_MS,
      () => false,
    );
    if (completed) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    localStorage.setItem(key, value);
  }
}

export async function removeStoredValue(key: string): Promise<void> {
  localStorage.removeItem(key);
  if (!isBiometricNative()) return;
  try {
    const { Preferences } = await import('@capacitor/preferences');
    await raceWithTimeout(
      Preferences.remove({ key }).then(() => undefined),
      NATIVE_PREFS_TIMEOUT_MS,
      () => undefined,
    );
  } catch {
    // ignore
  }
}
