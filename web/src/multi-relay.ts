/**
 * Multi-relay client facade for the Aggregate Workbench.
 *
 * Strictly supported ONLY inside:
 * - PC Desktop App (Electron): `window.__IMCODES_PC_APP__.relays` IPC bridge with
 *   OS `safeStorage`-encrypted credentials in the main process.
 * - Mobile App (Capacitor iOS/Android): `native.ts` saved server list +
 *   `biometric-auth-v3.ts` per-server credential storage + direct Bearer fetch.
 *
 * Plain web browsers intentionally return `isMultiRelayClientSupported() === false`
 * and fail closed with `multi_relay_unsupported` — there is no cross-relay
 * server proxying.
 */
import { ApiError, apiFetch, getApiBaseUrl, getExpectedUserId, subscribeAuthIdentityChange, type ServerSessionRow, type SubSessionData } from './api.js';

export type RelayRequestInit = RequestInit & {
  bearerToken?: string;
  expectedUserId?: string | null;
  skipAuthExpired?: boolean;
  shouldNotifyAuthExpired?: () => boolean;
  accountUserId?: string | null;
  /** Bounded per-attempt timeout in ms; pass `false` to disable automatic timeout. */
  timeoutMs?: number | false;
};
import { getSessionRuntimeType } from '@shared/agent-types.js';
import { EXTERNAL_RELAY_BRIDGE_ERRORS } from '@shared/relay-bridge-errors.js';
import {
  clearAllSavedAccounts,
  getActiveAccountId,
  getSavedAccountCredentials,
  listSavedAccounts,
  storeAccountCredentials,
} from './biometric-auth-v3.js';
import { addServerToList, getServerList, isNative } from './native.js';
import { classifyServerPresence, type UnifiedServerItem } from './unified-server-projection.js';
import { isValidServerUrl } from './util/server-url.js';

export const MULTI_RELAY_UNSUPPORTED_ERROR = 'multi_relay_unsupported';
export const INVALID_RELAY_ORIGIN_ERROR = 'invalid_relay_origin';

export interface PcAppSavedRelayInfo {
  origin: string;
  label?: string;
  addedAt: number;
  hasCredential: boolean;
  userId?: string;
  username?: string;
  displayName?: string;
  stale?: boolean;
}

export interface PcAppRelayAuthResult {
  ok: true;
  origin: string;
  userId?: string;
  username?: string;
  displayName?: string;
}

export interface PcAppRelayErrorResult {
  ok: false;
  error: string;
}

export interface PcAppRelayFetchSuccess {
  ok: true;
  status: number;
  statusText: string;
  bodyText: string;
  headers: Record<string, string>;
}

export interface PcAppRelaysBridge {
  setActiveAccount?: (input: { userId: string | null }) => Promise<{ ok: true } | PcAppRelayErrorResult>;
  listSaved: () => Promise<{ ok: true; relays: PcAppSavedRelayInfo[] } | PcAppRelayErrorResult>;
  addRelay: (input: { url: string; label?: string }) => Promise<
    { ok: true; origin: string; label?: string; addedAt: number; cspReloadRequired?: boolean } | PcAppRelayErrorResult
  >;
  authorizeFromSession: (input: { origin: string }) => Promise<PcAppRelayAuthResult | PcAppRelayErrorResult>;
  loginWithPassword: (input: { origin: string; username: string; password: string }) => Promise<
    PcAppRelayAuthResult | PcAppRelayErrorResult
  >;
  saveApiKey: (input: { origin: string; apiKey: string }) => Promise<PcAppRelayAuthResult | PcAppRelayErrorResult>;
  removeCredential: (input: { origin: string }) => Promise<{ ok: true } | PcAppRelayErrorResult>;
  fetch: (input: {
    origin: string;
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    bodyBytes?: Uint8Array;
    requestId?: string;
    timeoutMs?: number;
  }) => Promise<PcAppRelayFetchSuccess | PcAppRelayErrorResult>;
  cancelFetch?: (input: { origin: string; requestId: string }) => Promise<{ ok: true } | PcAppRelayErrorResult>;
}

export interface ExternalRelayProfile {
  origin: string;
  label?: string;
  userId?: string;
  username?: string;
  displayName?: string;
  connected: boolean;
  stale?: boolean;
  source: 'pc-app' | 'capacitor';
}

