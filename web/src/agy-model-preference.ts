import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './stores/auth-scope.js';
import { AGY_MODEL_STORAGE_KEY } from './stores/auth-storage-keys.js';

export { AGY_MODEL_STORAGE_KEY };
const AGY_MODEL_SESSION_STORAGE_PREFIX = `${AGY_MODEL_STORAGE_KEY}:`;
let authCleanupRegistered = false;

export interface AgyModelPreferenceScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
}

export function clearAgyModelPreferences(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && (k === AGY_MODEL_STORAGE_KEY || k.startsWith(AGY_MODEL_SESSION_STORAGE_PREFIX))) {
        keys.push(k);
      }
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearAgyModelPreferences, { scope: 'storage' });
}
ensureAuthCleanup();

function readStorageValue(key: string): string | null {
  try {
    const value = localStorage.getItem(key);
    const trimmed = value?.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function writeStorageValue(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage failures; the daemon/session metadata remains authoritative.
  }
}

function getScopedDefaultKey(scope?: AgyModelPreferenceScope): string {
  return `${AGY_MODEL_SESSION_STORAGE_PREFIX}scope:${encodeURIComponent(getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId))}`;
}

function getSessionPreferenceKey(sessionName: string | null | undefined, scope?: AgyModelPreferenceScope): string | null {
  const trimmed = sessionName?.trim();
  if (!trimmed) return null;
  const authKey = encodeURIComponent(getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId));
  return `${AGY_MODEL_SESSION_STORAGE_PREFIX}scope:${authKey}:${encodeURIComponent(trimmed)}`;
}

export function loadAgyModelPreference(sessionName?: string | null, scope?: AgyModelPreferenceScope): string | null {
  ensureAuthCleanup();
  const sessionKey = getSessionPreferenceKey(sessionName, scope);
  if (sessionKey) {
    const sessionValue = readStorageValue(sessionKey);
    if (sessionValue) return sessionValue;
  }
  return readStorageValue(getScopedDefaultKey(scope));
}

export function saveAgyModelPreference(model: string, sessionName?: string | null, scope?: AgyModelPreferenceScope): void {
  ensureAuthCleanup();
  const trimmed = model.trim();
  if (!trimmed) return;
  writeStorageValue(getScopedDefaultKey(scope), trimmed);
  const sessionKey = getSessionPreferenceKey(sessionName, scope);
  if (sessionKey) writeStorageValue(sessionKey, trimmed);
}
