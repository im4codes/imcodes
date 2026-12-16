/**
 * Shared storage primitives for server-scoped and multi-account native credentials.
 */
import { raceWithTimeout } from './util/async-timeout.js';

const NATIVE_PREFS_TIMEOUT_MS = 2_500;
const SLOT_STATE_PREFIX = 'deck_pref_slot_state_v1:';
const PREFS_UNAVAILABLE = Symbol('prefs_unavailable');

export type StoredReadResult =
  | { status: 'ok'; value: string | null }
  | { status: 'unavailable' };

const slotMutationSeq = new Map<string, number>();
const verifiedSessionValues = new Map<string, { seq: number; value: string | null }>();

function currentSeq(key: string): number {
  return slotMutationSeq.get(key) ?? 0;
}

function nextSeq(key: string): number {
  const next = currentSeq(key) + 1;
  slotMutationSeq.set(key, next);
  return next;
}

function slotStateKey(key: string): string {
  return `${SLOT_STATE_PREFIX}${key}`;
}

function readSlotFallbackState(key: string): 'set' | 'remove' | null {
  try {
    const raw = localStorage.getItem(slotStateKey(key));
    return raw === 'set' || raw === 'remove' ? raw : null;
  } catch {
    return null;
  }
}

function writeSlotFallbackState(key: string, state: 'set' | 'remove' | null): void {
  try {
    if (state === null) {
      localStorage.removeItem(slotStateKey(key));
    } else {
      localStorage.setItem(slotStateKey(key), state);
    }
  } catch {
    // ignore restricted storage
  }
}

function safeGetLocal(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetLocal(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore restricted storage
  }
}

function safeRemoveLocal(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore restricted storage
  }
}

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

export async function readStoredValueWithStatus(key: string): Promise<StoredReadResult> {
  if (!isBiometricNative()) {
    return { status: 'ok', value: safeGetLocal(key) };
  }
  const fallbackState = readSlotFallbackState(key);
  if (fallbackState === 'remove') {
    return { status: 'ok', value: null };
  }
  if (fallbackState === 'set') {
    const localVal = safeGetLocal(key);
    if (localVal !== null) {
      return { status: 'ok', value: localVal };
    }
  }
  const seqBefore = currentSeq(key);
  try {
    const { Preferences } = await import('@capacitor/preferences');
    const result = await raceWithTimeout<{ value: string | null } | typeof PREFS_UNAVAILABLE>(
      Preferences.get({ key }),
      NATIVE_PREFS_TIMEOUT_MS,
      () => PREFS_UNAVAILABLE,
    );
    // Re-check local fallback state in case a concurrent write/remove superseded this read.
    const latestState = readSlotFallbackState(key);
    if (latestState === 'remove') {
      return { status: 'ok', value: null };
    }
    if (latestState === 'set') {
      const localVal = safeGetLocal(key);
      if (localVal !== null) return { status: 'ok', value: localVal };
    }
    if (currentSeq(key) !== seqBefore) {
      const verified = verifiedSessionValues.get(key);
      if (verified) return { status: 'ok', value: verified.value };
    }
    if (result !== PREFS_UNAVAILABLE) {
      const value = result?.value ?? safeGetLocal(key);
      if (currentSeq(key) === seqBefore) {
        verifiedSessionValues.set(key, { seq: seqBefore, value });
      }
      return { status: 'ok', value };
    }
  } catch {
    // Fall through to verified session cache / local fallback / unavailable
  }

  const fallbackAfter = readSlotFallbackState(key);
  if (fallbackAfter === 'remove') return { status: 'ok', value: null };
  if (fallbackAfter === 'set') {
    const localVal = safeGetLocal(key);
    if (localVal !== null) return { status: 'ok', value: localVal };
  }
  const verified = verifiedSessionValues.get(key);
  if (verified && verified.seq >= seqBefore) {
    return { status: 'ok', value: verified.value };
  }
  const localVal = safeGetLocal(key);
  if (localVal !== null) {
    return { status: 'ok', value: localVal };
  }
  return { status: 'unavailable' };
}

export async function readStoredValue(key: string): Promise<string | null> {
  const res = await readStoredValueWithStatus(key);
  return res.status === 'ok' ? res.value : null;
}

export async function writeStoredValue(key: string, value: string): Promise<void> {
  if (!isBiometricNative()) {
    safeSetLocal(key, value);
    return;
  }
  const mySeq = nextSeq(key);
  verifiedSessionValues.set(key, { seq: mySeq, value });
  try {
    const { Preferences } = await import('@capacitor/preferences');
    const nativePromise = Promise.resolve(Preferences.set({ key, value }));
    const completed = await raceWithTimeout(
      nativePromise.then(() => true),
      NATIVE_PREFS_TIMEOUT_MS,
      () => false,
    );
    if (currentSeq(key) !== mySeq) return;
    if (completed) {
      writeSlotFallbackState(key, null);
      safeRemoveLocal(key);
    } else {
      safeSetLocal(key, value);
      writeSlotFallbackState(key, 'set');
      void nativePromise.then(
        () => {
          if (currentSeq(key) !== mySeq) return;
          writeSlotFallbackState(key, null);
          safeRemoveLocal(key);
        },
        () => {
          // Keep local fallback when late native write fails
        },
      );
    }
  } catch {
    if (currentSeq(key) !== mySeq) return;
    safeSetLocal(key, value);
    writeSlotFallbackState(key, 'set');
  }
}

export async function removeStoredValue(key: string): Promise<void> {
  if (!isBiometricNative()) {
    safeRemoveLocal(key);
    return;
  }
  const mySeq = nextSeq(key);
  verifiedSessionValues.set(key, { seq: mySeq, value: null });
  safeRemoveLocal(key);
  try {
    const { Preferences } = await import('@capacitor/preferences');
    const nativePromise = Promise.resolve(Preferences.remove({ key }));
    const completed = await raceWithTimeout(
      nativePromise.then(() => true),
      NATIVE_PREFS_TIMEOUT_MS,
      () => false,
    );
    if (currentSeq(key) !== mySeq) return;
    if (completed) {
      writeSlotFallbackState(key, null);
    } else {
      writeSlotFallbackState(key, 'remove');
      void nativePromise.then(
        () => {
          if (currentSeq(key) !== mySeq) return;
          writeSlotFallbackState(key, null);
        },
        () => {
          // Keep tombstone when late native remove fails
        },
      );
    }
  } catch {
    if (currentSeq(key) !== mySeq) return;
    writeSlotFallbackState(key, 'remove');
  }
}