export type ExternalRelayAddResult =
  | { ok: true; origin: string; label?: string; addedAt?: number; cspReloadRequired?: boolean }
  | { ok: false; error: string };

export type ExternalRelayAuthResult =
  | { ok: true; origin: string; userId?: string; username?: string; displayName?: string }
  | { ok: false; error: string };

export type ExternalRelayDisconnectResult =
  | { ok: true }
  | { ok: false; error: string };

interface RawExternalServerRow {
  id: string;
  name?: string | null;
  remark?: string | null;
  status?: string | null;
  lastHeartbeatAt?: number | null;
  daemonVersion?: string | null;
  latestDaemonVersion?: string | null;
  createdAt?: number;
  isOwner?: boolean;
}

interface RawSubSessionRow {
  id: string;
  server_id: string;
  type: string;
  shell_bin: string | null;
  runtime_type: 'process' | 'transport' | null;
  provider_id: string | null;
  provider_session_id: string | null;
  cwd: string | null;
  label: string | null;
  closed_at: number | null;
  created_at: number;
  updated_at: number;
  cc_session_id: string | null;
  gemini_session_id: string | null;
  parent_session: string | null;
  description: string | null;
  cc_preset_id: string | null;
  requested_model: string | null;
  active_model: string | null;
  effort: import('../../shared/effort-levels.js').TransportEffortLevel | null;
  transport_config: Record<string, unknown> | string | null;
}

let _lastSyncedRelayBridge: Partial<PcAppRelaysBridge> | null = null;
let _verifiedPrimaryAccountUserId: string | null | undefined;
let _inFlightPrimaryAccountSync: {
  bridge: Partial<PcAppRelaysBridge>;
  userId: string | null;
  epoch: number;
  promise: Promise<{ ok: true } | PcAppRelayErrorResult>;
} | null = null;
let _primaryAccountSyncEpoch = 0;
let _unsubscribeAuthIdentityForPcRelays: (() => void) | null = null;
const _pcPrimaryAccountSyncedListeners = new Set<(userId: string | null) => void>();

/**
 * Subscribe to verified PC App primary-account sync completions (`setActiveAccount`
 * returning `{ ok: true }` while matching the current epoch and expected user).
 */
export function subscribePcPrimaryAccountSynced(
  listener: (userId: string | null) => void,
): () => void {
  _pcPrimaryAccountSyncedListeners.add(listener);
  return () => {
    _pcPrimaryAccountSyncedListeners.delete(listener);
  };
}

function notifyPcPrimaryAccountSynced(userId: string | null): void {
  for (const listener of [..._pcPrimaryAccountSyncedListeners]) {
    try {
      listener(userId);
    } catch {
      // Isolate listener errors from primary account sync.
    }
  }
}

