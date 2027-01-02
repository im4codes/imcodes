import { getNativeStartupRequests } from './native-startup-requests.js';
import { clearLocalPreviewBookmarksCache } from './local-preview-bookmarks-cache.js';
import {
  DOWNLOAD_TRANSFER_ROUTE,
  DOWNLOAD_TRANSFER_STATUS,
  abortDownloadCommit,
  beginDownloadCommit,
  beginDownloadTransfer,
  isDownloadTransferPaused,
  reportR2Preparation,
  reportDownloadTransferProgress,
  trackDownloadTransferAttempt,
  updateDownloadTransfer,
  setDownloadTransferRetry,
  setDownloadTransferSavedFile,
  completeDownloadTransfer,
  failDownloadTransfer,
} from './download-transfer-store.js';
import {
  DirectFileTransferFailure,
  selectPreviewDownloadDestination,
  isFileUploadCanceled,
  isFileSystemAbortError,
  isQuotaOrCapacityError,
  isFileSystemAccessRefusalError,
  isPcAppDownloadDestination,
  type DirectPreviewDownloadDestination,
  type FileSystemWritableFileStreamLike,
} from './download-destination.js';
import { DIRECT_FILE_TRANSFER_ERROR } from '@shared/direct-file-transfer.js';
import type { OfficeEngine } from '@shared/office-engine.js';
import { savedDownloadFileHandle } from './download-file-actions.js';
import { writeDownloadDestinationWithFallback } from './download-destination-write.js';
// background-transfer-keepalive.ts has zero top-level @capacitor/core imports (preserve globalThis.Capacitor)
// and keeps uploadFile synchronous on tick 0 so XHR + AbortSignal initialize before returning.
import { withBackgroundTransferKeepAlive } from './background-transfer-keepalive.js';
import {
  createUploadLifecycleRecoveryState,
  getUploadBackgroundEpoch,
  recoverUploadFromLifecycleIfNeeded,
} from './upload-suspend-wait.js';
import { FILE_RELAY_MODE, R2_RELAY_API, R2_RELAY_PHASE, R2_RELAY_ERROR, type R2RelayProgress, type R2RelayReady } from '@shared/r2-relay.js';
import { FS_GENERIC_ERROR_CODES } from '@shared/fs-error-codes.js';
import { EXTERNAL_RELAY_BRIDGE_ERRORS } from '@shared/relay-bridge-errors.js';
import {
  isServerHttpFileRelayEnabled,
  isServerR2RelayEnabled,
  readFileRelayMode,
  setFileRelayUser,
  setServerHttpFileRelayEnabled,
} from './r2-relay-preference.js';
import { httpFileRelayDisabledBody, isHttpFileRelayDisabledError } from './upload-error.js';
export { isHttpFileRelayDisabledError, isServerHttpFileRelayEnabled, setServerHttpFileRelayEnabled };
import { executeResumableR2Upload, hasSavedR2MultipartUpload, type R2ResumableUploadDeps, type R2UploadPhase } from './r2-resumable-upload.js';
import { materializeBlob } from './util/blob-materialize.js';
import {
  registerVoiceHotwordsSyncClient,
  setVoiceHotwordsAuthScope,
  type VoiceHotwordsSyncRequestOptions,
} from './voice-hotwords.js';
import {
  VOICE_HOTWORDS_API_PATH,
  type VoiceHotwordsPutRequest,
  type VoiceHotwordsPutResponse,
  type VoiceHotwordsSyncRecord,
} from '@shared/voice-hotwords.js';
/**
 * Fetch wrapper with cookie-based auth for the IM.codes API.
 * Credentials are sent automatically via HttpOnly cookie.
 * CSRF token is read from cookie and sent as X-CSRF-Token.
 */

import { COOKIE_SESSION, COOKIE_CSRF, HEADER_CSRF } from '@shared/cookie-names.js';
import type { KvmAtxResponseMessage, KvmMsdResponseMessage } from '@shared/kvm.js';
import type {
  AccountsListResponse,
  CompanionTokenEntry,
  CompanionTokensResponse,
  SwitchAccountResponse,
} from '@shared/multi-account.js';
import {
  CLIENT_CAPABILITIES_HEADER,
  CLIENT_TIMEZONE_HEADER,
  DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY,
  EXPECTED_USER_ID_HEADER,
} from '@shared/http-header-names.js';
import type { PasswordChangeRequest, PasswordChangeResponse } from '@shared/enterprise-contract.js';
import { AUTH_IDENTITY_ERRORS } from '@shared/auth-identity.js';
import { AUTH_ERROR_CODES } from '@shared/auth-error-codes.js';
import { AUTH_OAUTH_CONFIG_PATH } from '@shared/oauth-config.js';
import {
  CONTROLLED_NODE_MINT_ERRORS,
  CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING,
} from '@shared/controlled-node-artifacts.js';
import { normalizeClientTimezone } from '@shared/client-timezone.js';
import {
  FILE_TRANSFER_RESUMABLE_UPLOAD,
  FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD,
  FILE_TRANSFER_HTTP_HEADER,
  FILE_TRANSFER_DOWNLOAD_RESUME,
  formatFileTransferRangeRequest,
  parseFileTransferContentRange,
} from '@shared/transport/file-transfer.js';
import { getSessionRuntimeType } from '@shared/agent-types.js';
import type {
  CliControlRuntimeStatus,
  CliControlTeamOption,
  HostCliControlPolicyResponse,
} from '@shared/cli-control.js';
import type {
  TimelineCursor,
  TimelineDetailRef,
  TimelinePayloadMetadata,
} from '@shared/timeline-protocol.js';
import type { ContextMemorySettingsPatch, ContextMemoryView, ContextModelConfig } from '@shared/context-types.js';
import type { AuthoredContextScope } from '@shared/memory-scope.js';
import type { SharedContextRuntimeConfigSnapshot } from '@shared/shared-context-runtime-config.js';
import { isNative } from './native.js';
import { openFetchedAttachment } from './attachment-open.js';
import {
  SUPERVISION_USER_DEFAULT_PREF_KEY,
  normalizeSupervisorDefaultConfig,
  parseSupervisorDefaultConfig,
  type SessionSupervisionSnapshot,
  type SupervisionMode,
  type SupervisorDefaultConfig,
  type SupervisorDefaultsEffectiveScope,
} from '@shared/supervision-config.js';
import { normalizeSupervisionExecutionConfig } from '@shared/supervision-execution-pool.js';
import type {
  ExecutionPoolBatchSwitchRequest,
  ExecutionPoolMatchedEntry,
  ExecutionPoolSessionSwitchResult,
} from '@shared/execution-pool-mcp.js';
import { normalizeShareTargetInput } from '@shared/tab-sharing.js';
import type { ShareGrantSummary, ShareRole, ShareTarget } from './tab-sharing-ui.js';
import {
  TASK_PAIR_CLOSE_ERROR,
  type TaskPairCloseRequestBody,
  type TaskPairCloseResponse,
} from '@shared/task-pair-close.js';
import {
  TASK_PAIR_BRIEF_ERROR,
  TASK_PAIR_BRIEF_TIMEOUT_MS,
  type TaskPairBriefResponse,
} from '@shared/task-pair-brief.js';
import {
  SESSION_IDENTITY_API_PATH,
  type SessionIdentityProfile,
  type SessionIdentityScope,
} from '@shared/session-identity.js';
import {
  TTS_CONFIG_PATH,
  TTS_SPEECH_PATH,
  TTS_VOICES_PATH,
  type TtsConfigUpdateBody,
  type TtsPublicConfig,
  type TtsSpeechRequestBody,
  type TtsVoicesResponse,
} from '@shared/tts-config.js';
import {
  REMOTE_VOICE_API_PREFIX,
  type RemoteVoiceProvidersSnapshot,
  type RemoteVoiceServerAsrServiceInput,
  type RemoteVoiceServerAsrServicePublic,
  type RemoteVoiceServerAsrServicesResponse,
} from '@shared/remote-voice.js';
import {
  CLOUD_DOCS_API_PATH,
  CLOUD_DOCS_DOC_STATE_SUBPATH,
  CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH,
  CLOUD_DOCS_GENERATE_SUMMARY_SUBPATH,
  ONLYOFFICE_DOC_STATE_PATH,
  ONLYOFFICE_DOC_WS_PATH,
  ONLYOFFICE_DOC_WS_TICKET_PATH,
  type CloudDocAiIndexMode,
  type CloudDocBlankType,
  type CloudDocDocStateResponse,
  type CloudDocFolder,
  type CloudDocFolderGenerateSummariesResponse,
  type CloudDocGenerateSummaryResponse,
  type CloudDocItem,
  type CloudDocShareMode,
  type CloudDocShareRecord,
  type CloudDocShareRole,
  type CloudDocShareTargetKind,
  type CloudDocTeamOption,
  type RecentDocumentItem,
  type RecordRecentDocumentInput,
  type ServerDocStateResponse,
  type SharedCloudDocItem,
  type SharedCloudFolderItem,
} from '@shared/cloud-docs.js';

let _baseUrl = '';
let _onAuthExpired: ((reason?: string) => void) | null = null;
let _apiKey: string | null = null;
let _expectedUserId: string | null = null;
let _authIdentityEpoch = 1;
const _authIdentityListeners = new Set<() => void>();

function notifyAuthIdentityChange(): void {
  _authIdentityEpoch += 1;
  for (const listener of [..._authIdentityListeners]) {
    try {
      listener();
    } catch { /* ignore listener errors */ }
  }
}

export function getAuthIdentityEpoch(): number {
  return _authIdentityEpoch;
}

export function subscribeAuthIdentityChange(listener: () => void): () => void {
  _authIdentityListeners.add(listener);
  return () => {
    _authIdentityListeners.delete(listener);
  };
}
type AuthTelemetryHeaders = {
  'X-Platform': string;
  'X-App-Version': string;
  'X-Bundle-Version': string;
};
let _authTelemetryHeadersCache: AuthTelemetryHeaders | null = null;
let _authTelemetryHeadersPromise: Promise<AuthTelemetryHeaders> | null = null;

// Hydrate API key from localStorage on module load so it's available before
// any async Capacitor Preferences read completes. This prevents race conditions
// where apiFetch is called before configureApiKey() in the native init effect.
try {
  const stored = localStorage.getItem('rcc_api_key');
  if (stored && isNative()) {
    _apiKey = stored;
  } else if (stored) {
    localStorage.removeItem('rcc_api_key');
  }
} catch { /* SSR or restricted storage */ }

/** Set a Bearer API key for native app auth (replaces cookie+CSRF). */
export function configureApiKey(key: string): void {
  _apiKey = key;
  try { localStorage.setItem('rcc_api_key', key); } catch { /* ignore */ }
}
/** Temporarily use a Bearer API key without persisting it to storage. */
export async function withTemporaryApiKey<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = _apiKey;
  _apiKey = key;
  try {
    return await fn();
  } finally {
    _apiKey = previous;
  }
}
const _companionTokens = new Map<string, { token: string; expiresAt: number }>();
const _companionTokenPromises = new Map<string, Promise<string | null>>();
const _serverAccountOwners = new Map<string, string>();
const _controlledNodeAccountOwners = new Map<string, string>();
const _cloudDocAccountOwners = new Map<string, string>();
const _cloudDocFolderAccountOwners = new Map<string, string>();
const _companionUserEpochs = new Map<string, number>();
let _companionStateEpoch = 1;
let _activeServerScope: {
  serverId: string;
  accountUserId: string | null;
  invalidatedCompanionUserId?: string | null;
} | null = null;
const COMPANION_TOKEN_REFRESH_SKEW_MS = 30_000;
const CLOUD_DOCS_COLLECTION_SEGMENTS = new Set([
  'teams',
  'folders',
  'shares',
  'blank',
  'files',
  'search',
  'folder-generate-summaries',
]);

function removeOwnerEntriesForUser(map: Map<string, string>, userId: string): void {
  for (const [key, owner] of map) {
    if (owner === userId) map.delete(key);
  }
}

export function setSelectedServerAccountScope(
  scope: { serverId: string; accountUserId: string | null } | null,
): void {
  if (!scope || !scope.serverId.trim()) {
    _activeServerScope = null;
    return;
  }
  const normalizedUser = typeof scope.accountUserId === 'string'
    ? (scope.accountUserId.trim() || null)
    : null;
  _activeServerScope = {
    serverId: scope.serverId.trim(),
    accountUserId: normalizedUser && normalizedUser === _expectedUserId ? null : normalizedUser,
    invalidatedCompanionUserId: null,
  };
}

export function getSelectedServerAccountScope(): { serverId: string; accountUserId: string | null; invalidated?: boolean } | null {
  if (!_activeServerScope) return null;
  return {
    serverId: _activeServerScope.serverId,
    accountUserId: _activeServerScope.accountUserId,
    ...( _activeServerScope.invalidatedCompanionUserId ? { invalidated: true } : {} ),
  };
}

export function clearCompanionAccountState(userId?: string): void {
  if (typeof userId === 'string' && userId.trim()) {
    const clean = userId.trim();
    _companionUserEpochs.set(clean, (_companionUserEpochs.get(clean) ?? 0) + 1);
    _companionTokens.delete(clean);
    _companionTokenPromises.delete(clean);
    removeOwnerEntriesForUser(_serverAccountOwners, clean);
    removeOwnerEntriesForUser(_controlledNodeAccountOwners, clean);
    removeOwnerEntriesForUser(_cloudDocAccountOwners, clean);
    removeOwnerEntriesForUser(_cloudDocFolderAccountOwners, clean);
    clearLocalPreviewBookmarksCache(clean);
    // Keep the selected companion scope bound as invalidated so implicit
    // requests fail closed instead of silently falling back to the primary
    // account before the view switches or closes cleanly.
    if (_activeServerScope?.accountUserId === clean) {
      _activeServerScope = {
        serverId: _activeServerScope.serverId,
        accountUserId: clean,
        invalidatedCompanionUserId: clean,
      };
    }
    return;
  }
  _companionStateEpoch += 1;
  _companionUserEpochs.clear();
  if (_activeServerScope?.accountUserId) {
    _activeServerScope = {
      serverId: _activeServerScope.serverId,
      accountUserId: _activeServerScope.accountUserId,
      invalidatedCompanionUserId: _activeServerScope.accountUserId,
    };
  }
  _companionTokens.clear();
  _companionTokenPromises.clear();
  _serverAccountOwners.clear();
  _controlledNodeAccountOwners.clear();
  _cloudDocAccountOwners.clear();
  _cloudDocFolderAccountOwners.clear();
  clearLocalPreviewBookmarksCache();
}

export function setCompanionTokenEntries(
  entries: Record<string, CompanionTokenEntry> | ReadonlyArray<CompanionTokenEntry>,
  options: { replace?: boolean } = {},
): void {
  if (options.replace) {
    _companionTokens.clear();
  }
  const list = Array.isArray(entries) ? entries : Object.values(entries);
  for (const entry of list) {
    if (!entry || typeof entry.userId !== 'string' || typeof entry.token !== 'string') continue;
    const targetUserId = entry.userId.trim();
    const token = entry.token.trim();
    if (!targetUserId || !token || targetUserId === _expectedUserId) continue;
    if (typeof entry.expiresAt !== 'number' || !Number.isFinite(entry.expiresAt)) continue;
    _companionTokens.set(targetUserId, { token, expiresAt: entry.expiresAt });
  }
}

export function getValidCompanionTokenSync(targetUserId: string, now = Date.now()): string | null {
  const clean = targetUserId.trim();
  if (!clean || clean === _expectedUserId) return null;
  const cached = _companionTokens.get(clean);
  if (!cached) return null;
  if (cached.expiresAt - COMPANION_TOKEN_REFRESH_SKEW_MS <= now) {
    _companionTokens.delete(clean);
    return null;
  }
  return cached.token;
}

export function setCompanionServerOwners(entries: Iterable<readonly [string, string]>): void {
  _serverAccountOwners.clear();
  for (const [serverId, ownerUserId] of entries) {
    if (serverId && ownerUserId && ownerUserId !== _expectedUserId) {
      _serverAccountOwners.set(serverId, ownerUserId);
    }
  }
}

export function getServerAccountUserId(serverId: string): string | null {
  const owner = _serverAccountOwners.get(serverId) ?? null;
  return owner && owner !== _expectedUserId ? owner : null;
}

export function setCompanionControlledNodeOwners(entries: Iterable<readonly [string, string]>): void {
  _controlledNodeAccountOwners.clear();
  for (const [nodeId, ownerUserId] of entries) {
    if (nodeId && ownerUserId && ownerUserId !== _expectedUserId) {
      _controlledNodeAccountOwners.set(nodeId, ownerUserId);
    }
  }
}

export function getControlledNodeAccountUserId(nodeId: string): string | null {
  const owner = _controlledNodeAccountOwners.get(nodeId) ?? null;
  return owner && owner !== _expectedUserId ? owner : null;
}

/**
 * Returns `true` when companion credentials, companion server/machine owners,
 * or an active/invalidated companion server scope exist, meaning implicit
 * `undefined` target requests could be hijacked away from the primary account.
 */
export function hasMultiAccountRoutingContext(): boolean {
  return (
    _companionTokens.size > 0
    || _serverAccountOwners.size > 0
    || _controlledNodeAccountOwners.size > 0
    || Boolean(_activeServerScope?.accountUserId)
    || Boolean(_activeServerScope?.invalidatedCompanionUserId)
  );
}

/**
 * Resolves explicit `{ accountUserId }` request options for a known server/machine target:
 * - preserves explicit `accountUserId` (`null` or companion `userId`) whenever set;
 * - in multi-account or residual/invalidated companion-scope contexts, pins
 *   unannotated primary targets to `{ accountUserId: null }`;
 * - returns `undefined` only in unambiguous single-account contexts to keep legacy call arity.
 */
export function resolveExplicitTargetAccountScope(
  explicitAccountUserId?: string | null,
  extraMultiAccountActive?: boolean,
): { accountUserId: string | null } | undefined {
  if (explicitAccountUserId !== undefined) {
    return { accountUserId: explicitAccountUserId };
  }
  if (extraMultiAccountActive || hasMultiAccountRoutingContext()) {
    return { accountUserId: null };
  }
  return undefined;
}

export function mergeCompanionCloudDocOwners(
  docEntries: Iterable<readonly [string, string]>,
  folderEntries: Iterable<readonly [string, string]> = [],
): void {
  for (const [docId, ownerUserId] of docEntries) {
    if (!docId) continue;
    if (!ownerUserId || ownerUserId === _expectedUserId) {
      _cloudDocAccountOwners.delete(docId);
    } else {
      _cloudDocAccountOwners.set(docId, ownerUserId);
    }
  }
  for (const [folderId, ownerUserId] of folderEntries) {
    if (!folderId) continue;
    if (!ownerUserId || ownerUserId === _expectedUserId) {
      _cloudDocFolderAccountOwners.delete(folderId);
    } else {
      _cloudDocFolderAccountOwners.set(folderId, ownerUserId);
    }
  }
}

export function getCloudDocAccountUserId(docId: string): string | null {
  const owner = _cloudDocAccountOwners.get(docId) ?? null;
  return owner && owner !== _expectedUserId ? owner : null;
}

/** Clear the Bearer API key (reverts to cookie auth). */
export function clearApiKey(): void {
  _apiKey = null;
  refreshPromise = null;
  _refreshRetryAt = 0;
  clearCompanionAccountState();
  try { localStorage.removeItem('rcc_api_key'); } catch { /* ignore */ }
}

export function resetRefreshStateForTesting(): void {
  refreshPromise = null;
  _inLockRefreshPromise = null;
  _lastRefreshFailure = null;
  _refreshRetryAt = 0;
  _crossTabRefreshLocked = false;
  _crossTabRefreshStartedAt = 0;
  _authCookieEpoch += 1;
  _authCookieLockWaitMs = AUTH_COOKIE_LEASE_MS;
  _authRefreshExecTimeoutMs = AUTH_REFRESH_EXEC_TIMEOUT_MS;
  _authCookieQueue = Promise.resolve();
  clearCompanionAccountState();
  for (const abortFn of [..._activeCookieMutexAbortFns]) {
    abortFn();
  }
  _activeCookieMutexAbortFns.clear();
  for (const resolveWaiter of [..._crossTabRefreshWaiters]) {
    resolveWaiter(false);
  }
  _crossTabRefreshWaiters.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(AUTH_COOKIE_ACTIVE_USER_KEY);
    }
  } catch { /* ignore */ }
}

export function setAuthCookieLockWaitMsForTesting(waitMs?: number): void {
  _authCookieLockWaitMs = typeof waitMs === 'number' && waitMs > 0 ? waitMs : AUTH_COOKIE_LEASE_MS;
}

export function setAuthRefreshTimeoutMsForTesting(timeoutMs?: number): void {
  _authRefreshExecTimeoutMs = typeof timeoutMs === 'number' && timeoutMs > 0 ? timeoutMs : AUTH_REFRESH_EXEC_TIMEOUT_MS;
}

/** Return the currently configured Bearer API key, if any. */
export function getApiKey(): string | null {
  return _apiKey;
}

/**
 * Set the account identity currently rendered by this client. Authenticated
 * requests carry this snapshot so an origin-wide cookie changed by another tab
 * cannot silently execute work under a different account.
 */
function syncVoiceHotwordsAuthScopeFromApi(): void {
  if (_expectedUserId && (!isNative() || Boolean(_baseUrl))) {
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    setVoiceHotwordsAuthScope({ userId: _expectedUserId, baseUrl: _baseUrl || origin || null }, { sync: false });
  } else if (!_expectedUserId) {
    setVoiceHotwordsAuthScope(null, { sync: false });
  }
}

export function configureExpectedUserId(userId: string | null): void {
  const normalized = typeof userId === 'string' ? (userId.trim() || null) : null;
  const changed = normalized !== _expectedUserId;
  _expectedUserId = normalized;
  if (changed) clearCompanionAccountState();
  setFileRelayUser(_expectedUserId);
  syncVoiceHotwordsAuthScopeFromApi();
  if (changed) notifyAuthIdentityChange();
}

export function getExpectedUserId(): string | null {
  return _expectedUserId;
}

const TELEMETRY_FALLBACK: AuthTelemetryHeaders = { 'X-Platform': 'unknown', 'X-App-Version': 'unknown', 'X-Bundle-Version': 'none' };
const WEB_TELEMETRY_HEADERS: AuthTelemetryHeaders = { 'X-Platform': 'web', 'X-App-Version': 'web', 'X-Bundle-Version': 'none' };

function getAuthTelemetryPlatform(): string {
  try {
    const cap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor;
    const raw = typeof cap?.getPlatform === 'function' ? cap.getPlatform() : '';
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed || 'web';
  } catch {
    return 'web';
  }
}

async function getAuthTelemetryHeaders(): Promise<AuthTelemetryHeaders> {
  const platform = getAuthTelemetryPlatform();
  if (platform === 'web') {
    // Web has no native Capacitor App/Updater runtime; fast-path without dynamic
    // imports, stderr spam, or a 2s timeout race, and do not cache so native stubs remain observable.
    return WEB_TELEMETRY_HEADERS;
  }
  if (_authTelemetryHeadersCache) return _authTelemetryHeadersCache;
  if (!_authTelemetryHeadersPromise) {
    // Race against a 2s timeout — telemetry must never block auth requests
    const collect = (async () => {
      let appVersion = 'web';
      try {
        const { App } = await import('@capacitor/app');
        const info = await App.getInfo();
        appVersion = String((info as { version?: string; build?: string }).version ?? (info as { version?: string; build?: string }).build ?? 'unknown');
      } catch {
        appVersion = 'web';
      }

      let bundleVersion = 'none';
      try {
        const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
        const current = await CapacitorUpdater.current();
        const bundle = current?.bundle;
        if (bundle?.id && bundle.id !== 'builtin') {
          bundleVersion = String(bundle.version ?? bundle.id);
        }
      } catch {
        bundleVersion = 'none';
      }

      const headers: AuthTelemetryHeaders = { 'X-Platform': platform, 'X-App-Version': appVersion, 'X-Bundle-Version': bundleVersion };
      _authTelemetryHeadersCache = headers;
      return headers;
    })();
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<AuthTelemetryHeaders>((resolve) => {
      timeoutId = setTimeout(() => resolve(TELEMETRY_FALLBACK), 2000);
    });
    _authTelemetryHeadersPromise = Promise.race([collect, timeout]).finally(() => {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
      _authTelemetryHeadersPromise = null;
    });
  }
  return _authTelemetryHeadersPromise;
}

export function configure(baseUrl: string): void {
  const normalized = baseUrl.replace(/\/$/, '');
  const changed = normalized !== _baseUrl;
  _baseUrl = normalized;
  if (_expectedUserId) {
    syncVoiceHotwordsAuthScopeFromApi();
  }
  if (changed) notifyAuthIdentityChange();
}

/** Return the configured API base URL, or the current origin when same-origin. */
export function getApiBaseUrl(): string {
  return _baseUrl || window.location.origin;
}

