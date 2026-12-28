/**
 * Shared storage primitives for server-scoped and multi-account native credentials.
 */
import { raceWithTimeout } from './util/async-timeout.js';

const NATIVE_PREFS_TIMEOUT_MS = 2_500;
const SLOT_STATE_PREFIX = 'deck_pref_slot_state_v1:';
const PREFS_UNAVAILABLE = Symbol('prefs_unavailable');

type CapacitorPreferencesModule = typeof import('@capacitor/preferences');
let inFlightPreferencesImport: Promise<CapacitorPreferencesModule> | null = null;

/**
 * Single-flight wrapper around `import('@capacitor/preferences')`.
 * Deduplicates concurrent dynamic imports so Vitest 3 does not bypass `vi.mock`,
 * while clearing in `.finally()` so `vi.doMock` / `vi.doUnmock` and retries after
 * transient import rejections always observe the latest module.
 */
export function loadCapacitorPreferences(): Promise<CapacitorPreferencesModule> {
  if (inFlightPreferencesImport) {
    return inFlightPreferencesImport;
  }
  const pending = import('@capacitor/preferences').finally(() => {
    if (inFlightPreferencesImport === pending) {
      inFlightPreferencesImport = null;
    }
  });
  inFlightPreferencesImport = pending;
  return pending;
}

export type StoredReadResult =
  | { status: 'ok'; value: string | null }
  | { status: 'unavailable' };

const slotMutationSeq = new Map<string, number>();
const verifiedSessionValues = new Map<string, { seq: number; value: string | null }>();
type IntendedSlotOp = { seq: number; kind: 'set'; value: string } | { seq: number; kind: 'remove' };
const latestIntendedOp = new Map<string, IntendedSlotOp>();
const inFlightNativeOps = new Map<string, Set<number>>();
let nextNativeOpId = 0;

function trackNativeOp(key: string): number {
  const opId = ++nextNativeOpId;
  let set = inFlightNativeOps.get(key);
  if (!set) {
    set = new Set<number>();
    inFlightNativeOps.set(key, set);
  }
  set.add(opId);
  return opId;
}

function untrackNativeOp(key: string, opId: number): number {
  const set = inFlightNativeOps.get(key);
  if (!set) return 0;
  set.delete(opId);
  if (set.size === 0) {
    inFlightNativeOps.delete(key);
    return 0;
  }
  return set.size;
}

function persistLocalFallbackForIntent(key: string, intended: IntendedSlotOp): void {
  if (intended.kind === 'set') {
    safeSetLocal(key, intended.value);
    writeSlotFallbackState(key, 'set');
  } else {
    safeRemoveLocal(key);
    writeSlotFallbackState(key, 'remove');
  }
}

function finalizeNativeWriteSuccess(key: string, seq: number, intendedKind: 'set' | 'remove'): void {
  const intended = latestIntendedOp.get(key);
  const remainingInFlight = inFlightNativeOps.get(key)?.size ?? 0;
  if (!intended || intended.seq !== seq || remainingInFlight > 0) {
    if (intended) persistLocalFallbackForIntent(key, intended);
    return;
  }
  writeSlotFallbackState(key, null);
  if (intendedKind === 'set') {
    safeRemoveLocal(key);
  }
}

const reconcilingForSeq = new Map<string, number>();