function readCurrentExpectedPrimaryUserId(): string | null {
  try {
    const raw = getExpectedUserId();
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function resetBridgeSyncCacheIfChanged(bridge: Partial<PcAppRelaysBridge>): void {
  if (_lastSyncedRelayBridge !== bridge) {
    _lastSyncedRelayBridge = bridge;
    _verifiedPrimaryAccountUserId = undefined;
    _inFlightPrimaryAccountSync = null;
    _primaryAccountSyncEpoch += 1;
  }
}

function startOrReusePrimaryAccountSync(
  bridge: Partial<PcAppRelaysBridge>,
): Promise<{ ok: true } | PcAppRelayErrorResult> {
  resetBridgeSyncCacheIfChanged(bridge);
  if (typeof bridge.setActiveAccount !== 'function') {
    return Promise.resolve({ ok: true });
  }
  const userId = readCurrentExpectedPrimaryUserId();
  if (_verifiedPrimaryAccountUserId === userId) {
    return Promise.resolve({ ok: true });
  }
  if (
    _inFlightPrimaryAccountSync
    && _inFlightPrimaryAccountSync.bridge === bridge
    && _inFlightPrimaryAccountSync.userId === userId
  ) {
    return _inFlightPrimaryAccountSync.promise;
  }

  const epoch = ++_primaryAccountSyncEpoch;
  if (_verifiedPrimaryAccountUserId !== undefined && _verifiedPrimaryAccountUserId !== userId) {
    _verifiedPrimaryAccountUserId = undefined;
  }
  let rawPromise: Promise<{ ok: true } | PcAppRelayErrorResult>;
  try {
    rawPromise = Promise.resolve(bridge.setActiveAccount({ userId }));
  } catch (err) {
    return Promise.resolve({
      ok: false,
      error: err instanceof Error ? err.message : EXTERNAL_RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN,
    });
  }
  const trackedPromise = rawPromise.then(
    (res) => {
      const normalizedRes: { ok: true } | PcAppRelayErrorResult =
        res && typeof res === 'object' && 'ok' in res
          ? res
          : { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
      if (_inFlightPrimaryAccountSync?.epoch === epoch) {
        _inFlightPrimaryAccountSync = null;
      }
      if (
        epoch === _primaryAccountSyncEpoch
        && _lastSyncedRelayBridge === bridge
        && readCurrentExpectedPrimaryUserId() === userId
      ) {
        _verifiedPrimaryAccountUserId = normalizedRes.ok ? userId : undefined;
        if (normalizedRes.ok) {
          notifyPcPrimaryAccountSynced(userId);
        }
      }
      return normalizedRes;
    },
    (err) => {
      if (_inFlightPrimaryAccountSync?.epoch === epoch) {
        _inFlightPrimaryAccountSync = null;
      }
      if (epoch === _primaryAccountSyncEpoch && _lastSyncedRelayBridge === bridge) {
        _verifiedPrimaryAccountUserId = undefined;
      }
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : EXTERNAL_RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN,
      };
    },
  );
  _inFlightPrimaryAccountSync = { bridge, userId, epoch, promise: trackedPromise };
  return trackedPromise;
}

async function ensurePcPrimaryAccountSynced(
  bridge: PcAppRelaysBridge,
): Promise<{ ok: true } | PcAppRelayErrorResult> {
  if (typeof bridge.setActiveAccount !== 'function') {
    return { ok: true };
  }
  const targetUserId = readCurrentExpectedPrimaryUserId();
  const syncRes = await startOrReusePrimaryAccountSync(bridge);
  if (
    _lastSyncedRelayBridge !== bridge
    || readCurrentExpectedPrimaryUserId() !== targetUserId
  ) {
    return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
  }
  return syncRes;
}

/** Return the PC App Electron multi-relay IPC bridge when present and well-formed. */
export function getPcAppRelaysBridge(): PcAppRelaysBridge | null {
  const runtime = globalThis as { __IMCODES_PC_APP__?: { relays?: unknown } };
  const relays = runtime.__IMCODES_PC_APP__?.relays as Partial<PcAppRelaysBridge> | undefined;
  if (!relays || typeof relays !== 'object') return null;
  if (
    typeof relays.listSaved !== 'function'
    || typeof relays.addRelay !== 'function'
    || typeof relays.fetch !== 'function'
    || typeof relays.removeCredential !== 'function'
  ) {
    return null;
  }
  if (!_unsubscribeAuthIdentityForPcRelays) {
    try {
      _unsubscribeAuthIdentityForPcRelays = subscribeAuthIdentityChange(() => {
        const current = (globalThis as { __IMCODES_PC_APP__?: { relays?: unknown } }).__IMCODES_PC_APP__?.relays as
          | Partial<PcAppRelaysBridge>
          | undefined;
        if (current && typeof current === 'object') {
          void startOrReusePrimaryAccountSync(current);
        }
      });
    } catch {
      // Partial test mocks of ./api.js may omit subscribeAuthIdentityChange.
    }
  }
  void startOrReusePrimaryAccountSync(relays);
  return relays as PcAppRelaysBridge;
}

/**
 * Returns `true` ONLY on clients that natively support multi-relay direct connections
 * (PC App Electron or Capacitor iOS/Android). Always `false` in plain web browsers.
 */
export function isMultiRelayClientSupported(): boolean {
  return Boolean(getPcAppRelaysBridge()) || isNative();
}

/** Validate and normalize a relay URL to its bare origin (`scheme://host[:port]`). */
export function normalizeRelayOrigin(url: string | null | undefined): string | null {
  const trimmed = typeof url === 'string' ? url.trim() : '';
  if (!trimmed || !isValidServerUrl(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `relayUrl` normalizes to a valid origin different from
 * the primary relay origin.
 */
export function isExternalRelayUrl(
  relayUrl: string | null | undefined,
  primaryBaseUrl?: string | null,
): boolean {
  const normalizedRelay = normalizeRelayOrigin(relayUrl);
  if (!normalizedRelay) return false;
  const rawPrimary = primaryBaseUrl !== undefined ? primaryBaseUrl : safeGetPrimaryBaseUrl();
  const normalizedPrimary = normalizeRelayOrigin(rawPrimary);
  if (!normalizedPrimary) return true;
  return normalizedRelay !== normalizedPrimary;
}

function safeGetPrimaryBaseUrl(): string {
  try {
    return getApiBaseUrl();
  } catch {
    return '';
  }
}

/** Normalized origin of the currently configured primary relay (empty string when unavailable). */
export function getPrimaryRelayOrigin(): string {
  const raw = safeGetPrimaryBaseUrl().trim();
  if (!raw) return '';
  return normalizeRelayOrigin(raw) ?? raw;
}

function normalizeExtraHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) out[key] = String(value);
  }
  return out;
}

function hasHeaderCaseInsensitive(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

function parseUserProfilePayload(raw: unknown): { userId?: string; username?: string; displayName?: string } {
  if (!raw || typeof raw !== 'object') return {};
  const record = raw as Record<string, unknown>;
  const nested = record.user && typeof record.user === 'object' ? (record.user as Record<string, unknown>) : record;
  const rawUserId = typeof nested.id === 'string' ? nested.id : (typeof nested.userId === 'string' ? nested.userId : '');
  const rawUsername = typeof nested.username === 'string' ? nested.username : '';
  const rawDisplayName = typeof nested.display_name === 'string'
    ? nested.display_name
    : (typeof nested.displayName === 'string' ? nested.displayName : '');
  return {
    ...(rawUserId.trim() ? { userId: rawUserId.trim() } : {}),
    ...(rawUsername.trim() ? { username: rawUsername.trim() } : {}),
    ...(rawDisplayName.trim() ? { displayName: rawDisplayName.trim() } : {}),
  };
}

function parseResponseBody<T>(status: number, bodyText: string, contentType: string | null): T {
  if (status === 204 || !bodyText.trim()) {
    return undefined as T;
  }
  if (!contentType || contentType.toLowerCase().includes('json')) {
    return JSON.parse(bodyText) as T;
  }
  try {
    return JSON.parse(bodyText) as T;
  } catch {
    return bodyText as unknown as T;
  }
}

/** List configured external relay servers and their credential status (no secrets exposed). */
export async function listExternalRelays(primaryBaseUrl?: string | null): Promise<ExternalRelayProfile[]> {
  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const synced = await ensurePcPrimaryAccountSynced(pcBridge);
    if (!synced.ok) return [];
    const res = await pcBridge.listSaved();
    if (!res.ok) return [];
    return res.relays
      .filter((r) => isExternalRelayUrl(r.origin, primaryBaseUrl))
      .map((r) => ({
        origin: r.origin,
        ...(r.label ? { label: r.label } : {}),
        ...(r.userId ? { userId: r.userId } : {}),
        ...(r.username ? { username: r.username } : {}),
        ...(r.displayName ? { displayName: r.displayName } : {}),
        connected: r.hasCredential && !r.stale,
        ...(r.stale ? { stale: true } : {}),
        source: 'pc-app' as const,
      }));
  }

  if (!isNative()) return [];

  const urls = await getServerList();
  const seen = new Set<string>();
  const profiles: ExternalRelayProfile[] = [];
  for (const rawUrl of urls) {
    const origin = normalizeRelayOrigin(rawUrl);
    if (!origin || seen.has(origin) || !isExternalRelayUrl(origin, primaryBaseUrl)) continue;
    seen.add(origin);
    const activeUserId = await getActiveAccountId(origin).catch(() => null);
    let userId: string | undefined;
    let username: string | undefined;
    let displayName: string | undefined;
    let connected = false;
    if (activeUserId) {
      const creds = await getSavedAccountCredentials(origin, activeUserId).catch(() => null);
      if (creds?.apiKey) {
        connected = true;
        userId = creds.account.userId;
        username = creds.account.username ?? undefined;
        displayName = creds.account.displayName ?? undefined;
      } else {
        const accounts = await listSavedAccounts(origin).catch(() => []);
        const match = accounts.find((a) => a.userId === activeUserId);
        if (match) {
          userId = match.userId;
          username = match.username ?? undefined;
          displayName = match.displayName ?? undefined;
        }
      }
    }
    profiles.push({
      origin,
      ...(userId ? { userId } : {}),
      ...(username ? { username } : {}),
      ...(displayName ? { displayName } : {}),
      connected,
      source: 'capacitor',
    });
  }
  return profiles;
}

/** Persist a new trusted external relay origin on PC App or Capacitor clients. */
export async function addExternalRelay(url: string, label?: string): Promise<ExternalRelayAddResult> {
  const origin = normalizeRelayOrigin(url);
  if (!origin) return { ok: false, error: INVALID_RELAY_ORIGIN_ERROR };

  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const trimmedLabel = label?.trim();
    return pcBridge.addRelay({
      url: origin,
      ...(trimmedLabel ? { label: trimmedLabel } : {}),
    });
  }

  if (isNative()) {
    await addServerToList(origin);
    const trimmedLabel = label?.trim();
    return {
      ok: true,
      origin,
      ...(trimmedLabel ? { label: trimmedLabel } : {}),
    };
  }

  return { ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR };
}

/** Mint a scoped multi-relay API key from an existing PC App browser session on `origin`. */
export async function authorizeExternalRelayFromSession(origin: string): Promise<ExternalRelayAuthResult> {
  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) return { ok: false, error: INVALID_RELAY_ORIGIN_ERROR };

  const pcBridge = getPcAppRelaysBridge();
  if (!pcBridge) {
    return {
      ok: false,
      error: isNative() ? 'session_authorize_unsupported' : MULTI_RELAY_UNSUPPORTED_ERROR,
    };
  }
  const synced = await ensurePcPrimaryAccountSynced(pcBridge);
  if (!synced.ok) return synced;
  return pcBridge.authorizeFromSession({ origin: normalized });
}

