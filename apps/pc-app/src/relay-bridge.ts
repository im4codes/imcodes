import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeServerOrigin, type ServerStore } from './servers.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_RELAY_CHANNELS = Object.freeze({
  setActiveAccount: 'imcodes:pc-relay:set-active-account',
  listSaved: 'imcodes:pc-relay:list-saved',
  addRelay: 'imcodes:pc-relay:add-relay',
  authorizeFromSession: 'imcodes:pc-relay:authorize-from-session',
  loginWithPassword: 'imcodes:pc-relay:login-with-password',
  saveApiKey: 'imcodes:pc-relay:save-api-key',
  removeCredential: 'imcodes:pc-relay:remove-credential',
  fetch: 'imcodes:pc-relay:fetch',
  cancelFetch: 'imcodes:pc-relay:cancel-fetch',
} as const);

/**
 * Local mirror of `shared/relay-bridge-errors.ts` (`apps/pc-app/tsconfig.json`
 * restricts `rootDir` to `apps/pc-app`). 1:1 parity is enforced by
 * `apps/pc-app/test/relay-bridge.test.ts`.
 */
export const RELAY_BRIDGE_ERRORS = Object.freeze({
  REQUEST_CANCELED: 'request_canceled',
  REQUEST_TIMEOUT: 'request_timeout',
  BODY_TOO_LARGE: 'body_too_large',
  MISSING_CREDENTIAL: 'missing_credential',
  MISSING_CREDENTIALS: 'missing_credentials',
  UNTRUSTED_ORIGIN: 'untrusted_origin',
  INVALID_ORIGIN: 'invalid_origin',
  INVALID_PATH: 'invalid_path',
  INVALID_METHOD: 'invalid_method',
  INVALID_BODY: 'invalid_body',
  INVALID_REQUEST_ID: 'invalid_request_id',
  UNEXPECTED_REDIRECT: 'unexpected_redirect',
  PASSWORD_CHANGE_REQUIRED: 'password_change_required',
  INVALID_LOGIN_RESPONSE: 'invalid_login_response',
  INVALID_API_KEY: 'invalid_api_key',
  NOT_SIGNED_IN: 'not_signed_in',
  UNTRUSTED_SENDER: 'untrusted_sender',
  UPLOAD_FAILED: 'upload_failed',
  LOGIN_FAILED: 'login_failed',
  VERIFY_FAILED: 'verify_failed',
  FETCH_FAILED: 'fetch_failed',
} as const);

const RELAY_CREDENTIALS_FILE = 'relay-credentials.json';
const DESKTOP_MULTI_RELAY_KEY_LABEL = 'IM.codes Desktop Multi-Relay';
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const MAX_FETCH_TIMEOUT_MS = 120_000;
const MIN_FETCH_TIMEOUT_MS = 1_000;
const MAX_RESPONSE_BODY_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_BODY_BYTES = 32 * 1024 * 1024;
const ALLOWED_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const FORBIDDEN_RENDERER_HEADERS = new Set([
  'authorization',
  'cookie',
  'host',
  'origin',
  'referer',
  'x-expected-user-id',
  'x-csrf-token',
  'content-length',
]);

export interface PcAppSafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export type PcAppFetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface StoredRelayCredentialRecord {
  apiKeyEncrypted: string;
  keyId?: string;
  userId?: string;
  username?: string;
  displayName?: string;
  stale?: boolean;
  updatedAt: number;
}

interface PersistedRelayCredentialsFile {
  version: 2;
  /** Keyed strictly by `${primaryOrigin}\0${primaryAccountUserId}\0${relayOrigin}`. */
  credentials: Record<string, StoredRelayCredentialRecord>;
}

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

export type PcAppRelayListResult =
  | { ok: true; relays: PcAppSavedRelayInfo[] }
  | { ok: false; error: string };

export type PcAppRelayAddResult =
  | { ok: true; origin: string; label?: string; addedAt: number; cspReloadRequired?: boolean }
  | { ok: false; error: string };

export type PcAppRelayAuthResult =
  | { ok: true; origin: string; userId?: string; username?: string; displayName?: string }
  | { ok: false; error: string };

export type PcAppRelayRemoveResult =
  | { ok: true }
  | { ok: false; error: string };

export type PcAppRelayFetchResult =
  | {
      ok: true;
      status: number;
      statusText: string;
      bodyText: string;
      headers: Record<string, string>;
    }
  | { ok: false; error: string };

export interface PcAppRelayBridgeDeps {
  userDataDir: string;
  store: Pick<ServerStore, 'list' | 'trustedOrigins' | 'addServer'>;
  isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean;
  safeStorage?: PcAppSafeStorageLike | null;
  netFetch?: PcAppFetchLike;
  sessionFetch?: (origin: string, url: string, init?: RequestInit) => Promise<Response>;
  getSessionCsrfCookie?: (origin: string) => Promise<string | null>;
  /** Resolve the active primary relay origin owning the current signed-in session. */
  getActivePrimaryOrigin?: () => string | null;
  /** Resolve the active primary account userId owning the current signed-in session. */
  getActivePrimaryAccountUserId?: () => string | null;
  /** Verify the active primary account userId directly against the trusted primary relay session. */
  verifyPrimaryAccountUserId?: (primaryOrigin: string) => Promise<string | null>;
  /** Notify shell when the main process verifies or clears the active primary account userId. */
  onActivePrimaryAccountChanged?: (userId: string | null) => void;
  onTrustedOriginsChanged?: (origin: string, added: boolean) => void;
}