async function reconcileLatestToNative(key: string): Promise<void> {
  const target = latestIntendedOp.get(key);
  if (!target) return;
  if (reconcilingForSeq.get(key) === target.seq) return;
  reconcilingForSeq.set(key, target.seq);
  persistLocalFallbackForIntent(key, target);
  const opId = trackNativeOp(key);
  let settledOk = false;
  let timedOut = false;
  try {
    const { Preferences } = await loadCapacitorPreferences();
    const nativePromise = (target.kind === 'set'
      ? Promise.resolve(Preferences.set({ key, value: target.value }))
      : Promise.resolve(Preferences.remove({ key })))
      .then(() => { settledOk = true; return true; }, () => false);
    const completed = await raceWithTimeout(
      nativePromise,
      NATIVE_PREFS_TIMEOUT_MS,
      () => { timedOut = true; return false; },
    );
    if (completed && settledOk) {
      if (reconcilingForSeq.get(key) === target.seq) reconcilingForSeq.delete(key);
      const remaining = untrackNativeOp(key, opId);
      const latestAfter = latestIntendedOp.get(key);
      if (latestAfter && latestAfter.seq === target.seq && remaining === 0) {
        finalizeNativeWriteSuccess(key, target.seq, target.kind);
      } else if (latestAfter && latestAfter.seq !== target.seq) {
        void reconcileLatestToNative(key);
      }
      return;
    }
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
    if (timedOut) {
      void nativePromise.then((ok) => {
        if (reconcilingForSeq.get(key) === target.seq) reconcilingForSeq.delete(key);
        const remaining = untrackNativeOp(key, opId);
        const currentIntended = latestIntendedOp.get(key);
        if (!currentIntended) return;
        if (currentIntended.seq !== target.seq) {
          void reconcileLatestToNative(key);
        } else if (ok && remaining === 0) {
          finalizeNativeWriteSuccess(key, target.seq, target.kind);
        }
      });
    } else {
      if (reconcilingForSeq.get(key) === target.seq) reconcilingForSeq.delete(key);
      untrackNativeOp(key, opId);
    }
  } catch {
    if (reconcilingForSeq.get(key) === target.seq) reconcilingForSeq.delete(key);
    untrackNativeOp(key, opId);
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
  }
}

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
    const { Preferences } = await loadCapacitorPreferences();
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
  const intended: IntendedSlotOp = { seq: mySeq, kind: 'set', value };
  latestIntendedOp.set(key, intended);
  verifiedSessionValues.set(key, { seq: mySeq, value });
  // Keep local fallback armed while earlier stalled native ops may still settle onto Preferences.
  const hadPriorInFlight = (inFlightNativeOps.get(key)?.size ?? 0) > 0;
  if (hadPriorInFlight) {
    persistLocalFallbackForIntent(key, intended);
  }
  const opId = trackNativeOp(key);
  let settledOk = false;
  let timedOut = false;
  try {
    const { Preferences } = await loadCapacitorPreferences();
    const nativePromise = Promise.resolve(Preferences.set({ key, value })).then(
      () => { settledOk = true; return true; },
      () => false,
    );
    const completed = await raceWithTimeout(
      nativePromise,
      NATIVE_PREFS_TIMEOUT_MS,
      () => { timedOut = true; return false; },
    );
    if (completed && settledOk) {
      const remaining = untrackNativeOp(key, opId);
      const latestAfter = latestIntendedOp.get(key);
      if (latestAfter && latestAfter.seq === mySeq && remaining === 0) {
        finalizeNativeWriteSuccess(key, mySeq, 'set');
      } else if (latestAfter) {
        persistLocalFallbackForIntent(key, latestAfter);
        if (latestAfter.seq !== mySeq) {
          void reconcileLatestToNative(key);
        }
      }
      return;
    }
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
    if (timedOut) {
      void nativePromise.then((ok) => {
        const remaining = untrackNativeOp(key, opId);
        const currentIntended = latestIntendedOp.get(key);
        if (!currentIntended) return;
        if (currentIntended.seq !== mySeq) {
          // Late-completed write may have overwritten a newer set/remove — re-apply latest intent cleanly.
          void reconcileLatestToNative(key);
          return;
        }
        if (ok && remaining === 0) {
          finalizeNativeWriteSuccess(key, mySeq, 'set');
        }
      });
    } else {
      untrackNativeOp(key, opId);
    }
  } catch {
    untrackNativeOp(key, opId);
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
  }
}

export async function removeStoredValue(key: string): Promise<void> {
  if (!isBiometricNative()) {
    safeRemoveLocal(key);
    return;
  }
  const mySeq = nextSeq(key);
  const intended: IntendedSlotOp = { seq: mySeq, kind: 'remove' };
  latestIntendedOp.set(key, intended);
  verifiedSessionValues.set(key, { seq: mySeq, value: null });
  safeRemoveLocal(key);
  const hadPriorInFlight = (inFlightNativeOps.get(key)?.size ?? 0) > 0;
  if (hadPriorInFlight) {
    persistLocalFallbackForIntent(key, intended);
  }
  const opId = trackNativeOp(key);
  let settledOk = false;
  let timedOut = false;
  try {
    const { Preferences } = await loadCapacitorPreferences();
    const nativePromise = Promise.resolve(Preferences.remove({ key })).then(
      () => { settledOk = true; return true; },
      () => false,
    );
    const completed = await raceWithTimeout(
      nativePromise,
      NATIVE_PREFS_TIMEOUT_MS,
      () => { timedOut = true; return false; },
    );
    if (completed && settledOk) {
      const remaining = untrackNativeOp(key, opId);
      const latestAfter = latestIntendedOp.get(key);
      if (latestAfter && latestAfter.seq === mySeq && remaining === 0) {
        finalizeNativeWriteSuccess(key, mySeq, 'remove');
      } else if (latestAfter) {
        persistLocalFallbackForIntent(key, latestAfter);
        if (latestAfter.seq !== mySeq) {
          void reconcileLatestToNative(key);
        }
      }
      return;
    }
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
    if (timedOut) {
      void nativePromise.then((ok) => {
        const remaining = untrackNativeOp(key, opId);
        const currentIntended = latestIntendedOp.get(key);
        if (!currentIntended) return;
        if (currentIntended.seq !== mySeq) {
          // Late-completed remove may have erased a newer set — re-apply latest intent cleanly.
          void reconcileLatestToNative(key);
          return;
        }
        if (ok && remaining === 0) {
          finalizeNativeWriteSuccess(key, mySeq, 'remove');
        }
      });
    } else {
      untrackNativeOp(key, opId);
    }
  } catch {
    untrackNativeOp(key, opId);
    const latestAfter = latestIntendedOp.get(key);
    if (latestAfter) persistLocalFallbackForIntent(key, latestAfter);
  }
}
