import { resolveEffectiveSessionModel, type SessionModelMetadata } from '@shared/session-model.js';
import { getCurrentAuthScopeKey, registerAuthScopedCleanup } from './stores/auth-scope.js';
import { CODEX_MODEL_STORAGE_KEY } from './stores/auth-storage-keys.js';

export { CODEX_MODEL_STORAGE_KEY };
const CODEX_MODEL_SESSION_STORAGE_PREFIX = `${CODEX_MODEL_STORAGE_KEY}:`;
let authCleanupRegistered = false;

export interface ModelPreferenceScope {
  externalRelayOrigin?: string | null;
  accountUserId?: string | null;
}

export function clearCodexModelPreferences(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && (k === CODEX_MODEL_STORAGE_KEY || k.startsWith(CODEX_MODEL_SESSION_STORAGE_PREFIX))) {
        keys.push(k);
      }
    }
    for (const k of keys) localStorage.removeItem(k);
  } catch { /* ignore */ }
}

function ensureAuthCleanup(): void {
  if (authCleanupRegistered) return;
  authCleanupRegistered = true;
  registerAuthScopedCleanup(clearCodexModelPreferences, { scope: 'storage' });
}
ensureAuthCleanup();

interface CodexPreferenceSession extends SessionModelMetadata {
  name?: string | null;
  sessionName?: string | null;
  agentType?: string | null;
  type?: string | null;
}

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

function getScopedDefaultKey(scope?: ModelPreferenceScope): string {
  return `${CODEX_MODEL_SESSION_STORAGE_PREFIX}scope:${encodeURIComponent(getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId))}`;
}

function getSessionPreferenceKey(sessionName: string | null | undefined, scope?: ModelPreferenceScope): string | null {
  const trimmed = sessionName?.trim();
  if (!trimmed) return null;
  const authKey = encodeURIComponent(getCurrentAuthScopeKey(scope?.externalRelayOrigin, scope?.accountUserId));
  return `${CODEX_MODEL_SESSION_STORAGE_PREFIX}scope:${authKey}:${encodeURIComponent(trimmed)}`;
}

function hasExplicitScope(scope?: ModelPreferenceScope): boolean {
  return Boolean(scope?.externalRelayOrigin?.trim() || scope?.accountUserId?.trim());
}

export function loadCodexModelPreference(sessionName?: string | null, scope?: ModelPreferenceScope): string | null {
  ensureAuthCleanup();
  const trimmed = sessionName?.trim() || null;
  const sessionKey = getSessionPreferenceKey(trimmed, scope);
  if (sessionKey) {
    const sessionValue = readStorageValue(sessionKey);
    if (sessionValue) return sessionValue;
  }
  const scopedDefault = readStorageValue(getScopedDefaultKey(scope));
  if (scopedDefault) return scopedDefault;
  if (hasExplicitScope(scope)) return null;
  if (trimmed) {
    const legacySessionValue = readStorageValue(`${CODEX_MODEL_SESSION_STORAGE_PREFIX}${trimmed}`);
    if (legacySessionValue) return legacySessionValue;
  }
  return readStorageValue(CODEX_MODEL_STORAGE_KEY);
}

export function saveCodexModelPreference(model: string, sessionName?: string | null, scope?: ModelPreferenceScope): void {
  ensureAuthCleanup();
  const trimmed = model.trim();
  if (!trimmed) return;
  writeStorageValue(getScopedDefaultKey(scope), trimmed);
  const sessionKey = getSessionPreferenceKey(sessionName, scope);
  if (sessionKey) writeStorageValue(sessionKey, trimmed);
}

/**
 * Legacy Codex SDK sessions created before model metadata was persisted can be
 * model-less even though the user selected a Codex model in the browser. Use
 * the saved browser preference only as a last-resort display/context fallback,
 * never to override confirmed session, detected, or usage model metadata.
 */
export function loadLegacyCodexModelPreferenceForModelessSession(
  session: CodexPreferenceSession | null | undefined,
  ...confirmedFallbacks: Array<string | null | undefined>
): string | null {
  if (!session) return null;
  const agentType = session.agentType ?? session.type;
  if (agentType !== 'codex-sdk') return null;
  if (resolveEffectiveSessionModel(session, ...confirmedFallbacks)) return null;
  return loadCodexModelPreference(session.name ?? session.sessionName ?? null);
}