function withSessionName(path: string, sessionName?: string): string {
  if (!sessionName?.trim()) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}sessionName=${encodeURIComponent(sessionName.trim())}`;
}

export function createHttpFileRelayDisabledError(): ApiError {
  return new ApiError(403, httpFileRelayDisabledBody());
}

function assertHttpFileRelayEnabled(): void {
  if (!isServerHttpFileRelayEnabled()) {
    throw createHttpFileRelayDisabledError();
  }
}

async function resolveDistinctExternalRelayOrigin(rawExternalRelay: string | null | undefined): Promise<string | null> {
  const trimmed = rawExternalRelay?.trim() || '';
  if (!trimmed) return null;
  const { normalizeRelayOrigin } = await import('./multi-relay.js');
  const normalizedExternal = normalizeRelayOrigin(trimmed);
  if (!normalizedExternal) {
    throw new ApiError(0, 'invalid_relay_origin');
  }
  const normalizedPrimary = normalizeRelayOrigin(_baseUrl || (typeof window !== 'undefined' ? window.location.origin : ''));
  return !normalizedPrimary || normalizedExternal !== normalizedPrimary ? normalizedExternal : null;
}

export async function buildAttachmentDownloadUrl(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  options?: { externalRelayOrigin?: string | null },
): Promise<string> {
  const encodedServerId = encodeURIComponent(serverId);
  const encodedAttachmentId = encodeURIComponent(attachmentId);
  const normalizedExternal = await resolveDistinctExternalRelayOrigin(options?.externalRelayOrigin);
  if (normalizedExternal) {
    const { relayApiFetch } = await import('./multi-relay.js');
    const tokenRes = await relayApiFetch<{ token?: string }>(
      normalizedExternal,
      withSessionName(`/api/server/${encodedServerId}/uploads/${encodedAttachmentId}/download-token`, sessionName),
      { method: 'POST' },
    );
    const downloadToken = tokenRes?.token;
    if (!downloadToken || typeof downloadToken !== 'string' || downloadToken.length < 32) {
      throw new Error('Failed to acquire download token');
    }
    return `${normalizedExternal}/api/server/${encodedServerId}/uploads/${encodedAttachmentId}/download?token=${encodeURIComponent(downloadToken)}`;
  }
  assertHttpFileRelayEnabled();
  const baseUrl = _baseUrl || window.location.origin;
  if (!isNative()) {
    return withSessionName(`${baseUrl}/api/server/${encodedServerId}/uploads/${encodedAttachmentId}/download`, sessionName);
  }
  const tokenRes = await apiFetch(withSessionName(`/api/server/${encodedServerId}/uploads/${encodedAttachmentId}/download-token`, sessionName), { method: 'POST' });
  const downloadToken = (tokenRes as { token?: string }).token;
  if (!downloadToken || typeof downloadToken !== 'string' || downloadToken.length < 32) {
    throw new Error('Failed to acquire download token');
  }
  return `${baseUrl}/api/server/${encodedServerId}/uploads/${encodedAttachmentId}/download?token=${encodeURIComponent(downloadToken)}`;
}

/** Normalize the initial preview document path so it always starts with `/` and preserves query/hash. */
export function normalizeLocalWebPreviewPath(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '/';
  try {
    const url = new URL(trimmed, 'http://localhost.invalid/');
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  }
}

/** Build a WebSocket URL anchored to the active API base origin with a single-use ticket. */
export function buildApiWsUrl(wsPath: string, ticket: string): string {
  const base = getApiBaseUrl() || (typeof window !== 'undefined' ? window.location.origin : 'https://localhost');
  const url = new URL(wsPath, base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket);
  return url.toString();
}

/** Build the WebSocket URL for opening an L4 TCP tunnel on the server. */
export function buildLocalTcpTunnelWsUrl(wsPath: string, ticket: string): string {
  return buildApiWsUrl(wsPath, ticket);
}

/** Register a callback invoked when the session expires and refresh fails. */
export function onAuthExpired(cb: (reason?: string) => void): void {
  _onAuthExpired = cb;
}

function getCsrfToken(): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE_CSRF}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

// Single-flight lock: at most one refresh in progress at a time (per tab).
let refreshPromise: Promise<boolean> | null = null;
// A refresh failure that is not an authentication rejection is transient. Keep
// it visible to apiFetch so it never turns a healthy session into a logout.
let _lastRefreshFailure: { status: number; body: string } | null = null;
let _refreshRetryAt = 0;

// Cross-tab mutex: serialize cookie-reading/writing auth operations (refresh,
// switch-account, logout, accounts, web login/register/password-change/passkey)
// across all same-origin tabs/windows from pre-request cookie read until response
// headers take effect. Uses Web Locks when available, with a localStorage lease
// + BroadcastChannel/storage wakeup fallback for legacy/test environments.
let _authCookieQueue: Promise<unknown> = Promise.resolve();
let _authCookieEpoch = 0;
let _inLockRefreshPromise: Promise<boolean> | null = null;
const AUTH_COOKIE_LOCK_NAME = 'imcodes-auth-cookie-mutex';
const AUTH_COOKIE_ACTIVE_USER_KEY = 'imcodes_cookie_active_user_v1';
const AUTH_COOKIE_LEASE_MS = 15_000;
// Bounded strictly below AUTH_COOKIE_LEASE_MS so a stalled /api/auth/refresh or
// /api/auth/user/me releases the cross-tab Web Lock before waiters hit 503 busy.
const AUTH_REFRESH_EXEC_TIMEOUT_MS = 12_000;
let _authCookieLockWaitMs = AUTH_COOKIE_LEASE_MS;
let _authRefreshExecTimeoutMs = AUTH_REFRESH_EXEC_TIMEOUT_MS;
const _activeCookieMutexAbortFns = new Set<() => void>();

function readCookieActiveUserMarker(): { userId: string | null; tabId?: string } | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(AUTH_COOKIE_ACTIVE_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { userId?: unknown; tabId?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      userId: typeof parsed.userId === 'string' && parsed.userId.trim() ? parsed.userId : null,
      tabId: typeof parsed.tabId === 'string' ? parsed.tabId : undefined,
    };
  } catch {
    return null;
  }
}

function writeCookieActiveUserMarker(userId: string | null): void {
  try {
    if (typeof localStorage === 'undefined' || _apiKey) return;
    localStorage.setItem(
      AUTH_COOKIE_ACTIVE_USER_KEY,
      JSON.stringify({ userId: userId && userId.trim() ? userId : null, tabId: _refreshTabId, seq: Date.now() }),
    );
  } catch { /* ignore storage errors */ }
}

function dispatchAccountChangedWindowEvent(userId: string | null): void {
  stopProactiveRefresh();
  if (typeof window !== 'undefined') {
    try {
      window.dispatchEvent(new CustomEvent('imcodes:account-changed', {
        detail: { userId },
      }));
    } catch { /* ignore */ }
  }
}

type AuthCookieMutexOptions = {
  expectedEpoch?: number;
  forceUnwindOnEpochReset?: boolean;
};

async function withCrossTabCookieMutex<T>(
  fn: () => Promise<T>,
  options: AuthCookieMutexOptions = {},
): Promise<T> {
  const startEpoch = options.expectedEpoch ?? _authCookieEpoch;
  if (_authCookieEpoch !== startEpoch) {
    throw new ApiError(503, 'auth_cookie_mutex_aborted');
  }
  if (typeof window === 'undefined' || _apiKey) {
    return fn();
  }
  if (typeof navigator === 'undefined' || typeof navigator.locks?.request !== 'function') {
    throw new ApiError(503, 'auth_cookie_mutex_unavailable');
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let acquired = false;
  let timedOut = false;
  let epochAborted = false;
  const abortAcquisition = () => {
    if (!acquired) {
      epochAborted = true;
      controller?.abort();
    }
  };
  _activeCookieMutexAbortFns.add(abortAcquisition);
  const timer = controller
    ? setTimeout(() => {
        if (!acquired) {
          timedOut = true;
          controller.abort();
        }
      }, _authCookieLockWaitMs)
    : null;
  try {
    return await (navigator.locks.request as (
      name: string,
      options: { signal?: AbortSignal },
      callback: () => Promise<T>,
    ) => Promise<T>)(
      AUTH_COOKIE_LOCK_NAME,
      controller ? { signal: controller.signal } : {},
      async () => {
        if (_authCookieEpoch !== startEpoch || epochAborted) {
          throw new ApiError(503, 'auth_cookie_mutex_aborted');
        }
        if (timedOut) {
          throw new ApiError(503, 'auth_cookie_mutex_busy');
        }
        acquired = true;
        if (timer !== null) clearTimeout(timer);
        if (!options.forceUnwindOnEpochReset) {
          // Non-abortable generic auth mutations (login/logout/switch-account) must hold
          // the exclusive Web Lock until settled so a replacement operation never overlaps
          // an in-flight cookie mutation on the origin.
          return await fn();
        }
        let releaseEpochRace!: (err: unknown) => void;
        const epochPromise = new Promise<never>((_resolve, reject) => {
          releaseEpochRace = reject;
        });
        epochPromise.catch(() => {});
        const onEpochReset = () => {
          epochAborted = true;
          releaseEpochRace(new ApiError(503, 'auth_cookie_mutex_aborted'));
        };
        _activeCookieMutexAbortFns.add(onEpochReset);
        try {
          const opPromise = Promise.resolve().then(fn);
          opPromise.catch(() => {});
          return await Promise.race([opPromise, epochPromise]);
        } finally {
          _activeCookieMutexAbortFns.delete(onEpochReset);
        }
      },
    );
  } catch (err) {
    if (epochAborted || (!acquired && _authCookieEpoch !== startEpoch)) {
      throw new ApiError(503, 'auth_cookie_mutex_aborted');
    }
    if (timedOut || (!acquired && controller?.signal.aborted && err instanceof DOMException && err.name === 'AbortError')) {
      throw new ApiError(503, 'auth_cookie_mutex_busy');
    }
    throw err;
  } finally {
    _activeCookieMutexAbortFns.delete(abortAcquisition);
    if (timer !== null) clearTimeout(timer);
  }
}

function enqueueAuthCookieOp<T>(
  fn: (enqueuedEpoch: number) => Promise<T>,
  options: { forceUnwindOnEpochReset?: boolean } = {},
): Promise<T> {
  const enqueuedEpoch = _authCookieEpoch;
  const run = () => {
    if (_authCookieEpoch !== enqueuedEpoch) {
      return Promise.reject(new ApiError(503, 'auth_cookie_mutex_aborted'));
    }
    return withCrossTabCookieMutex(() => fn(enqueuedEpoch), {
      expectedEpoch: enqueuedEpoch,
      forceUnwindOnEpochReset: options.forceUnwindOnEpochReset,
    });
  };
  const next = _authCookieQueue.then(run, run);
  _authCookieQueue = next.then(() => undefined, () => undefined);
  return next;
}

const _refreshChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('imcodes-auth-refresh') : null;
const REFRESH_LOCK_WAIT_MS = 5_000;
const REFRESH_LOCK_STALE_MS = 15_000;
const REFRESH_COORDINATION_RETRY_MS = 5_000;
const _refreshTabId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let _crossTabRefreshLocked = false;
let _crossTabRefreshStartedAt = 0;
const _crossTabRefreshWaiters = new Set<(ok: boolean) => void>();
_refreshChannel?.addEventListener('message', (e) => {
  const message = e.data as { type?: unknown; owner?: unknown; startedAt?: unknown; ok?: unknown; userId?: unknown } | string;
  const type = typeof message === 'string' ? message : message?.type;
  if (type === 'refresh-start') {
    if (typeof message !== 'string' && message.owner === _refreshTabId) return;
    _crossTabRefreshLocked = true;
    _crossTabRefreshStartedAt = typeof message === 'string' || typeof message.startedAt !== 'number'
      ? Date.now()
      : message.startedAt;
  }
  if (type === 'refresh-done') {
    _crossTabRefreshLocked = false;
    _crossTabRefreshStartedAt = 0;
    const ok = typeof message === 'string' || message.ok !== false;
    if (ok) _lastRefreshAt = Date.now(); // other tab refreshed successfully
    for (const resolve of _crossTabRefreshWaiters) resolve(ok);
    _crossTabRefreshWaiters.clear();
  }
  if (type === 'account-changed') {
    if (typeof message !== 'string' && message.owner === _refreshTabId) return;
    dispatchAccountChangedWindowEvent(
      typeof message !== 'string' ? (typeof message.userId === 'string' ? message.userId : null) : null,
    );
  }
});

// Track the last successful refresh timestamp to rate-limit proactive refreshes.
let _lastRefreshAt = 0;

function publishRefreshMessage(
  message:
    | { type: 'refresh-start'; owner: string; startedAt: number }
    | { type: 'refresh-done'; owner: string; ok: boolean }
    | { type: 'account-changed'; owner: string; userId: string | null }
    | { type: 'cookie-op-done'; owner: string },
): void {
  try { _refreshChannel?.postMessage(message); } catch { /* a closed channel must not break auth */ }
}

/** Notify sibling tabs when a cookie auth change occurs via external/redirect flows (e.g. OAuth). */
export function syncWebCookieUserMarker(userId: string | null, options?: { broadcastIfChanged?: boolean }): void {
  if (typeof window === 'undefined' || _apiKey) return;
  const prev = readCookieActiveUserMarker();
  writeCookieActiveUserMarker(userId);
  if (
    options?.broadcastIfChanged
    && prev
    && prev.tabId !== _refreshTabId
    && prev.userId !== userId
  ) {
    publishRefreshMessage({ type: 'account-changed', owner: _refreshTabId, userId });
  }
}

async function waitForCrossTabRefresh(): Promise<boolean | null> {
  if (!_crossTabRefreshLocked) return null;
  return new Promise<boolean | null>((resolve) => {
    let settled = false;
    const finish = (value: boolean | null) => {
      if (settled) return;
      settled = true;
      _crossTabRefreshWaiters.delete(onDone);
      clearTimeout(timer);
      resolve(value);
    };
    const onDone = (ok: boolean) => finish(ok);
    const timer = setTimeout(() => finish(null), REFRESH_LOCK_WAIT_MS);
    _crossTabRefreshWaiters.add(onDone);
    if (!_crossTabRefreshLocked) finish(true);
  });
}

async function verifyCurrentSession(signal?: AbortSignal, expectedEpoch?: number): Promise<boolean> {
  const res = await rawFetch('/api/auth/user/me', { signal }, _baseUrl, expectedEpoch);
  if (expectedEpoch !== undefined && _authCookieEpoch !== expectedEpoch) {
    throw new ApiError(503, 'auth_cookie_mutex_aborted');
  }
  if (res.ok) {
    _lastRefreshAt = Date.now();
    return true;
  }
  if (res.status >= 500) throw new ApiError(res.status, await res.text().catch(() => 'server_unavailable'));
  return false;
}

function isAuthRejectionRefreshStatus(status: number): boolean {
  // 400 from POST /api/auth/refresh (with empty body) means the refresh cookie/token
  // is missing or unusable — never transient like 408/429/5xx or 409 account conflict.
  return status === 400 || status === 401 || status === 403;
}

async function performSingleRefreshHttp(): Promise<boolean> {
  const startAuthEpoch = _authCookieEpoch;
  const isSameEpoch = () => _authCookieEpoch === startAuthEpoch;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let rejectRace!: (err: unknown) => void;
  const abortRace = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });
  abortRace.catch(() => {});

  const onEpochAbort = () => {
    const err = new ApiError(503, 'auth_cookie_mutex_aborted');
    controller?.abort(err);
    rejectRace(err);
  };
  _activeCookieMutexAbortFns.add(onEpochAbort);

  const timer = setTimeout(() => {
    timedOut = true;
    const timeoutErr = new ApiError(503, 'auth_refresh_timeout');
    controller?.abort(timeoutErr);
    rejectRace(timeoutErr);
  }, _authRefreshExecTimeoutMs);

  let refreshOk = false;

  const execute = async (): Promise<boolean> => {
    // If another tab is refreshing, wait for its completion message instead of
    // assuming success after a fixed delay. A stale lock is only taken over
    // after a bounded wait and a failed /me confirmation.
    if (_crossTabRefreshLocked) {
      const waited = await waitForCrossTabRefresh();
      if (!isSameEpoch()) throw new ApiError(503, 'auth_cookie_mutex_aborted');
      if (waited !== null) {
        if (waited) return verifyCurrentSession(controller?.signal, startAuthEpoch);
        _crossTabRefreshLocked = false;
        _crossTabRefreshStartedAt = 0;
      } else {
        const verified = await verifyCurrentSession(controller?.signal, startAuthEpoch);
        if (!isSameEpoch()) throw new ApiError(503, 'auth_cookie_mutex_aborted');
        if (verified) return true;
        if (Date.now() - _crossTabRefreshStartedAt < REFRESH_LOCK_STALE_MS) {
          _lastRefreshFailure = { status: 503, body: 'auth_refresh_coordination_pending' };
          _refreshRetryAt = Date.now() + REFRESH_COORDINATION_RETRY_MS;
          throw new ApiError(503, 'auth_refresh_coordination_pending');
        }
        _crossTabRefreshLocked = false;
        _crossTabRefreshStartedAt = 0;
      }
    }
    const refreshStartedAt = Date.now();
    _crossTabRefreshLocked = true;
    _crossTabRefreshStartedAt = refreshStartedAt;
    publishRefreshMessage({ type: 'refresh-start', owner: _refreshTabId, startedAt: refreshStartedAt });
    const hasCsrf = !!getCsrfToken();
    const hasSession = document.cookie.includes(COOKIE_SESSION);
    const hasRefresh = document.cookie.includes('rcc_refresh');
    console.warn(`[auth] doRefresh: cookies present: session=${hasSession} refresh=${hasRefresh} csrf=${hasCsrf}`);

    // Use rawFetch so the CSRF token is automatically attached.
    // Never bind this to any individual caller's AbortSignal: a canceled caller
    // must never abort a shared in-flight refresh for concurrent callers.
    const res = await rawFetch('/api/auth/refresh', { method: 'POST', signal: controller?.signal }, _baseUrl, startAuthEpoch);
    if (!isSameEpoch()) throw new ApiError(503, 'auth_cookie_mutex_aborted');
    // 5xx means server is temporarily unavailable, not that the session expired.
    // Throw so callers can distinguish "no session" (false) from "server down" (throws).
    if (res.status >= 500) {
      const body = await res.text().catch(() => '');
      if (!isSameEpoch()) throw new ApiError(503, 'auth_cookie_mutex_aborted');
      console.warn(`[auth] doRefresh: server error ${res.status}: ${body}`);
      _lastRefreshFailure = { status: res.status, body };
      _refreshRetryAt = Date.now() + RETRY_REFRESH_MS;
      throw new ApiError(res.status, body);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (!isSameEpoch()) throw new ApiError(503, 'auth_cookie_mutex_aborted');
      console.warn(`[auth] doRefresh FAILED: ${res.status}: ${body}`);
      if (!isAuthRejectionRefreshStatus(res.status)) {
        _lastRefreshFailure = { status: res.status, body };
        let retryAfterMs = RETRY_REFRESH_MS;
        try {
          const parsed = JSON.parse(body) as { retryAfterMs?: unknown };
          if (typeof parsed.retryAfterMs === 'number' && Number.isFinite(parsed.retryAfterMs)) {
            retryAfterMs = Math.max(1000, parsed.retryAfterMs);
          }
        } catch { /* body is not JSON */ }
        _refreshRetryAt = Date.now() + retryAfterMs;
      } else {
        _lastRefreshFailure = null;
        _refreshRetryAt = 0;
      }
    } else {
      _lastRefreshFailure = null;
      _refreshRetryAt = 0;
      _lastRefreshAt = Date.now();
      console.warn(`[auth] doRefresh OK — token refreshed`);
      refreshOk = true;
    }
    return res.ok;
  };

  try {
    const execPromise = execute();
    execPromise.catch(() => {});
    return await Promise.race([execPromise, abortRace]);
  } catch (error) {
    if (!isSameEpoch()) {
      throw new ApiError(503, 'auth_cookie_mutex_aborted');
    }
    if (timedOut) {
      _lastRefreshFailure = { status: 503, body: 'auth_refresh_timeout' };
      _refreshRetryAt = Date.now() + RETRY_REFRESH_MS;
      throw new ApiError(503, 'auth_refresh_timeout');
    }
    if (error instanceof ApiError && error.status >= 500) throw error;
    const body = error instanceof Error ? error.message : 'server_unavailable';
    _lastRefreshFailure = { status: 503, body };
    _refreshRetryAt = Date.now() + RETRY_REFRESH_MS;
    throw error;
  } finally {
    clearTimeout(timer);
    _activeCookieMutexAbortFns.delete(onEpochAbort);
    if (isSameEpoch()) {
      _crossTabRefreshLocked = false;
      _crossTabRefreshStartedAt = 0;
      publishRefreshMessage({ type: 'refresh-done', owner: _refreshTabId, ok: refreshOk });
    }
  }
}

async function doRefresh(): Promise<boolean> {
  const startExpectedUserId = _expectedUserId;
  const startAuthEpoch = _authIdentityEpoch;
  const startCookieUser = readCookieActiveUserMarker()?.userId ?? null;
  return enqueueAuthCookieOp(async (enqueuedEpoch) => {
    if (_authCookieEpoch !== enqueuedEpoch) {
      throw new ApiError(503, 'auth_cookie_mutex_aborted');
    }
    const currentCookieMarker = readCookieActiveUserMarker();
    const currentCookieUser = currentCookieMarker?.userId ?? null;
    const expectedMismatch = Boolean(startExpectedUserId && _expectedUserId !== startExpectedUserId);
    const cookieUserChanged = Boolean(
      currentCookieMarker
      && currentCookieMarker.tabId !== _refreshTabId
      && (
        (startExpectedUserId && currentCookieUser !== startExpectedUserId)
        || (startCookieUser && currentCookieUser !== startCookieUser)
      ),
    );
    if (_authIdentityEpoch !== startAuthEpoch || expectedMismatch || cookieUserChanged) {
      _lastRefreshFailure = { status: 409, body: AUTH_IDENTITY_ERRORS.CHANGED };
      _refreshRetryAt = 0;
      if (cookieUserChanged) {
        dispatchAccountChangedWindowEvent(currentCookieUser);
      }
      return false;
    }
    return performSingleRefreshHttp();
  }, { forceUnwindOnEpochReset: true });
}

/** Attempt a token refresh. Returns true if successful. Exported for use by WsClient. */
export async function refreshSession(): Promise<boolean> {
  if (!refreshPromise) {
    const p = doRefresh().finally(() => {
      if (refreshPromise === p) refreshPromise = null;
    });
    refreshPromise = p;
  }
  return refreshPromise;
}

/**
 * Resolve refresh for an apiFetch 401/CSRF retry.
 * Callers already inside `enqueueAuthCookieOp` (`heldLock=true`) MUST never await an
 * externally queued `refreshPromise` (which waits behind this very lock) or the queue deadlocks.
 */
function triggerRefreshForFetch(heldLock: boolean): Promise<boolean> {
  if (heldLock) {
    if (!_inLockRefreshPromise) {
      const p = performSingleRefreshHttp().finally(() => {
        if (_inLockRefreshPromise === p) _inLockRefreshPromise = null;
      });
      _inLockRefreshPromise = p;
    }
    return _inLockRefreshPromise;
  }
  return refreshSession();
}

/**
 * Refresh the session only if the last refresh was more than minAgeMs ago.
 * Returns true if the session is (or was already) fresh.
 * Use this for proactive/voluntary refreshes (startup, visibility-change) to avoid
 * unnecessary token rotation. For forced refreshes (401 responses) use refreshSession().
 */
export async function refreshSessionIfStale(minAgeMs = 2 * 60 * 1000): Promise<boolean> {
  if (Date.now() - _lastRefreshAt < minAgeMs) return true; // recently refreshed, skip
  return refreshSession();
}

// ── Proactive refresh ─────────────────────────────────────────────────────

let _refreshTimerId: ReturnType<typeof setInterval> | null = null;
let _retryTimerId: ReturnType<typeof setTimeout> | null = null;
const PROACTIVE_REFRESH_MS = 15 * 60 * 1000; // refresh every 15 min (well before 4-hour expiry)
const RETRY_REFRESH_MS = 30 * 1000; // retry failed refresh after 30s

/** Start proactive token refresh timer. Call when user logs in. */
export function startProactiveRefresh(): void {
  // Native app uses Bearer API key — no cookie session to refresh.
  if (_apiKey) return;
  stopProactiveRefresh();
  // Don't refresh immediately on startup — /me endpoint validates the session.
  // First proactive refresh happens after PROACTIVE_REFRESH_MS (15 min).
  // Immediate refresh on startup caused race conditions with /me and other
  // concurrent requests, especially in multi-tab scenarios.
  _refreshTimerId = setInterval(() => {
    void refreshSession().then((ok) => {
      if (!ok) scheduleRetry();
    }).catch(() => { scheduleRetry(); });
  }, PROACTIVE_REFRESH_MS);
}

/** Schedule a quick retry when proactive refresh fails (not from 401 handler). */
function scheduleRetry(): void {
  if (_retryTimerId !== null) return; // already scheduled
  const delay = _refreshRetryAt > Date.now()
    ? Math.max(1000, _refreshRetryAt - Date.now())
    : RETRY_REFRESH_MS;
  _retryTimerId = setTimeout(() => {
    _retryTimerId = null;
    void refreshSession(); // single retry, no cascade
  }, delay);
}

/** Stop proactive token refresh timer. Call when user logs out. */
export function stopProactiveRefresh(): void {
  if (_refreshTimerId !== null) {
    clearInterval(_refreshTimerId);
    _refreshTimerId = null;
  }
  if (_retryTimerId !== null) {
    clearTimeout(_retryTimerId);
    _retryTimerId = null;
  }
}

function throwIfAborted(signal?: AbortSignal | null): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
  }
}

function waitForPromiseWithSignal<T>(promise: Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      promise.catch(() => {});
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

function resolveApiRequestTimeoutMs(
  path: string,
  fetchOpts: RequestInit,
  timeoutMs?: number | false,
): number {
  if (timeoutMs === false) return 0;
  if (typeof timeoutMs === 'number' && timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    return timeoutMs;
  }
  if (isTransferOrLongRunningRequest(path, fetchOpts)) return 0;
  const cleanRequestPath = (path.split('?')[0] ?? path);
  const requestMethod = (fetchOpts.method ?? 'GET').toUpperCase();
  if (requestMethod === 'GET' && (cleanRequestPath === '/api/server' || cleanRequestPath === '/api/machines')) {
    return SERVER_DISCOVERY_REQUEST_TIMEOUT_MS;
  }
  return DEFAULT_API_REQUEST_TIMEOUT_MS;
}

async function waitWithDeadline<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
  deadlineAt?: number,
  onTimeout?: () => void,
): Promise<T> {
  throwIfAborted(signal);
  if (!deadlineAt || deadlineAt <= 0) {
    return await waitForPromiseWithSignal(promise, signal);
  }
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    throwIfAborted(signal);
    throw new ApiError(0, 'request_timeout');
  }
  const waited = waitForPromiseWithSignal(promise, signal);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const timeoutPromise = new Promise<T>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      onTimeout?.();
      reject(signal?.aborted ? (signal.reason ?? new DOMException('This operation was aborted', 'AbortError')) : new ApiError(0, 'request_timeout'));
    }, remaining);
  });
  try {
    return await Promise.race([waited, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (timedOut) {
      waited.catch(() => {});
      promise.catch(() => {});
    }
  }
}

async function readResponseTextWithSignal(
  res: Response,
  signal?: AbortSignal | null,
  deadlineAt?: number,
  timeoutAbort?: AbortController | null,
): Promise<string> {
  throwIfAborted(signal);
  let textPromise: Promise<string>;
  try {
    textPromise = res.text().catch(() => '');
  } catch {
    textPromise = Promise.resolve('');
  }
  const text = await waitWithDeadline(textPromise, signal, deadlineAt, () => {
    try { void res.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
    timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
  });
  throwIfAborted(signal);
  return text;
}

async function readResponseJsonWithSignal<T>(
  res: Response,
  signal?: AbortSignal | null,
  deadlineAt?: number,
  timeoutAbort?: AbortController | null,
): Promise<T> {
  throwIfAborted(signal);
  let jsonPromise: Promise<T>;
  try {
    jsonPromise = res.json() as Promise<T>;
  } catch (err) {
    throwIfAborted(signal);
    throw err;
  }
  const json = await waitWithDeadline(jsonPromise, signal, deadlineAt, () => {
    try { void res.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
    timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
  });
  throwIfAborted(signal);
  return json;
}

function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
  });
}

type ApiRequestInit = RequestInit & {
  bearerToken?: string;
  expectedUserId?: string | null;
  skipAuthExpired?: boolean;
  shouldNotifyAuthExpired?: () => boolean;
  accountUserId?: string | null;
  /** Bounded per-attempt timeout in ms; pass `false` to disable automatic timeout. */
  timeoutMs?: number | false;
};

const DEFAULT_API_REQUEST_TIMEOUT_MS = 25_000;
const SERVER_DISCOVERY_REQUEST_TIMEOUT_MS = 8_000;
const LOGIN_AUTH_REQUEST_TIMEOUT_MS = 12_000;
const LONG_RUNNING_API_PATH_SEGMENTS = [
  '/upload',
  '/uploads',
  '/download',
  '/r2-relay',
  '/speech',
  '/tts',
  '/capabilities',
  '/exec',
  '/computer-use',
  '/cloud-docs',
  '/upgrade',
  '/install',
  '/convert',
  '/export',
  '/import',
  '/terminal',
];

function maybeNotifyAuthExpired(opts: ApiRequestInit, reason: string): void {
  if (opts.skipAuthExpired) return;
  if (opts.shouldNotifyAuthExpired && !opts.shouldNotifyAuthExpired()) return;
  _onAuthExpired?.(reason);
}

function isTransferOrLongRunningRequest(path: string, fetchOpts: RequestInit): boolean {
  const body = fetchOpts.body;
  if (
    (typeof FormData !== 'undefined' && body instanceof FormData)
    || (typeof Blob !== 'undefined' && body instanceof Blob)
    || (typeof ArrayBuffer !== 'undefined' && (body instanceof ArrayBuffer || ArrayBuffer.isView(body)))
    || (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream)
  ) {
    return true;
  }
  const normalized = normalizeApiPath(path);
  return LONG_RUNNING_API_PATH_SEGMENTS.some((seg) => normalized.includes(seg));
}

async function rawFetch(
  path: string,
  opts: ApiRequestInit = {},
  baseUrl = _baseUrl,
  cookieEpoch?: number,
  deadlineContext?: { deadlineAt?: number; timeoutAbort?: AbortController | null },
): Promise<Response> {
  const {
    bearerToken,
    expectedUserId: explicitExpectedUserId,
    skipAuthExpired: _skipAuthExpired,
    shouldNotifyAuthExpired: _shouldNotifyAuthExpired,
    accountUserId: _accountUserId,
    timeoutMs,
    ...fetchOpts
  } = opts;
  const preAuthAnonymous = isPreAuthAnonymousPath(path);
  const effectiveBearer = bearerToken?.trim() || (preAuthAnonymous ? null : _apiKey);
  const signal = fetchOpts.signal;
  throwIfAborted(signal);
  assertCookieEpoch(cookieEpoch);
  const headers = new Headers(fetchOpts.headers);
  if (!headers.has('Content-Type') && fetchOpts.body && !(fetchOpts.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has(CLIENT_TIMEZONE_HEADER)) {
    try {
      const timezone = normalizeClientTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone);
      if (timezone) headers.set(CLIENT_TIMEZONE_HEADER, timezone);
    } catch { /* restricted or incomplete Intl runtime — cron writes still carry their explicit body value */ }
  }
  const effectiveExpectedUserId = explicitExpectedUserId !== undefined
    ? explicitExpectedUserId
    : (preAuthAnonymous ? null : _expectedUserId);
  if (effectiveExpectedUserId && !headers.has(EXPECTED_USER_ID_HEADER)) {
    headers.set(EXPECTED_USER_ID_HEADER, effectiveExpectedUserId);
  }
  if (path.startsWith('/api/auth/') && !path.includes('ws-ticket')) {
    try {
      const telemetry = await waitForPromiseWithSignal(getAuthTelemetryHeaders(), signal);
      for (const [key, value] of Object.entries(telemetry)) {
        if (!headers.has(key)) headers.set(key, value);
      }
    } catch (err) {
      if (signal?.aborted) throw (signal.reason ?? err);
      /* telemetry headers are best-effort — don't block auth requests */
    }
    throwIfAborted(signal);
    assertCookieEpoch(cookieEpoch);
  }
  if (effectiveBearer) {
    // Native / explicit bearer token auth (CSRF middleware skips Bearer auth requests)
    headers.set('Authorization', `Bearer ${effectiveBearer}`);
  } else {
    // Web: cookie auth + CSRF token
    const method = (fetchOpts.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const csrf = getCsrfToken();
      if (csrf) headers.set(HEADER_CSRF, csrf);
    }
  }
  throwIfAborted(signal);
  assertCookieEpoch(cookieEpoch);
  const resolvedTimeoutMs = deadlineContext?.deadlineAt && deadlineContext.deadlineAt > 0
    ? Math.max(0, deadlineContext.deadlineAt - Date.now())
    : resolveApiRequestTimeoutMs(path, fetchOpts, timeoutMs);
  if (deadlineContext?.deadlineAt && deadlineContext.deadlineAt > 0 && resolvedTimeoutMs <= 0) {
    throw new ApiError(0, 'request_timeout');
  }
  // Always forward the caller's exact `signal` unmodified when provided (do not synthesize one,
  // because callers/tests distinguish background vs cancellable requests by signal presence).
  const fetchPromise = fetch(`${baseUrl}${path}`, {
    ...fetchOpts,
    headers,
    ...(signal ? { signal } : {}),
    credentials: effectiveBearer ? 'omit' : 'include',
  });
  const responseWaitPromise = waitForPromiseWithSignal(fetchPromise, signal);
  if (resolvedTimeoutMs <= 0) {
    return await responseWaitPromise;
  }
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const timeoutPromise = new Promise<Response>((_resolve, reject) => {
    timeoutTimer = setTimeout(() => {
      timedOut = true;
      const err = new ApiError(0, 'request_timeout');
      deadlineContext?.timeoutAbort?.abort(err);
      reject(signal?.aborted ? (signal.reason ?? new DOMException('This operation was aborted', 'AbortError')) : err);
    }, resolvedTimeoutMs);
  });
  try {
    return await Promise.race([responseWaitPromise, timeoutPromise]);
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    if (timedOut) {
      responseWaitPromise.catch(() => {});
      fetchPromise.catch(() => {});
    }
  }
}

/**
 * Fetch an already-built API URL while retaining the normal cookie/Bearer,
 * CSRF and identity headers.  Attachment URLs may use a configured origin
 * (rather than the page origin), so passing the URL through rawFetch as a
 * relative path would silently target the wrong host.
 */
async function rawFetchUrl(url: string, opts: RequestInit = {}): Promise<Response> {
  const resolved = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'http://localhost.invalid');
  return rawFetch(`${resolved.pathname}${resolved.search}`, opts, resolved.origin);
}

export interface LocalTcpTunnelTicketResponse {
  ok: boolean;
  ticket: string;
  serverId: string;
  port: number;
  wsPath: string;
  expiresAt: number;
}

export interface NativeAuthExchangeResponse {
  apiKey: string;
  userId: string;
  keyId: string;
}

export async function requestLocalTcpTunnelTicket(
  serverId: string,
  port: number,
): Promise<LocalTcpTunnelTicketResponse> {
  return apiFetch<LocalTcpTunnelTicketResponse>(
    `/api/server/${encodeURIComponent(serverId)}/tcp-tunnel/ticket`,
    {
      method: 'POST',
      body: JSON.stringify({ port }),
    },
  );
}

export interface SessionIdentityAccessContext {
  serverId: string;
  /** Omitted before the session exists (new-session dialog). */
  sessionName?: string;
  /** Explicit companion/account scope when invoked from a multi-account window. */
  accountUserId?: string | null;
}

/**
 * Identity profiles belong to the machine OWNER. Server/session-bound routes
 * resolve that owner server-side, so a participant edits the profiles the
 * owner's daemon actually applies; the bare account route is only for the
 * caller's own profiles.
 */
function sessionIdentityApiPath(context?: SessionIdentityAccessContext): string {
  if (!context) return SESSION_IDENTITY_API_PATH;
  const server = `/api/server/${encodeURIComponent(context.serverId)}`;
  return context.sessionName
    ? `${server}/sessions/${encodeURIComponent(context.sessionName)}/identity`
    : `${server}/identity`;
}

function sessionIdentityQuery(
  scope: SessionIdentityScope,
  scopeKey: string,
  context?: SessionIdentityAccessContext,
  localOnly?: boolean,
): string {
  const localParam = localOnly ? '&localOnly=true' : '';
  return `${sessionIdentityApiPath(context)}?scope=${encodeURIComponent(scope)}&scopeKey=${encodeURIComponent(scopeKey)}${localParam}`;
}

export type SessionIdentityProfileWithMeta = SessionIdentityProfile & {
  canonicalProject?: boolean;
};

export async function fetchSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
  context?: SessionIdentityAccessContext,
  localOnly?: boolean,
): Promise<SessionIdentityProfileWithMeta | null> {
  const response = await apiFetch<{
    profile: SessionIdentityProfile | null;
    scopeKey?: string;
    canonicalProject?: boolean;
  }>(
    sessionIdentityQuery(scope, scopeKey, context, localOnly),
    {
      cache: 'no-store',
      ...(context?.accountUserId !== undefined ? { accountUserId: context.accountUserId } : {}),
    },
  );
  const canonicalMeta = typeof response.canonicalProject === 'boolean'
    ? { canonicalProject: response.canonicalProject }
    : {};
  if (response.profile) return { ...response.profile, ...canonicalMeta };
  if (response.scopeKey || typeof response.canonicalProject === 'boolean') {
    return {
      scope,
      scopeKey: response.scopeKey ?? '',
      content: '',
      contentHash: '',
      revision: 0,
      updatedAt: 0,
      source: 'web',
      ...canonicalMeta,
    };
  }
  return null;
}

export async function saveSessionIdentityProfile(input: {
  scope: SessionIdentityScope;
  scopeKey: string;
  content: string;
  sourceFile?: string;
  localOnly?: boolean;
}, context?: SessionIdentityAccessContext): Promise<SessionIdentityProfile> {
  const response = await apiFetch<{ profile: SessionIdentityProfile }>(sessionIdentityApiPath(context), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    ...(context?.accountUserId !== undefined ? { accountUserId: context.accountUserId } : {}),
  });
  return response.profile;
}

export async function clearSessionIdentityProfile(
  scope: SessionIdentityScope,
  scopeKey: string,
  context?: SessionIdentityAccessContext,
  localOnly?: boolean,
): Promise<boolean> {
  const response = await apiFetch<{ deleted: boolean }>(sessionIdentityQuery(scope, scopeKey, context, localOnly), {
    method: 'DELETE',
    ...(context?.accountUserId !== undefined ? { accountUserId: context.accountUserId } : {}),
  });
  return response.deleted;
}

const NON_SESSION_AUTH_PATHS = new Set([
  '/api/auth/refresh',
  '/api/auth/register',
  AUTH_OAUTH_CONFIG_PATH,
  '/api/auth/email/config',
  '/api/auth/password/login',
  '/api/auth/password/register',
  '/api/auth/password/reset',
  '/api/auth/token-exchange',
  '/api/auth/logout',
  '/api/auth/switch-account',
  '/api/auth/passkey/native',
  '/api/auth/passkey/desktop/exchange',
  '/api/qr-auth/create',
  '/api/qr-auth/poll',
  '/api/qr-auth/exchange',
]);

const NON_SESSION_AUTH_PREFIXES = [
  '/api/auth/passkey/login/',
  '/api/auth/passkey/register/',
];

const PRE_AUTH_ANONYMOUS_PATHS = new Set([
  '/api/auth/refresh',
  '/api/auth/register',
  AUTH_OAUTH_CONFIG_PATH,
  '/api/auth/email/config',
  '/api/auth/password/login',
  '/api/auth/password/register',
  '/api/auth/password/reset',
  '/api/auth/token-exchange',
  '/api/auth/passkey/native',
  '/api/auth/passkey/desktop/exchange',
  '/api/qr-auth/create',
  '/api/qr-auth/poll',
  '/api/qr-auth/exchange',
]);

const PRE_AUTH_ANONYMOUS_PREFIXES = [
  '/api/auth/passkey/login/',
];

const CREDENTIAL_VERIFICATION_401_PATHS = new Set([
  '/api/auth/password/change',
]);

const CREDENTIAL_VERIFICATION_401_ERRORS = new Set<string>([
  AUTH_ERROR_CODES.INVALID_CREDENTIALS,
  AUTH_ERROR_CODES.INVALID_OLD_PASSWORD,
]);

const CREDENTIAL_VERIFICATION_401_BODY_TIMEOUT_MS = 2_000;

function normalizeApiPath(path: string): string {
  const withoutQuery = (path.split(/[?#]/, 1)[0] ?? path).trim().toLowerCase();
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery;
}

function isNonSessionAuthPath(path: string): boolean {
  const normalized = normalizeApiPath(path);
  if (NON_SESSION_AUTH_PATHS.has(normalized)) return true;
  return NON_SESSION_AUTH_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isPreAuthAnonymousPath(path: string): boolean {
  const normalized = normalizeApiPath(path);
  if (PRE_AUTH_ANONYMOUS_PATHS.has(normalized)) return true;
  return PRE_AUTH_ANONYMOUS_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function isCredentialVerification401Path(path: string): boolean {
  return CREDENTIAL_VERIFICATION_401_PATHS.has(normalizeApiPath(path));
}

async function read401BodyBounded(
  res: Response,
  signal?: AbortSignal | null,
  timeoutMs = CREDENTIAL_VERIFICATION_401_BODY_TIMEOUT_MS,
  deadlineAt?: number,
  timeoutAbort?: AbortController | null,
): Promise<string | null> {
  throwIfAborted(signal);
  const hasOverallDeadline = Boolean(deadlineAt && deadlineAt > 0);
  const remaining = hasOverallDeadline ? Math.max(0, deadlineAt! - Date.now()) : timeoutMs;
  if (hasOverallDeadline && remaining <= 0) {
    try { void res.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
    timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
    throw new ApiError(0, 'request_timeout');
  }
  const effectiveTimeoutMs = hasOverallDeadline ? Math.min(timeoutMs, remaining) : timeoutMs;
  const deadlineExpiredFirst = hasOverallDeadline && remaining <= timeoutMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      readResponseTextWithSignal(res, signal, deadlineAt, timeoutAbort),
      new Promise<null>((resolve, reject) => {
        timer = setTimeout(() => {
          if (deadlineExpiredFirst) {
            try { void res.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
            timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
            reject(signal?.aborted ? (signal.reason ?? new DOMException('This operation was aborted', 'AbortError')) : new ApiError(0, 'request_timeout'));
            return;
          }
          resolve(null);
        }, effectiveTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export function isAuthIdentityChangedBody(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  if (trimmed === AUTH_IDENTITY_ERRORS.CHANGED || trimmed === 'expected_user_id_mismatch') {
    return true;
  }
  try {
    const parsed = JSON.parse(trimmed) as { error?: unknown; code?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const topCode = typeof parsed.error === 'string'
      ? parsed.error
      : typeof parsed.code === 'string'
        ? parsed.code
        : '';
    return topCode === AUTH_IDENTITY_ERRORS.CHANGED || topCode === 'expected_user_id_mismatch';
  } catch {
    return false;
  }
}

function isStaleRequestBinding(
  startBaseUrl: string,
  startExpectedUserId: string | null,
  startAuthEpoch: number,
  explicitExpectedUserId?: string | null,
): boolean {
  if (_baseUrl !== startBaseUrl || _authIdentityEpoch !== startAuthEpoch) return true;
  if (explicitExpectedUserId === undefined && startExpectedUserId !== null && _expectedUserId !== startExpectedUserId) {
    return true;
  }
  return false;
}

function assertCookieEpoch(cookieEpoch?: number): void {
  if (cookieEpoch !== undefined && _authCookieEpoch !== cookieEpoch) {
    throw new ApiError(503, 'auth_cookie_mutex_aborted');
  }
}

async function throw409ApiError(
  res: Response,
  signal: AbortSignal | null | undefined,
  startBaseUrl: string,
  startExpectedUserId: string | null,
  startAuthEpoch: number,
  explicitExpectedUserId?: string | null,
  cookieEpoch?: number,
  opts: ApiRequestInit = {},
  deadlineAt?: number,
  timeoutAbort?: AbortController | null,
): Promise<never> {
  const body = await readResponseTextWithSignal(res, signal, deadlineAt, timeoutAbort);
  throwIfAborted(signal);
  assertCookieEpoch(cookieEpoch);
  if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, explicitExpectedUserId)) {
    throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
  }
  if (isAuthIdentityChangedBody(body)) {
    maybeNotifyAuthExpired(opts, AUTH_IDENTITY_ERRORS.CHANGED);
  }
  throw new ApiError(res.status, body);
}

function assertSameRequestBinding(
  startBaseUrl: string,
  startExpectedUserId: string | null,
  startAuthEpoch: number,
  cookieEpoch?: number,
): void {
  assertCookieEpoch(cookieEpoch);
  if (_baseUrl !== startBaseUrl || _expectedUserId !== startExpectedUserId || _authIdentityEpoch !== startAuthEpoch) {
    throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
  }
}

const COOKIE_MUTATING_AUTH_PATHS = new Set([
  '/api/auth/switch-account',
  '/api/auth/logout',
  '/api/auth/accounts',
  '/api/auth/password/login',
  '/api/auth/password/register',
  '/api/auth/password/change',
  '/api/auth/passkey/login/complete',
  '/api/auth/passkey/register/complete',
  '/api/auth/passkey/desktop/exchange',
  '/api/auth/passkey/password/setup',
  '/api/qr-auth/exchange',
]);

function isNativeAuthRequestBody(body: BodyInit | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  try {
    const parsed = JSON.parse(body) as { native?: unknown } | null;
    return parsed?.native === true;
  } catch {
    return false;
  }
}

function isBrowserSessionQrExchangeBody(body: BodyInit | null | undefined): boolean {
  if (typeof body !== 'string') return false;
  try {
    const parsed = JSON.parse(body) as { browserSession?: unknown } | null;
    return parsed?.browserSession === true;
  } catch {
    return false;
  }
}

function parseLogoutBodyUserId(body: BodyInit | null | undefined): { all?: boolean; userId?: string } | null {
  if (typeof body !== 'string') return null;
  try {
    const parsed = JSON.parse(body) as { all?: unknown; userId?: unknown } | null;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      all: parsed.all === true,
      userId: typeof parsed.userId === 'string' ? parsed.userId : undefined,
    };
  } catch {
    return null;
  }
}

export async function apiFetch<T = unknown>(
  path: string,
  opts: ApiRequestInit = {},
): Promise<T> {
  const normalizedPath = normalizeApiPath(path);
  const isNativeQuery = path.includes('native=1') || isNativeAuthRequestBody(opts.body);
  const isQrExchangeWithoutBrowserCookie = normalizedPath === '/api/qr-auth/exchange' && !isBrowserSessionQrExchangeBody(opts.body);
  const isCookieAccountMutation =
    COOKIE_MUTATING_AUTH_PATHS.has(normalizedPath)
    && !isQrExchangeWithoutBrowserCookie
    && !(opts.bearerToken?.trim() || (!isPreAuthAnonymousPath(path) && _apiKey) || isNativeQuery);
  if (isCookieAccountMutation) {
    if (normalizedPath === '/api/auth/switch-account' || normalizedPath === '/api/auth/logout') {
      stopProactiveRefresh();
    }
    return enqueueAuthCookieOp(async (enqueuedEpoch) => {
      if (_authCookieEpoch !== enqueuedEpoch) {
        throw new ApiError(503, 'auth_cookie_mutex_aborted');
      }
      const result = await apiFetchInner<T>(path, opts, { heldAuthCookieQueue: true, cookieEpoch: enqueuedEpoch });
      if (_authCookieEpoch !== enqueuedEpoch) {
        throw new ApiError(503, 'auth_cookie_mutex_aborted');
      }
      if (normalizedPath === '/api/auth/switch-account') {
        clearCompanionAccountState();
        const switchedUserId = (result as { user?: { id?: string } } | null)?.user?.id ?? null;
        writeCookieActiveUserMarker(switchedUserId);
        publishRefreshMessage({ type: 'account-changed', owner: _refreshTabId, userId: switchedUserId });
      } else if (normalizedPath === '/api/auth/logout') {
        const logoutBody = parseLogoutBodyUserId(opts.body);
        const remaining = (result as { remainingAccounts?: unknown } | null)?.remainingAccounts;
        const affectedActive = !logoutBody?.userId || logoutBody.all || logoutBody.userId === _expectedUserId || remaining === 0;
        if (affectedActive) {
          clearCompanionAccountState();
          writeCookieActiveUserMarker(null);
          publishRefreshMessage({ type: 'account-changed', owner: _refreshTabId, userId: null });
        } else if (logoutBody?.userId) {
          clearCompanionAccountState(logoutBody.userId);
        }
      } else if (normalizedPath !== '/api/auth/accounts') {
        const payload = result as {
          passwordMustChange?: boolean;
          pending?: boolean;
          userId?: string;
          user?: { id?: string };
        } | null;
        if (!payload?.passwordMustChange && !payload?.pending) {
          const nextUserId = payload?.userId ?? payload?.user?.id ?? null;
          writeCookieActiveUserMarker(nextUserId);
          publishRefreshMessage({ type: 'account-changed', owner: _refreshTabId, userId: nextUserId });
        }
      }
      return result;
    });
  }
  return apiFetchInner<T>(path, opts, { heldAuthCookieQueue: false });
}

function safeDecodePathSegment(segment: string | undefined): string | null {
  if (!segment) return null;
  try {
    const decoded = decodeURIComponent(segment).trim();
    return decoded || null;
  } catch {
    return segment.trim() || null;
  }
}

export function resolveScopedAccountUserId(path: string, explicitAccountUserId?: string | null): string | null {
  if (explicitAccountUserId !== undefined) {
    const clean = typeof explicitAccountUserId === 'string' ? (explicitAccountUserId.trim() || null) : null;
    if (!clean || clean === _expectedUserId) return null;
    return clean;
  }
  let resolved: string | null = null;
  try {
    const url = new URL(path, 'http://localhost.invalid');
    const parts = url.pathname.split('/');
    if (parts[1] === 'api') {
      if (parts[2] === 'server' && parts[3]) {
        const serverId = safeDecodePathSegment(parts[3]);
        if (serverId) {
          if (_activeServerScope && _activeServerScope.serverId === serverId) {
            return _activeServerScope.accountUserId && _activeServerScope.accountUserId !== _expectedUserId
              ? _activeServerScope.accountUserId
              : null;
          }
          resolved = _serverAccountOwners.get(serverId) ?? _controlledNodeAccountOwners.get(serverId) ?? null;
        }
      } else if (parts[2] === 'machines') {
        if (parts[3] === 'desk-binding' || parts[3] === 'host-link') {
          const machineId = url.searchParams.get('serverId')?.trim();
          if (machineId) resolved = _controlledNodeAccountOwners.get(machineId) ?? null;
        } else if (parts[3]) {
          const machineId = safeDecodePathSegment(parts[3]);
          if (machineId) resolved = _controlledNodeAccountOwners.get(machineId) ?? null;
        }
      } else if (parts[2] === 'onlyoffice' && parts[3] === 'doc' && parts[4] === 'state') {
        const serverId = url.searchParams.get('serverId')?.trim();
        if (serverId) {
          if (_activeServerScope && _activeServerScope.serverId === serverId) {
            return _activeServerScope.accountUserId && _activeServerScope.accountUserId !== _expectedUserId
              ? _activeServerScope.accountUserId
              : null;
          }
          resolved = _serverAccountOwners.get(serverId) ?? null;
        }
      } else if (parts[2] === 'live-control' && parts[3] === 'computer-use') {
        const serverId = url.searchParams.get('serverId')?.trim();
        if (serverId) {
          if (_activeServerScope && _activeServerScope.serverId === serverId) {
            return _activeServerScope.accountUserId && _activeServerScope.accountUserId !== _expectedUserId
              ? _activeServerScope.accountUserId
              : null;
          }
          resolved = _serverAccountOwners.get(serverId) ?? _controlledNodeAccountOwners.get(serverId) ?? null;
        }
      } else if (parts[2] === 'cloud-docs' && parts[3]) {
        if (parts[3] === 'folders' && parts[4]) {
          const folderId = safeDecodePathSegment(parts[4]);
          if (folderId) resolved = _cloudDocFolderAccountOwners.get(folderId) ?? null;
        } else if (parts[3] === 'shares' && parts[4] && parts[5]) {
          const targetId = safeDecodePathSegment(parts[5]);
          if (targetId) {
            resolved = parts[4] === 'folder'
              ? (_cloudDocFolderAccountOwners.get(targetId) ?? null)
              : (_cloudDocAccountOwners.get(targetId) ?? null);
          }
        } else if (!CLOUD_DOCS_COLLECTION_SEGMENTS.has(parts[3])) {
          const docId = safeDecodePathSegment(parts[3]);
          if (docId) resolved = _cloudDocAccountOwners.get(docId) ?? null;
        }
      }
    }
  } catch {
    return null;
  }
  if (!resolved || resolved === _expectedUserId) return null;
  return resolved;
}

function assertCompanionIdentityEpoch(
  targetUserId: string,
  startBaseUrl: string,
  primaryExpectedUserId: string | null,
  startAuthEpoch: number,
  startCompanionEpoch: number,
  startUserEpoch: number,
): void {
  assertPrimaryAccountUnchanged(startBaseUrl, primaryExpectedUserId, startAuthEpoch);
  if (
    _companionStateEpoch !== startCompanionEpoch
    || (_companionUserEpochs.get(targetUserId) ?? 0) !== startUserEpoch
  ) {
    throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
  }
}

async function resolveValidCompanionToken(
  targetUserId: string,
  signal?: AbortSignal | null,
  options: { forceRefresh?: boolean } = {},
): Promise<string | null> {
  const clean = targetUserId.trim();
  if (!clean || clean === _expectedUserId) return null;
  if (!options.forceRefresh) {
    const cached = getValidCompanionTokenSync(clean);
    if (cached) return cached;
  } else {
    _companionTokens.delete(clean);
  }
  let pending = _companionTokenPromises.get(clean);
  if (!pending) {
    const startBaseUrl = _baseUrl;
    const startExpectedUserId = _expectedUserId;
    const startAuthEpoch = _authIdentityEpoch;
    const startCompanionEpoch = _companionStateEpoch;
    const startUserEpoch = _companionUserEpochs.get(clean) ?? 0;
    pending = (async () => {
      try {
        const res = await apiFetchInner<CompanionTokensResponse>(
          '/api/auth/companion-tokens',
          {
            method: 'POST',
            body: JSON.stringify({ targetUserIds: [clean] }),
            skipAuthExpired: true,
          },
          { heldAuthCookieQueue: false },
        );
        if (
          _baseUrl !== startBaseUrl
          || _expectedUserId !== startExpectedUserId
          || _authIdentityEpoch !== startAuthEpoch
          || _companionStateEpoch !== startCompanionEpoch
          || (_companionUserEpochs.get(clean) ?? 0) !== startUserEpoch
        ) {
          return null;
        }
        const rawTokens = res?.tokens && typeof res.tokens === 'object' ? res.tokens : {};
        setCompanionTokenEntries(rawTokens);
        const list = Object.values(rawTokens);
        const matched = rawTokens[clean]?.token ?? list.find((item) => item.userId === clean)?.token ?? null;
        if (!matched) {
          _companionTokens.delete(clean);
        }
        return matched;
      } catch {
        if (
          _baseUrl === startBaseUrl
          && _expectedUserId === startExpectedUserId
          && _authIdentityEpoch === startAuthEpoch
          && _companionStateEpoch === startCompanionEpoch
          && (_companionUserEpochs.get(clean) ?? 0) === startUserEpoch
        ) {
          _companionTokens.delete(clean);
        }
        return null;
      } finally {
        if (_companionTokenPromises.get(clean) === pending) {
          _companionTokenPromises.delete(clean);
        }
      }
    })();
    _companionTokenPromises.set(clean, pending);
  }
  return waitForPromiseWithSignal(pending, signal);
}

function assertPrimaryAccountUnchanged(
  startBaseUrl: string,
  primaryExpectedUserId: string | null,
  startAuthEpoch: number,
): void {
  if (_baseUrl !== startBaseUrl || _expectedUserId !== primaryExpectedUserId || _authIdentityEpoch !== startAuthEpoch) {
    throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
  }
}

async function apiFetchCompanion<T>(
  path: string,
  opts: ApiRequestInit,
  targetCompanionUserId: string,
  startBaseUrl: string,
  primaryExpectedUserId: string | null,
  startAuthEpoch: number,
): Promise<T> {
  if (
    opts.accountUserId === undefined
    && _activeServerScope?.invalidatedCompanionUserId === targetCompanionUserId
  ) {
    throw new ApiError(401, 'companion_token_unavailable');
  }
  const totalTimeoutMs = resolveApiRequestTimeoutMs(path, opts, opts.timeoutMs);
  const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;
  const timeoutAbort = !opts.signal && deadlineAt > 0 && typeof AbortController !== 'undefined'
    ? new AbortController()
    : null;
  const deadlineCtx = deadlineAt > 0 ? { deadlineAt, timeoutAbort } : undefined;
  const startCompanionEpoch = _companionStateEpoch;
  const startUserEpoch = _companionUserEpochs.get(targetCompanionUserId) ?? 0;
  const token = await waitWithDeadline(resolveValidCompanionToken(targetCompanionUserId, opts.signal), opts.signal, deadlineAt, () => {
    timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
  });
  throwIfAborted(opts.signal);
  assertCompanionIdentityEpoch(
    targetCompanionUserId,
    startBaseUrl,
    primaryExpectedUserId,
    startAuthEpoch,
    startCompanionEpoch,
    startUserEpoch,
  );
  if (!token) {
    throw new ApiError(401, 'companion_token_unavailable');
  }
  const makeRequest = (bearer: string) => rawFetch(
    path,
    {
      ...opts,
      bearerToken: bearer,
      expectedUserId: targetCompanionUserId,
      skipAuthExpired: true,
    },
    startBaseUrl,
    undefined,
    deadlineCtx,
  );
  let res = await makeRequest(token);
  throwIfAborted(opts.signal);
  assertCompanionIdentityEpoch(
    targetCompanionUserId,
    startBaseUrl,
    primaryExpectedUserId,
    startAuthEpoch,
    startCompanionEpoch,
    startUserEpoch,
  );
  if (res.status === 401) {
    _companionTokens.delete(targetCompanionUserId);
    const freshToken = await waitWithDeadline(
      resolveValidCompanionToken(targetCompanionUserId, opts.signal, { forceRefresh: true }),
      opts.signal,
      deadlineAt,
      () => { timeoutAbort?.abort(new ApiError(0, 'request_timeout')); },
    );
    throwIfAborted(opts.signal);
    assertCompanionIdentityEpoch(
      targetCompanionUserId,
      startBaseUrl,
      primaryExpectedUserId,
      startAuthEpoch,
      startCompanionEpoch,
      startUserEpoch,
    );
    if (!freshToken) {
      throw new ApiError(401, 'companion_token_unavailable');
    }
    res = await makeRequest(freshToken);
    throwIfAborted(opts.signal);
    assertCompanionIdentityEpoch(
      targetCompanionUserId,
      startBaseUrl,
      primaryExpectedUserId,
      startAuthEpoch,
      startCompanionEpoch,
      startUserEpoch,
    );
  }
  if (!res.ok) {
    const body = await readResponseTextWithSignal(res, opts.signal, deadlineAt, timeoutAbort);
    assertCompanionIdentityEpoch(
      targetCompanionUserId,
      startBaseUrl,
      primaryExpectedUserId,
      startAuthEpoch,
      startCompanionEpoch,
      startUserEpoch,
    );
    throw new ApiError(res.status, body);
  }
  const json = await readResponseJsonWithSignal<T>(res, opts.signal, deadlineAt, timeoutAbort);
  assertCompanionIdentityEpoch(
    targetCompanionUserId,
    startBaseUrl,
    primaryExpectedUserId,
    startAuthEpoch,
    startCompanionEpoch,
    startUserEpoch,
  );
  return json;
}

async function apiFetchInner<T = unknown>(
  path: string,
  opts: ApiRequestInit = {},
  internalOpts: { heldAuthCookieQueue: boolean; cookieEpoch?: number },
): Promise<T> {
  const pending = getNativeStartupRequests();
  if (pending && !opts.bearerToken?.trim() && !isPreAuthAnonymousPath(path)) {
    const baseUrl = _baseUrl;
    const expectedUserId = _expectedUserId;
    await pending;
    throwIfAborted(opts.signal);
    if (!_apiKey || baseUrl !== _baseUrl || expectedUserId !== _expectedUserId) {
      throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
  }
  const startBaseUrl = _baseUrl;
  const primaryExpectedUserId = _expectedUserId;
  const startExpectedUserId = opts.expectedUserId !== undefined ? opts.expectedUserId : _expectedUserId;
  const startAuthEpoch = _authIdentityEpoch;
  const cookieEpoch = internalOpts.cookieEpoch;
  throwIfAborted(opts.signal);
  assertCookieEpoch(cookieEpoch);

  if (!opts.bearerToken?.trim()) {
    const targetCompanionUserId = resolveScopedAccountUserId(path, opts.accountUserId);
    if (targetCompanionUserId) {
      return apiFetchCompanion<T>(
        path,
        opts,
        targetCompanionUserId,
        startBaseUrl,
        primaryExpectedUserId,
        startAuthEpoch,
      );
    }
  }

  const totalTimeoutMs = resolveApiRequestTimeoutMs(path, opts, opts.timeoutMs);
  const deadlineAt = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;
  const timeoutAbort = !opts.signal && deadlineAt > 0 && typeof AbortController !== 'undefined'
    ? new AbortController()
    : null;
  const deadlineCtx = deadlineAt > 0 ? { deadlineAt, timeoutAbort } : undefined;

  const res = await rawFetch(path, opts, _baseUrl, cookieEpoch, deadlineCtx);

  throwIfAborted(opts.signal);
  assertCookieEpoch(cookieEpoch);

  if (res.status === 409) {
    return await throw409ApiError(res, opts.signal, startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId, cookieEpoch, opts, deadlineAt, timeoutAbort);
  }

  if (res.status === 401) {
    if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId)) {
      throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    if (opts.skipAuthExpired || isNonSessionAuthPath(path)) {
      const body = await readResponseTextWithSignal(res, opts.signal, deadlineAt, timeoutAbort);
      assertCookieEpoch(cookieEpoch);
      throw new ApiError(res.status, body);
    }
    if (isCredentialVerification401Path(path)) {
      const body = await read401BodyBounded(res, opts.signal, CREDENTIAL_VERIFICATION_401_BODY_TIMEOUT_MS, deadlineAt, timeoutAbort);
      assertCookieEpoch(cookieEpoch);
      const errorCode = body === null ? null : parseApiErrorCode(body);
      if (body !== null && errorCode !== null && CREDENTIAL_VERIFICATION_401_ERRORS.has(errorCode)) {
        throw new ApiError(res.status, body);
      }
    }
    // Request-scoped bearer token (such as temporary forced password-change handover) must fail
    // closed without mutating global API key state or falling back to cookie refresh.
    if (opts.bearerToken?.trim()) {
      const body = await readResponseTextWithSignal(res, opts.signal, deadlineAt, timeoutAbort);
      assertCookieEpoch(cookieEpoch);
      throw new ApiError(res.status, body);
    }
    // Native mobile auth is a long-lived Bearer API key, not a refresh-cookie
    // session. An endpoint-specific 401 (for example, a newly added route that
    // has not yet accepted API keys) must never erase a still-valid app login.
    if (_apiKey) {
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      console.warn(`[auth] bearer 401 on ${path} — verifying account before changing login state`);
      let verifyRes: Response;
      try {
        verifyRes = await rawFetch('/api/auth/user/me', { signal: opts.signal, ...(totalTimeoutMs === 0 ? { timeoutMs: false } : {}) }, _baseUrl, cookieEpoch, deadlineCtx);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        if (err instanceof ApiError && err.status === 0 && err.body === 'request_timeout') throw err;
        assertCookieEpoch(cookieEpoch);
        throw new ApiError(503, 'server_unavailable');
      }
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      if (verifyRes.ok) {
        if (path === '/api/auth/user/me') {
          const json = await readResponseJsonWithSignal<T>(verifyRes, opts.signal, deadlineAt, timeoutAbort);
          assertCookieEpoch(cookieEpoch);
          return json;
        }
        const retryRes = await rawFetch(path, opts, _baseUrl, cookieEpoch, deadlineCtx);
        throwIfAborted(opts.signal);
        assertCookieEpoch(cookieEpoch);
        if (retryRes.status === 409) {
          return await throw409ApiError(retryRes, opts.signal, startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId, cookieEpoch, opts, deadlineAt, timeoutAbort);
        }
        if (!retryRes.ok) {
          const body = await readResponseTextWithSignal(retryRes, opts.signal, deadlineAt, timeoutAbort);
          assertCookieEpoch(cookieEpoch);
          throw new ApiError(retryRes.status, body);
        }
        assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
        const json = await readResponseJsonWithSignal<T>(retryRes, opts.signal, deadlineAt, timeoutAbort);
        assertCookieEpoch(cookieEpoch);
        return json;
      }
      if (verifyRes.status >= 500) {
        const body = await readResponseTextWithSignal(verifyRes, opts.signal, deadlineAt, timeoutAbort).catch(() => 'server_unavailable');
        assertCookieEpoch(cookieEpoch);
        throw new ApiError(verifyRes.status, body || 'server_unavailable');
      }
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      maybeNotifyAuthExpired(opts, `401 on ${path} — bearer account verification failed`);
      throw new ApiError(401, 'session_expired');
    }

    console.warn(`[auth] 401 on ${path} — attempting refresh`);
    // Try to refresh the token (with one retry on failure).
    // A single failure might be transient (e.g., CSRF mismatch after cookie rotation).
    for (let attempt = 0; attempt < 2; attempt++) {
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      const refreshAttemptPromise = triggerRefreshForFetch(Boolean(internalOpts.heldAuthCookieQueue));
      let ok: boolean;
      try {
        ok = await waitWithDeadline(refreshAttemptPromise, opts.signal, deadlineAt, () => {
          timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
        });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        assertCookieEpoch(cookieEpoch);
        if (err instanceof ApiError && err.status === 0 && err.body === 'request_timeout') throw err;
        if (err instanceof ApiError && err.status === 409) throw err;
        if (err instanceof ApiError && err.status === 503 && err.body === 'auth_cookie_mutex_aborted') throw err;
        // Refresh threw (5xx or network error) — server unavailable, not session expired.
        throw new ApiError(503, 'server_unavailable');
      }
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      if (_lastRefreshFailure?.status === 409) {
        throw new ApiError(409, _lastRefreshFailure.body || AUTH_IDENTITY_ERRORS.CHANGED);
      }
      if (ok) {
        const retryRes = await rawFetch(path, opts, _baseUrl, cookieEpoch, deadlineCtx);
        throwIfAborted(opts.signal);
        assertCookieEpoch(cookieEpoch);
        if (retryRes.status === 409) {
          return await throw409ApiError(retryRes, opts.signal, startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId, cookieEpoch, opts, deadlineAt, timeoutAbort);
        }
        if (!retryRes.ok) {
          const body = await readResponseTextWithSignal(retryRes, opts.signal, deadlineAt, timeoutAbort);
          assertCookieEpoch(cookieEpoch);
          throw new ApiError(retryRes.status, body);
        }
        if (
          (opts.expectedUserId === undefined && startExpectedUserId !== null)
          || (typeof opts.expectedUserId === 'string' && _authIdentityEpoch !== startAuthEpoch)
        ) {
          assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
        }
        const json = await readResponseJsonWithSignal<T>(retryRes, opts.signal, deadlineAt, timeoutAbort);
        assertCookieEpoch(cookieEpoch);
        return json;
      }
      // First attempt failed — wait briefly and retry once (cookies may have been updated)
      if (attempt === 0) {
        await waitWithDeadline(sleepWithSignal(1000, opts.signal), opts.signal, deadlineAt, () => {
          timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
        });
        assertCookieEpoch(cookieEpoch);
      }
    }
    throwIfAborted(opts.signal);
    assertCookieEpoch(cookieEpoch);
    // 429 and other non-auth refresh failures (408, 409, 5xx) are transient or identity conflicts.
    // Do not verify /me and call onAuthExpired: the current session may still be valid.
    if (_lastRefreshFailure && !isAuthRejectionRefreshStatus(_lastRefreshFailure.status)) {
      throw new ApiError(_lastRefreshFailure.status, _lastRefreshFailure.body);
    }
    // Both refresh attempts failed — but verify session is truly expired before logout.
    // Another tab may have refreshed successfully and our cookies are now valid.
    assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
    let verifyRes: Response;
    try {
      verifyRes = await rawFetch('/api/auth/user/me', { signal: opts.signal, ...(totalTimeoutMs === 0 ? { timeoutMs: false } : {}) }, _baseUrl, cookieEpoch, deadlineCtx);
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (err instanceof ApiError && err.status === 0 && err.body === 'request_timeout') throw err;
      assertCookieEpoch(cookieEpoch);
      throw new ApiError(503, 'server_unavailable');
    }
    throwIfAborted(opts.signal);
    assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
    if (verifyRes.ok) {
      console.warn(`[auth] refresh failed but /me succeeded — session still valid, retrying original request`);
      _lastRefreshAt = Date.now();
      if (path === '/api/auth/user/me') {
        const json = await readResponseJsonWithSignal<T>(verifyRes, opts.signal, deadlineAt, timeoutAbort);
        assertCookieEpoch(cookieEpoch);
        return json;
      }
      const retryRes = await rawFetch(path, opts, _baseUrl, cookieEpoch, deadlineCtx);
      throwIfAborted(opts.signal);
      assertCookieEpoch(cookieEpoch);
        if (retryRes.status === 409) {
          const body = await readResponseTextWithSignal(retryRes, opts.signal, deadlineAt, timeoutAbort);
          throwIfAborted(opts.signal);
          assertCookieEpoch(cookieEpoch);
          if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId)) {
            throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
          }
          if (body.includes(AUTH_IDENTITY_ERRORS.CHANGED)) {
            maybeNotifyAuthExpired(opts, AUTH_IDENTITY_ERRORS.CHANGED);
          }
          throw new ApiError(retryRes.status, body);
        }
        if (!retryRes.ok) {
          const body = await readResponseTextWithSignal(retryRes, opts.signal, deadlineAt, timeoutAbort);
          assertCookieEpoch(cookieEpoch);
          throw new ApiError(retryRes.status, body);
        }
        assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
        const json = await readResponseJsonWithSignal<T>(retryRes, opts.signal, deadlineAt, timeoutAbort);
        assertCookieEpoch(cookieEpoch);
        return json;
      }
      if (verifyRes.status >= 500) {
        const body = await readResponseTextWithSignal(verifyRes, opts.signal, deadlineAt, timeoutAbort).catch(() => 'server_unavailable');
        assertCookieEpoch(cookieEpoch);
        throw new ApiError(verifyRes.status, body || 'server_unavailable');
      }
      throwIfAborted(opts.signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
      console.warn(`[auth] LOGOUT: refresh failed twice + /me failed for ${path}, triggering onAuthExpired`);
      maybeNotifyAuthExpired(opts, `401 on ${path} — refresh failed twice`);
      throw new ApiError(401, 'session_expired');
    }

    // CSRF token mismatch (cookie expired) — refresh session to get new CSRF cookie, then retry
    if (res.status === 403) {
      const body = await readResponseTextWithSignal(res, opts.signal, deadlineAt, timeoutAbort);
      throwIfAborted(opts.signal);
      assertCookieEpoch(cookieEpoch);
      if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId)) {
        throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
      }
      if (body.includes('csrf_rejected')) {
        console.warn(`[auth] CSRF rejected on ${path} — refreshing session for new CSRF cookie`);
        if (opts.expectedUserId === undefined) {
          assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
        }
        const csrfRefreshPromise = triggerRefreshForFetch(Boolean(internalOpts.heldAuthCookieQueue));
        try {
          const ok = await waitWithDeadline(csrfRefreshPromise, opts.signal, deadlineAt, () => {
            timeoutAbort?.abort(new ApiError(0, 'request_timeout'));
          });
          throwIfAborted(opts.signal);
          assertCookieEpoch(cookieEpoch);
          if (opts.expectedUserId === undefined) {
            assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
          }
          if (ok) {
            const retryRes = await rawFetch(path, opts, _baseUrl, cookieEpoch, deadlineCtx);
            throwIfAborted(opts.signal);
            assertCookieEpoch(cookieEpoch);
            if (retryRes.status === 409) {
              return await throw409ApiError(retryRes, opts.signal, startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId, cookieEpoch, opts, deadlineAt, timeoutAbort);
            }
            if (!retryRes.ok) {
              const retryBody = await readResponseTextWithSignal(retryRes, opts.signal, deadlineAt, timeoutAbort);
              assertCookieEpoch(cookieEpoch);
              throw new ApiError(retryRes.status, retryBody);
            }
            if (opts.expectedUserId === undefined) {
              assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
            }
            const json = await readResponseJsonWithSignal<T>(retryRes, opts.signal, deadlineAt, timeoutAbort);
            assertCookieEpoch(cookieEpoch);
            return json;
          }
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          if (err instanceof ApiError && err.status === 0 && err.body === 'request_timeout') throw err;
          assertCookieEpoch(cookieEpoch);
          if (err instanceof ApiError && err.status === 409) throw err;
          if (err instanceof ApiError && err.status === 503 && err.body === 'auth_cookie_mutex_aborted') throw err;
          /* refresh failed */
        }
        throwIfAborted(opts.signal);
        assertCookieEpoch(cookieEpoch);
        throw new ApiError(403, body);
      }
      throwIfAborted(opts.signal);
      // The ACCOUNT was disabled (or is pending) while this session was open: the server refuses every credential of it with these codes.
      // Never fire global logout when probing another target account (skipAuthExpired / NON_SESSION_AUTH_PATHS)
      // or when a stale response arrives after the client already switched accounts.
      if (
        !opts.skipAuthExpired
        && !isNonSessionAuthPath(path)
        && !isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, opts.expectedUserId)
        && (body.includes(AUTH_ERROR_CODES.ACCOUNT_DISABLED) || body.includes(AUTH_ERROR_CODES.ACCOUNT_PENDING))
      ) {
        maybeNotifyAuthExpired(opts, body.includes(AUTH_ERROR_CODES.ACCOUNT_PENDING) ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED);
      }
      throw new ApiError(403, body);
    }

  if (!res.ok) {
    const body = await readResponseTextWithSignal(res, opts.signal, deadlineAt, timeoutAbort);
    assertCookieEpoch(cookieEpoch);
    throw new ApiError(res.status, body);
  }

  const assertBindingStillCurrent = () => {
    assertCookieEpoch(cookieEpoch);
    if (
      (opts.expectedUserId === undefined && startExpectedUserId !== null)
      || (typeof opts.expectedUserId === 'string' && _authIdentityEpoch !== startAuthEpoch)
    ) {
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch, cookieEpoch);
    }
  };
  assertBindingStillCurrent();

  const json = await readResponseJsonWithSignal<T>(res, opts.signal, deadlineAt, timeoutAbort);
  assertBindingStillCurrent();
  return json;
}

export async function sendSessionViaHttp(
  serverId: string,
  payload: Record<string, unknown>,
  options?: { accountUserId?: string | null; externalRelayOrigin?: string | null; signal?: AbortSignal },
): Promise<void> {
  const path = `/api/server/${encodeURIComponent(serverId)}/session/send`;
  const init: RequestInit = {
    method: 'POST',
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
  };
  if (options?.externalRelayOrigin) {
    const { relayApiFetch } = await import('./multi-relay.js');
    await relayApiFetch(options.externalRelayOrigin, path, init);
    return;
  }
  await apiFetch(path, {
    ...init,
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function cancelSessionViaHttp(
  serverId: string,
  payload: Record<string, unknown>,
  options?: { accountUserId?: string | null; externalRelayOrigin?: string | null },
): Promise<void> {
  const path = `/api/server/${encodeURIComponent(serverId)}/session/cancel`;
  const init: RequestInit = {
    method: 'POST',
    body: JSON.stringify(payload),
  };
  if (options?.externalRelayOrigin) {
    const { relayApiFetch } = await import('./multi-relay.js');
    await relayApiFetch(options.externalRelayOrigin, path, init);
    return;
  }
  await apiFetch(path, {
    ...init,
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function closeServerTaskPair(
  serverId: string,
  taskId: string,
  body: TaskPairCloseRequestBody = { action: 'cancel' },
): Promise<TaskPairCloseResponse> {
  try {
    return await apiFetch<TaskPairCloseResponse>(
      `/api/server/${encodeURIComponent(serverId)}/task-pairs/${encodeURIComponent(taskId)}/close`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  } catch (err) {
    if (err instanceof ApiError && err.code) {
      return { ok: false, taskId, error: err.code };
    }
    return { ok: false, taskId, error: TASK_PAIR_CLOSE_ERROR.REJECTED, detail: err instanceof Error ? err.message : undefined };
  }
}

export const TASK_PAIR_BRIEF_HTTP_TIMEOUT_MS = TASK_PAIR_BRIEF_TIMEOUT_MS + 5_000;

export async function fetchServerTaskPairBrief(
  serverId: string,
  taskId: string,
  opts?: { signal?: AbortSignal },
): Promise<TaskPairBriefResponse> {
  const timeout = createTimeoutSignal(TASK_PAIR_BRIEF_HTTP_TIMEOUT_MS);
  const controller = new AbortController();
  const onTimeout = () => {
    controller.abort(timeout.signal.reason ?? new DOMException('The operation timed out.', 'TimeoutError'));
  };
  const onCallerAbort = () => {
    controller.abort(opts?.signal?.reason);
  };
  if (opts?.signal?.aborted) {
    controller.abort(opts.signal.reason);
  } else {
    timeout.signal.addEventListener('abort', onTimeout, { once: true });
    opts?.signal?.addEventListener('abort', onCallerAbort, { once: true });
  }
  try {
    return await apiFetch<TaskPairBriefResponse>(
      `/api/server/${encodeURIComponent(serverId)}/task-pairs/${encodeURIComponent(taskId)}/brief`,
      { signal: controller.signal },
    );
  } catch (err) {
    if (timeout.signal.aborted || (err instanceof DOMException && err.name === 'TimeoutError')) {
      return { ok: false, taskId, error: TASK_PAIR_BRIEF_ERROR.TIMEOUT };
    }
    if (err instanceof ApiError && err.code) {
      return { ok: false, taskId, error: err.code };
    }
    return { ok: false, taskId, error: TASK_PAIR_BRIEF_ERROR.REQUEST_FAILED };
  } finally {
    timeout.clear?.();
    timeout.signal.removeEventListener('abort', onTimeout);
    opts?.signal?.removeEventListener('abort', onCallerAbort);
  }
}

export interface CreateShareRequest {
  target: ShareTarget;
  targetUserId: string;
  /** Backward-compatible alias for older callers; createShare sends targetUserId on the wire. */
  targetUser?: string;
  role: ShareRole;
}

export interface CreateShareResponse {
  share: ShareGrantSummary;
}

export interface ListSharesResponse {
  shares: ShareGrantSummary[];
}

export interface UpdateShareRequest {
  role?: ShareRole;
  expiresAt?: number | null;
}

function normalizeShareGrantSummary(value: unknown): ShareGrantSummary {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const targetUser = raw.targetUser && typeof raw.targetUser === 'object'
    ? raw.targetUser as Record<string, unknown>
    : {};
  const targetUserId = typeof raw.targetUserId === 'string'
    ? raw.targetUserId
    : typeof targetUser.id === 'string'
      ? targetUser.id
      : '';
  const targetUserDisplayName = typeof raw.targetUserDisplayName === 'string'
    ? raw.targetUserDisplayName
    : typeof targetUser.displayName === 'string'
      ? targetUser.displayName
      : targetUserId;
  return {
    ...(raw as Partial<ShareGrantSummary>),
    id: typeof raw.id === 'string' ? raw.id : '',
    targetUserId,
    targetUserDisplayName,
    role: raw.role === 'participant' ? 'participant' : 'viewer',
    status: typeof raw.status === 'string' ? raw.status as ShareGrantSummary['status'] : 'active',
  };
}

function buildShareTargetParams(target: ShareTarget): URLSearchParams {
  const params = new URLSearchParams();
  params.set('targetKind', target.kind);
  if (target.kind === 'main') params.set('sessionName', target.sessionName);
  if (target.kind === 'subsession') params.set('subSessionId', target.subSessionId);
  return params;
}

export async function listSharesForTarget(serverId: string, target: ShareTarget): Promise<ShareGrantSummary[]> {
  const params = buildShareTargetParams(target);
  const res = await apiFetch<ListSharesResponse>(
    `/api/server/${encodeURIComponent(serverId)}/shares?${params.toString()}`,
  );
  return Array.isArray(res.shares) ? res.shares.map(normalizeShareGrantSummary) : [];
}

export async function listManagedSharesForServer(serverId: string): Promise<ShareGrantSummary[]> {
  const res = await apiFetch<ListSharesResponse>(`/api/server/${encodeURIComponent(serverId)}/shares`);
  return Array.isArray(res.shares) ? res.shares.map(normalizeShareGrantSummary) : [];
}

export async function createShare(serverId: string, request: CreateShareRequest): Promise<ShareGrantSummary> {
  const targetUserId = request.targetUserId || request.targetUser || '';
  const res = await apiFetch<CreateShareResponse>(`/api/server/${encodeURIComponent(serverId)}/shares`, {
    method: 'POST',
    body: JSON.stringify({
      target: request.target,
      targetUserId,
      role: request.role,
    }),
  });
  return normalizeShareGrantSummary(res.share);
}

export async function updateShare(serverId: string, shareId: string, request: UpdateShareRequest): Promise<ShareGrantSummary> {
  const res = await apiFetch<CreateShareResponse>(
    `/api/server/${encodeURIComponent(serverId)}/shares/${encodeURIComponent(shareId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(request),
    },
  );
  return normalizeShareGrantSummary(res.share);
}