export interface PcAppRelayBridge {
  registerIpc: (ipcMain: PcAppIpcMainLike) => void;
  unregisterIpc: (ipcMain: PcAppIpcMainLike) => void;
  setActivePrimaryAccount: (input: { userId: string | null }) => Promise<PcAppRelayRemoveResult>;
  onActiveScopeChanged: () => void;
  abortAllFetches: (reason?: string) => void;
  removeCredentialsForOrigin: (rawOrigin: string) => void;
  listSaved: () => PcAppRelayListResult;
  addRelay: (input: { url: string; label?: string }) => PcAppRelayAddResult;
  authorizeFromSession: (input: { origin: string }) => Promise<PcAppRelayAuthResult>;
  loginWithPassword: (input: { origin: string; username: string; password: string }) => Promise<PcAppRelayAuthResult>;
  saveApiKey: (input: { origin: string; apiKey: string }) => Promise<PcAppRelayAuthResult>;
  removeCredential: (input: { origin: string }) => Promise<PcAppRelayRemoveResult>;
  fetch: (input: {
    origin: string;
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    bodyBytes?: Uint8Array;
    requestId?: string;
    timeoutMs?: number;
  }) => Promise<PcAppRelayFetchResult>;
  cancelFetch: (input: { origin: string; requestId: string }) => PcAppRelayRemoveResult;
}

/**
 * Derive both HTTP(S) and WS(S) CSP source tokens for a single validated server origin.
 */
function cspSourcesForOrigin(rawOrigin: string): string[] {
  let normalized: string;
  try {
    normalized = normalizeServerOrigin(rawOrigin);
  } catch {
    return [];
  }
  const parsed = new URL(normalized);
  const wsOrigin = `${parsed.protocol === 'https:' ? 'wss:' : 'ws:'}//${parsed.host}`;
  return [normalized, wsOrigin];
}

/**
 * Append saved trusted relay origins (HTTPS/WSS, plus loopback HTTP/WS for local dev)
 * to `connect-src` and `img-src` in the main-frame CSP header so PC App renderer
 * WebSockets can connect directly to trusted secondary relays.
 */
export function appendTrustedRelayOriginsToCsp(
  cspHeader: string,
  trustedOrigins: Iterable<string>,
): string {
  const connectAdditions: string[] = [];
  const imgAdditions: string[] = [];
  const seenConnect = new Set<string>();
  const seenImg = new Set<string>();

  for (const raw of trustedOrigins) {
    const sources = cspSourcesForOrigin(raw);
    if (sources.length === 0) continue;
    const [httpOrigin, wsOrigin] = sources as [string, string];
    if (!seenConnect.has(httpOrigin)) {
      seenConnect.add(httpOrigin);
      connectAdditions.push(httpOrigin);
    }
    if (!seenConnect.has(wsOrigin)) {
      seenConnect.add(wsOrigin);
      connectAdditions.push(wsOrigin);
    }
    if (!seenImg.has(httpOrigin)) {
      seenImg.add(httpOrigin);
      imgAdditions.push(httpOrigin);
    }
  }

  if (connectAdditions.length === 0 && imgAdditions.length === 0) {
    return cspHeader;
  }

  const directives = cspHeader
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean);

  let foundConnectSrc = false;
  let foundImgSrc = false;

  const updated = directives.map((directive) => {
    const lower = directive.toLowerCase();
    if (lower === 'connect-src' || lower.startsWith('connect-src ')) {
      foundConnectSrc = true;
      const existingTokens = new Set(directive.split(/\s+/).slice(1));
      const toAdd = connectAdditions.filter((tok) => !existingTokens.has(tok));
      return toAdd.length > 0 ? `${directive} ${toAdd.join(' ')}` : directive;
    }
    if (lower === 'img-src' || lower.startsWith('img-src ')) {
      foundImgSrc = true;
      const existingTokens = new Set(directive.split(/\s+/).slice(1));
      const toAdd = imgAdditions.filter((tok) => !existingTokens.has(tok));
      return toAdd.length > 0 ? `${directive} ${toAdd.join(' ')}` : directive;
    }
    return directive;
  });

  if (!foundConnectSrc && connectAdditions.length > 0) {
    updated.push(`connect-src 'self' ${connectAdditions.join(' ')}`);
  }
  if (!foundImgSrc && imgAdditions.length > 0) {
    updated.push(`img-src 'self' data: blob: ${imgAdditions.join(' ')}`);
  }

  return updated.join('; ');
}

function makeCredentialKey(
  primaryOrigin: string,
  primaryAccountUserId: string,
  relayOrigin: string,
): string {
  return `${primaryOrigin}\0${primaryAccountUserId}\0${relayOrigin}`;
}

function parseCredentialKey(rawKey: string): {
  primaryOrigin: string;
  primaryAccountUserId: string;
  relayOrigin: string;
} | null {
  const parts = rawKey.split('\0');
  if (parts.length !== 3) return null;
  const [rawPrimary, rawUserId, rawRelay] = parts as [string, string, string];
  const primaryAccountUserId = rawUserId.trim();
  if (!primaryAccountUserId) return null;
  try {
    const primaryOrigin = normalizeServerOrigin(rawPrimary);
    const relayOrigin = normalizeServerOrigin(rawRelay);
    return { primaryOrigin, primaryAccountUserId, relayOrigin };
  } catch {
    return null;
  }
}

function emptyCredentialsFile(): PersistedRelayCredentialsFile {
  return { version: 2, credentials: {} };
}

function loadCredentialsFile(filePath: string): PersistedRelayCredentialsFile {
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return emptyCredentialsFile();
    const record = parsed as { version?: unknown; credentials?: unknown };
    // Never expose legacy unowned v1 credentials to any subsequent account.
    if (record.version !== 2) return emptyCredentialsFile();
    if (!record.credentials || typeof record.credentials !== 'object' || Array.isArray(record.credentials)) {
      return emptyCredentialsFile();
    }
    const clean: Record<string, StoredRelayCredentialRecord> = {};
    for (const [rawKey, value] of Object.entries(record.credentials as Record<string, unknown>)) {
      const parsedKey = parseCredentialKey(rawKey);
      if (!parsedKey) continue;
      if (!value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.apiKeyEncrypted !== 'string' || !entry.apiKeyEncrypted) continue;
      const canonicalKey = makeCredentialKey(
        parsedKey.primaryOrigin,
        parsedKey.primaryAccountUserId,
        parsedKey.relayOrigin,
      );
      clean[canonicalKey] = {
        apiKeyEncrypted: entry.apiKeyEncrypted,
        ...(typeof entry.keyId === 'string' && entry.keyId.trim() ? { keyId: entry.keyId.trim() } : {}),
        ...(typeof entry.userId === 'string' && entry.userId.trim() ? { userId: entry.userId.trim() } : {}),
        ...(typeof entry.username === 'string' && entry.username.trim() ? { username: entry.username.trim() } : {}),
        ...(typeof entry.displayName === 'string' && entry.displayName.trim() ? { displayName: entry.displayName.trim() } : {}),
        ...(entry.stale === true ? { stale: true } : {}),
        updatedAt: typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now(),
      };
    }
    return { version: 2, credentials: clean };
  } catch {
    return emptyCredentialsFile();
  }
}