/** Sign in with username/password to mint and securely persist a credential for `origin`. */
export async function loginExternalRelayWithPassword(
  origin: string,
  username: string,
  password: string,
): Promise<ExternalRelayAuthResult> {
  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) return { ok: false, error: INVALID_RELAY_ORIGIN_ERROR };

  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const synced = await ensurePcPrimaryAccountSynced(pcBridge);
    if (!synced.ok) return synced;
    return pcBridge.loginWithPassword({ origin: normalized, username, password });
  }

  if (!isNative()) {
    return { ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR };
  }

  const cleanUsername = username.trim();
  if (!cleanUsername || !password) {
    return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.MISSING_CREDENTIALS };
  }

  try {
    const loginRes = await fetch(`${normalized}/api/auth/password/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: cleanUsername, password, native: true }),
    });
    if (loginRes.status >= 300 && loginRes.status < 400) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT };
    }
    const loginText = await loginRes.text();
    if (!loginRes.ok) {
      let code = `http_${loginRes.status}`;
      try {
        const parsed = JSON.parse(loginText) as { error?: unknown };
        if (typeof parsed.error === 'string' && parsed.error.trim()) code = parsed.error.trim();
      } catch { /* ignore */ }
      return { ok: false, error: code };
    }
    const loginJson = JSON.parse(loginText) as {
      apiKey?: unknown;
      keyId?: unknown;
      userId?: unknown;
      passwordMustChange?: unknown;
    };
    if (loginJson.passwordMustChange === true) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.PASSWORD_CHANGE_REQUIRED };
    }
    const apiKey = typeof loginJson.apiKey === 'string' ? loginJson.apiKey.trim() : '';
    const keyId = typeof loginJson.keyId === 'string' ? loginJson.keyId.trim() : null;
    if (!apiKey) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_LOGIN_RESPONSE };
    }

    let profile: { userId?: string; username?: string; displayName?: string } = {
      ...(typeof loginJson.userId === 'string' && loginJson.userId.trim() ? { userId: loginJson.userId.trim() } : {}),
      username: cleanUsername,
    };
    try {
      const meRes = await fetch(`${normalized}/api/auth/user/me`, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
      });
      if (meRes.ok) {
        const fetched = parseUserProfilePayload(await meRes.json());
        profile = { ...profile, ...fetched };
      }
    } catch {
      // Keep login-supplied userId/username if profile enrichment fails transiently.
    }

    if (!profile.userId) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_LOGIN_RESPONSE };
    }

    await addServerToList(normalized);
    await storeAccountCredentials({
      serverUrl: normalized,
      userId: profile.userId,
      apiKey,
      keyId,
      username: profile.username ?? cleanUsername,
      displayName: profile.displayName ?? null,
      makeActive: true,
    });
    return { ok: true, origin: normalized, ...profile };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : EXTERNAL_RELAY_BRIDGE_ERRORS.LOGIN_FAILED };
  }
}

/** Validate and securely store an API key for `origin`. */
export async function saveExternalRelayApiKey(
  origin: string,
  apiKey: string,
): Promise<ExternalRelayAuthResult> {
  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) return { ok: false, error: INVALID_RELAY_ORIGIN_ERROR };

  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const synced = await ensurePcPrimaryAccountSynced(pcBridge);
    if (!synced.ok) return synced;
    return pcBridge.saveApiKey({ origin: normalized, apiKey });
  }

  if (!isNative()) {
    return { ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR };
  }

  const trimmedKey = apiKey.trim();
  if (!trimmedKey) return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_API_KEY };

  try {
    const meRes = await fetch(`${normalized}/api/auth/user/me`, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${trimmedKey}`,
      },
    });
    if (meRes.status >= 300 && meRes.status < 400) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT };
    }
    if (meRes.status === 401 || meRes.status === 403) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_API_KEY };
    }
    if (!meRes.ok) {
      return { ok: false, error: `http_${meRes.status}` };
    }
    const profile = parseUserProfilePayload(await meRes.json());
    if (!profile.userId) {
      return { ok: false, error: EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_API_KEY };
    }

    await addServerToList(normalized);
    await storeAccountCredentials({
      serverUrl: normalized,
      userId: profile.userId,
      apiKey: trimmedKey,
      username: profile.username ?? null,
      displayName: profile.displayName ?? null,
      makeActive: true,
    });
    return { ok: true, origin: normalized, ...profile };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : EXTERNAL_RELAY_BRIDGE_ERRORS.VERIFY_FAILED };
  }
}