export async function revokeShare(serverId: string, shareId: string): Promise<ShareGrantSummary> {
  const res = await apiFetch<CreateShareResponse>(
    `/api/server/${encodeURIComponent(serverId)}/shares/${encodeURIComponent(shareId)}`,
    { method: 'DELETE' },
  );
  return normalizeShareGrantSummary(res.share);
}

export type { CliControlRuntimeStatus, CliControlTeamOption, HostCliControlPolicyResponse };

export async function getServerCliControl(serverId: string): Promise<HostCliControlPolicyResponse> {
  return apiFetch<HostCliControlPolicyResponse>(
    `/api/server/${encodeURIComponent(serverId)}/cli-control`,
    { method: 'GET' },
  );
}

export async function updateServerCliControl(
  serverId: string,
  payload: { enabled: boolean; teamIds?: string[]; autoUnlockEnabled?: boolean },
): Promise<HostCliControlPolicyResponse> {
  return apiFetch<HostCliControlPolicyResponse>(
    `/api/server/${encodeURIComponent(serverId)}/cli-control`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
}

export interface MyPrivateDevicePolicyResponse {
  ok: boolean;
  serverId: string;
  blockPrivateDevices: boolean;
}

export async function getMyServerPrivateDevicePolicy(serverId: string): Promise<MyPrivateDevicePolicyResponse> {
  return apiFetch<MyPrivateDevicePolicyResponse>(
    `/api/server/${encodeURIComponent(serverId)}/my-private-device-policy`,
    { method: 'GET' },
  );
}

export async function updateMyServerPrivateDevicePolicy(
  serverId: string,
  blockPrivateDevices: boolean,
): Promise<MyPrivateDevicePolicyResponse> {
  return apiFetch<MyPrivateDevicePolicyResponse>(
    `/api/server/${encodeURIComponent(serverId)}/my-private-device-policy`,
    {
      method: 'PATCH',
      body: JSON.stringify({ blockPrivateDevices }),
    },
  );
}

export interface SharedEntrySummary {
  id: string;
  serverId: string;
  serverName: string;
  serverRemark?: string | null;
  role: ShareRole;
  status: 'active' | 'revoked' | 'expired' | 'target-unavailable';
  target: ShareTarget;
  targetLabel: string;
  serverStatus?: string | null;
  lastHeartbeatAt?: number | null;
  statusObservedAt?: number | null;
  blockMyPrivateDevices?: boolean;
  sessionState?: string | null;
  agentType?: string | null;
  parentSessionName?: string | null;
  accountUserId?: string;
  accountBadge?: string;
}

function normalizeSanitizedShareTarget(
  value: unknown,
  fallbackServerId = '',
): { ok: true; target: ShareTarget } | { ok: false; serverId: string } {
  const cleanFallbackServerId = typeof fallbackServerId === 'string' ? fallbackServerId.trim() : '';
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const rawServerId = typeof raw.serverId === 'string' ? raw.serverId.trim() : '';
  const serverId = rawServerId || cleanFallbackServerId;
  if (!serverId) {
    return { ok: false, serverId: '' };
  }
  const normalized = normalizeShareTargetInput({ ...raw, serverId });
  if (!normalized.ok) {
    return { ok: false, serverId };
  }
  if (normalized.target.kind === 'subsession') {
    const subSessionDisplayName = typeof raw.subSessionDisplayName === 'string' && raw.subSessionDisplayName.trim()
      ? raw.subSessionDisplayName.trim()
      : undefined;
    return {
      ok: true,
      target: {
        ...normalized.target,
        ...(subSessionDisplayName ? { subSessionDisplayName } : {}),
      },
    };
  }
  return { ok: true, target: normalized.target };
}

function sanitizeShareTarget(value: unknown, fallbackServerId = ''): ShareTarget {
  const normalized = normalizeSanitizedShareTarget(value, fallbackServerId);
  return normalized.ok ? normalized.target : { kind: 'server', serverId: normalized.serverId };
}

function shareTargetFallbackLabel(target: ShareTarget): string {
  if (target.kind === 'server') return target.serverId;
  if (target.kind === 'main') return target.sessionName;
  return target.subSessionDisplayName || (target.subSessionId ? `deck_sub_${target.subSessionId}` : target.serverId);
}

export function normalizeSharedEntrySummary(value: unknown): SharedEntrySummary {
  const raw = value && typeof value === 'object' ? value as Partial<SharedEntrySummary> & Record<string, unknown> : {};
  const rawServerId = typeof raw.serverId === 'string' ? raw.serverId.trim() : '';
  const target = sanitizeShareTarget(raw.target, rawServerId);
  const serverId = rawServerId || target.serverId;
  const targetLabel = typeof raw.targetLabel === 'string' && raw.targetLabel.trim()
    ? raw.targetLabel
    : shareTargetFallbackLabel(target);
  const sessionState = typeof raw.sessionState === 'string' && raw.sessionState.trim()
    ? raw.sessionState.trim()
    : undefined;
  const agentType = typeof raw.agentType === 'string' && raw.agentType.trim()
    ? raw.agentType.trim()
    : undefined;
  const parentSessionName = typeof raw.parentSessionName === 'string' && raw.parentSessionName.trim()
    ? raw.parentSessionName.trim()
    : undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id : '',
    serverId,
    serverName: typeof raw.serverName === 'string' && raw.serverName.trim() ? raw.serverName : serverId,
    ...(typeof raw.serverRemark === 'string' && raw.serverRemark.trim() ? { serverRemark: raw.serverRemark.trim() } : {}),
    role: raw.role === 'participant' ? 'participant' : 'viewer',
    status: typeof raw.status === 'string' ? raw.status as SharedEntrySummary['status'] : 'active',
    target,
    targetLabel,
    serverStatus: typeof raw.serverStatus === 'string' ? raw.serverStatus : null,
    lastHeartbeatAt: typeof raw.lastHeartbeatAt === 'number' && Number.isFinite(raw.lastHeartbeatAt) && raw.lastHeartbeatAt > 0 ? raw.lastHeartbeatAt : null,
    statusObservedAt: typeof raw.statusObservedAt === 'number' && Number.isFinite(raw.statusObservedAt)
      ? raw.statusObservedAt
      : (typeof raw.lastHeartbeatAt === 'number' && Number.isFinite(raw.lastHeartbeatAt) ? raw.lastHeartbeatAt : null),
    ...(typeof raw.blockMyPrivateDevices === 'boolean' ? { blockMyPrivateDevices: raw.blockMyPrivateDevices } : {}),
    ...(sessionState ? { sessionState } : {}),
    ...(agentType ? { agentType } : {}),
    ...(parentSessionName ? { parentSessionName } : {}),
  };
}