function persistCredentialsFile(filePath: string, data: PersistedRelayCredentialsFile): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
    try { chmodSync(filePath, 0o600); } catch { /* ignore on platforms without POSIX mode */ }
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function normalizeAddedRelayUrl(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    throw new Error('Server URL cannot be empty');
  }
  return normalizeServerOrigin(trimmed);
}

/**
 * Strictly validate an `/api/...` path relative to `origin`:
 * - Must begin with `/api/` (rejects protocol-relative `//`, schemes, backslashes).
 * - Rejects `..` traversal segments before and after URL parsing.
 * - Confirms resolved URL keeps exact same `origin` and starts with `/api/`.
 */
export function validateRelayApiPath(origin: string, rawPath: string): string | null {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/api/')) return null;
  if (rawPath.startsWith('//') || rawPath.includes('\\') || rawPath.includes('\0')) return null;
  if (/[\r\n]/.test(rawPath)) return null;
  const pathPart = rawPath.split(/[?#]/, 1)[0] ?? '';
  const decodedSegments = pathPart.split('/');
  for (const seg of decodedSegments) {
    if (seg === '..' || seg === '.') return null;
    try {
      const dec = decodeURIComponent(seg);
      if (dec === '..' || dec === '.' || dec.includes('/') || dec.includes('\\')) return null;
    } catch {
      return null;
    }
  }
  let resolved: URL;
  try {
    resolved = new URL(rawPath, origin);
  } catch {
    return null;
  }
  if (resolved.origin !== origin) return null;
  if (!resolved.pathname.startsWith('/api/')) return null;
  return `${resolved.pathname}${resolved.search}`;
}

function sanitizeOutgoingHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') continue;
    const lower = k.trim().toLowerCase();
    if (!lower || FORBIDDEN_RENDERER_HEADERS.has(lower)) continue;
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue;
    out[k.trim()] = v;
  }
  return out;
}

function parseUserProfile(json: unknown): { userId?: string; username?: string; displayName?: string } {
  if (!json || typeof json !== 'object') return {};
  const rec = json as Record<string, unknown>;
  const userId = typeof rec.id === 'string' && rec.id.trim()
    ? rec.id.trim()
    : (typeof rec.userId === 'string' && rec.userId.trim() ? rec.userId.trim() : undefined);
  const username = typeof rec.username === 'string' && rec.username.trim() ? rec.username.trim() : undefined;
  const rawDisplay = typeof rec.displayName === 'string'
    ? rec.displayName
    : (typeof rec.display_name === 'string' ? rec.display_name : undefined);
  const displayName = rawDisplay && rawDisplay.trim() ? rawDisplay.trim() : undefined;
  return {
    ...(userId ? { userId } : {}),
    ...(username ? { username } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

function normalizeMethod(raw: unknown): string | null {
  if (raw === undefined || raw === null) return 'GET';
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return ALLOWED_HTTP_METHODS.has(upper) ? upper : null;
}

async function readBoundedResponseTextWithAbort(
  response: Response,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new Error(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT);
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT).catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        if (signal.aborted) {
          await reader.cancel(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT).catch(() => {});
          throw new Error(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT);
        }
        const readPromise = reader.read();
        const { done, value } = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
          const abortReject = () => reject(new Error(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT));
          if (signal.aborted) {
            abortReject();
            return;
          }
          signal.addEventListener('abort', abortReject, { once: true });
          readPromise.then(
            (res) => {
              signal.removeEventListener('abort', abortReject);
              resolve(res);
            },
            (err) => {
              signal.removeEventListener('abort', abortReject);
              reject(err);
            },
          );
        });
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > MAX_RESPONSE_BODY_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('response_too_large');
          }
          chunks.push(value);
        }
      }
      return Buffer.concat(chunks, total).toString('utf8');
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
  const textPromise = response.text();
  const text = await new Promise<string>((resolve, reject) => {
    const onAbort = () => reject(new Error(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    textPromise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BODY_BYTES) {
    throw new Error('response_too_large');
  }
  return text;
}

function extractResponseHeaders(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === 'set-cookie' || lower === 'set-cookie2') return;
    out[lower] = value;
  });
  return out;
}

function clampTimeoutMs(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_FETCH_TIMEOUT_MS;
  return Math.max(MIN_FETCH_TIMEOUT_MS, Math.min(MAX_FETCH_TIMEOUT_MS, Math.round(raw)));
}