/** Remove stored credentials for `origin` (with best-effort remote key revocation). */
export async function disconnectExternalRelay(origin: string): Promise<ExternalRelayDisconnectResult> {
  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) return { ok: false, error: INVALID_RELAY_ORIGIN_ERROR };

  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const synced = await ensurePcPrimaryAccountSynced(pcBridge);
    if (!synced.ok) return synced;
    return pcBridge.removeCredential({ origin: normalized });
  }

  if (!isNative()) {
    return { ok: false, error: MULTI_RELAY_UNSUPPORTED_ERROR };
  }

  const activeUserId = await getActiveAccountId(normalized).catch(() => null);
  if (activeUserId) {
    const creds = await getSavedAccountCredentials(normalized, activeUserId).catch(() => null);
    if (creds?.apiKey && creds.keyId) {
      await fetch(`${normalized}/api/auth/user/me/keys/${encodeURIComponent(creds.keyId)}`, {
        method: 'DELETE',
        redirect: 'manual',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${creds.apiKey}`,
          'X-Expected-User-Id': activeUserId,
        },
      }).catch(() => {});
    }
  }
  await clearAllSavedAccounts(normalized);
  return { ok: true };
}

function validateSafeRelayApiPath(origin: string, rawPath: string): string | null {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/api/')) return null;
  if (rawPath.startsWith('//') || rawPath.includes('\\') || /[\0\r\n]/.test(rawPath)) return null;
  let parsed: URL;
  try {
    parsed = new URL(rawPath, origin);
  } catch {
    return null;
  }
  if (parsed.origin !== origin || !parsed.pathname.startsWith('/api/')) return null;
  const rawPathOnly = rawPath.split(/[?#]/, 1)[0] ?? '';
  for (const seg of rawPathOnly.split('/')) {
    if (!seg) continue;
    if (seg === '.' || seg === '..') return null;
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) return null;
    } catch {
      return null;
    }
  }
  return `${parsed.pathname}${parsed.search}`;
}

function isOmittedRelayOrigin(origin: string | null | undefined): boolean {
  return origin === undefined || origin === null || (typeof origin === 'string' && origin.trim() === '');
}

/**
 * Perform an authenticated API request against either the primary relay
 * (delegated to `apiFetch`) or a configured external relay (never triggers
 * primary-session logout on external 401 errors).
 *
 * Explicitly provided invalid relay origins ALWAYS fail closed and never fall
 * back to the primary relay.
 */
export async function relayApiFetch<T = unknown>(
  origin: string | null | undefined,
  path: string,
  opts: RelayRequestInit = {},
): Promise<T> {
  if (isOmittedRelayOrigin(origin)) {
    return apiFetch<T>(path, opts);
  }

  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) {
    throw new ApiError(0, INVALID_RELAY_ORIGIN_ERROR);
  }
  const normalizedPrimary = normalizeRelayOrigin(safeGetPrimaryBaseUrl());
  if (normalizedPrimary && normalized === normalizedPrimary) {
    return apiFetch<T>(path, opts);
  }
  const safePath = validateSafeRelayApiPath(normalized, path);
  if (!safePath) {
    throw new ApiError(0, EXTERNAL_RELAY_BRIDGE_ERRORS.INVALID_PATH);
  }

  const method = (opts.method ?? 'GET').toUpperCase();
  const extraHeaders = normalizeExtraHeaders(opts.headers);
  const body = typeof opts.body === 'string' ? opts.body : undefined;
  if (body !== undefined && !hasHeaderCaseInsensitive(extraHeaders, 'content-type')) {
    extraHeaders['Content-Type'] = 'application/json';
  }
  if (!hasHeaderCaseInsensitive(extraHeaders, 'accept')) {
    extraHeaders.Accept = 'application/json';
  }

  const pcBridge = getPcAppRelaysBridge();
  if (pcBridge) {
    const synced = await ensurePcPrimaryAccountSynced(pcBridge);
    if (!synced.ok) {
      throw new ApiError(0, synced.error || EXTERNAL_RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN);
    }
    const res = await pcBridge.fetch({
      origin: normalized,
      path: safePath,
      method,
      headers: extraHeaders,
      ...(body !== undefined ? { body } : {}),
      ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
    });
    if (!res.ok) {
      throw new ApiError(0, res.error || 'relay_fetch_failed');
    }
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(res.status, res.bodyText);
    }
    const contentType = res.headers['content-type'] ?? null;
    return parseResponseBody<T>(res.status, res.bodyText, contentType);
  }

  if (!isNative()) {
    throw new ApiError(0, MULTI_RELAY_UNSUPPORTED_ERROR);
  }

  const activeUserId = await getActiveAccountId(normalized);
  const creds = activeUserId ? await getSavedAccountCredentials(normalized, activeUserId) : null;
  if (!creds?.apiKey) {
    throw new ApiError(401, EXTERNAL_RELAY_BRIDGE_ERRORS.MISSING_CREDENTIAL);
  }

  const response = await fetch(`${normalized}${safePath}`, {
    method,
    redirect: 'manual',
    headers: {
      ...extraHeaders,
      Authorization: `Bearer ${creds.apiKey}`,
      ...(activeUserId ? { 'X-Expected-User-Id': activeUserId } : {}),
    },
    ...(body !== undefined ? { body } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new ApiError(0, EXTERNAL_RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT);
  }
  const bodyText = await response.text();
  if (!response.ok) {
    throw new ApiError(response.status, bodyText);
  }
  return parseResponseBody<T>(response.status, bodyText, response.headers.get('content-type'));
}

/** Fetch the server catalog from an external relay as `UnifiedServerItem[]`. */
export async function fetchExternalRelayServers(
  origin: string,
  signal?: AbortSignal,
): Promise<UnifiedServerItem[]> {
  const data = await relayApiFetch<{ servers?: RawExternalServerRow[] }>(origin, '/api/server', {
    ...(signal ? { signal } : {}),
    timeoutMs: 15_000,
  });
  const rows = Array.isArray(data?.servers) ? data.servers : [];
  return rows
    .filter((s) => typeof s?.id === 'string' && s.id.trim().length > 0)
    .map((s) => {
      const status = typeof s.status === 'string' ? s.status : 'offline';
      const lastHeartbeatAt = typeof s.lastHeartbeatAt === 'number' && Number.isFinite(s.lastHeartbeatAt)
        ? s.lastHeartbeatAt
        : null;
      const presence = classifyServerPresence({ status, lastHeartbeatAt });
      const online = presence === 'online';
      return {
        id: s.id,
        name: (typeof s.name === 'string' && s.name.trim()) ? s.name.trim() : s.id,
        ...(s.remark !== undefined ? { remark: s.remark } : {}),
        status,
        lastHeartbeatAt,
        ...(s.daemonVersion !== undefined ? { daemonVersion: s.daemonVersion } : {}),
        ...(s.latestDaemonVersion !== undefined ? { latestDaemonVersion: s.latestDaemonVersion } : {}),
        ...(typeof s.createdAt === 'number' ? { createdAt: s.createdAt } : {}),
        isSharedIn: s.isOwner === false,
        online,
        presence,
      };
    });
}

/** Fetch live/persisted main sessions for a server on an external relay. */
export async function fetchExternalRelayServerSessions(
  origin: string,
  serverId: string,
  signal?: AbortSignal,
): Promise<ServerSessionRow[]> {
  const data = await relayApiFetch<{ sessions?: ServerSessionRow[] }>(
    origin,
    `/api/server/${encodeURIComponent(serverId)}/sessions`,
    {
      ...(signal ? { signal } : {}),
      timeoutMs: 15_000,
    },
  );
  return Array.isArray(data?.sessions) ? data.sessions : [];
}

/** Fetch sub-sessions for a server on an external relay, mapped to `SubSessionData`. */
export async function fetchExternalRelaySubSessions(
  origin: string,
  serverId: string,
  signal?: AbortSignal,
): Promise<SubSessionData[]> {
  const data = await relayApiFetch<{ subSessions?: RawSubSessionRow[] }>(
    origin,
    `/api/server/${encodeURIComponent(serverId)}/sub-sessions`,
    {
      ...(signal ? { signal } : {}),
      timeoutMs: 15_000,
    },
  );
  const rows = Array.isArray(data?.subSessions) ? data.subSessions : [];
  return rows.map((s) => ({
    id: s.id,
    serverId: s.server_id,
    type: s.type,
    runtimeType: s.runtime_type ?? getSessionRuntimeType(s.type),
    providerId: s.provider_id,
    providerSessionId: s.provider_session_id,
    shellBin: s.shell_bin,
    cwd: s.cwd,
    label: s.label,
    closedAt: s.closed_at,
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    ccSessionId: s.cc_session_id,
    geminiSessionId: s.gemini_session_id,
    parentSession: s.parent_session,
    description: s.description,
    ccPresetId: s.cc_preset_id,
    requestedModel: s.requested_model,
    activeModel: s.active_model,
    modelDisplay: s.active_model,
    effort: s.effort,
    transportConfig: (typeof s.transport_config === 'string'
      ? JSON.parse(s.transport_config)
      : (s.transport_config ?? null)) as Record<string, unknown> | null,
    ...(typeof s.updated_at === 'number' && Number.isFinite(s.updated_at)
      ? { transportConfigVersion: s.updated_at }
      : {}),
  }));
}

/** Request a short-lived WebSocket connection ticket from an external relay. */
export async function requestExternalRelayWsTicket(
  origin: string,
  serverId: string,
  signal?: AbortSignal,
): Promise<{ ticket: string }> {
  return relayApiFetch<{ ticket: string }>(origin, '/api/auth/ws-ticket', {
    method: 'POST',
    body: JSON.stringify({ serverId }),
    ...(signal ? { signal } : {}),
    timeoutMs: 15_000,
  });
}

/**
 * Resolve a relative server download path against an external relay origin when applicable.
 * Returns `''` when an explicit relay origin or relative path is invalid so callers never
 * fall back to the primary relay.
 */
export function resolveRelayDownloadUrl(origin: string | null | undefined, relativePath: string): string {
  if (isOmittedRelayOrigin(origin)) {
    return relativePath;
  }
  const normalized = normalizeRelayOrigin(origin);
  if (!normalized) return '';
  const normalizedPrimary = normalizeRelayOrigin(safeGetPrimaryBaseUrl());
  if (normalizedPrimary && normalized === normalizedPrimary) {
    return relativePath;
  }
  if (!relativePath.startsWith('/') || relativePath.startsWith('//') || relativePath.includes('\\')) {
    return '';
  }
  return `${normalized}${relativePath}`;
}