export async function discoverSharedEntries(
  options?: { signal?: AbortSignal; accountUserId?: string | null },
): Promise<SharedEntrySummary[]> {
  const res = await apiFetch<{ shares?: SharedEntrySummary[]; entries?: SharedEntrySummary[] }>(
    '/api/shares',
    {
      signal: options?.signal,
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
  const entries = res.shares ?? res.entries;
  return Array.isArray(entries) ? entries.map(normalizeSharedEntrySummary) : [];
}

export async function updateServerRemark(
  serverId: string,
  remark: string | null,
  options?: { accountUserId?: string | null },
): Promise<string | null> {
  const res = await apiFetch<{ ok?: boolean; remark?: string | null }>(
    `/api/server/${encodeURIComponent(serverId)}/remark`,
    {
      method: 'PATCH',
      body: JSON.stringify({ remark }),
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
  return typeof res?.remark === 'string' && res.remark.trim() ? res.remark.trim() : null;
}

export interface OpenSharedEntryResponse {
  server: {
    id: string;
    name: string;
    remark?: string | null;
    status: string | null;
    lastHeartbeatAt: number | null;
  };
  target: ShareTarget;
  coverage: {
    effectiveRole: ShareRole;
    historyCutoffAt: number;
    nextCoverageRecheckAt: number | null;
    coveringShareIds: string[];
    primaryShareId: string | null;
    authorizedAt: number;
  };
  sessions: Array<{
    sessionName: string;
    title: string;
    state: string;
    agentType: string;
    activeDispatchId?: string | null;
    supervisionMode?: SupervisionMode | null;
  }>;
  subSessions: Array<{
    subSessionId: string;
    sessionName: string;
    title: string;
    type: string;
    parentSessionName: string | null;
    state?: string;
    activeDispatchId?: string | null;
    supervisionMode?: SupervisionMode | null;
  }>;
}

export class SharedOpenTimeoutError extends Error {
  constructor(message = 'Shared entry open timed out') {
    super(message);
    this.name = 'SharedOpenTimeoutError';
  }
}

export interface OpenSharedEntryOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  accountUserId?: string | null;
}

export const DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS = 15_000;

export async function openSharedEntry(
  target: ShareTarget,
  opts?: OpenSharedEntryOptions,
): Promise<OpenSharedEntryResponse> {
  const normalized = normalizeSanitizedShareTarget(target, target?.serverId);
  if (!normalized.ok) {
    throw new ApiError(400, JSON.stringify({ error: 'invalid_body' }));
  }
  const sanitizedTarget = normalized.target;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SHARED_ENTRY_OPEN_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new SharedOpenTimeoutError());
    }, timeoutMs);
  }

  const parentSignal = opts?.signal;
  let onParentAbort: (() => void) | null = null;
  if (parentSignal) {
    if (parentSignal.aborted) {
      if (timer !== null) clearTimeout(timer);
      controller.abort(parentSignal.reason);
      throw parentSignal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    }
    onParentAbort = () => {
      controller.abort(parentSignal.reason);
    };
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    return await apiFetch<OpenSharedEntryResponse>(`/api/shares/open?serverId=${encodeURIComponent(sanitizedTarget.serverId)}`, {
      method: 'POST',
      body: JSON.stringify({ target: sanitizedTarget }),
      signal: controller.signal,
      ...(opts?.accountUserId !== undefined ? { accountUserId: opts.accountUserId } : {}),
    });
  } catch (err) {
    if (timedOut || err instanceof SharedOpenTimeoutError) {
      throw new SharedOpenTimeoutError();
    }
    throw err;
  } finally {
    if (timer !== null) clearTimeout(timer);
    if (parentSignal && onParentAbort) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

function isRetryableNonceExchangeError(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === 'invalid_or_expired_nonce') return false;
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  return true;
}

function createTimeoutSignal(timeoutMs: number): { signal: AbortSignal; clear?: () => void } {
  const timeoutFactory = (AbortSignal as typeof AbortSignal & { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof timeoutFactory === 'function') {
    return { signal: timeoutFactory(timeoutMs) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

async function postNonceExchange(serverUrl: string, nonce: string, timeoutMs: number): Promise<NativeAuthExchangeResponse> {
  const baseUrl = serverUrl.replace(/\/$/, '');
  const deadlineAt = Date.now() + timeoutMs;
  const { signal, clear } = createTimeoutSignal(timeoutMs);
  try {
    const res = await rawFetch('/api/auth/token-exchange', {
      method: 'POST',
      body: JSON.stringify({ nonce }),
      signal,
      timeoutMs,
    }, baseUrl, undefined, { deadlineAt });
    if (!res.ok) {
      const body = await readResponseTextWithSignal(res, signal, deadlineAt).catch(() => '');
      throw new ApiError(res.status, body);
    }
    return await readResponseJsonWithSignal<NativeAuthExchangeResponse>(res, signal, deadlineAt);
  } finally {
    clear?.();
  }
}

export async function exchangeNonce(serverUrl: string, nonce: string): Promise<NativeAuthExchangeResponse> {
  if (!nonce.trim()) {
    throw new ApiError(400, '{"error":"missing_nonce"}');
  }
  return postNonceExchange(serverUrl, nonce, 10_000);
}

export async function exchangeNonceWithRetry(serverUrl: string, nonce: string, maxRetries = 3): Promise<NativeAuthExchangeResponse> {
  const deadlineAt = Date.now() + 30_000;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const now = Date.now();
    const remaining = deadlineAt - now;
    if (remaining <= 0) break;

    const timeoutMs = Math.min(10_000, remaining);
    try {
      return await postNonceExchange(serverUrl, nonce, timeoutMs);
    } catch (error) {
      lastError = error;
      if (!isRetryableNonceExchangeError(error) || attempt >= maxRetries) break;

      const backoffMs = [1000, 2000, 4000][attempt] ?? 4000;
      const nextAttemptAt = Date.now() + backoffMs;
      if (nextAttemptAt >= deadlineAt) break;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  if (lastError) throw lastError;
  throw new ApiError(503, 'token_exchange_failed');
}

export class ApiError extends Error {
  public code: string | null;
  public errorCode: string | null;
  public serverMessage: string | null;

  constructor(public status: number, public body: string) {
    const { code, errorCode, serverMessage } = parseApiErrorDetails(body);
    const detail = (code ?? body ?? '').trim();
    super(detail ? `API ${status}: ${detail}` : `API ${status}`);
    this.name = 'ApiError';
    this.code = code;
    this.errorCode = errorCode;
    this.serverMessage = serverMessage;
  }
}

function parseApiErrorDetails(body: string): {
  code: string | null;
  errorCode: string | null;
  serverMessage: string | null;
} {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; errorCode?: unknown; message?: unknown };
    return {
      code: typeof parsed.error === 'string' ? parsed.error : null,
      errorCode: typeof parsed.errorCode === 'string' ? parsed.errorCode : null,
      serverMessage: typeof parsed.message === 'string' && parsed.message.trim() ? parsed.message.trim() : null,
    };
  } catch {
    return { code: null, errorCode: null, serverMessage: null };
  }
}

function parseApiErrorCode(body: string): string | null {
  return parseApiErrorDetails(body).code;
}

// ── Sub-session API ───────────────────────────────────────────────────────

export interface SubSessionData {
  id: string;
  sessionInstanceId?: string | null;
  runtimeEpoch?: string | null;
  serverId: string;
  type: string;
  state?: string | null;
  runtimeType?: 'process' | 'transport' | null;
  providerId?: string | null;
  providerSessionId?: string | null;
  shellBin?: string | null;
  cwd?: string | null;
  label?: string | null;
  closedAt?: number | null;
  createdAt: number;
  updatedAt: number;
  ccSessionId?: string | null;
  geminiSessionId?: string | null;
  parentSession?: string | null;
  description?: string | null;
  ccPresetId?: string | null;
  // Provider display metadata (populated via WS subsession.created / subsession.sync)
  qwenModel?: string | null;
  qwenAuthType?: string | null;
  qwenAvailableModels?: string[] | null;
  codexAvailableModels?: string[] | null;
  requestedModel?: string | null;
  activeModel?: string | null;
  modelDisplay?: string | null;
  planLabel?: string | null;
  quotaLabel?: string | null;
  quotaUsageLabel?: string | null;
  quotaMeta?: import('../../shared/provider-quota.js').ProviderQuotaMeta | null;
  codexCreditsBalance?: string | null;
  codexCreditsHasCredits?: boolean | null;
  codexCreditsUnlimited?: boolean | null;
  effort?: import('../../shared/effort-levels.js').TransportEffortLevel | null;
  serviceTier?: string | null;
  contextNamespace?: import('../../shared/session-context-bootstrap.js').SessionContextBootstrapState['contextNamespace'] | null;
  contextNamespaceDiagnostics?: string[] | null;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number | null;
  supervisionMode?: SupervisionMode | null;
  transportPendingMessages?: string[] | null;
  transportPendingMessageEntries?: Array<{ clientMessageId: string; text: string }> | null;
  queueEpoch?: string | null;
  queueAuthorityId?: string | null;
  failedMessageEntries?: Array<{ clientMessageId: string; text: string }> | null;
  transportPendingMessageVersion?: number | null;
  /** Execution-clone discriminant projection (the canonical
   *  `EXECUTION_CLONE_KIND` value) when this sub-session is an ephemeral
   *  execution clone. Absent for ordinary sub-sessions. Drives grouped
   *  execution-detail rendering — clones never render as flat top-level peers. */
  executionCloneKind?: string | null;
  /** The owning parent execution run id for an execution clone. Clones sharing a
   *  `parentRunId` are grouped together in the execution-detail view. */
  parentRunId?: string | null;
  incognito?: boolean;
}

export async function listSubSessions(
  serverId: string,
  options?: { accountUserId?: string | null },
): Promise<SubSessionData[]> {
  const res = await apiFetch<{ subSessions: Array<{
    id: string; server_id: string; type: string; shell_bin: string | null;
    runtime_type: 'process' | 'transport' | null; provider_id: string | null; provider_session_id: string | null;
    cwd: string | null; label: string | null; closed_at: number | null;
    created_at: number; updated_at: number; cc_session_id: string | null;
    gemini_session_id: string | null; parent_session: string | null;
    description: string | null; cc_preset_id: string | null;
    requested_model: string | null; active_model: string | null; effort: import('../../shared/effort-levels.js').TransportEffortLevel | null;
    transport_config: Record<string, unknown> | string | null;
    state?: string | null;
  }> }>(
    `/api/server/${serverId}/sub-sessions`,
    options && 'accountUserId' in options ? { accountUserId: options.accountUserId } : undefined,
  );
  return res.subSessions.map((s) => ({
    id: s.id, serverId: s.server_id, type: s.type,
    runtimeType: s.runtime_type ?? getSessionRuntimeType(s.type),
    providerId: s.provider_id, providerSessionId: s.provider_session_id,
    shellBin: s.shell_bin, cwd: s.cwd, label: s.label,
    closedAt: s.closed_at, createdAt: s.created_at, updatedAt: s.updated_at,
    ccSessionId: s.cc_session_id,
    geminiSessionId: s.gemini_session_id,
    parentSession: s.parent_session,
    description: s.description,
    ccPresetId: s.cc_preset_id,
    ...(typeof s.state === 'string' && s.state ? { state: s.state } : {}),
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

export type AutoBootstrapStartDisposition = 'dispatched' | 'queued' | 'reused';

export async function createSubSession(
  serverId: string,
  body: {
    type: string;
    shellBin?: string;
    cwd?: string;
    label?: string;
    ccSessionId?: string;
    parentSession?: string | null;
    description?: string;
    ccPresetId?: string;
    requestedModel?: string | null;
    activeModel?: string | null;
    effort?: import('../../shared/effort-levels.js').TransportEffortLevel | null;
    transportConfig?: Record<string, unknown> | null;
    incognito?: boolean;
    autoBootstrap?: boolean;
  },
): Promise<{
  id: string;
  sessionName: string;
  subSession: SubSessionData;
  reused?: boolean;
  startDisposition?: AutoBootstrapStartDisposition;
}> {
  const { autoBootstrap, ...wireBody } = body;
  const res = await apiFetch<{
    id: string;
    sessionName: string;
    reused?: boolean;
    startDisposition?: AutoBootstrapStartDisposition;
    subSession: {
    id: string; server_id: string; type: string; shell_bin: string | null;
    runtime_type: 'process' | 'transport' | null; provider_id: string | null; provider_session_id: string | null;
    cwd: string | null; label: string | null; closed_at: number | null;
    created_at: number; updated_at: number; cc_session_id: string | null;
    gemini_session_id: string | null; parent_session: string | null; description: string | null; cc_preset_id: string | null;
    requested_model: string | null; active_model: string | null; effort: import('../../shared/effort-levels.js').TransportEffortLevel | null;
    transport_config: Record<string, unknown> | string | null;
    incognito?: boolean;
  } }>(`/api/server/${serverId}/sub-sessions`, {
    method: 'POST',
    body: JSON.stringify({
      ...wireBody,
      cc_session_id: wireBody.ccSessionId ?? null,
      parent_session: wireBody.parentSession ?? null,
      cc_preset_id: wireBody.ccPresetId ?? null,
      requested_model: wireBody.requestedModel ?? null,
      active_model: wireBody.activeModel ?? null,
      effort: wireBody.effort ?? null,
      transport_config: wireBody.transportConfig ?? null,
      ...(autoBootstrap === true ? { auto_bootstrap: true } : {}),
    }),
  });
  const s = res.subSession;
  return {
    id: res.id,
    sessionName: res.sessionName,
    ...(res.reused === true ? { reused: true } : {}),
    ...(res.startDisposition ? { startDisposition: res.startDisposition } : {}),
    subSession: {
      id: s.id, serverId: s.server_id, type: s.type,
      runtimeType: s.runtime_type, providerId: s.provider_id, providerSessionId: s.provider_session_id,
      shellBin: s.shell_bin, cwd: s.cwd, label: s.label,
      closedAt: s.closed_at, createdAt: s.created_at, updatedAt: s.updated_at,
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
      ...(s.incognito === true ? { incognito: true } : {}),
    },
  };
}

export async function patchSubSession(
  serverId: string,
  subId: string,
  body: {
    type?: string | null;
    label?: string | null;
    closedAt?: number | null;
    description?: string | null;
    cwd?: string | null;
    ccPresetId?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    effort?: import('../../shared/effort-levels.js').TransportEffortLevel | null;
    pinned?: boolean;
    transportConfig?: Record<string, unknown> | null;
  },
): Promise<{
  ok?: boolean;
  pending?: boolean;
  superseded?: boolean;
  error?: string;
  errorCode?: string;
  requestId?: string;
  transportConfig?: Record<string, unknown> | null;
  transportConfigVersion?: number;
  applied?: import('../../shared/session-restart-contract.js').AppliedSessionRestartState | null;
}> {
  return apiFetch(`/api/server/${serverId}/sub-sessions/${subId}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function patchSession(
  serverId: string,
  sessionName: string,
  body: {
    label?: string | null;
    description?: string | null;
    cwd?: string | null;
    agentType?: string | null;
    ccPreset?: string | null;
    requestedModel?: string | null;
    activeModel?: string | null;
    effort?: import('../../shared/effort-levels.js').TransportEffortLevel | null;
    transportConfig?: Record<string, unknown> | null;
  },
): Promise<{
  ok?: boolean;
  pending?: boolean;
  superseded?: boolean;
  error?: string;
  errorCode?: string;
  requestId?: string;
  applied?: import('../../shared/session-restart-contract.js').AppliedSessionRestartState | null;
}> {
  return apiFetch(`/api/server/${serverId}/sessions/${sessionName}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export async function patchSessionSupervision(
  serverId: string,
  sessionName: string,
  supervision: Partial<SessionSupervisionSnapshot>,
): Promise<Record<string, unknown> | null> {
  const response = await apiFetch<{ ok: boolean; transportConfig: Record<string, unknown> | null }>(
    `/api/server/${serverId}/sessions/${encodeURIComponent(sessionName)}/supervision`,
    {
      method: 'PATCH',
      body: JSON.stringify({ supervision }),
    },
  );
  return response.transportConfig ?? null;
}

export interface SessionSupervisorDefaultsState {
  defaults: SupervisorDefaultConfig | null;
  accountDefaults: SupervisorDefaultConfig | null;
  deviceDefaults: SupervisorDefaultConfig | null;
  deviceOverrideEnabled: boolean;
  effectiveScope: SupervisorDefaultsEffectiveScope;
  canEditAccountDefaults: boolean;
  accountUpdateFailed?: boolean;
  downgradedFromScope?: 'account';
  accountUpdateFailureReason?: string;
  notice?: string;
}

export interface SaveSessionSupervisorDefaultsOptions {
  deviceOverrideEnabled?: boolean;
  scope?: 'device' | 'account';
}

function parseSessionSupervisorDefaultsState(
  response: {
    defaults?: unknown;
    accountDefaults?: unknown;
    deviceDefaults?: unknown;
    deviceOverrideEnabled?: unknown;
    effectiveScope?: unknown;
    canEditAccountDefaults?: unknown;
    accountUpdateFailed?: unknown;
    downgradedFromScope?: unknown;
    accountUpdateFailureReason?: unknown;
    notice?: unknown;
  },
  fallbackDefaults?: SupervisorDefaultConfig | null,
): SessionSupervisorDefaultsState {
  const defaults = parseSupervisorDefaultConfig(response.defaults) ?? fallbackDefaults ?? null;
  const accountDefaults = parseSupervisorDefaultConfig(response.accountDefaults);
  const deviceDefaults = parseSupervisorDefaultConfig(response.deviceDefaults);
  const deviceOverrideEnabled = response.deviceOverrideEnabled === true;
  const effectiveScope: SupervisorDefaultsEffectiveScope =
    response.effectiveScope === 'device' || response.effectiveScope === 'account' || response.effectiveScope === 'none'
      ? response.effectiveScope
      : (deviceOverrideEnabled ? 'device' : (defaults ? 'account' : 'none'));
  const canEditAccountDefaults = response.canEditAccountDefaults !== false;
  const accountUpdateFailed = response.accountUpdateFailed === true;
  const downgradedFromScope = response.downgradedFromScope === 'account' ? 'account' : undefined;
  const accountUpdateFailureReason = typeof response.accountUpdateFailureReason === 'string'
    && response.accountUpdateFailureReason.trim()
    ? response.accountUpdateFailureReason.trim()
    : undefined;
  const notice = typeof response.notice === 'string' && response.notice.trim()
    ? response.notice.trim()
    : undefined;
  return {
    defaults,
    accountDefaults,
    deviceDefaults,
    deviceOverrideEnabled,
    effectiveScope,
    canEditAccountDefaults,
    ...(accountUpdateFailed ? { accountUpdateFailed: true } : {}),
    ...(downgradedFromScope ? { downgradedFromScope } : {}),
    ...(accountUpdateFailureReason ? { accountUpdateFailureReason } : {}),
    ...(notice ? { notice } : {}),
  };
}

/**
 * Load the supervision defaults owned by the machine behind a covered
 * session. This differs from fetchSupervisorDefaults(): a share participant's
 * own preference record is not the source consumed by the owner's daemon.
 */
export async function fetchSessionSupervisorDefaultsState(
  serverId: string,
  sessionName: string,
): Promise<SessionSupervisorDefaultsState> {
  const response = await apiFetch<{
    defaults?: unknown;
    accountDefaults?: unknown;
    deviceDefaults?: unknown;
    deviceOverrideEnabled?: unknown;
    effectiveScope?: unknown;
    canEditAccountDefaults?: unknown;
    accountUpdateFailed?: unknown;
    downgradedFromScope?: unknown;
    accountUpdateFailureReason?: unknown;
    notice?: unknown;
  }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/defaults`,
  );
  return parseSessionSupervisorDefaultsState(response);
}

export async function fetchSessionSupervisorDefaults(
  serverId: string,
  sessionName: string,
): Promise<SupervisorDefaultConfig | null> {
  const response = await apiFetch<{ defaults: unknown }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/defaults`,
  );
  return parseSupervisorDefaultConfig(response.defaults);
}

export interface SessionSupervisorExecutionPoolCatalogSession {
  sessionName: string;
  parentSession: string;
  type: string;
  runtimeType: 'process' | 'transport';
  label: string;
  activeModel: string;
  providerId: string;
  ccPresetId: string | null;
  capabilityId: string;
  ownerCatalog: true;
}

function parseSessionSupervisorExecutionPoolCatalogSession(
  value: unknown,
): SessionSupervisorExecutionPoolCatalogSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const exactText = (input: unknown): string | null => (
    typeof input === 'string' && input.length > 0 && input.trim() === input ? input : null
  );
  const sessionName = exactText(source.sessionName);
  const parentSession = exactText(source.parentSession);
  const type = exactText(source.type);
  const label = exactText(source.label);
  const activeModel = exactText(source.activeModel);
  const providerId = exactText(source.providerId);
  const capabilityId = exactText(source.capabilityId);
  const runtimeType = source.runtimeType === 'process' || source.runtimeType === 'transport'
    ? source.runtimeType
    : null;
  const ccPresetId = source.ccPresetId === null
    ? null
    : exactText(source.ccPresetId);
  if (!sessionName || !parentSession || !type || !label || !activeModel || !providerId
    || !capabilityId || !runtimeType || source.ownerCatalog !== true
    || (source.ccPresetId !== null && !ccPresetId)) return null;
  const config = normalizeSupervisionExecutionConfig({
    capabilityId,
    agentType: type,
    providerFamily: providerId,
    runtimeType,
    model: activeModel,
    ...(ccPresetId ? { ccPresetId } : {}),
  });
  if (!config) return null;
  return {
    sessionName,
    parentSession,
    type,
    runtimeType,
    label,
    activeModel: config.model,
    providerId,
    ccPresetId,
    capabilityId,
    ownerCatalog: true,
  };
}

export async function fetchSessionSupervisorExecutionPoolCatalog(
  serverId: string,
  sessionName: string,
): Promise<SessionSupervisorExecutionPoolCatalogSession[]> {
  const response = await apiFetch<{ sessions: unknown }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/execution-pool-catalog`,
  );
  if (!Array.isArray(response.sessions)) return [];
  return response.sessions
    .map(parseSessionSupervisorExecutionPoolCatalogSession)
    .filter((session): session is SessionSupervisorExecutionPoolCatalogSession => session !== null);
}

export async function saveSessionSupervisorDefaultsState(
  serverId: string,
  sessionName: string,
  config: Partial<SupervisorDefaultConfig> | null | undefined,
  options?: SaveSessionSupervisorDefaultsOptions,
): Promise<SessionSupervisorDefaultsState> {
  const omitDefaultsOnDisable = options?.deviceOverrideEnabled === false && (config === null || config === undefined);
  const normalized = omitDefaultsOnDisable ? null : normalizeSupervisorDefaultConfig(config);
  const response = await apiFetch<{
    ok: boolean;
    defaults?: unknown;
    accountDefaults?: unknown;
    deviceDefaults?: unknown;
    deviceOverrideEnabled?: unknown;
    effectiveScope?: unknown;
    canEditAccountDefaults?: unknown;
    accountUpdateFailed?: unknown;
    downgradedFromScope?: unknown;
    accountUpdateFailureReason?: unknown;
    notice?: unknown;
  }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/defaults`,
    {
      method: 'PUT',
      body: JSON.stringify({
        ...(normalized ? { defaults: normalized } : {}),
        ...(options?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: options.deviceOverrideEnabled } : {}),
        ...(options?.scope !== undefined ? { scope: options.scope } : {}),
      }),
    },
  );
  return parseSessionSupervisorDefaultsState(response, normalized);
}

export async function saveSessionSupervisorDefaults(
  serverId: string,
  sessionName: string,
  config: Partial<SupervisorDefaultConfig> | null | undefined,
  options?: SaveSessionSupervisorDefaultsOptions,
): Promise<SupervisorDefaultConfig> {
  const defaults = normalizeSupervisorDefaultConfig(config);
  const response = await apiFetch<{ ok: boolean; defaults: unknown }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/defaults`,
    {
      method: 'PUT',
      body: JSON.stringify({
        defaults,
        ...(options?.deviceOverrideEnabled !== undefined ? { deviceOverrideEnabled: options.deviceOverrideEnabled } : {}),
        ...(options?.scope !== undefined ? { scope: options.scope } : {}),
      }),
    },
  );
  return parseSupervisorDefaultConfig(response.defaults) ?? defaults;
}

export interface ExecutionPoolBatchSwitchApiResult {
  ok: boolean;
  dryRun: boolean;
  configUpdated: boolean;
  changed: boolean;
  updatedEntries: ExecutionPoolMatchedEntry[];
  unchangedEntries: Array<{ pool: 'primary' | 'economy'; entry: Record<string, unknown> }>;
  matchedEntries: ExecutionPoolMatchedEntry[];
  sessionResults: ExecutionPoolSessionSwitchResult[];
  sessionSwitchError?: string;
  canEditAccountDefaults?: boolean;
  accountUpdateFailed?: boolean;
  downgradedFromScope?: string;
  accountUpdateFailureReason?: string;
  notice?: string;
}

export async function switchExecutionPoolModels(
  serverId: string,
  sessionName: string,
  request: Partial<ExecutionPoolBatchSwitchRequest> & Pick<ExecutionPoolBatchSwitchRequest, 'switches'>,
): Promise<ExecutionPoolBatchSwitchApiResult> {
  return apiFetch<ExecutionPoolBatchSwitchApiResult>(
    `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/execution-pool/switch-models`,
    {
      method: 'POST',
      body: JSON.stringify(request),
    },
  );
}

export type SupervisionAutoResolveResult =
  | {
      ok: true;
      defaults: SupervisorDefaultConfig;
      transportConfig: Record<string, unknown> | null;
      autoConfigured: boolean;
    }
  | {
      ok: false;
      error: string;
      message: string;
      status?: number;
      transportConfig?: Record<string, unknown> | null;
    };

function parseAutoResolveApiError(err: unknown): SupervisionAutoResolveResult {
  if (err instanceof ApiError) {
    let parsedError = err.code ?? 'auto_resolve_failed';
    let parsedMessage = err.message;
    let parsedTransportConfig: Record<string, unknown> | null | undefined;
    try {
      const json = JSON.parse(err.body) as {
        message?: unknown;
        error?: unknown;
        transportConfig?: unknown;
      };
      if (typeof json.error === 'string' && json.error.trim()) {
        parsedError = json.error.trim();
      }
      if (typeof json.message === 'string' && json.message.trim()) {
        parsedMessage = json.message.trim();
      }
      if (json.transportConfig && typeof json.transportConfig === 'object' && !Array.isArray(json.transportConfig)) {
        parsedTransportConfig = json.transportConfig as Record<string, unknown>;
      }
    } catch { /* non-JSON body */ }
    return {
      ok: false,
      error: parsedError,
      message: parsedMessage,
      status: err.status,
      ...(parsedTransportConfig ? { transportConfig: parsedTransportConfig } : {}),
    };
  }
  return {
    ok: false,
    error: 'auto_resolve_failed',
    message: err instanceof Error ? err.message : String(err),
  };
}

export async function autoResolveServerSupervision(
  serverId: string,
  options?: { agentType?: string; requestedModel?: string },
): Promise<SupervisionAutoResolveResult> {
  try {
    const response = await apiFetch<{ ok: boolean; defaults?: unknown; autoConfigured?: boolean }>(
      `/api/server/${encodeURIComponent(serverId)}/supervision/auto-resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(options?.agentType ? { agentType: options.agentType } : {}),
          ...(options?.requestedModel ? { requestedModel: options.requestedModel } : {}),
        }),
      },
    );
    const defaults = parseSupervisorDefaultConfig(response.defaults);
    if (!defaults) {
      return { ok: false, error: 'invalid_defaults', message: 'Invalid supervision defaults returned by server.' };
    }
    return {
      ok: true,
      defaults,
      transportConfig: null,
      autoConfigured: response.autoConfigured === true,
    };
  } catch (err) {
    return parseAutoResolveApiError(err);
  }
}