async function fetchAndReadBoundedText(
  fetcher: PcAppFetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  options?: {
    skipBody?: boolean;
    skipBodyOnRedirect?: boolean;
    skipBodyOnAuthError?: boolean;
    externalController?: AbortController;
  },
): Promise<{ response: Response; bodyText: string }> {
  const controller = options?.externalController ?? new AbortController();
  const abortErrorMessage = () => (
    controller.signal.reason === RELAY_BRIDGE_ERRORS.REQUEST_CANCELED
      ? RELAY_BRIDGE_ERRORS.REQUEST_CANCELED
      : RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT
  );
  const timer = setTimeout(() => controller.abort(RELAY_BRIDGE_ERRORS.REQUEST_TIMEOUT), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const fetchPromise = fetcher(url, { ...init, redirect: 'manual', signal: controller.signal });
    const response = await new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(new Error(abortErrorMessage()));
      if (controller.signal.aborted) {
        onAbort();
        return;
      }
      controller.signal.addEventListener('abort', onAbort, { once: true });
      fetchPromise.then(
        (res) => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve(res);
        },
        (err) => {
          controller.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
    if (options?.skipBody) {
      return { response, bodyText: '' };
    }
    if (options?.skipBodyOnRedirect && response.status >= 300 && response.status < 400) {
      return { response, bodyText: '' };
    }
    if (options?.skipBodyOnAuthError && (response.status === 401 || response.status === 403)) {
      return { response, bodyText: '' };
    }
    const bodyText = await readBoundedResponseTextWithAbort(response, controller.signal);
    return { response, bodyText };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create the Electron main-process multi-relay credential & HTTP proxy bridge.
 * Renderer never receives raw API keys and can only communicate with origins in
 * `store.trustedOrigins()` over validated `/api/...` paths.
 */
export function createPcAppRelayBridge(deps: PcAppRelayBridgeDeps): PcAppRelayBridge {
  const filePath = path.join(deps.userDataDir, RELAY_CREDENTIALS_FILE);
  const netFetch: PcAppFetchLike = deps.netFetch ?? ((input, init) => globalThis.fetch(input, init));
  let state = loadCredentialsFile(filePath);
  const inFlightFetches = new Map<string, { credKey: string; origin: string; controller: AbortController }>();
  const epochByKey = new Map<string, number>();
  const originEpoch = new Map<string, number>();
  let globalScopeEpoch = 0;
  let verifyAccountSeq = 0;
  let internalPrimaryAccountUserId: string | null = null;
  let lastObservedScopeKey: string | null = null;

  const bumpKeyEpoch = (credKey: string): number => {
    const next = (epochByKey.get(credKey) ?? 0) + 1;
    epochByKey.set(credKey, next);
    return next;
  };

  const getKeyEpoch = (credKey: string): number => epochByKey.get(credKey) ?? 0;

  const bumpOriginEpoch = (origin: string): number => {
    const next = (originEpoch.get(origin) ?? 0) + 1;
    originEpoch.set(origin, next);
    return next;
  };

  const getOriginEpoch = (origin: string): number => originEpoch.get(origin) ?? 0;

  const abortFetchesMatching = (
    predicate: (entry: { credKey: string; origin: string; controller: AbortController }) => boolean,
    reason: string = RELAY_BRIDGE_ERRORS.REQUEST_CANCELED,
  ): void => {
    for (const [mapKey, entry] of inFlightFetches.entries()) {
      if (!predicate(entry)) continue;
      inFlightFetches.delete(mapKey);
      entry.controller.abort(reason);
    }
  };

  const abortAllFetches = (reason: string = RELAY_BRIDGE_ERRORS.REQUEST_CANCELED): void => {
    abortFetchesMatching(() => true, reason);
  };

  const resolveActiveScope = (): {
    primaryOrigin: string;
    primaryAccountUserId: string;
    scopeKey: string;
  } | null => {
    const rawPrimary = deps.getActivePrimaryOrigin?.() ?? null;
    const rawAccount = deps.getActivePrimaryAccountUserId
      ? deps.getActivePrimaryAccountUserId()
      : internalPrimaryAccountUserId;
    const accountUserId = typeof rawAccount === 'string' ? rawAccount.trim() : '';
    if (!rawPrimary || !accountUserId) {
      if (lastObservedScopeKey !== null) {
        lastObservedScopeKey = null;
        globalScopeEpoch += 1;
        abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
      }
      return null;
    }
    let primaryOrigin: string;
    try {
      primaryOrigin = normalizeServerOrigin(rawPrimary);
    } catch {
      if (lastObservedScopeKey !== null) {
        lastObservedScopeKey = null;
        globalScopeEpoch += 1;
        abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
      }
      return null;
    }
    const scopeKey = `${primaryOrigin}\0${accountUserId}`;
    if (lastObservedScopeKey !== scopeKey) {
      lastObservedScopeKey = scopeKey;
      globalScopeEpoch += 1;
      abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
    }
    return { primaryOrigin, primaryAccountUserId: accountUserId, scopeKey };
  };

  const onActiveScopeChanged = (): void => {
    verifyAccountSeq += 1;
    globalScopeEpoch += 1;
    lastObservedScopeKey = null;
    abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
  };

  const verifyPrimarySessionUserId = async (primaryOrigin: string): Promise<string | null> => {
    if (deps.verifyPrimaryAccountUserId) {
      const verified = await deps.verifyPrimaryAccountUserId(primaryOrigin);
      return typeof verified === 'string' && verified.trim() ? verified.trim() : null;
    }
    if (!deps.sessionFetch) {
      return null;
    }
    const { response: meRes, bodyText: meText } = await fetchAndReadBoundedText(
      (url, init) => deps.sessionFetch!(primaryOrigin, url, init),
      `${primaryOrigin}/api/auth/user/me`,
      {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      },
      DEFAULT_FETCH_TIMEOUT_MS,
      { skipBodyOnRedirect: true, skipBodyOnAuthError: true },
    );
    if (!meRes.ok || (meRes.status >= 300 && meRes.status < 400)) {
      return null;
    }
    const profile = parseUserProfile(JSON.parse(meText) as unknown);
    return profile.userId?.trim() || null;
  };

  const setActivePrimaryAccount = async (input: { userId: string | null }): Promise<PcAppRelayRemoveResult> => {
    const reportedUserId = typeof input?.userId === 'string' && input.userId.trim()
      ? input.userId.trim()
      : null;
    const prevUserId = deps.getActivePrimaryAccountUserId
      ? (deps.getActivePrimaryAccountUserId() ?? null)
      : internalPrimaryAccountUserId;
    const myVerifySeq = ++verifyAccountSeq;

    if (!reportedUserId) {
      internalPrimaryAccountUserId = null;
      if (prevUserId !== null) {
        globalScopeEpoch += 1;
        lastObservedScopeKey = null;
        abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
        deps.onActivePrimaryAccountChanged?.(null);
      }
      return { ok: true };
    }

    const rawPrimary = deps.getActivePrimaryOrigin?.() ?? null;
    let primaryOrigin: string | null = null;
    if (rawPrimary) {
      try {
        primaryOrigin = normalizeServerOrigin(rawPrimary);
      } catch {
        primaryOrigin = null;
      }
    }
    if (!primaryOrigin || !deps.store.trustedOrigins().has(primaryOrigin)) {
      internalPrimaryAccountUserId = null;
      if (prevUserId !== null) {
        globalScopeEpoch += 1;
        lastObservedScopeKey = null;
        abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
        deps.onActivePrimaryAccountChanged?.(null);
      }
      return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
    }

    // Fail closed immediately while switching away from a previous account.
    if (prevUserId !== reportedUserId && prevUserId !== null) {
      internalPrimaryAccountUserId = null;
      globalScopeEpoch += 1;
      lastObservedScopeKey = null;
      abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
      deps.onActivePrimaryAccountChanged?.(null);
    }

    const startScopeEpoch = globalScopeEpoch;
    const startOriginEpoch = getOriginEpoch(primaryOrigin);
    let verifiedUserId: string | null = null;
    try {
      verifiedUserId = await verifyPrimarySessionUserId(primaryOrigin);
    } catch {
      verifiedUserId = null;
    }

    let currentPrimary: string | null = null;
    const rawCurrentPrimary = deps.getActivePrimaryOrigin?.() ?? null;
    if (rawCurrentPrimary) {
      try {
        currentPrimary = normalizeServerOrigin(rawCurrentPrimary);
      } catch {
        currentPrimary = null;
      }
    }
    if (
      myVerifySeq !== verifyAccountSeq
      || globalScopeEpoch !== startScopeEpoch
      || getOriginEpoch(primaryOrigin) !== startOriginEpoch
      || currentPrimary !== primaryOrigin
      || !deps.store.trustedOrigins().has(primaryOrigin)
    ) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
    }

    if (!verifiedUserId || verifiedUserId !== reportedUserId) {
      internalPrimaryAccountUserId = null;
      const latestUserId = deps.getActivePrimaryAccountUserId
        ? (deps.getActivePrimaryAccountUserId() ?? null)
        : null;
      if (latestUserId !== null || (prevUserId !== null && prevUserId === reportedUserId)) {
        globalScopeEpoch += 1;
        lastObservedScopeKey = null;
        abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
        deps.onActivePrimaryAccountChanged?.(null);
      }
      return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
    }

    const effectiveBeforeCommit = deps.getActivePrimaryAccountUserId
      ? (deps.getActivePrimaryAccountUserId() ?? null)
      : internalPrimaryAccountUserId;
    internalPrimaryAccountUserId = verifiedUserId;
    if (effectiveBeforeCommit !== verifiedUserId) {
      globalScopeEpoch += 1;
      lastObservedScopeKey = null;
      abortAllFetches(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
      deps.onActivePrimaryAccountChanged?.(verifiedUserId);
    }
    return { ok: true };
  };

  const removeCredentialsForOrigin = (rawOrigin: string): void => {
    let targetOrigin: string;
    try {
      targetOrigin = normalizeServerOrigin(rawOrigin);
    } catch {
      return;
    }
    // Always bump origin epoch even when no credential has been persisted yet,
    // so in-flight first-time save/login/authorize writes cannot resurrect after remove + re-add.
    bumpOriginEpoch(targetOrigin);
    const rawPrimary = deps.getActivePrimaryOrigin?.() ?? null;
    if (rawPrimary) {
      try {
        if (normalizeServerOrigin(rawPrimary) === targetOrigin) {
          verifyAccountSeq += 1;
        }
      } catch { /* ignore */ }
    }
    let changed = false;
    const nextCredentials: Record<string, StoredRelayCredentialRecord> = { ...state.credentials };
    for (const key of Object.keys(nextCredentials)) {
      const parsed = parseCredentialKey(key);
      if (!parsed || (parsed.relayOrigin !== targetOrigin && parsed.primaryOrigin !== targetOrigin)) continue;
      delete nextCredentials[key];
      bumpKeyEpoch(key);
      changed = true;
    }
    abortFetchesMatching(
      (entry) => entry.origin === targetOrigin || parseCredentialKey(entry.credKey)?.primaryOrigin === targetOrigin,
      RELAY_BRIDGE_ERRORS.REQUEST_CANCELED,
    );
    if (changed) {
      state = { version: 2, credentials: nextCredentials };
      try { persistCredentialsFile(filePath, state); } catch { /* ignore */ }
    }
  };

  const requireActiveScope = (): {
    ok: true;
    primaryOrigin: string;
    primaryAccountUserId: string;
    scopeKey: string;
  } | { ok: false; error: string } => {
    const scope = resolveActiveScope();
    if (!scope) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
    }
    return { ok: true, ...scope };
  };

  const captureWriteGuard = (
    credKey: string,
    scope: { primaryOrigin: string; scopeKey: string },
    relayOrigin: string,
  ) => ({
    credKey,
    keyEpoch: getKeyEpoch(credKey),
    relayOrigin,
    relayOriginEpoch: getOriginEpoch(relayOrigin),
    primaryOrigin: scope.primaryOrigin,
    primaryOriginEpoch: getOriginEpoch(scope.primaryOrigin),
    scopeEpoch: globalScopeEpoch,
    scopeKey: scope.scopeKey,
  });

  const isWriteStillValid = (expected: {
    credKey: string;
    keyEpoch: number;
    relayOrigin: string;
    relayOriginEpoch: number;
    primaryOrigin: string;
    primaryOriginEpoch: number;
    scopeEpoch: number;
    scopeKey: string;
  }): boolean => {
    if (globalScopeEpoch !== expected.scopeEpoch) return false;
    if (getKeyEpoch(expected.credKey) !== expected.keyEpoch) return false;
    if (getOriginEpoch(expected.relayOrigin) !== expected.relayOriginEpoch) return false;
    if (getOriginEpoch(expected.primaryOrigin) !== expected.primaryOriginEpoch) return false;
    if (!deps.store.trustedOrigins().has(expected.relayOrigin)) return false;
    const current = resolveActiveScope();
    return Boolean(current && current.scopeKey === expected.scopeKey);
  };

  const requireTrustedOrigin = (rawOrigin: unknown): { ok: true; origin: string } | { ok: false; error: string } => {
    if (typeof rawOrigin !== 'string' || !rawOrigin.trim()) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_ORIGIN };
    }
    let origin: string;
    try {
      origin = normalizeServerOrigin(rawOrigin);
    } catch {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_ORIGIN };
    }
    if (!deps.store.trustedOrigins().has(origin)) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.UNTRUSTED_ORIGIN };
    }
    return { ok: true, origin };
  };

  const encryptApiKey = (apiKey: string): { ok: true; encrypted: string } | { ok: false; error: string } => {
    if (!deps.safeStorage || !deps.safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'safe_storage_unavailable' };
    }
    try {
      return { ok: true, encrypted: deps.safeStorage.encryptString(apiKey).toString('base64') };
    } catch {
      return { ok: false, error: 'safe_storage_encrypt_failed' };
    }
  };

  const decryptApiKey = (encryptedBase64: string): { ok: true; apiKey: string } | { ok: false; error: string } => {
    if (!deps.safeStorage || !deps.safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'safe_storage_unavailable' };
    }
    try {
      const apiKey = deps.safeStorage.decryptString(Buffer.from(encryptedBase64, 'base64'));
      return apiKey ? { ok: true, apiKey } : { ok: false, error: 'credential_corrupt' };
    } catch {
      return { ok: false, error: 'safe_storage_decrypt_failed' };
    }
  };

  const saveCredentialRecord = (credKey: string, record: {
    apiKey: string;
    keyId?: string;
    userId?: string;
    username?: string;
    displayName?: string;
  }): { ok: true } | { ok: false; error: string } => {
    const enc = encryptApiKey(record.apiKey);
    if (!enc.ok) return enc;
    bumpKeyEpoch(credKey);
    state = {
      version: 2,
      credentials: {
        ...state.credentials,
        [credKey]: {
          apiKeyEncrypted: enc.encrypted,
          ...(record.keyId ? { keyId: record.keyId } : {}),
          ...(record.userId ? { userId: record.userId } : {}),
          ...(record.username ? { username: record.username } : {}),
          ...(record.displayName ? { displayName: record.displayName } : {}),
          stale: false,
          updatedAt: Date.now(),
        },
      },
    };
    persistCredentialsFile(filePath, state);
    return { ok: true };
  };

  const listSaved = (): PcAppRelayListResult => {
    const scope = resolveActiveScope();
    if (!scope) {
      return { ok: true, relays: [] };
    }
    const relays: PcAppSavedRelayInfo[] = deps.store.list().map((srv) => {
      const key = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, srv.origin);
      const cred = state.credentials[key];
      return {
        origin: srv.origin,
        ...(srv.label ? { label: srv.label } : {}),
        addedAt: srv.addedAt,
        hasCredential: Boolean(cred),
        ...(cred?.userId ? { userId: cred.userId } : {}),
        ...(cred?.username ? { username: cred.username } : {}),
        ...(cred?.displayName ? { displayName: cred.displayName } : {}),
        ...(cred?.stale ? { stale: true } : {}),
      };
    });
    return { ok: true, relays };
  };

  const addRelay = (input: { url: string; label?: string }): PcAppRelayAddResult => {
    try {
      const origin = normalizeAddedRelayUrl(input?.url);
      const wasTrusted = deps.store.trustedOrigins().has(origin);
      const saved = deps.store.addServer(origin, input?.label);
      deps.onTrustedOriginsChanged?.(saved.origin, !wasTrusted);
      return {
        ok: true,
        origin: saved.origin,
        ...(saved.label ? { label: saved.label } : {}),
        addedAt: saved.addedAt,
        cspReloadRequired: !wasTrusted,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'invalid_url' };
    }
  };

  const authorizeFromSession = async (input: { origin: string }): Promise<PcAppRelayAuthResult> => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const { origin } = checked;
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, origin);
    const writeGuard = captureWriteGuard(credKey, scope, origin);
    if (!deps.sessionFetch) {
      return { ok: false, error: 'session_fetch_unavailable' };
    }
    if (!deps.safeStorage || !deps.safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'safe_storage_unavailable' };
    }
    const sessionFetcher: PcAppFetchLike = (url, init) => deps.sessionFetch!(origin, url, init);
    try {
      const { response: meRes, bodyText: meText } = await fetchAndReadBoundedText(
        sessionFetcher,
        `${origin}/api/auth/user/me`,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        DEFAULT_FETCH_TIMEOUT_MS,
        { skipBodyOnRedirect: true, skipBodyOnAuthError: true },
      );
      if (meRes.status === 401 || meRes.status === 403 || (meRes.status >= 300 && meRes.status < 400)) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
      }
      if (!meRes.ok) {
        return { ok: false, error: `http_${meRes.status}` };
      }
      const meJson = JSON.parse(meText) as unknown;
      const profile = parseUserProfile(meJson);
      if (!profile.userId) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
      }

      const csrfToken = await deps.getSessionCsrfCookie?.(origin).catch(() => null);
      if (!isWriteStillValid(writeGuard)) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
      }
      const keyHeaders: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Expected-User-Id': profile.userId,
        ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      };
      const { response: keyRes, bodyText: keyText } = await fetchAndReadBoundedText(
        sessionFetcher,
        `${origin}/api/auth/user/me/keys`,
        {
          method: 'POST',
          headers: keyHeaders,
          body: JSON.stringify({ label: DESKTOP_MULTI_RELAY_KEY_LABEL }),
        },
        DEFAULT_FETCH_TIMEOUT_MS,
        { skipBodyOnRedirect: true, skipBodyOnAuthError: true },
      );
      if (keyRes.status === 401 || keyRes.status === 403) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.NOT_SIGNED_IN };
      }
      if (!keyRes.ok) {
        return { ok: false, error: `http_${keyRes.status}` };
      }
      const keyJson = JSON.parse(keyText) as { id?: unknown; apiKey?: unknown };
      const apiKey = typeof keyJson.apiKey === 'string' ? keyJson.apiKey.trim() : '';
      const keyId = typeof keyJson.id === 'string' ? keyJson.id.trim() : undefined;
      if (!apiKey) {
        return { ok: false, error: 'invalid_key_response' };
      }
      if (!isWriteStillValid(writeGuard)) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
      }
      const saved = saveCredentialRecord(credKey, { apiKey, keyId, ...profile });
      if (!saved.ok) return saved;
      return { ok: true, origin, ...profile };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'authorize_failed' };
    }
  };

  const loginWithPassword = async (input: {
    origin: string;
    username: string;
    password: string;
  }): Promise<PcAppRelayAuthResult> => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const { origin } = checked;
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, origin);
    const writeGuard = captureWriteGuard(credKey, scope, origin);
    const username = typeof input?.username === 'string' ? input.username.trim() : '';
    const password = typeof input?.password === 'string' ? input.password : '';
    if (!username || !password) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.MISSING_CREDENTIALS };
    }
    if (!deps.safeStorage || !deps.safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'safe_storage_unavailable' };
    }
    try {
      const { response: loginRes, bodyText: loginText } = await fetchAndReadBoundedText(
        netFetch,
        `${origin}/api/auth/password/login`,
        {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password, native: true }),
        },
        DEFAULT_FETCH_TIMEOUT_MS,
        { skipBodyOnRedirect: true },
      );
      if (loginRes.status >= 300 && loginRes.status < 400) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT };
      }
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
        return { ok: false, error: RELAY_BRIDGE_ERRORS.PASSWORD_CHANGE_REQUIRED };
      }
      const apiKey = typeof loginJson.apiKey === 'string' ? loginJson.apiKey.trim() : '';
      const keyId = typeof loginJson.keyId === 'string' ? loginJson.keyId.trim() : undefined;
      if (!apiKey) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_LOGIN_RESPONSE };
      }

      let profile: { userId?: string; username?: string; displayName?: string } = {
        ...(typeof loginJson.userId === 'string' && loginJson.userId.trim() ? { userId: loginJson.userId.trim() } : {}),
        username,
      };
      try {
        const { response: meRes, bodyText: meText } = await fetchAndReadBoundedText(
          netFetch,
          `${origin}/api/auth/user/me`,
          {
            method: 'GET',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
          },
          DEFAULT_FETCH_TIMEOUT_MS,
          { skipBodyOnRedirect: true, skipBodyOnAuthError: true },
        );
        if (meRes.ok) {
          const fetched = parseUserProfile(JSON.parse(meText));
          profile = { ...profile, ...fetched };
        }
      } catch {
        // Keep login-supplied userId/username if profile enrichment fails transiently.
      }

      if (!isWriteStillValid(writeGuard)) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
      }
      const saved = saveCredentialRecord(credKey, { apiKey, keyId, ...profile });
      if (!saved.ok) return saved;
      return { ok: true, origin, ...profile };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : RELAY_BRIDGE_ERRORS.LOGIN_FAILED };
    }
  };

  const saveApiKey = async (input: { origin: string; apiKey: string }): Promise<PcAppRelayAuthResult> => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const { origin } = checked;
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, origin);
    const writeGuard = captureWriteGuard(credKey, scope, origin);
    const apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_API_KEY };
    }
    if (!deps.safeStorage || !deps.safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'safe_storage_unavailable' };
    }
    try {
      const { response: meRes, bodyText: meText } = await fetchAndReadBoundedText(
        netFetch,
        `${origin}/api/auth/user/me`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
        },
        DEFAULT_FETCH_TIMEOUT_MS,
        { skipBodyOnRedirect: true, skipBodyOnAuthError: true },
      );
      if (meRes.status >= 300 && meRes.status < 400) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT };
      }
      if (meRes.status === 401 || meRes.status === 403) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_API_KEY };
      }
      if (!meRes.ok) {
        return { ok: false, error: `http_${meRes.status}` };
      }
      const profile = parseUserProfile(JSON.parse(meText));
      if (!profile.userId) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_API_KEY };
      }
      if (!isWriteStillValid(writeGuard)) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.REQUEST_CANCELED };
      }
      const saved = saveCredentialRecord(credKey, { apiKey, ...profile });
      if (!saved.ok) return saved;
      return { ok: true, origin, ...profile };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : RELAY_BRIDGE_ERRORS.VERIFY_FAILED };
    }
  };

  const removeCredential = async (input: { origin: string }): Promise<PcAppRelayRemoveResult> => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const { origin } = checked;
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, origin);
    bumpKeyEpoch(credKey);
    abortFetchesMatching((entry) => entry.credKey === credKey, RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
    const existing = state.credentials[credKey];
    if (!existing) return { ok: true };

    const nextCredentials = { ...state.credentials };
    delete nextCredentials[credKey];
    state = { version: 2, credentials: nextCredentials };
    persistCredentialsFile(filePath, state);

    if (existing.keyId) {
      const dec = decryptApiKey(existing.apiKeyEncrypted);
      if (dec.ok) {
        await fetchAndReadBoundedText(
          netFetch,
          `${origin}/api/auth/user/me/keys/${encodeURIComponent(existing.keyId)}`,
          {
            method: 'DELETE',
            headers: {
              Accept: 'application/json',
              Authorization: `Bearer ${dec.apiKey}`,
              ...(existing.userId ? { 'X-Expected-User-Id': existing.userId } : {}),
            },
          },
          5_000,
          { skipBody: true },
        ).catch(() => {});
      }
    }
    return { ok: true };
  };

  const relayFetch = async (input: {
    origin: string;
    path: string;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    bodyBytes?: Uint8Array;
    requestId?: string;
    timeoutMs?: number;
  }): Promise<PcAppRelayFetchResult> => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const { origin } = checked;
    const safePath = validateRelayApiPath(origin, input?.path);
    if (!safePath) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_PATH };
    }
    const method = normalizeMethod(input?.method);
    if (!method) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_METHOD };
    }
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, origin);
    const cred = state.credentials[credKey];
    if (!cred) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.MISSING_CREDENTIAL };
    }
    const dec = decryptApiKey(cred.apiKeyEncrypted);
    if (!dec.ok) return dec;

    const canHaveBody = method !== 'GET' && method !== 'HEAD';
    if (canHaveBody && input?.body !== undefined && input?.bodyBytes !== undefined) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_BODY };
    }
    let body: RequestInit['body'];
    if (canHaveBody && input?.bodyBytes !== undefined) {
      const rawBytes = input.bodyBytes;
      const isUint8 = rawBytes instanceof Uint8Array
        || Object.prototype.toString.call(rawBytes) === '[object Uint8Array]';
      if (!isUint8) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_BODY };
      }
      if (rawBytes.byteLength > MAX_UPLOAD_BODY_BYTES) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.BODY_TOO_LARGE };
      }
      body = Uint8Array.from(rawBytes);
    } else if (canHaveBody && input?.body !== undefined) {
      if (typeof input.body !== 'string') {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_BODY };
      }
      body = input.body;
    }

    const requestId = typeof input?.requestId === 'string' && input.requestId.trim().length > 0 && input.requestId.trim().length <= 128
      ? input.requestId.trim()
      : null;
    const externalController = new AbortController();
    const inFlightKey = requestId ? `${credKey}\0${requestId}` : `${credKey}\0__auto__:${randomUUID()}`;
    const prev = inFlightFetches.get(inFlightKey);
    if (prev) prev.controller.abort(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
    inFlightFetches.set(inFlightKey, { credKey, origin, controller: externalController });
    const writeGuard = captureWriteGuard(credKey, scope, origin);

    const headers: Record<string, string> = {
      ...sanitizeOutgoingHeaders(input?.headers),
      Authorization: `Bearer ${dec.apiKey}`,
      ...(cred.userId ? { 'X-Expected-User-Id': cred.userId } : {}),
    };
    try {
      const { response, bodyText } = await fetchAndReadBoundedText(
        netFetch,
        `${origin}${safePath}`,
        {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
        },
        clampTimeoutMs(input?.timeoutMs),
        {
          skipBody: method === 'HEAD',
          skipBodyOnRedirect: true,
          externalController,
        },
      );
      if (response.status >= 300 && response.status < 400) {
        return { ok: false, error: RELAY_BRIDGE_ERRORS.UNEXPECTED_REDIRECT };
      }
      if (
        response.status === 401
        && isWriteStillValid(writeGuard)
        && state.credentials[credKey] === cred
        && !cred.stale
      ) {
        state = {
          version: 2,
          credentials: {
            ...state.credentials,
            [credKey]: { ...cred, stale: true },
          },
        };
        try { persistCredentialsFile(filePath, state); } catch { /* ignore */ }
      }
      return {
        ok: true,
        status: response.status,
        statusText: response.statusText,
        bodyText,
        headers: extractResponseHeaders(response),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : RELAY_BRIDGE_ERRORS.FETCH_FAILED };
    } finally {
      if (inFlightFetches.get(inFlightKey)?.controller === externalController) {
        inFlightFetches.delete(inFlightKey);
      }
    }
  };

  const cancelFetch = (input: { origin: string; requestId: string }): PcAppRelayRemoveResult => {
    const scope = requireActiveScope();
    if (!scope.ok) return scope;
    const checked = requireTrustedOrigin(input?.origin);
    if (!checked.ok) return checked;
    const requestId = typeof input?.requestId === 'string' ? input.requestId.trim() : '';
    if (!requestId || requestId.length > 128) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.INVALID_REQUEST_ID };
    }
    const credKey = makeCredentialKey(scope.primaryOrigin, scope.primaryAccountUserId, checked.origin);
    const key = `${credKey}\0${requestId}`;
    const active = inFlightFetches.get(key);
    if (active && active.credKey === credKey) {
      inFlightFetches.delete(key);
      active.controller.abort(RELAY_BRIDGE_ERRORS.REQUEST_CANCELED);
    }
    return { ok: true };
  };

  const guard = <TArgs, TRes extends { ok: false; error: string } | { ok: true }>(
    fn: (args: TArgs) => TRes | Promise<TRes>,
  ) => async (event: PcAppIpcInvokeEventLike, args: unknown): Promise<TRes | { ok: false; error: string }> => {
    if (!deps.isTrustedSender(event)) {
      return { ok: false, error: RELAY_BRIDGE_ERRORS.UNTRUSTED_SENDER };
    }
    return fn(args as TArgs);
  };

  const registerIpc = (ipcMain: PcAppIpcMainLike): void => {
    unregisterIpc(ipcMain);
    ipcMain.handle(PC_APP_RELAY_CHANNELS.setActiveAccount, guard((args: { userId: string | null }) => setActivePrimaryAccount(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.listSaved, guard(() => listSaved()));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.addRelay, guard((args: { url: string; label?: string }) => addRelay(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.authorizeFromSession, guard((args: { origin: string }) => authorizeFromSession(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.loginWithPassword, guard((args: { origin: string; username: string; password: string }) => loginWithPassword(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.saveApiKey, guard((args: { origin: string; apiKey: string }) => saveApiKey(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.removeCredential, guard((args: { origin: string }) => removeCredential(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.fetch, guard((args: {
      origin: string;
      path: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      bodyBytes?: Uint8Array;
      requestId?: string;
      timeoutMs?: number;
    }) => relayFetch(args)));
    ipcMain.handle(PC_APP_RELAY_CHANNELS.cancelFetch, guard((args: {
      origin: string;
      requestId: string;
    }) => cancelFetch(args)));
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    for (const channel of Object.values(PC_APP_RELAY_CHANNELS)) {
      ipcMain.removeHandler?.(channel);
    }
  };

  return {
    registerIpc,
    unregisterIpc,
    setActivePrimaryAccount,
    onActiveScopeChanged,
    abortAllFetches,
    removeCredentialsForOrigin,
    listSaved,
    addRelay,
    authorizeFromSession,
    loginWithPassword,
    saveApiKey,
    removeCredential,
    fetch: relayFetch,
    cancelFetch,
  };
}