export async function autoResolveSessionSupervision(
  serverId: string,
  sessionName: string,
  options?: { enableOnSession?: boolean },
): Promise<SupervisionAutoResolveResult> {
  try {
    const response = await apiFetch<{
      ok: boolean;
      defaults?: unknown;
      transportConfig?: Record<string, unknown> | null;
      autoConfigured?: boolean;
    }>(
      `/api/server/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionName)}/supervision/auto-resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          ...(options?.enableOnSession !== undefined ? { enableOnSession: options.enableOnSession } : {}),
        }),
      },
    );
    const defaults = parseSupervisorDefaultConfig(response.defaults);
    if (!defaults) {
      return { ok: false, error: 'invalid_defaults', message: 'Invalid supervision defaults returned by server.' };
    }
    return {
      ok: true,
      defaults,
      transportConfig: response.transportConfig ?? null,
      autoConfigured: response.autoConfigured === true,
    };
  } catch (err) {
    return parseAutoResolveApiError(err);
  }
}

export async function reorderSubSessions(serverId: string, ids: string[]): Promise<void> {
  await apiFetch(`/api/server/${serverId}/sub-sessions/reorder`, {
    method: 'PATCH',
    body: JSON.stringify({ ids }),
  });
}

/**
 * Fetch timeline history via HTTP (full-fidelity variant of the Watch
 * endpoint). Used as a defense-in-depth backfill on WS reconnect so live
 * `timeline.event` messages dropped during the bridge's async subscription
 * resolve window can still be recovered. Pod-sticky via `:serverId`.
 *
 * Returns full TimelineEvent objects (not the Watch-sanitized simplified
 * shape), so callers can merge them with `mergeTimelineEvents` exactly as
 * they would a WS `timeline.history` response. Dedup by eventId makes it
 * safe to call alongside the WS history request.
 *
 * Returns null (not throw) on expected transient failures — daemon offline,
 * pod routing miss, timeout — so callers can treat HTTP backfill as purely
 * opportunistic. Auth failures still throw via `apiFetch`.
 */
export async function fetchTimelineHistoryHttp(
  serverId: string,
  sessionName: string,
  opts: {
    afterTs?: number;
    beforeTs?: number;
    limit?: number;
    timeoutMs?: number;
    accountUserId?: string | null;
    externalRelayOrigin?: string | null;
  } = {},
): Promise<(
  Omit<TimelinePayloadMetadata, 'nextCursor' | 'detailRefs'>
  & {
    events: unknown[];
    epoch: number | null;
    hasMore: boolean;
    nextCursor: TimelineCursor | null;
    legacyBeforeTs?: number;
    detailRefs?: TimelineDetailRef[];
  }
) | null> {
  const params = new URLSearchParams();
  params.set('sessionName', sessionName);
  if (typeof opts.afterTs === 'number' && Number.isFinite(opts.afterTs)) params.set('afterTs', String(opts.afterTs));
  if (typeof opts.beforeTs === 'number' && Number.isFinite(opts.beforeTs)) params.set('beforeTs', String(opts.beforeTs));
  if (typeof opts.limit === 'number' && Number.isFinite(opts.limit)) params.set('limit', String(opts.limit));
  const timeout = createTimeoutSignal(opts.timeoutMs ?? 2_500);
  try {
    const reqPath = `/api/server/${encodeURIComponent(serverId)}/timeline/history/full?${params.toString()}`;
    const reqOpts = {
      method: 'GET' as const,
      signal: timeout.signal,
      ...(opts.accountUserId !== undefined ? { accountUserId: opts.accountUserId } : {}),
      ...(typeof opts.timeoutMs === 'number' ? { timeoutMs: opts.timeoutMs } : {}),
    };
    const result = opts.externalRelayOrigin?.trim()
      ? await (await import('./multi-relay.js')).relayApiFetch<{
          sessionName: string;
          epoch: number | null;
          events: unknown[];
          hasMore?: boolean;
          nextCursor?: TimelineCursor | number | null;
          legacyBeforeTs?: number;
          earliestTs?: number;
          status?: TimelinePayloadMetadata['status'];
          errorReason?: string;
          source?: TimelinePayloadMetadata['source'];
          payloadBytes?: number;
          actualPayloadBytes?: number;
          payloadTruncated?: boolean;
          cursorReset?: boolean;
          droppedEvents?: number;
          truncatedEvents?: number;
          detailRefs?: TimelineDetailRef[];
          recoverable?: boolean;
        }>(opts.externalRelayOrigin, reqPath, reqOpts)
      : await apiFetch<{
          sessionName: string;
          epoch: number | null;
          events: unknown[];
          hasMore?: boolean;
          nextCursor?: TimelineCursor | number | null;
          legacyBeforeTs?: number;
          earliestTs?: number;
          status?: TimelinePayloadMetadata['status'];
          errorReason?: string;
          source?: TimelinePayloadMetadata['source'];
          payloadBytes?: number;
          actualPayloadBytes?: number;
          payloadTruncated?: boolean;
          cursorReset?: boolean;
          droppedEvents?: number;
          truncatedEvents?: number;
          detailRefs?: TimelineDetailRef[];
          recoverable?: boolean;
        }>(reqPath, reqOpts);
    return {
      events: Array.isArray(result.events) ? result.events : [],
      epoch: result.epoch ?? null,
      hasMore: !!result.hasMore,
      nextCursor: result.nextCursor && typeof result.nextCursor === 'object' ? result.nextCursor : null,
      legacyBeforeTs: typeof result.nextCursor === 'number'
        ? result.nextCursor
        : typeof result.legacyBeforeTs === 'number'
          ? result.legacyBeforeTs
          : typeof result.earliestTs === 'number'
            ? result.earliestTs
            : undefined,
      status: result.status,
      errorReason: result.errorReason,
      source: result.source,
      payloadBytes: result.payloadBytes,
      actualPayloadBytes: result.actualPayloadBytes,
      payloadTruncated: result.payloadTruncated,
      cursorReset: result.cursorReset,
      droppedEvents: result.droppedEvents,
      truncatedEvents: result.truncatedEvents,
      detailRefs: Array.isArray(result.detailRefs) ? result.detailRefs : undefined,
      recoverable: result.recoverable,
    };
  } catch (err) {
    // 401/403 → let it propagate (auth handler already runs in apiFetch).
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
    // 503 daemon_offline / 504 timeout / network errors are transient — caller
    // should fall back to the WS path. Returning null lets the caller decide.
    return null;
  } finally {
    timeout.clear?.();
  }
}

export interface TimelineTextTailItem {
  eventId: string;
  ts: number;
  type: 'user.message' | 'assistant.text';
  text: string;
  source?: string;
  confidence?: string;
}

/**
 * Fetch the PostgreSQL-backed recent text-tail cache for one session.
 *
 * This is a non-authoritative bootstrap path intended to surface the latest
 * completed text messages quickly while the existing WS/full-history flow
 * continues to reconcile authoritative state.
 *
 * Returns null (not throw) on expected transient failures so callers can fail
 * open and continue with the normal timeline bootstrap.
 */
export async function fetchTimelineTextTailHttp(
  serverId: string,
  sessionName: string,
  opts?: { externalRelayOrigin?: string | null },
): Promise<{ events: TimelineTextTailItem[] } | null> {
  const params = new URLSearchParams();
  params.set('sessionName', sessionName);
  const reqPath = `/api/server/${encodeURIComponent(serverId)}/timeline/text-tail?${params.toString()}`;
  try {
    const result = opts?.externalRelayOrigin?.trim()
      ? await (await import('./multi-relay.js')).relayApiFetch<{ sessionName: string; events: TimelineTextTailItem[] }>(
          opts.externalRelayOrigin,
          reqPath,
          { method: 'GET' },
        )
      : await apiFetch<{ sessionName: string; events: TimelineTextTailItem[] }>(
          reqPath,
          { method: 'GET' },
        );
    return {
      events: Array.isArray(result.events) ? result.events : [],
    };
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
    return null;
  }
}

export async function deleteSubSession(serverId: string, subId: string): Promise<void> {
  await apiFetch(`/api/server/${serverId}/sub-sessions/${subId}`, { method: 'DELETE' });
}

export interface P2pRunData {
  id: string;
  status: string;
  mode_key: string;
  initiator_session: string;
  current_target_session: string | null;
  remaining_targets: string;
  total_count?: number;
  remaining_count?: number;
  current_target_label?: string | null;
  initiator_label?: string | null;
  progress_snapshot?: Record<string, unknown> | string | null;
  result_summary: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export async function listP2pRuns(serverId: string): Promise<P2pRunData[]> {
  const res = await apiFetch<{ runs: P2pRunData[] }>(`/api/server/${serverId}/p2p/runs`);
  return res.runs ?? [];
}

// ── Current user (me) ──────────────────────────────────────────────────────

export interface MeResponse {
  id: string;
  username: string | null;
  display_name: string | null;
  email?: string | null;
  email_verified?: boolean;
  is_admin: boolean;
  status: string;
  has_password: boolean;
  has_passkey?: boolean;
  scope?: 'doc_collaborator' | null;
  r2RelayEnabled?: boolean;
  httpFileRelayEnabled?: boolean;
}

export async function fetchMe(opts?: ApiRequestInit): Promise<MeResponse> {
  return apiFetch<MeResponse>('/api/auth/user/me', {
    timeoutMs: 10_000,
    ...opts,
  });
}

export async function updateDisplayName(displayName: string): Promise<MeResponse> {
  return apiFetch<MeResponse>('/api/auth/user/me', {
    method: 'PATCH',
    body: JSON.stringify({ displayName }),
  });
}

// ── Admin API ─────────────────────────────────────────────────────────────

export interface AdminUser {
  id: string;
  username: string | null;
  displayName: string | null;
  isAdmin: boolean;
  status: string;
  createdAt: number;
}

export async function fetchAdminUsers(): Promise<AdminUser[]> {
  const res = await apiFetch<{ users: AdminUser[] }>('/api/admin/users');
  return res.users;
}

export async function approveUser(id: string): Promise<void> {
  await apiFetch(`/api/admin/users/${id}/approve`, { method: 'POST' });
}

export async function disableUser(id: string): Promise<void> {
  await apiFetch(`/api/admin/users/${id}/disable`, { method: 'POST' });
}

export async function deleteAdminUser(id: string): Promise<void> {
  await apiFetch(`/api/admin/users/${id}`, { method: 'DELETE' });
}

export interface AdminSettings {
  [key: string]: string;
}

export async function fetchAdminSettings(): Promise<AdminSettings> {
  const res = await apiFetch<{ settings: AdminSettings }>('/api/admin/settings');
  return res.settings;
}

export async function updateAdminSettings(settings: AdminSettings): Promise<void> {
  await apiFetch('/api/admin/settings', {
    method: 'PUT',
    body: JSON.stringify(settings),
  });
}

export interface ControlledNodeTargetGroupRolloutStatus {
  targetGroupRedeemReady: boolean;
  effectiveReady: boolean;
  updatedAt: number;
  activeGroupedTickets: number;
}

export interface UpdateControlledNodeTargetGroupRolloutResult extends ControlledNodeTargetGroupRolloutStatus {
  ok: boolean;
  revokedGroupedTickets: number;
}

export async function fetchControlledNodeTargetGroupRollout(): Promise<ControlledNodeTargetGroupRolloutStatus> {
  return apiFetch<ControlledNodeTargetGroupRolloutStatus>('/api/admin/rollout/controlled-node-target-group');
}

export async function updateControlledNodeTargetGroupRollout(input: {
  ready: boolean;
  revokeGroupedTickets?: boolean;
}): Promise<UpdateControlledNodeTargetGroupRolloutResult> {
  return apiFetch<UpdateControlledNodeTargetGroupRolloutResult>('/api/admin/rollout/controlled-node-target-group', {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

// ── User preferences ───────────────────────────────────────────────────────

export async function getUserPref(key: string, options: { strict?: boolean; signal?: AbortSignal } = {}): Promise<unknown | null> {
  try {
    const res = await apiFetch<{ value: unknown }>(`/api/preferences/${key}`, {
      signal: options.signal,
      headers: _expectedUserId ? { [EXPECTED_USER_ID_HEADER]: _expectedUserId } : undefined,
    });
    return res.value ?? null;
  } catch (error) {
    if (options.strict) throw error;
    return null;
  }
}

export async function fetchSupervisorDefaults(): Promise<SupervisorDefaultConfig | null> {
  const raw = await getUserPref(SUPERVISION_USER_DEFAULT_PREF_KEY);
  return parseSupervisorDefaultConfig(raw);
}

export async function saveSupervisorDefaults(config: Partial<SupervisorDefaultConfig> | null | undefined): Promise<SupervisorDefaultConfig> {
  const normalized = normalizeSupervisorDefaultConfig(config);
  await saveUserPref(SUPERVISION_USER_DEFAULT_PREF_KEY, normalized);
  return normalized;
}

const USER_PREF_CHANGED_EVENT = 'imcodes:user-pref-changed';
const userPrefChannel = typeof BroadcastChannel !== 'undefined'
  ? new BroadcastChannel('imcodes-user-pref-sync')
  : null;

export interface UserPrefChangedMeta {
  source: 'local' | 'broadcast';
}

const lastRemotePrefRevision = new Map<string, number>();

export interface RemoteUserPrefChangedOptions {
  revision?: number;
  accountUserId?: string | null;
  fromSecondarySocket?: boolean;
}

function normalizePrefAccountId(userId: string | null | undefined): string | null {
  if (typeof userId !== 'string') return null;
  const trimmed = userId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function prefRevisionKey(accountUserId: string | null, key: string): string {
  return `${accountUserId ?? ''}::${key}`;
}

function acceptRemotePrefRevision(accountUserId: string | null, key: string, revision?: number): boolean {
  if (typeof revision !== 'number' || !Number.isFinite(revision)) return true;
  const rk = prefRevisionKey(accountUserId, key);
  const prev = lastRemotePrefRevision.get(rk);
  if (prev !== undefined && revision < prev) return false;
  lastRemotePrefRevision.set(rk, revision);
  return true;
}

function emitUserPrefChanged(
  key: string,
  value: unknown,
  options: {
    source?: UserPrefChangedMeta['source'];
    accountUserId?: string | null;
    revision?: number;
    dispatchLocal?: boolean;
  } = {},
): void {
  const source = options.source ?? 'local';
  const accountUserId = options.accountUserId !== undefined
    ? normalizePrefAccountId(options.accountUserId)
    : _expectedUserId;
  if (options.dispatchLocal !== false) {
    try {
      window.dispatchEvent(new CustomEvent(USER_PREF_CHANGED_EVENT, {
        detail: { key, value, source },
      }));
    } catch { /* window may be unavailable */ }
  }
  try {
    userPrefChannel?.postMessage({
      key,
      value,
      ...(accountUserId ? { accountUserId } : {}),
      ...(typeof options.revision === 'number' && Number.isFinite(options.revision) ? { revision: options.revision } : {}),
    });
  } catch { /* ignore */ }
}

/**
 * Apply a server-pushed user preference change (e.g. triggered via MCP) to
 * mounted `usePref` subscribers and sibling tabs strictly within the owning
 * active account (`_expectedUserId`). Secondary-account sockets and mismatched
 * accounts are ignored so they can neither overwrite nor poison revision state.
 */
export function applyRemoteUserPrefChanged(
  key: string,
  value: unknown,
  options: RemoteUserPrefChangedOptions = {},
): boolean {
  if (!key) return false;
  const activeAccount = normalizePrefAccountId(_expectedUserId);
  const eventAccount = normalizePrefAccountId(options.accountUserId);
  if (options.fromSecondarySocket) {
    if (!activeAccount || !eventAccount || eventAccount !== activeAccount) return false;
  } else if (activeAccount && eventAccount && eventAccount !== activeAccount) {
    return false;
  }
  const effectiveAccount = activeAccount ?? eventAccount;
  if (!acceptRemotePrefRevision(effectiveAccount, key, options.revision)) return false;
  emitUserPrefChanged(key, value, {
    source: 'broadcast',
    accountUserId: effectiveAccount,
    revision: options.revision,
  });
  return true;
}

export function __resetRemotePrefRevisionsForTests(): void {
  lastRemotePrefRevision.clear();
}

export function onUserPrefChanged(cb: (key: string, value: unknown, meta: UserPrefChangedMeta) => void): () => void {
  const handleWindowEvent = (event: Event) => {
    const detail = (event as CustomEvent<{ key?: unknown; value?: unknown; source?: unknown }>).detail;
    if (!detail || typeof detail.key !== 'string') return;
    cb(detail.key, detail.value, { source: detail.source === 'broadcast' ? 'broadcast' : 'local' });
  };
  const handleChannelEvent = (event: MessageEvent<unknown>) => {
    const data = event.data as { key?: unknown; value?: unknown; accountUserId?: unknown; revision?: unknown } | null;
    if (!data || typeof data.key !== 'string') return;
    const activeAccount = normalizePrefAccountId(_expectedUserId);
    const eventAccount = normalizePrefAccountId(typeof data.accountUserId === 'string' ? data.accountUserId : null);
    if (activeAccount && eventAccount && eventAccount !== activeAccount) return;
    if (!activeAccount && eventAccount) return;
    if (activeAccount && !eventAccount) return;
    const rev = typeof data.revision === 'number' && Number.isFinite(data.revision) ? data.revision : undefined;
    if (!acceptRemotePrefRevision(activeAccount ?? eventAccount, data.key, rev)) return;
    cb(data.key, data.value, { source: 'broadcast' });
  };
  try { window.addEventListener(USER_PREF_CHANGED_EVENT, handleWindowEvent as EventListener); } catch { /* */ }
  try { userPrefChannel?.addEventListener('message', handleChannelEvent); } catch { /* */ }
  return () => {
    try { window.removeEventListener(USER_PREF_CHANGED_EVENT, handleWindowEvent as EventListener); } catch { /* */ }
    try { userPrefChannel?.removeEventListener('message', handleChannelEvent); } catch { /* */ }
  };
}

export async function saveUserPref(key: string, value: unknown, options: { signal?: AbortSignal } = {}): Promise<void> {
  const startAccount = normalizePrefAccountId(_expectedUserId);
  const res = await apiFetch<{ revision?: unknown } | undefined>(`/api/preferences/${key}`, {
    signal: options.signal,
    headers: startAccount ? { [EXPECTED_USER_ID_HEADER]: startAccount } : undefined,
    method: 'PUT',
    body: JSON.stringify({ value }),
  });
  const revision = typeof res?.revision === 'number' && Number.isFinite(res.revision)
    ? res.revision
    : undefined;
  if (!acceptRemotePrefRevision(startAccount, key, revision)) return;
  emitUserPrefChanged(key, value, {
    source: 'local',
    accountUserId: startAccount,
    revision,
    dispatchLocal: normalizePrefAccountId(_expectedUserId) === startAccount,
  });
}

export async function fetchVoiceHotwords(
  options: { projectKey?: string; expectedUserId?: string; signal?: AbortSignal } = {},
): Promise<VoiceHotwordsSyncRecord | null> {
  const expected = options.expectedUserId ?? _expectedUserId;
  if (!expected || expected !== _expectedUserId) {
    throw new Error('voice_hotwords_unconfirmed_user');
  }
  const qs = options.projectKey ? `?projectKey=${encodeURIComponent(options.projectKey)}` : '';
  try {
    const res = await apiFetch<{ record?: VoiceHotwordsSyncRecord }>(`${VOICE_HOTWORDS_API_PATH}${qs}`, {
      signal: options.signal,
      headers: { [EXPECTED_USER_ID_HEADER]: expected },
    });
    return res?.record ?? null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

export async function updateVoiceHotwords(
  payload: VoiceHotwordsPutRequest,
  options: { expectedUserId?: string; signal?: AbortSignal } = {},
): Promise<VoiceHotwordsPutResponse | null> {
  const expected = options.expectedUserId ?? _expectedUserId;
  if (!expected || expected !== _expectedUserId) {
    throw new Error('voice_hotwords_unconfirmed_user');
  }
  try {
    const res = await apiFetch<VoiceHotwordsPutResponse>(VOICE_HOTWORDS_API_PATH, {
      signal: options.signal,
      headers: { [EXPECTED_USER_ID_HEADER]: expected },
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    return res?.record ? res : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

registerVoiceHotwordsSyncClient({
  fetchRecord: (opts: VoiceHotwordsSyncRequestOptions) => fetchVoiceHotwords(opts),
  updateRecord: (payload, opts: VoiceHotwordsSyncRequestOptions) => updateVoiceHotwords(payload, opts),
});

// ── Passkey (WebAuthn) API ─────────────────────────────────────────────────

export interface PasskeyCredential {
  id: string;
  deviceName: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export async function passkeyRegisterBegin(displayName?: string): Promise<Record<string, unknown> & { challengeId: string }> {
  return apiFetch('/api/auth/passkey/register/begin', {
    method: 'POST',
    body: JSON.stringify({ displayName }),
  });
}

export async function passkeyRegisterComplete(challengeId: string, response: unknown, deviceName?: string): Promise<void> {
  await apiFetch('/api/auth/passkey/register/complete', {
    method: 'POST',
    body: JSON.stringify({ challengeId, response, deviceName }),
  });
}

export async function passkeyLoginBegin(): Promise<Record<string, unknown> & { challengeId: string }> {
  return apiFetch('/api/auth/passkey/login/begin', { method: 'POST', body: '{}' });
}

export async function passkeyVerifyBegin(): Promise<Record<string, unknown> & { challengeId: string }> {
  return apiFetch('/api/auth/passkey/verify/begin', { method: 'POST', body: '{}' });
}

export async function passkeyLoginComplete(challengeId: string, response: unknown): Promise<void> {
  await apiFetch('/api/auth/passkey/login/complete', {
    method: 'POST',
    body: JSON.stringify({ challengeId, response }),
  });
}

/** Native-only: exchange passkey credential for a nonce (does not set cookie). */
export async function passkeyLoginCompleteNative(
  challengeId: string,
  response: unknown,
): Promise<{ nonce: string; userId: string }> {
  return apiFetch('/api/auth/passkey/login/complete?native=1', {
    method: 'POST',
    body: JSON.stringify({ challengeId, response }),
  });
}

/** Electron PC App: exchange single-use external-browser passkey nonce for web session cookies. */
export async function passkeyDesktopExchange(
  nonce: string,
): Promise<{ ok: boolean; userId: string }> {
  return apiFetch('/api/auth/passkey/desktop/exchange', {
    method: 'POST',
    expectedUserId: null,
    body: JSON.stringify({ nonce }),
  });
}

export async function passwordRegister(
  username: string,
  password: string,
  displayName?: string,
  native?: boolean,
  email?: string,
  emailCode?: string,
): Promise<{ ok: boolean; pending?: boolean; apiKey?: string; keyId?: string; userId?: string }> {
  return apiFetch('/api/auth/password/register', {
    method: 'POST',
    expectedUserId: null,
    skipAuthExpired: true,
    timeoutMs: LOGIN_AUTH_REQUEST_TIMEOUT_MS,
    body: JSON.stringify({
      username,
      password,
      ...(displayName ? { displayName } : {}),
      ...(native ? { native: true } : {}),
      ...(email ? { email } : {}),
      ...(emailCode ? { emailCode } : {}),
    }),
  });
}

export async function passwordLogin(
  username: string,
  password: string,
  native?: boolean,
): Promise<{ ok: boolean; passwordMustChange?: boolean; accessToken?: string; apiKey?: string; keyId?: string; userId?: string }> {
  return apiFetch('/api/auth/password/login', {
    method: 'POST',
    expectedUserId: null,
    skipAuthExpired: true,
    timeoutMs: LOGIN_AUTH_REQUEST_TIMEOUT_MS,
    headers: native ? { [CLIENT_CAPABILITIES_HEADER]: DEFERRED_NATIVE_PASSWORD_CHANGE_CAPABILITY } : undefined,
    body: JSON.stringify({ username, password, ...(native ? { native: true } : {}) }),
  });
}

export interface PasswordChangeOptions {
  emailCode?: string;
  native?: boolean;
  accessToken?: string;
  expectedUserId?: string | null;
}

export async function passwordChange(
  oldPassword: string,
  newPassword: string,
  emailCodeOrOptions?: string | PasswordChangeOptions,
  extraOptions?: Omit<PasswordChangeOptions, 'emailCode'>,
): Promise<PasswordChangeResponse> {
  const opts: PasswordChangeOptions = typeof emailCodeOrOptions === 'string'
    ? { emailCode: emailCodeOrOptions, ...extraOptions }
    : { ...(emailCodeOrOptions ?? {}), ...extraOptions };
  const body: PasswordChangeRequest = {
    ...(oldPassword ? { oldPassword } : {}),
    newPassword,
    ...(opts.emailCode ? { emailCode: opts.emailCode } : {}),
    ...(opts.native ? { native: true } : {}),
  };
  return apiFetch<PasswordChangeResponse>('/api/auth/password/change', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(opts.accessToken ? { bearerToken: opts.accessToken, skipAuthExpired: true } : {}),
    ...(opts.expectedUserId !== undefined ? { expectedUserId: opts.expectedUserId } : {}),
  });
}

export {
  fetchEmailAuthConfig,
  sendEmailVerificationCode,
  bindUserEmail,
  passwordResetWithEmail,
  type EmailAuthConfigResponse,
} from './api/email-auth.js';

export async function passwordSetupWithPasskey(
  username: string,
  newPassword: string,
  challengeId: string,
  response: unknown,
): Promise<{ ok: boolean; user: MeResponse }> {
  return apiFetch('/api/auth/passkey/password/setup', {
    method: 'POST',
    body: JSON.stringify({ username, newPassword, challengeId, response }),
  });
}

export async function passwordSetupDirect(
  username: string,
  newPassword: string,
): Promise<{ ok: boolean; user: MeResponse }> {
  return apiFetch('/api/auth/passkey/password/setup', {
    method: 'POST',
    body: JSON.stringify({ username, newPassword }),
  });
}

export async function fetchAuthAccounts(): Promise<AccountsListResponse> {
  return apiFetch<AccountsListResponse>('/api/auth/accounts');
}

export async function fetchCompanionTokens(targetUserIds?: string[]): Promise<CompanionTokensResponse> {
  const startBaseUrl = _baseUrl;
  const startPrimaryUserId = _expectedUserId;
  const startAuthEpoch = _authIdentityEpoch;
  const startCompanionEpoch = _companionStateEpoch;
  const startUserEpochs = new Map(_companionUserEpochs);
  const startTotalUserEpochSum = Array.from(_companionUserEpochs.values()).reduce((sum, n) => sum + n, 0);
  const res = await apiFetch<CompanionTokensResponse>('/api/auth/companion-tokens', {
    method: 'POST',
    body: JSON.stringify(targetUserIds ? { targetUserIds } : {}),
    skipAuthExpired: true,
  });
  const currentTotalUserEpochSum = Array.from(_companionUserEpochs.values()).reduce((sum, n) => sum + n, 0);
  const requestedUserInvalidated = targetUserIds
    ? targetUserIds.some((uid) => {
        const clean = uid.trim();
        return clean && (_companionUserEpochs.get(clean) ?? 0) !== (startUserEpochs.get(clean) ?? 0);
      })
    : currentTotalUserEpochSum !== startTotalUserEpochSum;
  if (
    _baseUrl !== startBaseUrl
    || _expectedUserId !== startPrimaryUserId
    || _authIdentityEpoch !== startAuthEpoch
    || _companionStateEpoch !== startCompanionEpoch
    || requestedUserInvalidated
  ) {
    throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
  }
  const filteredTokens: Record<string, CompanionTokenEntry> = {};
  for (const [key, entry] of Object.entries(res.tokens ?? {})) {
    const uid = entry?.userId?.trim() || key;
    if ((_companionUserEpochs.get(uid) ?? 0) !== (startUserEpochs.get(uid) ?? 0)) continue;
    filteredTokens[key] = entry;
  }
  setCompanionTokenEntries(filteredTokens, { replace: !targetUserIds });
  return { ...res, tokens: filteredTokens };
}

export async function switchAuthAccount(targetUserId: string): Promise<SwitchAccountResponse> {
  return apiFetch<SwitchAccountResponse>('/api/auth/switch-account', {
    method: 'POST',
    body: JSON.stringify({ targetUserId }),
  });
}

export async function logoutAuthAccount(
  options?: { all?: boolean; userId?: string },
): Promise<{ ok: boolean; remainingAccounts?: number }> {
  return apiFetch<{ ok: boolean; remainingAccounts?: number }>('/api/auth/logout', {
    method: 'POST',
    ...(options ? { body: JSON.stringify(options) } : {}),
  });
}

export async function listPasskeys(): Promise<{ credentials: PasskeyCredential[] }> {
  return apiFetch('/api/auth/passkey/credentials');
}

export async function deletePasskey(credentialId: string): Promise<void> {
  await apiFetch(`/api/auth/passkey/credentials/${credentialId}`, { method: 'DELETE' });
}

// ── File transfer API ─────────────────────────────────────────────────────

/**
 * How long `uploadFileRequest`'s XHR may go without any observable activity
 * (bytes sent, bytes received, or a parsed NDJSON line) before it is treated
 * as stalled. The node -> server -> browser relay can silently die on a live
 * connection -- an intermediate proxy holding the socket open without ever
 * delivering the close it saw from the server -- after the daemon has
 * already finished and the server has already written and closed its side of
 * the response (observed live: the daemon logs "File upload complete", but
 * the browser's XHR never fires `load`, so the composer row sits at 100%
 * forever with no error and nothing to retry). Aborting on inactivity and
 * rejecting with the same `ApiError(0, ...)` shape `xhr.onerror` already
 * produces routes this into the existing resumable-upload retry loop instead
 * of a silent, permanent hang.
 */
const UPLOAD_STALL_TIMEOUT_MS = 20_000;
// A multipart chunk can still be in flight on a slow mobile/shared link when
// the WebView emits no upload-progress events. Keep the watchdog bounded, but
// give an 8 MiB resumable chunk enough time to cross that link before treating
// the request as dead and retrying it.
const UPLOAD_NO_EVENT_STALL_TIMEOUT_MS = 120_000;

export interface AttachmentRefResponse {
  id: string;
  source: string;
  serverId: string;
  daemonPath: string;
  originalName?: string;
  mime?: string;
  size?: number;
  createdAt: string;
  expiresAt?: string;
  downloadable: boolean;
}

export async function uploadFile(
  serverId: string,
  file: File,
  onProgress?: (pct: number) => void,
  clientUploadId?: string,
  signal?: AbortSignal,
  sessionName?: string,
  destinationDirectory?: string,
  options?: { skipR2Fallback?: boolean; preferRelay?: boolean; externalRelayOrigin?: string | null },
): Promise<{ ok: boolean; attachment: AttachmentRefResponse }> {
  const externalRelayOrigin = options?.externalRelayOrigin?.trim() || null;
  let externalBearer: string | null = null;
  let resolvedExternalOrigin: string | null = null;
  let usePcBridgeUpload = false;
  if (externalRelayOrigin) {
    const { getPcAppRelaysBridge, normalizeRelayOrigin } = await import('./multi-relay.js');
    const normalizedExt = normalizeRelayOrigin(externalRelayOrigin);
    if (!normalizedExt) throw new ApiError(0, 'invalid_relay_origin');
    const normalizedPrimary = normalizeRelayOrigin(_baseUrl || (typeof window !== 'undefined' ? window.location.origin : ''));
    if (!normalizedPrimary || normalizedExt !== normalizedPrimary) {
      resolvedExternalOrigin = normalizedExt;
      if (getPcAppRelaysBridge()) {
        usePcBridgeUpload = true;
      } else if (!isNative()) {
        throw new ApiError(503, 'external_relay_http_upload_unsupported');
      } else {
        const { getActiveAccountId, getSavedAccountCredentials } = await import('./biometric-auth-v3.js');
        const activeUserId = await getActiveAccountId(normalizedExt);
        const creds = activeUserId ? await getSavedAccountCredentials(normalizedExt, activeUserId) : null;
        if (!creds?.apiKey) throw new ApiError(401, EXTERNAL_RELAY_BRIDGE_ERRORS.MISSING_CREDENTIAL);
        externalBearer = creds.apiKey;
      }
    }
  }
  return withBackgroundTransferKeepAlive(async () => {
    const canUseR2 = !resolvedExternalOrigin && !options?.skipR2Fallback && !destinationDirectory;
    const preferR2 = canUseR2 && options?.preferRelay;
    if (canUseR2 && (isServerR2RelayEnabled()
      || (preferR2 && hasSavedR2MultipartUpload(getExpectedUserId(), serverId, file, clientUploadId, sessionName)))) {
      throwIfAborted(signal);
      try {
        const relayResult = await tryUploadR2File(
          serverId,
          file,
          onProgress,
          clientUploadId,
          signal,
          sessionName,
          destinationDirectory,
          { allowServerR2: true },
        );
        if (relayResult) return relayResult;
      } catch (error) {
        if (preferR2 || isR2TerminalError(error, signal)) throw error;
      }
      if (preferR2) throw new ApiError(503, R2_RELAY_ERROR.FAILED);
    }
    if (!resolvedExternalOrigin) assertHttpFileRelayEnabled();
    let highestProgress = -1;
    const emitProgress = (pct: number) => {
      const rounded = Math.max(0, Math.min(100, Math.round(pct)));
      if (rounded <= highestProgress) return;
      highestProgress = rounded;
      onProgress?.(highestProgress);
    };
    if (!clientUploadId) {
      const result = await uploadFileRequest({
        serverId, file, wholeFile: file, offset: 0, emitProgress, signal, sessionName, destinationDirectory,
        ...(resolvedExternalOrigin ? { externalRelayOrigin: resolvedExternalOrigin, externalBearer, usePcBridgeUpload } : {}),
      });
      if (!('attachment' in result)) throw new ApiError(500, 'upload_incomplete');
      return result;
    }

    let offset = 0;
    let failuresWithoutProgress = 0;
    const lifecycleState = createUploadLifecycleRecoveryState();
    while (offset < file.size || (file.size === 0 && offset === 0)) {
      const end = Math.min(file.size, offset + FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES);
      const chunk = file.slice(offset, end, file.type);
      const attemptEpoch = getUploadBackgroundEpoch();
      try {
        const result = await uploadFileRequest({
          serverId,
          file: chunk,
          wholeFile: file,
          offset,
          clientUploadId,
          emitProgress,
          signal,
          sessionName,
          destinationDirectory,
          ...(resolvedExternalOrigin ? { externalRelayOrigin: resolvedExternalOrigin, externalBearer, usePcBridgeUpload } : {}),
        });
        if ('attachment' in result) return result;
        if (!Number.isSafeInteger(result.committedBytes)
          || result.committedBytes <= offset
          || result.committedBytes > file.size) {
          throw new ApiError(409, 'upload_offset_mismatch');
        }
        offset = result.committedBytes;
        // Some mobile WebViews do not dispatch XHR upload-progress events for
        // multipart bodies. The server's committed offset is authoritative and
        // arrives once each resumable chunk is accepted, so use it as the
        // browser-upload half of progress instead of leaving a relay transfer
        // at 0% until the final daemon commit line.
        emitProgress(file.size > 0 ? (offset / file.size) * 50 : 50);
        failuresWithoutProgress = 0;
        if (file.size === 0) throw new ApiError(500, 'upload_incomplete');
      } catch (error) {
        if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
        const receiverOffset = error instanceof ResumableUploadOffsetError ? error.committedBytes : -1;
        if (Number.isSafeInteger(receiverOffset)
          && receiverOffset >= 0 && receiverOffset <= file.size && receiverOffset !== offset) {
          offset = receiverOffset;
          failuresWithoutProgress = 0;
          continue;
        }
        const retryable = error instanceof ApiError
          && error.status !== 403
          && !isHttpFileRelayDisabledError(error)
          && (error.status === 0 || RESUMABLE_DOWNLOAD_STATUSES.has(error.status)
            || (error instanceof ResumableUploadOffsetError && error.committedBytes === offset));
        if (!retryable) throw error;
        const recovery = await recoverUploadFromLifecycleIfNeeded(attemptEpoch, lifecycleState, signal);
        if (recovery !== 'none') {
          continue;
        }
        if (++failuresWithoutProgress > FILE_TRANSFER_RESUMABLE_UPLOAD.MAX_ATTEMPTS_WITHOUT_PROGRESS) throw error;
        const backoff = FILE_TRANSFER_RESUMABLE_UPLOAD.RETRY_BACKOFF_MS;
        await waitBeforeResume(backoff[Math.min(failuresWithoutProgress, backoff.length) - 1]!, signal);
      }
    }
    throw new ApiError(500, 'upload_incomplete');
  });
}

type UploadFileRequestResult =
  | { ok: boolean; attachment: AttachmentRefResponse }
  | { ok: true; complete: false; committedBytes: number };

class ResumableUploadOffsetError extends ApiError {
  constructor(status: number, body: string, readonly committedBytes: number) {
    super(status, body);
    this.name = 'ResumableUploadOffsetError';
  }
}

function uploadFileRequest(options: {
  serverId: string;
  file: Blob;
  wholeFile: File;
  offset: number;
  clientUploadId?: string;
  emitProgress: (pct: number) => void;
  signal?: AbortSignal;
  sessionName?: string;
  destinationDirectory?: string;
  externalRelayOrigin?: string | null;
  externalBearer?: string | null;
  usePcBridgeUpload?: boolean;
}): Promise<UploadFileRequestResult> {
  if (!options.externalRelayOrigin) assertHttpFileRelayEnabled();
  const send = options.usePcBridgeUpload ? sendUploadFileViaPcBridge : sendUploadFileXhr;
  const maybeBlob = materializeBlob(options.file);
  if (maybeBlob instanceof Promise) {
    return maybeBlob.then((realBlob) => {
      if (options.signal?.aborted) {
        const error = new Error('upload_canceled');
        error.name = 'AbortError';
        throw error;
      }
      return send({ ...options, file: realBlob });
    });
  }
  return send({ ...options, file: maybeBlob });
}

function buildUploadFormData(options: {
  file: Blob;
  wholeFile: File;
  offset: number;
  clientUploadId?: string;
  destinationDirectory?: string;
}): FormData {
  const form = new FormData();
  form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.FILE, options.file, options.wholeFile.name);
  if (options.clientUploadId) {
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.CLIENT_UPLOAD_ID, options.clientUploadId);
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.OFFSET, String(options.offset));
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.TOTAL_SIZE, String(options.wholeFile.size));
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.ORIGINAL_NAME, options.wholeFile.name || 'file');
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.LAST_MODIFIED, String(options.wholeFile.lastModified));
  }
  if (options.destinationDirectory) {
    form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.DESTINATION_DIRECTORY, options.destinationDirectory);
  }
  return form;
}

function parseUploadHttpError(status: number, responseText: string): ApiError {
  let committedBytes = -1;
  try {
    const parsed = JSON.parse(responseText) as { committedBytes?: unknown };
    if (typeof parsed.committedBytes === 'number' && Number.isSafeInteger(parsed.committedBytes)) {
      committedBytes = parsed.committedBytes;
    }
  } catch { /* ApiError retains the raw response below */ }
  return status === 409 && committedBytes >= 0
    ? new ResumableUploadOffsetError(status, responseText, committedBytes)
    : new ApiError(status, responseText);
}

function createUploadAbortError(): Error {
  const error = new Error('upload_canceled');
  error.name = 'AbortError';
  return error;
}

function sanitizeMultipartHeaderParam(value: string): string {
  return value.replace(/[\r\n"]/g, '_');
}

async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(new Uint8Array(reader.result));
      } else {
        reject(new ApiError(500, 'upload_read_failed'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new ApiError(500, 'upload_read_failed'));
    reader.readAsArrayBuffer(blob);
  });
}

async function encodeMultipartUploadBody(options: {
  file: Blob;
  wholeFile: File;
  offset: number;
  clientUploadId?: string;
  destinationDirectory?: string;
}): Promise<{ contentType: string; bodyBytes: Uint8Array }> {
  const encoder = new TextEncoder();
  const boundary = `----imcodes-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  const parts: Uint8Array[] = [];
  const pushField = (name: string, value: string) => {
    parts.push(encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartHeaderParam(name)}"\r\n\r\n${value}\r\n`,
    ));
  };

  if (options.clientUploadId) {
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.CLIENT_UPLOAD_ID, options.clientUploadId);
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.OFFSET, String(options.offset));
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.TOTAL_SIZE, String(options.wholeFile.size));
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.ORIGINAL_NAME, options.wholeFile.name || 'file');
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.LAST_MODIFIED, String(options.wholeFile.lastModified));
  }
  if (options.destinationDirectory) {
    pushField(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.DESTINATION_DIRECTORY, options.destinationDirectory);
  }

  const fileName = sanitizeMultipartHeaderParam(options.wholeFile.name || 'file');
  const fileMime = (options.file.type || options.wholeFile.type || 'application/octet-stream').replace(/[\r\n]/g, '');
  parts.push(encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="${sanitizeMultipartHeaderParam(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.FILE)}"; filename="${fileName}"\r\nContent-Type: ${fileMime}\r\n\r\n`,
  ));
  parts.push(await readBlobBytes(options.file));
  parts.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  let totalLength = 0;
  for (const part of parts) totalLength += part.byteLength;
  const bodyBytes = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of parts) {
    bodyBytes.set(part, cursor);
    cursor += part.byteLength;
  }
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    bodyBytes,
  };
}

async function sendUploadFileViaPcBridge(options: {
  serverId: string;
  file: Blob;
  wholeFile: File;
  offset: number;
  clientUploadId?: string;
  emitProgress: (pct: number) => void;
  signal?: AbortSignal;
  sessionName?: string;
  destinationDirectory?: string;
  externalRelayOrigin?: string | null;
}): Promise<UploadFileRequestResult> {
  if (options.signal?.aborted) throw createUploadAbortError();
  const origin = options.externalRelayOrigin;
  if (!origin) throw new ApiError(0, 'invalid_relay_origin');
  const { getPcAppRelaysBridge } = await import('./multi-relay.js');
  const bridge = getPcAppRelaysBridge();
  if (!bridge) throw new ApiError(503, 'external_relay_http_upload_unsupported');
  if (options.signal?.aborted) throw createUploadAbortError();

  const { contentType, bodyBytes } = await encodeMultipartUploadBody(options);
  if (options.signal?.aborted) throw createUploadAbortError();

  const path = withSessionName(`/api/server/${encodeURIComponent(options.serverId)}/upload`, options.sessionName);
  const requestId = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  let settled = false;
  const res = await new Promise<Awaited<ReturnType<typeof bridge.fetch>>>((resolve, reject) => {
    const onAbort = () => {
      if (settled) return;
      settled = true;
      void bridge.cancelFetch?.({ origin, requestId });
      reject(createUploadAbortError());
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    bridge.fetch({
      origin,
      path,
      method: 'POST',
      headers: {
        Accept: 'application/x-ndjson, application/json',
        'Content-Type': contentType,
      },
      bodyBytes,
      requestId,
      timeoutMs: 120_000,
    }).then(
      (result) => {
        options.signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        resolve(result);
      },
      (err) => {
        options.signal?.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      },
    );
  });

  if (!res.ok) {
    if (res.error === EXTERNAL_RELAY_BRIDGE_ERRORS.REQUEST_CANCELED || options.signal?.aborted) {
      throw createUploadAbortError();
    }
    const status = res.error === EXTERNAL_RELAY_BRIDGE_ERRORS.BODY_TOO_LARGE
      ? 413
      : res.error === EXTERNAL_RELAY_BRIDGE_ERRORS.MISSING_CREDENTIAL
        ? 401
        : res.error === EXTERNAL_RELAY_BRIDGE_ERRORS.UNTRUSTED_ORIGIN
          ? 403
          : 0;
    throw new ApiError(status, res.error || EXTERNAL_RELAY_BRIDGE_ERRORS.UPLOAD_FAILED);
  }
  if (res.status < 200 || res.status >= 300) {
    throw parseUploadHttpError(res.status, res.bodyText);
  }
  const browserUploadWeight = 50;
  const daemonDownloadWeight = 50;
  let finalPayload: UploadFileRequestResult | null = null;
  let streamError: ApiError | null = null;
  for (const line of res.bodyText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (msg.type === 'file.upload_progress') {
      const loaded = typeof msg.loaded === 'number' ? msg.loaded : 0;
      const total = typeof msg.total === 'number' && msg.total > 0 ? msg.total : options.wholeFile.size;
      const daemonPct = total > 0 ? Math.min(1, loaded / total) : 0;
      options.emitProgress(Math.min(99, browserUploadWeight + daemonPct * daemonDownloadWeight));
      continue;
    }
    if (msg.type === 'file.upload_done' && msg.attachment) {
      finalPayload = { ok: true, attachment: msg.attachment as AttachmentRefResponse };
      options.emitProgress(100);
      continue;
    }
    if (msg.type === 'file.upload_error') {
      const message = typeof msg.error === 'string'
        ? msg.error
        : typeof msg.message === 'string'
          ? msg.message
          : EXTERNAL_RELAY_BRIDGE_ERRORS.UPLOAD_FAILED;
      streamError = new ApiError(res.status >= 400 ? res.status : 500, message);
    }
  }
  if (finalPayload) return finalPayload;
  if (streamError) throw streamError;
  try {
    const parsed = JSON.parse(res.bodyText) as UploadFileRequestResult;
    if ('attachment' in parsed) options.emitProgress(100);
    return parsed;
  } catch {
    throw new ApiError(res.status, 'Invalid JSON response');
  }
}

function sendUploadFileXhr(options: {
  serverId: string;
  file: Blob;
  wholeFile: File;
  offset: number;
  clientUploadId?: string;
  emitProgress: (pct: number) => void;
  signal?: AbortSignal;
  sessionName?: string;
  destinationDirectory?: string;
  externalRelayOrigin?: string | null;
  externalBearer?: string | null;
}): Promise<UploadFileRequestResult> {
  const form = buildUploadFormData(options);
  const browserUploadWeight = 50;
  const daemonDownloadWeight = 50;

  // Use XHR for upload progress reporting
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let uploadProgressObserved = false;
    const uploadBaseUrl = options.externalRelayOrigin || _baseUrl;
    xhr.open('POST', withSessionName(`${uploadBaseUrl}/api/server/${options.serverId}/upload`, options.sessionName));
    xhr.setRequestHeader('Accept', 'application/x-ndjson, application/json');

    // Auth headers — external relay uploads NEVER send primary _apiKey or cookies.
    if (options.externalRelayOrigin) {
      if (options.externalBearer) {
        xhr.setRequestHeader('Authorization', `Bearer ${options.externalBearer}`);
      }
      xhr.withCredentials = false;
    } else if (_apiKey) {
      xhr.setRequestHeader('Authorization', `Bearer ${_apiKey}`);
    } else {
      xhr.withCredentials = true;
      const csrf = document.cookie.match(new RegExp(`${COOKIE_CSRF}=([^;]+)`))?.[1];
      if (csrf) xhr.setRequestHeader(HEADER_CSRF, csrf);
    }

    xhr.upload.onprogress = (e) => {
      uploadProgressObserved = true;
      armStallTimer();
      if (e.lengthComputable) {
        const chunkRatio = e.total > 0 ? Math.min(1, e.loaded / e.total) : 0;
        const browserLoaded = options.offset + chunkRatio * options.file.size;
        const wholeRatio = options.wholeFile.size > 0 ? browserLoaded / options.wholeFile.size : 1;
        options.emitProgress(wholeRatio * browserUploadWeight);
      }
    };

    let processedResponseLength = 0;
    let finalPayload: UploadFileRequestResult | null = null;
    let streamError: ApiError | null = null;
    const abortError = () => {
      const error = new Error('upload_canceled');
      error.name = 'AbortError';
      return error;
    };
    const onSignalAbort = () => xhr.abort();
    const cleanupAbortListener = () => options.signal?.removeEventListener('abort', onSignalAbort);

    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const clearStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = null;
    };
    const armStallTimer = () => {
      clearStallTimer();
      stallTimer = setTimeout(() => {
        // `file.upload_done` is only written after the daemon committed the
        // file, so a stream that stalls while closing is a success, not a
        // failure to retry.
        if (settleFromCommittedPayload()) {
          xhr.abort();
          return;
        }
        // status 0 matches xhr.onerror's shape below, which the resumable
        // upload loop in uploadFile() already retries from the last
        // daemon-committed offset.
        reject(new ApiError(0, 'upload_stalled'));
        xhr.abort();
      }, uploadProgressObserved ? UPLOAD_STALL_TIMEOUT_MS : UPLOAD_NO_EVENT_STALL_TIMEOUT_MS);
    };

    const consumeProgressLines = (flush = false) => {
      const response = xhr.responseText ?? '';
      let chunk = response.slice(processedResponseLength);
      if (!chunk) return;
      if (!flush) {
        const lastNewline = chunk.lastIndexOf('\n');
        if (lastNewline < 0) return;
        chunk = chunk.slice(0, lastNewline + 1);
      }
      processedResponseLength += chunk.length;

      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.type === 'file.upload_progress') {
          const loaded = typeof msg.loaded === 'number' ? msg.loaded : 0;
          const total = typeof msg.total === 'number' && msg.total > 0 ? msg.total : options.wholeFile.size;
          const daemonPct = total > 0 ? Math.min(1, loaded / total) : 0;
          // 100 is reserved for `file.upload_done`: the daemon reports its pull
          // as complete BEFORE it commits the file, so 100% here would show a
          // finished upload that can still fail (the direct path reserves it
          // the same way).
          options.emitProgress(Math.min(99, browserUploadWeight + daemonPct * daemonDownloadWeight));
          continue;
        }
        if (msg.type === 'file.upload_done' && msg.attachment) {
          finalPayload = { ok: true, attachment: msg.attachment as AttachmentRefResponse };
          options.emitProgress(100);
          continue;
        }
        if (msg.type === 'file.upload_error') {
          const message = typeof msg.error === 'string'
            ? msg.error
            : typeof msg.message === 'string'
              ? msg.message
              : 'upload_failed';
          streamError = new ApiError(xhr.status >= 400 ? xhr.status : 500, message);
        }
      }
    };

    // The server emits `file.upload_done` only after the daemon reported the
    // attachment committed. Once that line has been read the upload IS
    // complete: a connection that then errors, stalls or is aborted before the
    // response finishes (a gateway cutting the stream's tail) must not discard
    // it and report a finished transfer as failed. Flushes whatever is still
    // buffered first so a final line without a trailing newline counts too.
    const settleFromCommittedPayload = (): boolean => {
      consumeProgressLines(true);
      if (!finalPayload) return false;
      cleanupAbortListener();
      clearStallTimer();
      resolve(finalPayload);
      return true;
    };

    xhr.onprogress = () => {
      armStallTimer();
      consumeProgressLines(false);
    };

    xhr.onload = () => {
      cleanupAbortListener();
      clearStallTimer();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          consumeProgressLines(true);
          // A committed upload outranks any error line: it cannot be undone.
          if (finalPayload) {
            resolve(finalPayload);
            return;
          }
          if (streamError) {
            reject(streamError);
            return;
          }
          const parsed = JSON.parse(xhr.responseText) as UploadFileRequestResult;
          if ('attachment' in parsed) options.emitProgress(100);
          resolve(parsed);
        }
        catch { reject(new ApiError(xhr.status, 'Invalid JSON response')); }
      } else {
        reject(parseUploadHttpError(xhr.status, xhr.responseText));
      }
    };

    xhr.onerror = () => {
      if (settleFromCommittedPayload()) return;
      cleanupAbortListener();
      clearStallTimer();
      reject(new ApiError(0, 'Network error'));
    };
    xhr.onabort = () => {
      // A user cancel stays a cancel; only a non-user abort (the stall timer
      // above, already settled) may be superseded by committed evidence.
      if (!options.signal?.aborted && settleFromCommittedPayload()) return;
      cleanupAbortListener();
      clearStallTimer();
      reject(abortError());
    };
    if (options.signal?.aborted) {
      reject(abortError());
      return;
    }
    options.signal?.addEventListener('abort', onSignalAbort, { once: true });
    xhr.send(form);
    armStallTimer();
  });
}

export async function deleteAttachment(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  options?: { externalRelayOrigin?: string | null },
): Promise<void> {
  const path = withSessionName(`/api/server/${encodeURIComponent(serverId)}/uploads/${encodeURIComponent(attachmentId)}`, sessionName);
  if (options?.externalRelayOrigin?.trim()) {
    const { relayApiFetch } = await import('./multi-relay.js');
    await relayApiFetch(options.externalRelayOrigin, path, { method: 'DELETE' });
    return;
  }
  await apiFetch(path, { method: 'DELETE' });
}

export interface AttachmentDownloadWritable {
  write(data: BufferSource): Promise<void>;
}

export interface AttachmentDownloadProgress {
  loadedBytes: number;
  totalBytes: number | null;
}

/**
 * An interrupted HTTP download resumes from the last byte written instead of
 * failing the whole file: the node → server → browser relay crosses networks
 * that drop long-lived streams (seen live: a 165 MB fallback dying at 6.6 MB).
 */
export const ATTACHMENT_DOWNLOAD_RESUME = FILE_TRANSFER_DOWNLOAD_RESUME;
const RESUMABLE_DOWNLOAD_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

/** A failure on the network side of a download: safe to resume. */
class AttachmentDownloadInterrupted extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'AttachmentDownloadInterrupted';
  }
}

function throwIfDownloadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('download_canceled', 'AbortError');
}

function isResumableDownloadFailure(error: unknown): boolean {
  if (isHttpFileRelayDisabledError(error)) return false;
  if (error instanceof AttachmentDownloadInterrupted) return true;
  return error instanceof ApiError && RESUMABLE_DOWNLOAD_STATUSES.has(error.status);
}

function waitBeforeResume(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('download_canceled', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Stream an attachment response into a caller-owned writable sink.  This is
 * used by File Browser's direct-download HTTP fallback so multi-GiB files
 * never accumulate in a Blob.  The sink is append-only and is never rewound:
 * a resumed response continues exactly at the bytes already written.
 */
export async function streamAttachmentDownloadToWritable(
  serverId: string,
  attachmentId: string,
  writable: AttachmentDownloadWritable,
  sessionName?: string,
  signal?: AbortSignal,
  onProgress?: (progress: AttachmentDownloadProgress) => void,
  resumeFromBytes = 0,
  options?: { externalRelayOrigin?: string | null },
): Promise<void> {
  throwIfDownloadAborted(signal);
  const externalRelayOrigin = await resolveDistinctExternalRelayOrigin(options?.externalRelayOrigin);
  if (!externalRelayOrigin) assertHttpFileRelayEnabled();
  let path = withSessionName(`/api/server/${encodeURIComponent(serverId)}/uploads/${encodeURIComponent(attachmentId)}/download`, sessionName);
  let externalDownloadUrl: string | null = null;
  if (externalRelayOrigin) {
    externalDownloadUrl = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, { externalRelayOrigin });
  }
  if (!Number.isSafeInteger(resumeFromBytes) || resumeFromBytes < 0) {
    throw new ApiError(400, 'download_resume_offset_invalid');
  }
  const state = { loadedBytes: resumeFromBytes, totalBytes: null as number | null };
  let resumes = 0;
  let withoutProgress = 0;
  for (;;) {
    const before = state.loadedBytes;
    try {
      if (!externalDownloadUrl) assertHttpFileRelayEnabled();
      await streamAttachmentDownloadAttempt(
        externalDownloadUrl ?? path,
        writable,
        state,
        signal,
        onProgress,
        Boolean(externalDownloadUrl),
      );
      return;
    } catch (error) {
      throwIfDownloadAborted(signal);
      if (!isResumableDownloadFailure(error)) throw error;
      withoutProgress = state.loadedBytes > before ? 1 : withoutProgress + 1;
      resumes += 1;
      if (withoutProgress > ATTACHMENT_DOWNLOAD_RESUME.MAX_ATTEMPTS_WITHOUT_PROGRESS
        || resumes > ATTACHMENT_DOWNLOAD_RESUME.MAX_RESUMES) {
        throw error instanceof AttachmentDownloadInterrupted && error.cause !== undefined ? error.cause : error;
      }
      const backoff = ATTACHMENT_DOWNLOAD_RESUME.BACKOFF_MS;
      await waitBeforeResume(backoff[Math.min(withoutProgress, backoff.length) - 1]!, signal);
      if (externalRelayOrigin) {
        externalDownloadUrl = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, { externalRelayOrigin });
      }
    }
  }
}

async function streamAttachmentDownloadAttempt(
  path: string,
  writable: AttachmentDownloadWritable,
  state: { loadedBytes: number; totalBytes: number | null },
  signal: AbortSignal | undefined,
  onProgress: ((progress: AttachmentDownloadProgress) => void) | undefined,
  isExternalUrl = false,
): Promise<void> {
  throwIfDownloadAborted(signal);
  if (!isExternalUrl) assertHttpFileRelayEnabled();
  const resumeFrom = state.loadedBytes;
  let res: Response;
  try {
    const rangeHeaders = resumeFrom > 0 ? { Range: formatFileTransferRangeRequest(resumeFrom) } : undefined;
    res = isExternalUrl
      ? await fetch(path, {
          signal,
          credentials: 'omit',
          ...(rangeHeaders ? { headers: rangeHeaders } : {}),
        })
      : await rawFetch(path, {
          signal,
          ...(rangeHeaders ? { headers: rangeHeaders } : {}),
        });
  } catch (error) {
    throwIfDownloadAborted(signal);
    throw new AttachmentDownloadInterrupted('download_request_failed', error);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ApiError(res.status, body);
  }
  if (!res.body) throw new ApiError(res.status, 'download_stream_unavailable');
  const contentLength = res.headers.get('content-length');
  const parsedLength = contentLength === null ? Number.NaN : Number(contentLength);
  const bodyLength = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;

  if (resumeFrom === 0) {
    state.totalBytes = bodyLength;
  } else {
    // A resumed response must continue exactly where the file on disk ends,
    // for the same file.
    const range = res.status === 206 ? parseFileTransferContentRange(res.headers.get(FILE_TRANSFER_HTTP_HEADER.CONTENT_RANGE)) : null;
    if (!range || range.start !== resumeFrom
      || (state.totalBytes !== null && range.total !== state.totalBytes)) {
      throw new ApiError(res.status, 'download_resume_mismatch');
    }
    state.totalBytes = range.total;
  }
  onProgress?.({ loadedBytes: state.loadedBytes, totalBytes: state.totalBytes });

  const reader = res.body.getReader();
  try {
    for (;;) {
      throwIfDownloadAborted(signal);
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throwIfDownloadAborted(signal);
        throw new AttachmentDownloadInterrupted('download_stream_interrupted', error);
      }
      if (chunk.done) break;
      const value = chunk.value;
      if (!value?.byteLength) continue;
      // Write failures (disk full, revoked handle) are not network failures
      // and are never resumed.
      await writable.write(value);
      state.loadedBytes += value.byteLength;
      onProgress?.({ loadedBytes: state.loadedBytes, totalBytes: state.totalBytes });
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (state.totalBytes !== null) {
    // A relay that dies can end the response cleanly but short.
    if (state.loadedBytes < state.totalBytes) throw new AttachmentDownloadInterrupted('download_ended_early');
    if (state.loadedBytes > state.totalBytes) throw new ApiError(res.status, 'download_size_mismatch');
  }
}

async function openNativeAttachmentDownload(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  signal?: AbortSignal,
  options?: { externalRelayOrigin?: string | null },
): Promise<void> {
  const downloadUrl = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, options);
  throwIfDownloadAborted(signal);
  const { Browser } = await import('@capacitor/browser');
  await Browser.open({ url: downloadUrl });
}

async function triggerAttachmentBrowserAnchor(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  signal?: AbortSignal,
  options?: { externalRelayOrigin?: string | null },
): Promise<void> {
  // Let the browser stream the authenticated HTTP response itself.  The old
  // fetch→Blob→object-URL path made a large fallback consume the entire file
  // in renderer memory.
  const url = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, options);
  throwIfDownloadAborted(signal);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = '';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

function isR2TerminalError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isFileSystemAbortError(error) || isFileUploadCanceled(error)) return true;
  if (isQuotaOrCapacityError(error)) return true;
  if (error instanceof DirectFileTransferFailure && !error.retryable) return true;
  if (error instanceof ApiError && (
    error.status === 403 || error.message.includes(FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN)
  )) {
    return true;
  }
  return error instanceof Error && error.message.includes(FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
}

function resolveR2RelayDownloadPolicy(options?: {
  preferRelay?: boolean;
  skipR2Fallback?: boolean;
}): { useR2: boolean; allowServerR2: boolean } {
  if (options?.skipR2Fallback) return { useR2: false, allowServerR2: false };
  const allowServerR2 = Boolean(options?.preferRelay || !isServerHttpFileRelayEnabled());
  const useR2 = allowServerR2 ? isServerR2RelayEnabled() : isR2RelaySelected();
  return { useR2, allowServerR2 };
}

export async function downloadAttachment(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  signal?: AbortSignal,
  options?: { preferRelay?: boolean; skipR2Fallback?: boolean; externalRelayOrigin?: string | null },
): Promise<void> {
  throwIfDownloadAborted(signal);
  const externalRelayOrigin = options?.externalRelayOrigin?.trim() || null;
  const { useR2, allowServerR2 } = externalRelayOrigin
    ? { useR2: false, allowServerR2: false }
    : resolveR2RelayDownloadPolicy(options);
  if (useR2) {
    let relayTransfer: string | undefined;
    let transferSignal: AbortSignal | undefined;
    const relayAbort = new AbortController();
    const abortRelay = () => relayAbort.abort();
    signal?.addEventListener('abort', abortRelay, { once: true });
    if (signal?.aborted) relayAbort.abort();
    const relaySignal = relayAbort.signal;
    try {
      const r2Url = await prepareR2AttachmentDownload(serverId, attachmentId, sessionName, relaySignal, (progress) => {
        if (!relayTransfer) {
          const transfer = beginDownloadTransfer(attachmentId);
          relayTransfer = transfer.id; transferSignal = transfer.signal;
          transferSignal.addEventListener('abort', abortRelay, { once: true });
        }
        reportR2Preparation(relayTransfer, progress);
      }, { allowServerR2 });
      if (r2Url) {
        await handoffR2Download(r2Url, relaySignal);
        if (relayTransfer) completeDownloadTransfer(relayTransfer, true);
        return;
      }
    } catch (error) {
      if (relayTransfer) failDownloadTransfer(relayTransfer, relaySignal.aborted);
      if (isR2TerminalError(error, relaySignal)) {
        throw error;
      }
      // Explicit relay or R2 toggle falls through to HTTP attachment download when R2 prep fails non-terminally.
    } finally {
      transferSignal?.removeEventListener('abort', abortRelay);
      signal?.removeEventListener('abort', abortRelay);
    }
  }
  // Native: acquire a one-time token and hand off to the system browser.
  const distinctExternalRelay = await resolveDistinctExternalRelayOrigin(externalRelayOrigin);
  if (!distinctExternalRelay) assertHttpFileRelayEnabled();
  const urlOpts = distinctExternalRelay ? { externalRelayOrigin: distinctExternalRelay } : undefined;
  if (isNative()) {
    await openNativeAttachmentDownload(serverId, attachmentId, sessionName, signal, urlOpts);
    return;
  }

  await triggerAttachmentBrowserAnchor(serverId, attachmentId, sessionName, signal, urlOpts);
}

/**
 * Download an uploaded attachment into a chosen save destination (PC App native
 * save bridge or Chromium `showSaveFilePicker`) tracked in `DownloadTransferCenter`,
 * preserving non-picker browser/Capacitor fallbacks and retry/cancel semantics.
 */
export async function downloadAttachmentToCenter(
  serverId: string,
  attachmentId: string,
  suggestedName?: string,
  sessionName?: string,
  preselectedDestination?: DirectPreviewDownloadDestination | null,
  options?: { preferRelay?: boolean; skipR2Fallback?: boolean; externalRelayOrigin?: string | null },
): Promise<void> {
  const externalRelayOrigin = options?.externalRelayOrigin?.trim() || null;
  const urlOpts = externalRelayOrigin ? { externalRelayOrigin } : undefined;
  const displayName = suggestedName?.trim() || attachmentId;
  let destination = preselectedDestination;
  if (destination === undefined) {
    if (isNative()) {
      destination = null;
    } else {
      try {
        destination = await selectPreviewDownloadDestination(suggestedName || displayName);
      } catch (error) {
        if (isFileUploadCanceled(error)) return;
        throw error;
      }
    }
  }

  const transfer = beginDownloadTransfer(displayName);
  const runAttempt = async (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) {
      if (!isDownloadTransferPaused(transfer.id)) {
        failDownloadTransfer(transfer.id, true, Date.now(), signal);
      }
      return;
    }
    try {
      const { useR2, allowServerR2 } = externalRelayOrigin
        ? { useR2: false, allowServerR2: false }
        : resolveR2RelayDownloadPolicy(options);
      if (useR2) {
        let r2Url: string | null = null;
        try {
          r2Url = await prepareR2AttachmentDownload(serverId, attachmentId, sessionName, signal, (progress) => {
            reportR2Preparation(transfer.id, progress, signal);
          }, { allowServerR2 });
        } catch (prepErr) {
          if (isR2TerminalError(prepErr, signal) || isDownloadTransferPaused(transfer.id)) throw prepErr;
          r2Url = null;
        }
        if (r2Url) {
          if (!destination) {
            updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
            await handoffR2Download(r2Url, signal);
            completeDownloadTransfer(transfer.id, true, Date.now(), signal);
            return;
          }
          // Switch from daemon->R2 preparation (R2 route) to browser R2 GET -> disk (HTTP route)
          // so the store resets preparation byte counters cleanly before actual disk progress begins.
          updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.HTTP, DOWNLOAD_TRANSFER_STATUS.TRANSFERRING, Date.now(), signal);
          let r2SourceError: unknown = null;
          let r2WriterAborted = true;
          try {
            const outcome = await writeDownloadDestinationWithFallback({
              transferId: transfer.id,
              destination,
              signal,
              writeTo: async (writer) => {
                try {
                  const r2Res = await fetch(r2Url, { signal, credentials: 'omit' });
                  if (!r2Res.ok) {
                    const body = await r2Res.text().catch(() => '');
                    throw new ApiError(r2Res.status, body);
                  }
                  const contentLength = r2Res.headers.get('content-length');
                  const parsedLength = contentLength === null ? Number.NaN : Number(contentLength);
                  const totalBytes = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;
                  let writtenBytes = 0;
                  const completed = await streamCloudDocResponse(r2Res, signal, transfer.id, totalBytes, async (chunk) => {
                    writtenBytes += chunk.byteLength;
                    await writer.write(chunk);
                  });
                  if (completed && totalBytes !== null && writtenBytes !== totalBytes) {
                    throw new DirectFileTransferFailure(DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH, false, R2_RELAY_ERROR.FAILED);
                  }
                  return completed;
                } catch (err) {
                  if (!(err instanceof Error && err.name === 'DestinationSinkError')) {
                    r2SourceError = err;
                  }
                  throw err;
                }
              },
              fallbackToBrowser: () => handoffR2Download(r2Url, signal),
              onAbortCleanup: (aborted) => {
                r2WriterAborted = aborted;
              },
            });
            if (outcome === 'completed' || outcome === 'canceled' || outcome === 'fallback') return;
          } catch (r2Err) {
            if (
              !r2WriterAborted
              || r2Err !== r2SourceError
              || isR2TerminalError(r2Err, signal)
              || isDownloadTransferPaused(transfer.id)
            ) {
              throw r2Err;
            }
          }
        }
      }

      const distinctExternalRelay = await resolveDistinctExternalRelayOrigin(externalRelayOrigin);
      if (!distinctExternalRelay) assertHttpFileRelayEnabled();
      const effectiveUrlOpts = distinctExternalRelay ? { externalRelayOrigin: distinctExternalRelay } : undefined;
      if (isNative()) {
        updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
        await openNativeAttachmentDownload(serverId, attachmentId, sessionName, signal, effectiveUrlOpts);
        completeDownloadTransfer(transfer.id, true, Date.now(), signal);
        return;
      }

      if (!destination) {
        updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
        await triggerAttachmentBrowserAnchor(serverId, attachmentId, sessionName, signal, effectiveUrlOpts);
        completeDownloadTransfer(transfer.id, true, Date.now(), signal);
        return;
      }

      updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.HTTP, DOWNLOAD_TRANSFER_STATUS.TRANSFERRING, Date.now(), signal);
      await writeDownloadDestinationWithFallback({
        transferId: transfer.id,
        destination,
        signal,
        writeTo: async (writer) => {
          await streamAttachmentDownloadToWritable(
            serverId,
            attachmentId,
            writer,
            sessionName,
            signal,
            ({ loadedBytes, totalBytes }) => {
              reportDownloadTransferProgress(transfer.id, loadedBytes, totalBytes, Date.now(), signal);
            },
            0,
            urlOpts,
          );
          return !signal.aborted;
        },
        fallbackToBrowser: () => triggerAttachmentBrowserAnchor(serverId, attachmentId, sessionName, signal, urlOpts),
      });
    } catch (err) {
      if (isDownloadTransferPaused(transfer.id)) return;
      const canceled = signal.aborted || isFileUploadCanceled(err);
      failDownloadTransfer(transfer.id, canceled, Date.now(), signal);
      if (canceled) return;
      throw err;
    }
  };

  setDownloadTransferRetry(transfer.id, async (retrySignal) => {
    await runAttempt(retrySignal);
  }, { pausable: false, preservePrefixOnRetry: false });

  await trackDownloadTransferAttempt(transfer.id, transfer.signal, runAttempt(transfer.signal));
}

export function beginControlledNodeDesktopDownload(): Window {
  // Including `noopener` in windowFeatures makes some browsers deliberately
  // return null even when the tab opens, which is indistinguishable from a
  // blocked popup. Open first while the gesture is active, then sever opener.
  const opened = window.open('about:blank', '_blank');
  if (!opened) throw new Error('popup_blocked');
  opened.opener = null;
  return opened;
}

export interface ControlledNodeDownloadOptions {
  /** Desktop window opened synchronously at click time via {@link beginControlledNodeDesktopDownload}. */
  desktopWindow?: Window | null;
  /** Optional machine group (`teams.id`) to auto-assign newly enrolled nodes into. */
  teamId?: string;
  /** Linux x64 only: request Remote Desktop Edition package instead of headless. */
  withRemoteDesktop?: boolean;
}

/**
 * Start a controlled-node executable download for the selected (os, arch).
 * Desktop: navigate a pre-opened window after mint (caller must pre-open).
 * Native: mint first, then open the system browser. No blob buffering.
 */
/** Map mint/download failures to controlled_nodes i18n keys. */
export function controlledNodeDownloadErrorKey(err: unknown): string {
  if (err instanceof Error && err.message === 'popup_blocked') {
    return 'controlled_nodes.download_popup_blocked';
  }
  if (err instanceof Error && err.message === CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_CHANGED) {
    return 'controlled_nodes.auth_identity_changed';
  }
  if (err instanceof Error && err.message === CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_EXPECTATION_REQUIRED) {
    return 'controlled_nodes.auth_identity_expectation_required';
  }
  if (err instanceof ApiError) {
    switch (err.code) {
      case 'executable_not_built':
        return 'controlled_nodes.mint_executable_not_built';
      case 'canonical_server_url_required':
        return 'controlled_nodes.mint_canonical_server_url_required';
      case 'invalid_or_expired_ticket':
        return 'controlled_nodes.ticket_expired';
      case CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_CHANGED:
        return 'controlled_nodes.auth_identity_changed';
      case CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_EXPECTATION_REQUIRED:
        return 'controlled_nodes.auth_identity_expectation_required';
      case CONTROLLED_NODE_DESK_REQUIRED:
        return 'controlled_nodes.desk_required';
      case CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING:
        return 'controlled_nodes.auto_group_rollout_pending';
      default:
        break;
    }
    if (err.body.includes('executable_not_built')) return 'controlled_nodes.mint_executable_not_built';
    if (err.body.includes('canonical_server_url_required')) return 'controlled_nodes.mint_canonical_server_url_required';
    if (err.body.includes('invalid_or_expired_ticket')) return 'controlled_nodes.ticket_expired';
    if (err.body.includes(CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_CHANGED)) return 'controlled_nodes.auth_identity_changed';
    if (err.body.includes(CONTROLLED_NODE_MINT_ERRORS.AUTH_IDENTITY_EXPECTATION_REQUIRED)) return 'controlled_nodes.auth_identity_expectation_required';
    if (err.body.includes(CONTROLLED_NODE_TARGET_GROUP_ROLLOUT_PENDING)) return 'controlled_nodes.auto_group_rollout_pending';
  }
  return 'controlled_nodes.download_error';
}

export async function downloadControlledNodeExecutable(
  selection: import('./api/machines.js').ControlledNodeArtifactSelection,
  /** The Desk chosen for THIS action; never read back from shared state. */
  teamId: string,
  opts: ControlledNodeDownloadOptions = {},
): Promise<import('./api/machines.js').ControlledNodeExecutableTicket> {
  const { mintControlledNodeExecutableTicket, buildControlledNodeBootstrapUrl } = await import('./api/machines.js');
  const nativeRuntime = isNative();
  const desktopWindow = !nativeRuntime ? (opts.desktopWindow ?? null) : null;
  if (!nativeRuntime && !desktopWindow) throw new Error('desktop_window_required');

  try {
    const targetTeamId = opts.teamId?.trim() || undefined;
    const withRemoteDesktop = opts.withRemoteDesktop === true;
    const ticket = withRemoteDesktop
      ? await mintControlledNodeExecutableTicket(selection, teamId, undefined, targetTeamId, { withRemoteDesktop: true })
      : targetTeamId
        ? await mintControlledNodeExecutableTicket(selection, teamId, undefined, targetTeamId)
        : await mintControlledNodeExecutableTicket(selection, teamId);
    const url = buildControlledNodeBootstrapUrl(ticket.ticket, ticket.abiProfile);
    if (nativeRuntime) {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
      return ticket;
    }
    desktopWindow!.location.href = url;
    return ticket;
  } catch (err) {
    if (desktopWindow && !desktopWindow.closed) desktopWindow.close();
    throw err;
  }
}

/**
 * Mint a link the operator opens ON the machine being enrolled.
 *
 * Deliberately does not navigate anywhere: the whole point is to hand back a
 * string that survives being pasted into a chat or an email and opened later,
 * on a different machine. It reuses the same error mapping as the direct
 * download so a failure reads identically wherever it surfaces.
 */
export async function createControlledNodeRemoteInstallLink(
  selection: import('./api/machines.js').ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<{ url: string; expiresAt: number | null; ticketId: string }> {
  const { mintControlledNodeRemoteInstallLink } = await import('./api/machines.js');
  if (options?.withRemoteDesktop) {
    return mintControlledNodeRemoteInstallLink(selection, hostServerId, teamId, options);
  }
  return teamId
    ? mintControlledNodeRemoteInstallLink(selection, hostServerId, teamId)
    : mintControlledNodeRemoteInstallLink(selection, hostServerId);
}

export type ControlledNodeRemoteLinkMetadata = import('./api/machines.js').ControlledNodeRemoteLinkMetadata;

export async function listControlledNodeRemoteInstallLinks(
  hostServerId?: string,
): Promise<import('./api/machines.js').ControlledNodeRemoteLinkMetadata[]> {
  const machines = await import('./api/machines.js');
  return machines.listControlledNodeRemoteInstallLinks(hostServerId);
}

export async function revokeControlledNodeRemoteInstallLink(
  selection: import('./api/machines.js').ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  ticketId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<boolean> {
  const machines = await import('./api/machines.js');
  if (options?.withRemoteDesktop) {
    return machines.revokeControlledNodeRemoteInstallLink(selection, hostServerId, teamId, ticketId, options);
  }
  if (ticketId) {
    return machines.revokeControlledNodeRemoteInstallLink(selection, hostServerId, undefined, ticketId);
  }
  return teamId
    ? machines.revokeControlledNodeRemoteInstallLink(selection, hostServerId, teamId)
    : machines.revokeControlledNodeRemoteInstallLink(selection, hostServerId);
}

export async function createControlledNodeInstallCommand(
  selection: import('./api/machines.js').ControlledNodeArtifactSelection,
  hostServerId?: string,
  teamId?: string,
  options?: { withRemoteDesktop?: boolean },
): Promise<{ command: string; expiresAt: number; ticketId: string }> {
  const { mintControlledNodeInstallCommand } = await import('./api/machines.js');
  if (options?.withRemoteDesktop) {
    return mintControlledNodeInstallCommand(selection, hostServerId, teamId, options);
  }
  return teamId
    ? mintControlledNodeInstallCommand(selection, hostServerId, teamId)
    : mintControlledNodeInstallCommand(selection, hostServerId);
}

export async function previewAttachment(
  serverId: string,
  attachmentId: string,
  sessionName?: string,
  options?: { externalRelayOrigin?: string | null },
): Promise<void> {
  const externalRelayOrigin = options?.externalRelayOrigin?.trim() || null;
  const urlOpts = externalRelayOrigin ? { externalRelayOrigin } : undefined;
  if (!externalRelayOrigin && !isServerHttpFileRelayEnabled() && isServerR2RelayEnabled()) {
    let r2Url: string | null = null;
    try {
      r2Url = await prepareR2AttachmentDownload(serverId, attachmentId, sessionName, undefined, undefined, {
        allowServerR2: true,
      });
    } catch (error) {
      if (isR2TerminalError(error)) throw error;
      r2Url = null;
    }
    if (r2Url) {
      if (isNative()) {
        await handoffR2Download(r2Url);
        return;
      }
      const res = await fetch(r2Url, { credentials: 'omit' });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ApiError(res.status, body);
      }
      const blob = await res.blob();
      await openFetchedAttachment(blob, {
        contentType: res.headers.get('content-type'),
        contentDisposition: res.headers.get('content-disposition'),
      }, attachmentId);
      return;
    }
  }
  // The native shell hands the authenticated URL to the system browser (as downloadAttachment does): a blob: document opened in the app's
  // own WebView would belong to the app origin. The server's download headers (attachment/nosniff/sandbox CSP) apply there.
  if (isNative()) {
    const nativeUrl = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, urlOpts);
    const { Browser } = await import('@capacitor/browser');
    await Browser.open({ url: nativeUrl });
    return;
  }
  const downloadUrl = await buildAttachmentDownloadUrl(serverId, attachmentId, sessionName, urlOpts);
  const res = externalRelayOrigin
    ? await fetch(downloadUrl, { credentials: 'omit' })
    : await rawFetchUrl(downloadUrl);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new ApiError(res.status, body);
  }
  const blob = await res.blob();
  // Only a raster image is ever opened on the app origin; anything that could be a document is saved as a file (attachment-open.ts).
  await openFetchedAttachment(blob, {
    contentType: res.headers.get('content-type'),
    contentDisposition: res.headers.get('content-disposition'),
  }, attachmentId);
}

/**
 * Thrown when a mint is attempted without an explicit Desk.
 *
 * Declared HERE, not in api/machines.ts, on purpose: machines.ts already
 * imports from this module, so defining it there and importing it back would
 * close a static import cycle and leave these exports undefined during module
 * initialisation -- which took the whole app shell down, not just this feature.
 */
export const CONTROLLED_NODE_DESK_REQUIRED = 'controlled_node_desk_required';

export interface TeamSummary {
  id: string;
  name: string;
  role: 'owner' | 'admin' | 'member';
}

export interface TeamMember {
  user_id: string;
  username?: string | null;
  display_name?: string | null;
  role: 'owner' | 'admin' | 'member';
  joined_at: number;
}

export interface TeamDetail {
  id: string;
  name: string;
  myRole: 'owner' | 'admin' | 'member';
  members: TeamMember[];
}

export interface SharedWorkspace {
  id: string;
  enterpriseId: string;
  name: string;
}

export interface SharedProject {
  id: string;
  workspaceId: string | null;
  canonicalRepoId: string;
  displayName: string | null;
  scope: AuthoredContextScope;
  status: 'unenrolled' | 'active' | 'pending_removal' | 'removed';
}

export interface SharedProjectPolicy {
  enrollmentId: string;
  enterpriseId: string;
  allowDegradedProviderSupport: boolean;
  allowLocalFallback: boolean;
  requireFullProviderSupport: boolean;
}

export interface SharedDocumentVersion {
  id: string;
  versionNumber: number;
  status: string;
  createdByUserId?: string;
}

export interface SharedDocument {
  id: string;
  enterpriseId: string;
  kind: 'coding_standard' | 'architecture_guideline' | 'repo_playbook' | 'knowledge_doc';
  title: string;
  createdByUserId?: string;
  versions: SharedDocumentVersion[];
}

export interface SharedDocumentBinding {
  id: string;
  workspaceId: string | null;
  enrollmentId: string | null;
  documentId: string;
  versionId: string;
  mode: 'required' | 'advisory';
  applicabilityRepoId: string | null;
  applicabilityLanguage: string | null;
  applicabilityPathPattern: string | null;
  status: string;
  createdByUserId?: string;
}

export interface RuntimeAuthoredContextBindingView {
  bindingId: string;
  documentVersionId: string;
  mode: 'required' | 'advisory';
  scope: AuthoredContextScope;
  repository?: string;
  language?: string;
  pathPattern?: string;
  content: string;
  active: boolean;
  superseded: boolean;
}

export interface SharedContextDiagnosticsView {
  enterpriseId: string;
  canonicalRepoId: string;
  enrollmentId: string | null;
  remoteProcessedFreshness: 'fresh' | 'stale' | 'missing';
  visibilityState: 'unenrolled' | 'active' | 'pending_removal' | 'removed';
  retrievalMode: 'personal_only' | 'shared_active' | 'policy_bound_default_deny' | 'cleanup_only';
  policy: {
    allowDegradedProviderSupport: boolean;
    allowLocalFallback: boolean;
    requireFullProviderSupport: boolean;
  };
  diagnostics: {
    derivedOnDemand: boolean;
    persistedSnapshotAvailable: boolean;
    activeBindingCount: number;
    appliedDocumentVersionIds: string[];
  };
}

export interface SharedContextRuntimeConfigView {
  snapshot: SharedContextRuntimeConfigSnapshot;
}

/**
 * The Desks this user can enrol a machine into.
 *
 * Minting requires a managing role server-side, so a Desk the user merely
 * belongs to is filtered out here rather than offered and then rejected with a
 * 403. Returning fewer choices is the fail-closed direction.
 */
export async function listMintableDesks(): Promise<TeamSummary[]> {
  const teams = await listTeams();
  return teams.filter((team) => team.role === 'owner' || team.role === 'admin');
}

export async function listTeams(options?: { accountUserId?: string | null }): Promise<TeamSummary[]> {
  const response = await apiFetch<{ teams: TeamSummary[] }>('/api/team', {
    method: 'GET',
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
  return response.teams;
}

export async function fetchSharedContextRuntimeConfig(serverId: string): Promise<SharedContextRuntimeConfigView> {
  return apiFetch(`/api/server/${encodeURIComponent(serverId)}/shared-context/runtime-config`, {
    method: 'GET',
  });
}

export async function updateSharedContextRuntimeConfig(serverId: string, config: ContextModelConfig): Promise<SharedContextRuntimeConfigView> {
  return apiFetch(`/api/server/${encodeURIComponent(serverId)}/shared-context/runtime-config`, {
    method: 'PUT',
    body: JSON.stringify(config),
  });
}

export async function patchSharedContextMemorySettings(
  serverId: string,
  patch: ContextMemorySettingsPatch,
  legacyFallbackConfig?: ContextModelConfig,
): Promise<SharedContextRuntimeConfigView> {
  try {
    return await apiFetch(`/api/server/${encodeURIComponent(serverId)}/shared-context/runtime-config`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  } catch (err) {
    if (
      legacyFallbackConfig
      && err instanceof ApiError
      && (err.status === 405 || (err.status === 404 && err.code !== 'not_found'))
    ) {
      return apiFetch(`/api/server/${encodeURIComponent(serverId)}/shared-context/runtime-config`, {
        method: 'PUT',
        body: JSON.stringify(legacyFallbackConfig),
      });
    }
    throw err;
  }
}

/** Put a machine in one group, or take it out of that one. */
export async function setMachineGroupMembership(
  serverId: string,
  teamId: string,
  member: boolean,
): Promise<void> {
  const { setMachineGroupMembership: set } = await import('./api/machines.js');
  return set(serverId, teamId, member);
}

/** Rename a group. */
export async function renameTeam(teamId: string, name: string): Promise<void> {
  await apiFetch(`/api/team/${encodeURIComponent(teamId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  });
}

/** Delete a group. Refused by the server while any machine is still in it. */
export async function deleteTeam(teamId: string): Promise<void> {
  await apiFetch(`/api/team/${encodeURIComponent(teamId)}`, { method: 'DELETE' });
}

export async function createTeam(name: string): Promise<{ id: string; name: string; role: string }> {
  return apiFetch('/api/team', {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function getTeam(teamId: string): Promise<TeamDetail> {
  return apiFetch(`/api/team/${encodeURIComponent(teamId)}`, { method: 'GET' });
}

export async function createTeamInvite(teamId: string, role: 'admin' | 'member', email?: string): Promise<{ token: string; expiresAt: number }> {
  return apiFetch(`/api/team/${encodeURIComponent(teamId)}/invite`, {
    method: 'POST',
    body: JSON.stringify({ role, ...(email?.trim() ? { email: email.trim() } : {}) }),
  });
}

export async function joinTeamByToken(token: string): Promise<{ ok: true; teamId: string; role: string }> {
  return apiFetch(`/api/team/join/${encodeURIComponent(token)}`, { method: 'POST' });
}

/** Add someone to a team by username, the way a machine is shared with them. */
export async function addTeamMember(
  teamId: string,
  user: string,
  role: 'admin' | 'member' = 'member',
): Promise<{ ok: true; member: TeamMember }> {
  return apiFetch(`/api/team/${encodeURIComponent(teamId)}/member`, {
    method: 'POST',
    body: JSON.stringify({ user, role }),
  });
}

export async function updateTeamMemberRole(teamId: string, memberId: string, role: 'admin' | 'member'): Promise<{ ok: true }> {
  return apiFetch(`/api/team/${encodeURIComponent(teamId)}/member/${encodeURIComponent(memberId)}/role`, {
    method: 'PUT',
    body: JSON.stringify({ role }),
  });
}

export async function removeTeamMember(teamId: string, memberId: string): Promise<{ ok: true }> {
  return apiFetch(`/api/team/${encodeURIComponent(teamId)}/member/${encodeURIComponent(memberId)}`, {
    method: 'DELETE',
  });
}

export async function listSharedWorkspaces(enterpriseId: string): Promise<SharedWorkspace[]> {
  const response = await apiFetch<{ workspaces: Array<{ id: string; enterpriseId: string; name: string }> }>(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/workspaces`,
    { method: 'GET' },
  );
  return response.workspaces;
}

export async function createSharedWorkspace(enterpriseId: string, name: string): Promise<{ id: string; enterpriseId: string; name: string }> {
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/workspaces`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function listSharedProjects(enterpriseId: string): Promise<SharedProject[]> {
  const response = await apiFetch<{ projects: SharedProject[] }>(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/projects`,
    { method: 'GET' },
  );
  return response.projects;
}

export async function enrollSharedProject(
  enterpriseId: string,
  input: {
    canonicalRepoId: string;
    displayName?: string;
    workspaceId?: string | null;
    scope: AuthoredContextScope;
  },
): Promise<{ id: string }> {
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/projects/enroll`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateSharedProjectPolicy(
  enrollmentId: string,
  input: {
    allowDegradedProviderSupport: boolean;
    allowLocalFallback: boolean;
    requireFullProviderSupport: boolean;
  },
): Promise<{ ok: true }> {
  return apiFetch(`/api/shared-context/projects/${encodeURIComponent(enrollmentId)}/policy`, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function getSharedProjectPolicy(enrollmentId: string): Promise<SharedProjectPolicy> {
  return apiFetch(`/api/shared-context/projects/${encodeURIComponent(enrollmentId)}/policy`, {
    method: 'GET',
  });
}

export async function markSharedProjectPendingRemoval(enrollmentId: string): Promise<{ ok: true }> {
  return apiFetch(`/api/shared-context/projects/${encodeURIComponent(enrollmentId)}/pending-removal`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function removeSharedProject(enrollmentId: string): Promise<{ ok: true }> {
  return apiFetch(`/api/shared-context/projects/${encodeURIComponent(enrollmentId)}/remove`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function listSharedDocuments(enterpriseId: string): Promise<SharedDocument[]> {
  const response = await apiFetch<{ documents: SharedDocument[] }>(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/documents`,
    { method: 'GET' },
  );
  return response.documents;
}

export async function createSharedDocument(
  enterpriseId: string,
  input: { kind: SharedDocument['kind']; title: string },
): Promise<{ id: string }> {
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/documents`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function createSharedDocumentVersion(
  documentId: string,
  input: { contentMd: string; label?: string },
): Promise<{ id: string; documentId: string; versionNumber: number; status: string }> {
  return apiFetch(`/api/shared-context/documents/${encodeURIComponent(documentId)}/versions`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function activateSharedDocumentVersion(versionId: string): Promise<{ ok: true; versionId: string; status: string }> {
  return apiFetch(`/api/shared-context/document-versions/${encodeURIComponent(versionId)}/activate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function listSharedDocumentBindings(enterpriseId: string): Promise<SharedDocumentBinding[]> {
  const response = await apiFetch<{ bindings: SharedDocumentBinding[] }>(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/document-bindings`,
    { method: 'GET' },
  );
  return response.bindings;
}

export async function createSharedDocumentBinding(
  enterpriseId: string,
  input: {
    documentId: string;
    versionId: string;
    workspaceId?: string | null;
    enrollmentId?: string | null;
    mode: 'required' | 'advisory';
    applicabilityRepoId?: string | null;
    applicabilityLanguage?: string | null;
    applicabilityPathPattern?: string | null;
  },
): Promise<{ id: string }> {
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/document-bindings`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function getRuntimeAuthoredContext(
  enterpriseId: string,
  input: {
    canonicalRepoId?: string;
    workspaceId?: string;
    enrollmentId?: string;
    language?: string;
    filePath?: string;
  },
): Promise<RuntimeAuthoredContextBindingView[]> {
  const params = new URLSearchParams();
  if (input.canonicalRepoId) params.set('canonicalRepoId', input.canonicalRepoId);
  if (input.workspaceId) params.set('workspaceId', input.workspaceId);
  if (input.enrollmentId) params.set('enrollmentId', input.enrollmentId);
  if (input.language) params.set('language', input.language);
  if (input.filePath) params.set('filePath', input.filePath);
  const response = await apiFetch<{ bindings: RuntimeAuthoredContextBindingView[] }>(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/runtime-authored-context?${params.toString()}`,
    { method: 'GET' },
  );
  return response.bindings;
}

export async function getSharedContextDiagnostics(
  enterpriseId: string,
  canonicalRepoId: string,
  input?: {
    workspaceId?: string;
    enrollmentId?: string;
    language?: string;
    filePath?: string;
  },
): Promise<SharedContextDiagnosticsView> {
  const params = new URLSearchParams();
  params.set('canonicalRepoId', canonicalRepoId);
  if (input?.workspaceId) params.set('workspaceId', input.workspaceId);
  if (input?.enrollmentId) params.set('enrollmentId', input.enrollmentId);
  if (input?.language) params.set('language', input.language);
  if (input?.filePath) params.set('filePath', input.filePath);
  return apiFetch(
    `/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/diagnostics?${params.toString()}`,
    { method: 'GET' },
  );
}

export async function getPersonalCloudMemory(
  input?: {
    projectId?: string;
    projectionClass?: 'recent_summary' | 'durable_memory_candidate';
    query?: string;
    limit?: number;
  },
): Promise<ContextMemoryView> {
  const params = new URLSearchParams();
  if (input?.projectId) params.set('projectId', input.projectId);
  if (input?.projectionClass) params.set('projectionClass', input.projectionClass);
  if (input?.query) params.set('query', input.query);
  if (typeof input?.limit === 'number') params.set('limit', String(input.limit));
  return apiFetch(`/api/shared-context/personal-memory?${params.toString()}`, {
    method: 'GET',
  });
}

export async function getEnterpriseSharedMemory(
  enterpriseId: string,
  input?: {
    canonicalRepoId?: string;
    projectionClass?: 'recent_summary' | 'durable_memory_candidate';
    query?: string;
    limit?: number;
  },
): Promise<ContextMemoryView> {
  const params = new URLSearchParams();
  if (input?.canonicalRepoId) params.set('canonicalRepoId', input.canonicalRepoId);
  if (input?.projectionClass) params.set('projectionClass', input.projectionClass);
  if (input?.query) params.set('query', input.query);
  if (typeof input?.limit === 'number') params.set('limit', String(input.limit));
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/memory?${params.toString()}`, {
    method: 'GET',
  });
}


export async function deletePersonalCloudMemory(memoryId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/shared-context/personal-memory/${encodeURIComponent(memoryId)}`, {
    method: 'DELETE',
  });
}

export async function deleteEnterpriseSharedMemory(enterpriseId: string, memoryId: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/shared-context/enterprises/${encodeURIComponent(enterpriseId)}/memory/${encodeURIComponent(memoryId)}`, {
    method: 'DELETE',
  });
}

// ── ONLYOFFICE & Document Sharing APIs ────────────────────────────────────────

export type DocShareRole = 'viewer' | 'editor';
export type DocShareMode = 'user' | 'team' | 'external_link' | 'magic_invite';
export type DocShareTargetKind = 'file' | 'folder';

export interface OnlyOfficeStatusResponse {
  enabled: boolean;
  engine?: OfficeEngine;
  publicUrl?: string;
  scriptUrl?: string;
}

export interface OnlyOfficeConfigResponse {
  enabled: boolean;
  engine?: OfficeEngine;
  fallbackReason?: string;
  role: DocShareRole;
  allowDownload: boolean;
  canManageShare?: boolean;
  isOwner?: boolean;
  mode: 'view' | 'edit';
  publicUrl?: string;
  scriptUrl?: string;
  docToken?: string;
  fileUrl?: string;
  fileType?: string;
  documentType?: 'word' | 'cell' | 'slide' | 'pdf';
  wopiSrc?: string;
  wopiAccessToken?: string;
  wopiAccessTokenTtl?: number;
  collaboraUrl?: string;
  collaboraUiDefaults?: string;
  editorSessionKey?: string;
  editorSessionToken?: string;
  editorRoomId?: string;
  l2Supported?: boolean;
  config?: {
    type?: 'desktop' | 'mobile' | 'embedded';
    documentType: 'word' | 'cell' | 'slide' | 'pdf';
    document: {
      fileType: string;
      key: string;
      title: string;
      url: string;
      permissions: {
        edit: boolean;
        download: boolean;
        print: boolean;
        copy: boolean;
        review: boolean;
        comment: boolean;
      };
    };
    editorConfig: {
      mode: 'view' | 'edit';
      callbackUrl: string;
      lang: string;
      user: {
        id: string;
        name: string;
      };
      customization?: Record<string, unknown>;
    };
    token: string;
  };
}

export interface ServerDocGroup {
  id: string;
  name: string;
  memberCount: number;
  boundToServer: boolean;
}

export interface DocumentShareItem {
  id: string;
  serverId: string;
  targetKind: DocShareTargetKind;
  targetPath: string;
  label: string | null;
  shareMode: DocShareMode;
  targetUserId: string;
  targetTeamId?: string | null;
  targetTeamName?: string | null;
  targetUsername?: string | null;
  targetDisplayName?: string | null;
  participantLabel: string | null;
  hasAccessCode: boolean;
  deviceLockEnabled: boolean;
  isDeviceBound: boolean;
  redeemedByUserId: string | null;
  redeemedAt: number | null;
  role: DocShareRole;
  allowDownload: boolean;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface SharedWithMeDocItem extends DocumentShareItem {
  serverName: string | null;
}

export interface ExternalShareView {
  id: string;
  serverId: string;
  targetKind: DocShareTargetKind;
  targetPath: string;
  label: string;
  shareMode: DocShareMode;
  participantLabel: string | null;
  hasAccessCode: boolean;
  deviceLockEnabled: boolean;
  isDeviceBound: boolean;
  redeemedAt: number | null;
  role: DocShareRole;
  allowDownload: boolean;
  expiresAt: number | null;
  revokedAt: number | null;
}

export interface DocShareBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  mtime?: number;
  role: DocShareRole | null;
  allowDownload: boolean;
}

export async function fetchOnlyOfficeStatus(): Promise<OnlyOfficeStatusResponse> {
  return apiFetch<OnlyOfficeStatusResponse>('/api/onlyoffice/status');
}

function appendClientOriginParam(qs: URLSearchParams): void {
  if (typeof window === 'undefined' || !window.location?.origin) return;
  const origin = window.location.origin;
  if (origin && origin !== 'null') {
    qs.set('clientOrigin', origin);
  }
}

export async function fetchOnlyOfficeConfig(
  serverId: string,
  params: {
    path: string;
    mode?: 'view' | 'edit';
    shareToken?: string;
    deviceToken?: string;
    sessionName?: string;
    lang?: string;
    mobile?: boolean;
  },
): Promise<OnlyOfficeConfigResponse> {
  const qs = new URLSearchParams({ path: params.path });
  if (params.mode) qs.set('mode', params.mode);
  if (params.shareToken) qs.set('shareToken', params.shareToken);
  if (params.deviceToken) qs.set('deviceToken', params.deviceToken);
  if (params.sessionName) qs.set('sessionName', params.sessionName);
  if (params.lang) qs.set('lang', params.lang);
  if (params.mobile) qs.set('mobile', '1');
  appendClientOriginParam(qs);
  return apiFetch<OnlyOfficeConfigResponse>(
    `/api/server/${encodeURIComponent(serverId)}/onlyoffice/config?${qs.toString()}`,
    { method: 'GET' },
  );
}

export async function listDocumentShares(
  serverId: string,
  targetPath?: string,
): Promise<{ shares: DocumentShareItem[]; groups?: ServerDocGroup[] }> {
  const qs = new URLSearchParams();
  if (targetPath) qs.set('path', targetPath);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<{ shares: DocumentShareItem[]; groups?: ServerDocGroup[] }>(
    `/api/server/${encodeURIComponent(serverId)}/doc-shares${query}`,
    { method: 'GET' },
  );
}

export async function createDocumentShareApi(
  serverId: string,
  body: {
    targetKind: DocShareTargetKind;
    targetPath: string;
    label?: string;
    shareMode: DocShareMode;
    targetUser?: string;
    targetUserId?: string;
    targetTeamId?: string;
    participantLabel?: string;
    accessCode?: string;
    deviceLockEnabled?: boolean;
    role: DocShareRole;
    allowDownload?: boolean;
    expiresAt?: number | null;
  },
): Promise<{
  share: DocumentShareItem;
  shareToken: string | null;
  sharePath: string | null;
  shareUrl: string | null;
}> {
  return apiFetch(
    `/api/server/${encodeURIComponent(serverId)}/doc-shares`,
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
  );
}

export async function updateDocumentShareApi(
  serverId: string,
  shareId: string,
  body: {
    role?: DocShareRole;
    allowDownload?: boolean;
    participantLabel?: string | null;
    label?: string | null;
    deviceLockEnabled?: boolean;
    resetDeviceLock?: boolean;
    accessCode?: string | null;
    expiresAt?: number | null;
  },
): Promise<{ share: DocumentShareItem }> {
  return apiFetch(
    `/api/server/${encodeURIComponent(serverId)}/doc-shares/${encodeURIComponent(shareId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
    },
  );
}

export async function revokeDocumentShareApi(
  serverId: string,
  shareId: string,
): Promise<{ ok: boolean; share: DocumentShareItem }> {
  return apiFetch(
    `/api/server/${encodeURIComponent(serverId)}/doc-shares/${encodeURIComponent(shareId)}`,
    { method: 'DELETE' },
  );
}

export async function verifyExternalDocShare(
  token: string,
  body?: {
    accessCode?: string;
    deviceToken?: string;
    passkeyCredentialId?: string;
  },
): Promise<{
  ok: boolean;
  share: ExternalShareView;
  deviceToken: string;
  deviceBound: boolean;
}> {
  return apiFetch(`/api/doc-shares/external/${encodeURIComponent(token)}/verify`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  });
}

export async function browseExternalDocShare(
  token: string,
  params?: {
    path?: string;
    deviceToken?: string;
    accessCode?: string;
  },
): Promise<{
  share: ExternalShareView;
  serverId: string;
  targetKind: DocShareTargetKind;
  rootPath: string;
  path: string;
  role: DocShareRole;
  allowDownload: boolean;
  entries: DocShareBrowseEntry[];
}> {
  const qs = new URLSearchParams();
  if (params?.path) qs.set('path', params.path);
  if (params?.deviceToken) qs.set('deviceToken', params.deviceToken);
  if (params?.accessCode) qs.set('accessCode', params.accessCode);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch(`/api/doc-shares/external/${encodeURIComponent(token)}/browse${query}`, {
    method: 'GET',
  });
}

export async function redeemMagicInviteDocShare(
  token: string,
  body: {
    displayName: string;
    accessCode?: string;
  },
): Promise<{
  ok: boolean;
  userId: string;
  displayName: string;
  share: DocumentShareItem;
  sessionToken: string;
}> {
  return apiFetch(`/api/doc-shares/magic-invite/${encodeURIComponent(token)}/redeem`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function listDocsSharedWithMe(serverId?: string): Promise<{ shares: SharedWithMeDocItem[] }> {
  const qs = serverId ? `?serverId=${encodeURIComponent(serverId)}` : '';
  return apiFetch(`/api/doc-shares/shared-with-me${qs}`, { method: 'GET' });
}

export async function browseSharedDocFolder(
  serverId: string,
  path: string,
  params?: { shareToken?: string; deviceToken?: string },
): Promise<{
  path: string;
  role: DocShareRole;
  allowDownload: boolean;
  canManageShare: boolean;
  isOwner: boolean;
  entries: DocShareBrowseEntry[];
}> {
  const qs = new URLSearchParams({ path });
  if (params?.shareToken) qs.set('shareToken', params.shareToken);
  if (params?.deviceToken) qs.set('deviceToken', params.deviceToken);
  return apiFetch(
    `/api/server/${encodeURIComponent(serverId)}/doc-shares/browse?${qs.toString()}`,
    { method: 'GET' },
  );
}

export async function createSharedDocItem(
  serverId: string,
  body: {
    parentDir?: string;
    name?: string;
    path?: string;
    kind: 'file' | 'folder' | 'mkdir';
    shareToken?: string;
    deviceToken?: string;
  },
): Promise<{
  ok: boolean;
  kind: 'file' | 'folder';
  path: string;
  ext?: string;
  size?: number;
}> {
  return apiFetch(`/api/server/${encodeURIComponent(serverId)}/doc-shares/create-item`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function buildDocAuthRelayUrl(
  provider: 'google' | 'github',
  shareToken?: string,
  redirectPath?: string,
): string {
  const qs = new URLSearchParams();
  if (shareToken) qs.set('shareToken', shareToken);
  if (redirectPath) qs.set('redirect', redirectPath);
  const query = qs.toString() ? `?${qs.toString()}` : '';
  return `/api/doc-shares/auth-relay/${provider}${query}`;
}

export function isR2RelaySelected(): boolean {
  return isServerR2RelayEnabled() && readFileRelayMode(getExpectedUserId()) === FILE_RELAY_MODE.R2;
}
function isRetryableR2NetworkError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof ApiError) {
    return error.status === 0 || error.status === 408 || error.status === 425 || error.status === 429
      || error.status === 502 || error.status === 503 || error.status === 504;
  }
  return error instanceof Error && error.name !== 'NotReadableError';
}

async function runR2StepWithLifecycleRecovery<T>(
  lifecycleState: ReturnType<typeof createUploadLifecycleRecoveryState>,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  for (;;) {
    if (signal?.aborted) throw new DOMException('upload_canceled', 'AbortError');
    const attemptEpoch = getUploadBackgroundEpoch();
    try {
      return await run();
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new DOMException('upload_canceled', 'AbortError');
      }
      if (!isRetryableR2NetworkError(error, signal)) throw error;
      const recovery = await recoverUploadFromLifecycleIfNeeded(attemptEpoch, lifecycleState, signal);
      if (recovery === 'none') throw error;
    }
  }
}

export async function tryUploadR2File(serverId: string, file: File, onProgress?: (pct: number) => void,
  clientUploadId?: string, signal?: AbortSignal, sessionName?: string, destinationDirectory?: string,
  options?: Pick<R2ResumableUploadDeps, 'partStallTimeoutMs' | 'fetchTimeoutMs' | 'commitStallTimeoutMs' | 'retryBaseDelayMs'> & { allowServerR2?: boolean; onPhase?: (phase: R2UploadPhase) => void },
): Promise<{ ok: boolean; attachment: AttachmentRefResponse } | null> {
  const allowed = options?.allowServerR2 ? isServerR2RelayEnabled() : isR2RelaySelected();
  if (!allowed || destinationDirectory) return null;
  if (signal?.aborted) throw new DOMException('upload_canceled', 'AbortError');
  const lifecycleState = createUploadLifecycleRecoveryState();
  return executeResumableR2Upload<AttachmentRefResponse>({
    serverId,
    file,
    onProgress,
    onPhase: options?.onPhase,
    clientUploadId,
    signal,
    sessionName,
    destinationDirectory,
    deps: {
      rawFetch,
      withSessionName,
      createError: (status, message) => new ApiError(status, message),
      isRetryableError: isRetryableR2NetworkError,
      runWithLifecycleRecovery: (stepSignal, run) => runR2StepWithLifecycleRecovery(lifecycleState, stepSignal, run),
      getExpectedUserId,
      partStallTimeoutMs: options?.partStallTimeoutMs,
      fetchTimeoutMs: options?.fetchTimeoutMs,
      commitStallTimeoutMs: options?.commitStallTimeoutMs,
      retryBaseDelayMs: options?.retryBaseDelayMs,
    },
  });
}
export async function prepareR2AttachmentDownload(serverId: string, attachmentId: string, sessionName?: string,
  signal?: AbortSignal, onProgress?: (progress: R2RelayProgress) => void,
  options?: { allowServerR2?: boolean },
): Promise<string | null> {
  const allowed = options?.allowServerR2 ? isServerR2RelayEnabled() : isR2RelaySelected();
  if (!allowed) return null;
  const response = await rawFetch(withSessionName(`/api/server/${encodeURIComponent(serverId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/${encodeURIComponent(attachmentId)}`, sessionName), { method: 'POST', signal });
  if (response.status === 204 || response.status === 404) return null;
  if (!response.ok) throw new ApiError(response.status, await response.text());
  const reader = response.body?.getReader(); if (!reader) throw new Error(R2_RELAY_ERROR.FAILED);
  const decoder = new TextDecoder(); let pending = ''; let url: string | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as R2RelayProgress | R2RelayReady | { phase: typeof R2_RELAY_PHASE.ERROR; error?: string };
    if (event.phase === R2_RELAY_PHASE.ERROR) {
      if (event.error === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
        throw new ApiError(403, FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
      }
      throw new Error(R2_RELAY_ERROR.FAILED);
    }
    if (event.phase === R2_RELAY_PHASE.PREPARING) onProgress?.(event);
    if (event.phase === R2_RELAY_PHASE.READY && typeof event.url === 'string') url = event.url;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n'); pending = lines.pop()!;
      for (const line of lines) consume(line);
      if (pending.length > 65536) throw new Error(R2_RELAY_ERROR.INVALID);
      if (done) { consume(pending); break; }
    }
    if (!url) throw new Error(R2_RELAY_ERROR.FAILED);
    return url;
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}
export async function handoffR2Download(url: string, signal?: AbortSignal): Promise<void> {
  throwIfDownloadAborted(signal);
  if (isNative()) { const { Browser } = await import('@capacitor/browser'); await Browser.open({ url }); return; }
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = ''; anchor.rel = 'noopener';
  document.body.appendChild(anchor); anchor.click(); anchor.remove();
}

// ── Cloud Docs & Recent Documents ────────────────────────────────────────────

type CloudDocRequestOptions = AbortSignal | { signal?: AbortSignal; accountUserId?: string | null };

function normalizeCloudDocRequestOptions(
  options?: CloudDocRequestOptions,
): { signal?: AbortSignal; accountUserId?: string | null } {
  if (!options) return {};
  if (typeof AbortSignal !== 'undefined' && options instanceof AbortSignal) {
    return { signal: options };
  }
  return options as { signal?: AbortSignal; accountUserId?: string | null };
}

export async function listCloudDocsApi(params?: {
  folderId?: string | null;
  allFolders?: boolean;
  search?: string;
  signal?: AbortSignal;
  accountUserId?: string | null;
}): Promise<{
  folders: CloudDocFolder[];
  docs: CloudDocItem[];
  sharedFolders?: SharedCloudFolderItem[];
  sharedDocs?: SharedCloudDocItem[];
}> {
  const qs = new URLSearchParams();
  if (params?.allFolders) {
    qs.set('folderId', '*');
  } else if (params?.folderId !== undefined) {
    qs.set('folderId', params.folderId ?? '');
  }
  if (params?.search?.trim()) qs.set('search', params.search.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<{
    folders: CloudDocFolder[];
    docs: CloudDocItem[];
    sharedFolders?: SharedCloudFolderItem[];
    sharedDocs?: SharedCloudDocItem[];
  }>(
    `/api/cloud-docs${suffix}`,
    {
      method: 'GET',
      signal: params?.signal,
      ...(params?.accountUserId !== undefined ? { accountUserId: params.accountUserId } : {}),
    },
  );
}

export async function listCloudDocTeamsApi(
  options?: CloudDocRequestOptions,
): Promise<{ teams: CloudDocTeamOption[] }> {
  const { signal, accountUserId } = normalizeCloudDocRequestOptions(options);
  return apiFetch<{ teams: CloudDocTeamOption[] }>('/api/cloud-docs/teams', {
    method: 'GET',
    signal,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
}

export async function listCloudDocSharesApi(
  targetKind: CloudDocShareTargetKind,
  targetId: string,
  options?: CloudDocRequestOptions,
): Promise<{ shares: CloudDocShareRecord[] }> {
  const { signal, accountUserId } = normalizeCloudDocRequestOptions(options);
  return apiFetch<{ shares: CloudDocShareRecord[] }>(
    `/api/cloud-docs/shares/${encodeURIComponent(targetKind)}/${encodeURIComponent(targetId)}`,
    {
      method: 'GET',
      signal,
      ...(accountUserId !== undefined ? { accountUserId } : {}),
    },
  );
}

export async function upsertCloudDocShareApi(body: {
  targetKind: CloudDocShareTargetKind;
  targetId: string;
  shareMode: CloudDocShareMode;
  targetTeamId?: string;
  targetUserId?: string;
  targetUsername?: string;
  role: CloudDocShareRole;
  allowDownload?: boolean;
}, options?: CloudDocRequestOptions): Promise<{ share: CloudDocShareRecord }> {
  const { signal, accountUserId } = normalizeCloudDocRequestOptions(options);
  return apiFetch<{ share: CloudDocShareRecord }>('/api/cloud-docs/shares', {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
}

export async function revokeCloudDocShareApi(
  shareId: string,
  options?: CloudDocRequestOptions,
): Promise<{ ok: boolean }> {
  const { signal, accountUserId } = normalizeCloudDocRequestOptions(options);
  return apiFetch<{ ok: boolean }>(`/api/cloud-docs/shares/${encodeURIComponent(shareId)}`, {
    method: 'DELETE',
    signal,
    ...(accountUserId !== undefined ? { accountUserId } : {}),
  });
}

export async function createCloudDocFolderApi(body: {
  name: string;
  parentId?: string | null;
}, options?: { accountUserId?: string | null }): Promise<{ folder: CloudDocFolder }> {
  return apiFetch<{ folder: CloudDocFolder }>('/api/cloud-docs/folders', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function updateCloudDocFolderApi(
  folderId: string,
  body: { name?: string; parentId?: string | null; aiIndexMode?: CloudDocAiIndexMode },
  options?: { accountUserId?: string | null },
): Promise<{ folder: CloudDocFolder }> {
  return apiFetch<{ folder: CloudDocFolder }>(
    `/api/cloud-docs/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function deleteCloudDocFolderApi(
  folderId: string,
  options?: { accountUserId?: string | null },
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/cloud-docs/folders/${encodeURIComponent(folderId)}`,
    {
      method: 'DELETE',
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function createBlankCloudDocApi(body: {
  type: CloudDocBlankType;
  name?: string;
  folderId?: string | null;
}, options?: { accountUserId?: string | null }): Promise<{ doc: CloudDocItem }> {
  return apiFetch<{ doc: CloudDocItem }>('/api/cloud-docs/blank', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function uploadCloudDocApi(
  file: File,
  options?: { folderId?: string | null; name?: string; signal?: AbortSignal; accountUserId?: string | null },
): Promise<{ doc: CloudDocItem }> {
  const form = new FormData();
  form.append('file', file);
  if (options?.folderId) form.append('folderId', options.folderId);
  if (options?.name) form.append('name', options.name);
  return apiFetch<{ doc: CloudDocItem }>('/api/cloud-docs/files', {
    method: 'POST',
    body: form,
    signal: options?.signal,
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function updateCloudDocApi(
  docId: string,
  body: { name?: string; folderId?: string | null; aiIndexMode?: CloudDocAiIndexMode; aiSummary?: string },
  options?: { accountUserId?: string | null },
): Promise<{ doc: CloudDocItem }> {
  return apiFetch<{ doc: CloudDocItem }>(
    `/api/cloud-docs/${encodeURIComponent(docId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(body),
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function generateCloudDocSummaryApi(
  docId: string,
  options?: { accountUserId?: string | null },
): Promise<CloudDocGenerateSummaryResponse> {
  return apiFetch<CloudDocGenerateSummaryResponse>(
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_GENERATE_SUMMARY_SUBPATH}`,
    {
      method: 'POST',
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function generateCloudDocFolderSummariesApi(
  folderId: string | null,
  cursor?: string | null,
  options?: { accountUserId?: string | null },
): Promise<CloudDocFolderGenerateSummariesResponse> {
  const path = folderId
    ? `${CLOUD_DOCS_API_PATH}/folders/${encodeURIComponent(folderId)}${CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH}`
    : `${CLOUD_DOCS_API_PATH}${CLOUD_DOCS_FOLDER_GENERATE_SUMMARIES_SUBPATH}`;
  const cleanCursor = typeof cursor === 'string' && cursor.trim() ? cursor.trim() : null;
  const payload = folderId
    ? (cleanCursor ? { cursor: cleanCursor } : null)
    : { folderId: null, ...(cleanCursor ? { cursor: cleanCursor } : {}) };
  return apiFetch<CloudDocFolderGenerateSummariesResponse>(path, {
    method: 'POST',
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function deleteCloudDocApi(
  docId: string,
  options?: { accountUserId?: string | null },
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/cloud-docs/${encodeURIComponent(docId)}`,
    {
      method: 'DELETE',
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export function getCloudDocDownloadUrl(docId: string, inline = false): string {
  const qs = inline ? '' : '?download=1';
  return `${_baseUrl}/api/cloud-docs/${encodeURIComponent(docId)}/download${qs}`;
}

export async function mintCloudDocDownloadUrl(
  docId: string,
  inline = false,
  options?: { accountUserId?: string | null },
): Promise<string> {
  const res = await apiFetch<{
    ticket: string;
    downloadPath: string;
    expiresInSeconds: number;
  }>(`/api/cloud-docs/${encodeURIComponent(docId)}/download-ticket`, {
    method: 'POST',
    body: JSON.stringify({ inline }),
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
  return `${_baseUrl}${res.downloadPath}`;
}

function triggerCloudDocAnchorDownload(url: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

async function streamCloudDocResponse(
  res: Response,
  signal: AbortSignal,
  transferId: string,
  totalBytes: number | null,
  onChunk: (chunk: Uint8Array<ArrayBuffer>) => Promise<void> | void,
): Promise<boolean> {
  reportDownloadTransferProgress(transferId, 0, totalBytes, Date.now(), signal);
  let loadedBytes = 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    try {
      for (;;) {
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          return false;
        }
        const { done, value } = await reader.read();
        if (signal.aborted) {
          await reader.cancel().catch(() => undefined);
          return false;
        }
        if (done) break;
        if (value && value.byteLength > 0) {
          const view: Uint8Array<ArrayBuffer> = value.buffer instanceof ArrayBuffer
            ? (value as Uint8Array<ArrayBuffer>)
            : new Uint8Array(value);
          await onChunk(view);
          if (signal.aborted) {
            await reader.cancel().catch(() => undefined);
            return false;
          }
          loadedBytes += value.byteLength;
          reportDownloadTransferProgress(transferId, loadedBytes, totalBytes, Date.now(), signal);
        }
      }
      return !signal.aborted;
    } catch (err) {
      await reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (signal.aborted) return false;
  if (bytes.byteLength > 0) {
    await onChunk(bytes);
    loadedBytes = bytes.byteLength;
  }
  reportDownloadTransferProgress(transferId, loadedBytes, totalBytes ?? loadedBytes, Date.now(), signal);
  return true;
}

export async function downloadCloudDocApi(
  docId: string,
  filename?: string,
  options?: { accountUserId?: string | null },
): Promise<void> {
  const displayName = filename?.trim() || docId;
  // Open the desktop save picker synchronously inside the user click gesture
  // before any network await.
  let destination: DirectPreviewDownloadDestination | null = null;
  if (!isNative()) {
    try {
      destination = await selectPreviewDownloadDestination(filename);
    } catch (error) {
      if (isFileUploadCanceled(error)) return;
      throw error;
    }
  }

  const transfer = beginDownloadTransfer(displayName);
  const runAttempt = async (signal: AbortSignal): Promise<void> => {
    if (signal.aborted) {
      if (!isDownloadTransferPaused(transfer.id)) {
        failDownloadTransfer(transfer.id, true, Date.now(), signal);
      }
      return;
    }
    if (isNative()) {
      updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
      try {
        const url = await mintCloudDocDownloadUrl(docId, false, options);
        if (signal.aborted) {
          if (!isDownloadTransferPaused(transfer.id)) {
            failDownloadTransfer(transfer.id, true, Date.now(), signal);
          }
          return;
        }
        const { Browser } = await import('@capacitor/browser');
        await Browser.open({ url });
        completeDownloadTransfer(transfer.id, true, Date.now(), signal);
        return;
      } catch (err) {
        if (isDownloadTransferPaused(transfer.id)) return;
        const canceled = signal.aborted || isFileUploadCanceled(err);
        failDownloadTransfer(transfer.id, canceled, Date.now(), signal);
        if (canceled) return;
        throw err;
      }
    }

    updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.HTTP, DOWNLOAD_TRANSFER_STATUS.TRANSFERRING, Date.now(), signal);
    let writer: FileSystemWritableFileStreamLike | null = null;
    try {
      const path = `/api/cloud-docs/${encodeURIComponent(docId)}/download?download=1`;
      const startBaseUrl = _baseUrl;
      const startPrimaryUserId = _expectedUserId;
      const startAuthEpoch = _authIdentityEpoch;
      const startCompanionEpoch = _companionStateEpoch;
      const companionUserId = resolveScopedAccountUserId(path, options?.accountUserId);
      const startUserEpoch = companionUserId ? (_companionUserEpochs.get(companionUserId) ?? 0) : 0;
      const assertDownloadBinding = () => {
        if (companionUserId) {
          assertCompanionIdentityEpoch(
            companionUserId,
            startBaseUrl,
            startPrimaryUserId,
            startAuthEpoch,
            startCompanionEpoch,
            startUserEpoch,
          );
        } else {
          assertPrimaryAccountUnchanged(startBaseUrl, startPrimaryUserId, startAuthEpoch);
        }
      };
      const fetchCloudDocDownload = async (forceRefresh = false): Promise<Response> => {
        assertDownloadBinding();
        if (!companionUserId) {
          return rawFetch(path, {
            signal,
            ...(options?.accountUserId === null ? { expectedUserId: startPrimaryUserId } : {}),
          }, startBaseUrl);
        }
        const token = await resolveValidCompanionToken(companionUserId, signal, { forceRefresh });
        assertDownloadBinding();
        if (!token) {
          throw new ApiError(401, 'companion_token_unavailable');
        }
        return rawFetch(path, {
          signal,
          bearerToken: token,
          expectedUserId: companionUserId,
          skipAuthExpired: true,
        }, startBaseUrl);
      };
      let res = await fetchCloudDocDownload(false);
      assertDownloadBinding();
      if (companionUserId && res.status === 401) {
        _companionTokens.delete(companionUserId);
        res = await fetchCloudDocDownload(true);
        assertDownloadBinding();
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new ApiError(res.status, body);
      }

      const contentLength = res.headers.get('content-length');
      const parsedLength = contentLength === null ? Number.NaN : Number(contentLength);
      const totalBytes = Number.isSafeInteger(parsedLength) && parsedLength >= 0 ? parsedLength : null;
      const mimeType = res.headers.get('content-type') || 'application/octet-stream';

      if (destination) {
        let useBrowserFallback = false;
        try {
          writer = await destination.handle.createWritable();
        } catch (openErr) {
          if (isDownloadTransferPaused(transfer.id)) return;
          if (signal.aborted || isFileSystemAbortError(openErr)) {
            failDownloadTransfer(transfer.id, true, Date.now(), signal);
            return;
          }
          if (
            isPcAppDownloadDestination(destination)
            || isQuotaOrCapacityError(openErr)
            || !isFileSystemAccessRefusalError(openErr, { allowTypeError: true })
          ) {
            throw openErr;
          }
          useBrowserFallback = true;
        }

        if (!useBrowserFallback && writer) {
          const completed = await streamCloudDocResponse(res, signal, transfer.id, totalBytes, async (chunk) => {
            await writer!.write(chunk);
          });
          if (!completed || signal.aborted || isDownloadTransferPaused(transfer.id)) {
            await writer.abort().catch(() => undefined);
            writer = null;
            if (!isDownloadTransferPaused(transfer.id)) {
              failDownloadTransfer(transfer.id, true, Date.now(), signal);
            }
            return;
          }

          if (!beginDownloadCommit(transfer.id, signal)) {
            await writer.abort().catch(() => undefined);
            writer = null;
            if (!isDownloadTransferPaused(transfer.id)) {
              failDownloadTransfer(transfer.id, true, Date.now(), signal);
            }
            return;
          }

          try {
            await writer.close();
            writer = null;
          } catch (closeErr) {
            abortDownloadCommit(transfer.id, signal);
            if (isDownloadTransferPaused(transfer.id)) return;
            if (signal.aborted || isFileSystemAbortError(closeErr)) {
              failDownloadTransfer(transfer.id, true, Date.now(), signal);
              return;
            }
            if (
              !isPcAppDownloadDestination(destination)
              && !isQuotaOrCapacityError(closeErr)
              && isFileSystemAccessRefusalError(closeErr, { allowTypeError: true })
            ) {
              const failedWriter = writer;
              writer = null;
              await failedWriter?.abort().catch(() => undefined);
              updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
              const fallbackUrl = await mintCloudDocDownloadUrl(docId, false, options);
              if (signal.aborted) {
                if (!isDownloadTransferPaused(transfer.id)) {
                  failDownloadTransfer(transfer.id, true, Date.now(), signal);
                }
                return;
              }
              triggerCloudDocAnchorDownload(fallbackUrl, filename ?? '');
              completeDownloadTransfer(transfer.id, true, Date.now(), signal);
              return;
            }
            throw closeErr;
          }

          completeDownloadTransfer(transfer.id, false, Date.now(), signal);
          setDownloadTransferSavedFile(transfer.id, savedDownloadFileHandle(destination.handle));
          return;
        }
      }

      if (destination !== null) {
        updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.HTTP, DOWNLOAD_TRANSFER_STATUS.FALLING_BACK, Date.now(), signal);
      }
      const chunks: BlobPart[] = [];
      const completed = await streamCloudDocResponse(res, signal, transfer.id, totalBytes, (chunk) => {
        chunks.push(new Uint8Array(chunk));
      });
      if (!completed) {
        if (!isDownloadTransferPaused(transfer.id)) {
          failDownloadTransfer(transfer.id, true, Date.now(), signal);
        }
        return;
      }
      const blob = new Blob(chunks, { type: mimeType });
      // browser-download.ts imports @capacitor/core, which installs the global `Capacitor` when it loads;
      // api.ts must not pull that in at module load, so load it lazily only when saving a blob.
      const { saveBlobViaDownloadAnchor } = await import('./browser-download.js');
      if (signal.aborted) {
        if (!isDownloadTransferPaused(transfer.id)) {
          failDownloadTransfer(transfer.id, true, Date.now(), signal);
        }
        return;
      }
      updateDownloadTransfer(transfer.id, DOWNLOAD_TRANSFER_ROUTE.BROWSER, DOWNLOAD_TRANSFER_STATUS.PREPARING, Date.now(), signal);
      saveBlobViaDownloadAnchor(blob, displayName);
      completeDownloadTransfer(transfer.id, true, Date.now(), signal);
    } catch (err) {
      if (writer) {
        await writer.abort().catch(() => undefined);
        writer = null;
      }
      if (isDownloadTransferPaused(transfer.id)) return;
      const canceled = signal.aborted || isFileUploadCanceled(err);
      failDownloadTransfer(transfer.id, canceled, Date.now(), signal);
      if (canceled) return;
      throw err;
    }
  };

  setDownloadTransferRetry(transfer.id, async (retrySignal) => {
    await runAttempt(retrySignal);
  }, { pausable: false, preservePrefixOnRetry: false });

  await trackDownloadTransferAttempt(transfer.id, transfer.signal, runAttempt(transfer.signal));
}

export async function releaseCloudDocEditorSession(
  cloudDocId: string,
  editorSessionToken: string,
  collaboraSaving = false,
): Promise<void> {
  await apiFetch(`/api/cloud-docs/${encodeURIComponent(cloudDocId)}/editor-session/release`, {
    method: 'POST',
    keepalive: true,
    skipAuthExpired: true,
    body: JSON.stringify({ editorSessionToken, ...(collaboraSaving ? { collaboraSaving: true } : {}) }),
  });
}

export async function fetchCloudDocOnlyOfficeConfig(
  docId: string,
  params?: { mode?: 'view' | 'edit'; lang?: string; mobile?: boolean; accountUserId?: string | null },
): Promise<OnlyOfficeConfigResponse> {
  const qs = new URLSearchParams();
  if (params?.mode) qs.set('mode', params.mode);
  if (params?.lang) qs.set('lang', params.lang);
  if (params?.mobile) qs.set('mobile', '1');
  appendClientOriginParam(qs);
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return apiFetch<OnlyOfficeConfigResponse>(
    `/api/cloud-docs/${encodeURIComponent(docId)}/onlyoffice/config${suffix}`,
    {
      method: 'GET',
      ...(params?.accountUserId !== undefined ? { accountUserId: params.accountUserId } : {}),
    },
  );
}

export async function fetchCloudDocState(
  docId: string,
  options?: { signal?: AbortSignal; accountUserId?: string | null },
): Promise<CloudDocDocStateResponse> {
  return apiFetch<CloudDocDocStateResponse>(
    `${CLOUD_DOCS_API_PATH}/${encodeURIComponent(docId)}${CLOUD_DOCS_DOC_STATE_SUBPATH}`,
    {
      method: 'GET',
      signal: options?.signal,
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function fetchServerDocState(
  params: {
    serverId: string;
    path: string;
    shareToken?: string;
    deviceToken?: string;
    sessionName?: string;
  },
  options?: { signal?: AbortSignal; accountUserId?: string | null },
): Promise<ServerDocStateResponse> {
  const qs = new URLSearchParams({
    serverId: params.serverId,
    path: params.path,
  });
  if (params.shareToken) qs.set('shareToken', params.shareToken);
  if (params.deviceToken) qs.set('deviceToken', params.deviceToken);
  if (params.sessionName) qs.set('sessionName', params.sessionName);
  return apiFetch<ServerDocStateResponse>(
    `${ONLYOFFICE_DOC_STATE_PATH}?${qs.toString()}`,
    {
      method: 'GET',
      signal: options?.signal,
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function requestOnlyOfficeDocWsTicket(params: {
  serverId: string;
  path: string;
  shareToken?: string;
  deviceToken?: string;
  sessionName?: string;
}, options?: { accountUserId?: string | null }): Promise<{ ticket: string }> {
  return apiFetch<{ ticket: string }>(ONLYOFFICE_DOC_WS_TICKET_PATH, {
    method: 'POST',
    body: JSON.stringify({
      serverId: params.serverId,
      path: params.path,
      ...(params.shareToken ? { shareToken: params.shareToken } : {}),
      ...(params.deviceToken ? { deviceToken: params.deviceToken } : {}),
      ...(params.sessionName ? { sessionName: params.sessionName } : {}),
    }),
    ...(options?.accountUserId !== undefined
      ? { accountUserId: options.accountUserId }
      : { accountUserId: getServerAccountUserId(params.serverId) }),
  });
}

export function buildOnlyOfficeDocWsUrl(ticket: string): string {
  const wsBase = getApiBaseUrl().replace(/^http/, 'ws').replace(/\/$/, '');
  return `${wsBase}${ONLYOFFICE_DOC_WS_PATH}?ticket=${encodeURIComponent(ticket)}`;
}

export async function listRecentDocumentsApi(options?: {
  limit?: number;
  signal?: AbortSignal;
  accountUserId?: string | null;
}): Promise<{ items: RecentDocumentItem[] }> {
  const qs = options?.limit ? `?limit=${encodeURIComponent(String(options.limit))}` : '';
  return apiFetch<{ items: RecentDocumentItem[] }>(
    `/api/recent-documents${qs}`,
    {
      method: 'GET',
      signal: options?.signal,
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

export async function recordRecentDocumentApi(
  body: RecordRecentDocumentInput,
  options?: { accountUserId?: string | null },
): Promise<{ item: RecentDocumentItem }> {
  return apiFetch<{ item: RecentDocumentItem }>('/api/recent-documents/record', {
    method: 'POST',
    body: JSON.stringify(body),
    ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
  });
}

export async function deleteRecentDocumentApi(
  recentId: string,
  options?: { accountUserId?: string | null },
): Promise<{ ok: boolean }> {
  return apiFetch<{ ok: boolean }>(
    `/api/recent-documents/${encodeURIComponent(recentId)}`,
    {
      method: 'DELETE',
      ...(options?.accountUserId !== undefined ? { accountUserId: options.accountUserId } : {}),
    },
  );
}

// ── Server TTS ───────────────────────────────────────────────────────────────

export async function getServerTtsConfig(): Promise<TtsPublicConfig> {
  return apiFetch<TtsPublicConfig>(TTS_CONFIG_PATH, { cache: 'no-store' });
}

export async function getServerTtsVoices(options: { refresh?: boolean } = {}): Promise<TtsVoicesResponse> {
  const path = options.refresh ? `${TTS_VOICES_PATH}?refresh=1` : TTS_VOICES_PATH;
  return apiFetch<TtsVoicesResponse>(path, { cache: 'no-store' });
}

export async function updateServerTtsConfig(
  body: TtsConfigUpdateBody,
): Promise<{ ok: true; config: TtsPublicConfig }> {
  return apiFetch<{ ok: true; config: TtsPublicConfig }>(TTS_CONFIG_PATH, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

async function readResponseBlobWithSignal(res: Response, signal?: AbortSignal | null): Promise<Blob> {
  throwIfAborted(signal);
  return waitForPromiseWithSignal(res.blob(), signal);
}

/**
 * Synthesize speech audio via the authenticated `/api/tts/speech` proxy,
 * sharing cookie/Bearer auth, CSRF retry, and AbortSignal handling with `apiFetch`.
 */
export async function synthesizeServerTtsSpeech(
  body: TtsSpeechRequestBody,
  options: { signal?: AbortSignal } = {},
): Promise<Blob> {
  const startBaseUrl = _baseUrl;
  const startExpectedUserId = _expectedUserId;
  const startAuthEpoch = _authIdentityEpoch;
  const signal = options.signal;
  const reqOpts: RequestInit = {
    method: 'POST',
    body: JSON.stringify(body),
    signal,
  };
  throwIfAborted(signal);
  let res = await rawFetch(TTS_SPEECH_PATH, reqOpts);
  throwIfAborted(signal);

  if (res.status === 409) {
    return await throw409ApiError(res, signal, startBaseUrl, startExpectedUserId, startAuthEpoch);
  }

  if (res.status === 401) {
    if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch)) {
      throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    if (_apiKey) {
      let verifyRes: Response;
      try {
        verifyRes = await rawFetch('/api/auth/user/me', { signal });
      } catch (err) {
        if (signal?.aborted) throw err;
        throw new ApiError(503, 'server_unavailable');
      }
      throwIfAborted(signal);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
      if (verifyRes.ok) {
        res = await rawFetch(TTS_SPEECH_PATH, reqOpts);
      } else if (verifyRes.status >= 500) {
        const errBody = await readResponseTextWithSignal(verifyRes, signal).catch(() => 'server_unavailable');
        throw new ApiError(verifyRes.status, errBody || 'server_unavailable');
      } else {
        assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
        _onAuthExpired?.(`401 on ${TTS_SPEECH_PATH} — bearer account verification failed`);
        throw new ApiError(401, 'session_expired');
      }
    } else {
      let refreshed = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        throwIfAborted(signal);
        assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
        const refreshAttemptPromise = refreshSession();
        try {
          refreshed = await waitForPromiseWithSignal(refreshAttemptPromise, signal);
        } catch (err) {
          if (signal?.aborted) throw err;
          throw new ApiError(503, 'server_unavailable');
        }
        assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
        if (_lastRefreshFailure?.status === 409) {
          throw new ApiError(409, _lastRefreshFailure.body || AUTH_IDENTITY_ERRORS.CHANGED);
        }
        if (refreshed) break;
        if (attempt === 0) await sleepWithSignal(1000, signal);
      }
      if (refreshed) {
        res = await rawFetch(TTS_SPEECH_PATH, reqOpts);
      } else {
        throw new ApiError(401, 'session_expired');
      }
    }
  } else if (res.status === 403) {
    const errBody = await readResponseTextWithSignal(res, signal);
    throwIfAborted(signal);
    if (isStaleRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch)) {
      throw new ApiError(409, AUTH_IDENTITY_ERRORS.CHANGED);
    }
    if (errBody.includes('csrf_rejected')) {
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
      const ok = await waitForPromiseWithSignal(refreshSession(), signal).catch(() => false);
      assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
      if (ok) {
        res = await rawFetch(TTS_SPEECH_PATH, reqOpts);
      } else {
        throw new ApiError(403, errBody);
      }
    } else {
      if (errBody.includes(AUTH_ERROR_CODES.ACCOUNT_DISABLED) || errBody.includes(AUTH_ERROR_CODES.ACCOUNT_PENDING)) {
        _onAuthExpired?.(errBody.includes(AUTH_ERROR_CODES.ACCOUNT_PENDING) ? AUTH_ERROR_CODES.ACCOUNT_PENDING : AUTH_ERROR_CODES.ACCOUNT_DISABLED);
      }
      throw new ApiError(403, errBody);
    }
  }

  throwIfAborted(signal);
  if (res.status === 409) {
    return await throw409ApiError(res, signal, startBaseUrl, startExpectedUserId, startAuthEpoch);
  }
  if (!res.ok) {
    const errBody = await readResponseTextWithSignal(res, signal);
    throw new ApiError(res.status, errBody);
  }
  assertSameRequestBinding(startBaseUrl, startExpectedUserId, startAuthEpoch);
  return readResponseBlobWithSignal(res, signal);
}

// ── Shared Remote Voice Recognition ──────────────────────────────────────────

export async function fetchRemoteVoiceWsTicket(
  options: { signal?: AbortSignal } = {},
): Promise<{ ticket: string }> {
  return apiFetch<{ ticket: string }>(`${REMOTE_VOICE_API_PREFIX}/ws-ticket`, {
    method: 'POST',
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function fetchRemoteVoiceProviders(
  options: { signal?: AbortSignal } = {},
): Promise<RemoteVoiceProvidersSnapshot> {
  return apiFetch<RemoteVoiceProvidersSnapshot>(`${REMOTE_VOICE_API_PREFIX}/providers`, {
    cache: 'no-store',
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function savePrimaryRemoteVoiceProvider(
  primaryDeviceId: string | null,
): Promise<{ ok: boolean; primaryDeviceId: string | null }> {
  return apiFetch<{ ok: boolean; primaryDeviceId: string | null }>(
    `${REMOTE_VOICE_API_PREFIX}/primary-provider`,
    {
      method: 'PUT',
      body: JSON.stringify({ primaryDeviceId }),
    },
  );
}

export async function saveRemoteVoiceProviderNickname(
  deviceId: string,
  nickname: string | null,
): Promise<{ ok: boolean; deviceId: string; nickname: string | null }> {
  return apiFetch<{ ok: boolean; deviceId: string; nickname: string | null }>(
    `${REMOTE_VOICE_API_PREFIX}/provider-nickname`,
    {
      method: 'PUT',
      body: JSON.stringify({ deviceId, nickname }),
    },
  );
}

export async function setServerSharedRemoteVoiceProvider(
  deviceId: string,
  shared: boolean,
  nickname?: string | null,
): Promise<{ ok: boolean; deviceId: string; shared: boolean; nickname: string | null }> {
  return apiFetch<{ ok: boolean; deviceId: string; shared: boolean; nickname: string | null }>(
    `${REMOTE_VOICE_API_PREFIX}/server-shared-providers`,
    {
      method: 'PUT',
      body: JSON.stringify({
        deviceId,
        shared,
        ...(nickname !== undefined ? { nickname } : {}),
      }),
    },
  );
}

export async function fetchServerAsrServices(): Promise<RemoteVoiceServerAsrServicesResponse> {
  return apiFetch<RemoteVoiceServerAsrServicesResponse>(
    `${REMOTE_VOICE_API_PREFIX}/server-asr-services`,
  );
}

export async function createServerAsrService(
  input: RemoteVoiceServerAsrServiceInput,
): Promise<{ ok: boolean; service: RemoteVoiceServerAsrServicePublic } & RemoteVoiceServerAsrServicesResponse> {
  return apiFetch<{ ok: boolean; service: RemoteVoiceServerAsrServicePublic } & RemoteVoiceServerAsrServicesResponse>(
    `${REMOTE_VOICE_API_PREFIX}/server-asr-services`,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export async function updateServerAsrService(
  id: string,
  input: Partial<RemoteVoiceServerAsrServiceInput>,
): Promise<{ ok: boolean; service: RemoteVoiceServerAsrServicePublic } & RemoteVoiceServerAsrServicesResponse> {
  return apiFetch<{ ok: boolean; service: RemoteVoiceServerAsrServicePublic } & RemoteVoiceServerAsrServicesResponse>(
    `${REMOTE_VOICE_API_PREFIX}/server-asr-services/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(input),
    },
  );
}

export async function deleteServerAsrService(
  id: string,
): Promise<{ ok: boolean; deletedId: string } & RemoteVoiceServerAsrServicesResponse> {
  return apiFetch<{ ok: boolean; deletedId: string } & RemoteVoiceServerAsrServicesResponse>(
    `${REMOTE_VOICE_API_PREFIX}/server-asr-services/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

export interface ServerSessionRow {
  name: string;
  project_name: string;
  role: string;
  agent_type: string;
  agent_version?: string;
  state: string;
  error?: string | null;
  project_dir?: string;
  runtime_type?: 'process' | 'transport';
  label?: string | null;
  description?: string | null;
}

export async function fetchServerSessions(
  serverId: string,
  options?: { signal?: AbortSignal; accountUserId?: string | null },
): Promise<ServerSessionRow[]> {
  const data = await apiFetch<{ sessions: ServerSessionRow[] }>(
    `/api/server/${encodeURIComponent(serverId)}/sessions`,
    {
      signal: options?.signal,
      accountUserId: options?.accountUserId,
    },
  );
  return Array.isArray(data.sessions) ? data.sessions : [];
}

async function postKvmControl<T extends { ok: boolean; error?: string; message?: string }>(
  path: string,
  serverId: string,
  body: Record<string, unknown>,
): Promise<T> {
  try {
    return await apiFetch<T>(`${path}?serverId=${encodeURIComponent(serverId)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (err instanceof ApiError) {
      try {
        const parsed = JSON.parse(err.body) as T;
        if (parsed && typeof parsed === 'object') return parsed;
      } catch { /* fall through */ }
    }
    throw err;
  }
}

export async function kvmMsdRequest(
  serverId: string,
  params: { action: string; image?: string; url?: string; mode?: string },
): Promise<KvmMsdResponseMessage> {
  return postKvmControl<KvmMsdResponseMessage>('/api/kvm/msd', serverId, { ...params });
}

export async function kvmAtxRequest(
  serverId: string,
  action: string,
): Promise<KvmAtxResponseMessage> {
  return postKvmControl<KvmAtxResponseMessage>('/api/kvm/atx', serverId, { action });
}
