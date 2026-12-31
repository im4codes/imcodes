import {
  REMOTE_VOICE_AUDIO_CODEC_OPUS,
  REMOTE_VOICE_AUDIO_CODEC_PCM16,
  REMOTE_VOICE_ERROR_CODES,
  REMOTE_VOICE_LOCAL_PRIMARY_STORAGE_KEY_PREFIX,
  REMOTE_VOICE_MAX_PCM_CHUNK_BYTES,
  REMOTE_VOICE_OPUS_BATCH_PACKETS,
  REMOTE_VOICE_OPUS_FRAME_MS,
  REMOTE_VOICE_OPUS_FRAME_SAMPLES,
  REMOTE_VOICE_SAMPLE_RATE,
  REMOTE_VOICE_WS_PATH,
  resolveSessionTranscriptResult,
  type RemoteVoiceAudioCodec,
  type RemoteVoiceProviderInfo,
  type RemoteVoiceProvidersSnapshot,
  type RemoteVoiceServerFrame,
} from '@shared/remote-voice.js';
import { AUTH_IDENTITY_ERRORS } from '@shared/auth-identity.js';
import type { CompiledVoiceHotwords } from '@shared/voice-hotwords.js';
import {
  STREAMING_SPEECH_RAW_PCM_EVENT,
  type StreamingSpeechRawPcmEvent,
} from '@shared/voice-recognition.js';
import * as apiModule from './api.js';
import {
  createRemoteVoiceOpusEncoder,
  encodeBytesToBase64,
  type RemoteVoiceOpusEncoder,
} from './remote-voice-opus.js';
import { getLocalPcAppRemoteDeviceId } from './remote-voice-provider.js';
import { getPcAppBridge, isPcAppDesktop } from './native-platform.js';
import {
  getNativeRawPcmCapture,
  isCapacitorUnimplementedError,
  markNativeRawPcmCaptureUnsupported,
  resetNativeRawPcmCaptureSupportForTesting,
  supportsNativeRawPcmStartWithoutPrompt,
  type NativeRawPcmCapture,
} from './voice-recognition-backend.js';

function readOptionalApiMethod<K extends keyof typeof apiModule>(key: K): (typeof apiModule)[K] | null {
  try {
    const candidate = apiModule[key];
    return typeof candidate === 'function' ? candidate : null;
  } catch {
    return null;
  }
}

function getApiBaseUrlSafe(): string {
  const fn = readOptionalApiMethod('getApiBaseUrl');
  if (fn) return fn();
  return typeof window !== 'undefined' ? window.location.origin : '';
}

export const REMOTE_VOICE_CLIENT_READY_TIMEOUT_MS = 5_000;
export const REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS = 5_000;
export const REMOTE_VOICE_OFFLINE_COOLDOWN_MS = 20_000;
export const REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS = 3_500;
export const REMOTE_VOICE_CLIENT_BUSY_RETRIES = 2;
export const REMOTE_VOICE_CLIENT_BUSY_RETRY_DELAY_MS = 250;
export const REMOTE_VOICE_CLIENT_STOP_DRAIN_MS = 5_000;
export const REMOTE_VOICE_CLIENT_HTTP_ASR_STOP_DRAIN_MS = 28_000;
export const REMOTE_VOICE_CLIENT_PING_INTERVAL_MS = 4_000;
export const REMOTE_VOICE_CLIENT_PONG_TIMEOUT_MS = 10_000;
export const REMOTE_VOICE_CLIENT_SEND_STALL_TIMEOUT_MS = 5_000;
export const REMOTE_VOICE_CLIENT_MAX_BUFFERED_BYTES = 256 * 1024;
export const REMOTE_VOICE_FRESHNESS_TIMEOUT_MS = 4_000;
export const REMOTE_MIC_RESOLVE_TIMEOUT_MS = 400;
export const REMOTE_MIC_STARTUP_WATCHDOG_MS = 2_500;
export const REMOTE_MIC_UNHEALTHY_COOLDOWN_MS = 60_000;
export const REMOTE_MIC_UNMATCHED_CACHE_TTL_MS = 60_000;
export const REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS = 10_000;
export const REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS = 3_000;
export const NATIVE_RAW_PCM_START_TIMEOUT_ERROR = 'native_raw_pcm_start_timeout';
export const NATIVE_RAW_PCM_STOP_TIMEOUT_ERROR = 'native_raw_pcm_stop_timeout';

class NativeRawPcmTimeoutError extends Error {
  readonly isNativeRawPcmTimeout = true;

  constructor(message: string) {
    super(message);
    this.name = 'NativeRawPcmTimeoutError';
  }
}

export function isNativeRawPcmTimeoutError(err: unknown): boolean {
  return err instanceof NativeRawPcmTimeoutError;
}
const REMOTE_VOICE_CACHE_FRESH_MS = 15_000;
const PCM_TARGET_CHUNK_SAMPLES = 1_600; // 100ms @ 16kHz = 3200 bytes
const MAX_PRE_READY_PCM_SAMPLES = REMOTE_VOICE_SAMPLE_RATE * 15; // 15s cap (~480KB)
const MAX_FALLBACK_PCM_SAMPLES = REMOTE_VOICE_SAMPLE_RATE * 30; // 30s cap = 480k samples (~960KB)

function appendBoundedSamples(target: number[], samples: Int16Array, maxSamples: number): void {
  if (samples.length === 0) return;
  for (let i = 0; i < samples.length; i += 1) {
    target.push(samples[i]!);
  }
  if (target.length > maxSamples) {
    target.splice(0, target.length - maxSamples);
  }
}

export interface RemoteVoiceClientState {
  primaryDeviceId: string | null;
  canManageServerSharing: boolean;
  canShareOwnProviderToServer: boolean;
  providers: RemoteVoiceProviderInfo[];
  fetchedAt: number;
  loading: boolean;
  fallbackNotice: string | null;
}

const DEFAULT_STATE: RemoteVoiceClientState = {
  primaryDeviceId: null,
  canManageServerSharing: false,
  canShareOwnProviderToServer: false,
  providers: [],
  fetchedAt: 0,
  loading: false,
  fallbackNotice: null,
};

let _state: RemoteVoiceClientState = { ...DEFAULT_STATE };
const _listeners = new Set<(state: RemoteVoiceClientState) => void>();
let _identityKey: string | null = null;
const _memoryPrimaryByIdentity = new Map<string, string | null>();
let _inFlightRefresh: Promise<RemoteVoiceClientState> | null = null;

function buildLocalPrimaryStorageKey(identityKey: string | null): string {
  return `${REMOTE_VOICE_LOCAL_PRIMARY_STORAGE_KEY_PREFIX}:${identityKey ?? '__anonymous__'}`;
}

function readLocalPrimaryPref(identityKey: string | null): { found: boolean; value: string | null } {
  const storageKey = buildLocalPrimaryStorageKey(identityKey);
  if (_memoryPrimaryByIdentity.has(storageKey)) {
    // Pending in-memory override exists because localStorage write failed (or storage is unavailable).
    // Treat it as authoritative until a subsequent write to localStorage succeeds and clears the entry.
    return { found: true, value: _memoryPrimaryByIdentity.get(storageKey) ?? null };
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = window.localStorage.getItem(storageKey);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed === null) {
          return { found: true, value: null };
        }
        if (typeof parsed === 'string' && parsed.trim().length > 0) {
          return { found: true, value: parsed.trim() };
        }
      }
      return { found: false, value: null };
    }
  } catch {
    // Fall through to not-found when localStorage is blocked or throws.
  }
  return { found: false, value: null };
}

function writeLocalPrimaryPref(identityKey: string | null, deviceId: string | null): void {
  const normalized = typeof deviceId === 'string' && deviceId.trim().length > 0 ? deviceId.trim() : null;
  const storageKey = buildLocalPrimaryStorageKey(identityKey);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(storageKey, JSON.stringify(normalized));
      _memoryPrimaryByIdentity.delete(storageKey);
      return;
    }
  } catch {
    // Fall back to in-memory storage when localStorage is unavailable or throws.
  }
  _memoryPrimaryByIdentity.set(storageKey, normalized);
}

/**
 * Binds the per-device remote voice preference scope to the active auth identity
 * and hydrates this device's saved selection without querying or writing server prefs.
 */
export function syncRemoteVoiceClientIdentity(nextIdentityKey: string | null): void {
  _identityKey = nextIdentityKey;
  const localPref = readLocalPrimaryPref(nextIdentityKey);
  const nextPrimary = localPref.found ? localPref.value : null;
  if (_state.primaryDeviceId !== nextPrimary) {
    _state = { ..._state, primaryDeviceId: nextPrimary };
    emitState();
  }
}
let _refreshEpoch = 0;
let _refreshSeq = 0;
let _latestAppliedRefreshSeq = 0;
const _activeRefreshTokens = new Set<symbol>();
const _providerOfflineCooldownUntil = new Map<string, number>();
const _providerRecoveryPending = new Set<string>();
const _cooldownRecoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();

const NON_OFFLINE_TERMINATION_REASONS = new Set<string>([
  'cancelled',
  'auth_scope_changed',
  REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY,
  REMOTE_VOICE_ERROR_CODES.INVALID_FRAME,
  REMOTE_VOICE_ERROR_CODES.CHUNK_TOO_LARGE,
  REMOTE_VOICE_ERROR_CODES.SESSION_NOT_FOUND,
  REMOTE_VOICE_ERROR_CODES.UNAUTHORIZED,
  'session_end',
  'stop_drain_timeout',
  'remote_session_ended_unexpected',
  'remote_session_ended_empty',
  'audio_context_unavailable',
  'mic_unavailable',
  'native_raw_pcm_start_failed',
  'aborted',
  'abort',
]);

const OFFLINE_COOLDOWN_REASON_SET = new Set<string>([
  REMOTE_VOICE_ERROR_CODES.PROVIDER_OFFLINE,
  REMOTE_VOICE_ERROR_CODES.PROVIDER_NOT_READY,
  REMOTE_VOICE_ERROR_CODES.SESSION_TIMEOUT,
  'ws_ticket_timeout',
  'ws_open_timeout',
  'ready_timeout',
  'ws_ticket_failed',
  'ws_closed',
  'ws_error',
  'ws_send_failed',
  'ws_send_stalled',
  'ws_heartbeat_timeout',
  'network_offline',
]);

function shouldTriggerOfflineCooldown(reason: string): boolean {
  if (NON_OFFLINE_TERMINATION_REASONS.has(reason)) {
    return false;
  }
  return OFFLINE_COOLDOWN_REASON_SET.has(reason);
}

function isProviderInOfflineCooldown(deviceId: string | null | undefined, now = Date.now()): boolean {
  if (!deviceId) return false;
  const until = _providerOfflineCooldownUntil.get(deviceId);
  if (until === undefined) return false;
  if (now >= until) {
    _providerOfflineCooldownUntil.delete(deviceId);
    return false;
  }
  return true;
}

function clearProviderOfflineCooldown(deviceId: string | null | undefined): void {
  if (!deviceId) return;
  _providerOfflineCooldownUntil.delete(deviceId);
  _providerRecoveryPending.delete(deviceId);
  const existingTimer = _cooldownRecoveryTimers.get(deviceId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
    _cooldownRecoveryTimers.delete(deviceId);
  }
}

function scheduleProviderRecoveryRefresh(deviceId: string): void {
  const existing = _cooldownRecoveryTimers.get(deviceId);
  if (existing !== undefined) {
    clearTimeout(existing);
    _cooldownRecoveryTimers.delete(deviceId);
  }
  const scheduledEpoch = _refreshEpoch;
  const timer = setTimeout(() => {
    _cooldownRecoveryTimers.delete(deviceId);
    if (scheduledEpoch !== _refreshEpoch) return;
    if (!isProviderInOfflineCooldown(deviceId) && _state.primaryDeviceId === deviceId) {
      if (readOptionalApiMethod('fetchRemoteVoiceProviders')) {
        void refreshRemoteVoiceProviders({ timeoutMs: REMOTE_VOICE_FRESHNESS_TIMEOUT_MS });
      }
    }
  }, REMOTE_VOICE_OFFLINE_COOLDOWN_MS);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  _cooldownRecoveryTimers.set(deviceId, timer);
}

function markProviderOfflineCooldown(deviceId: string | null | undefined, now = Date.now()): void {
  if (!deviceId) return;
  _providerOfflineCooldownUntil.set(deviceId, now + REMOTE_VOICE_OFFLINE_COOLDOWN_MS);
  _providerRecoveryPending.add(deviceId);
  scheduleProviderRecoveryRefresh(deviceId);
  let changed = false;
  const nextProviders = _state.providers.map((p) => {
    if (p.deviceId === deviceId && p.ready) {
      changed = true;
      return { ...p, ready: false };
    }
    return p;
  });
  if (changed) {
    _state = { ..._state, providers: nextProviders };
    emitState();
  }
}

function isAbortErrorLike(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { name?: unknown }).name === 'AbortError';
}

function isApiErrorChangedBody(body: string): boolean {
  const checker = (apiModule as { isAuthIdentityChangedBody?: (value: string) => boolean }).isAuthIdentityChangedBody;
  if (typeof checker === 'function') {
    return checker(body);
  }
  const trimmed = body.trim();
  return trimmed === AUTH_IDENTITY_ERRORS.CHANGED || trimmed === 'expected_user_id_mismatch';
}

function classifyTicketFetchError(
  err: unknown,
  callerCancelled: boolean,
  activeTerminalReason: string | null,
): { reason: string; allowCooldown: boolean; authScopeChanged?: boolean } {
  if (callerCancelled || isAbortErrorLike(err)) {
    return { reason: 'cancelled', allowCooldown: false };
  }
  if (err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number') {
    const apiErr = err as {
      status: number;
      body?: unknown;
      code?: unknown;
      errorCode?: unknown;
      message?: unknown;
    };
    const body = typeof apiErr.body === 'string' ? apiErr.body : '';
    const code = typeof apiErr.code === 'string' ? apiErr.code : null;
    const errorCode = typeof apiErr.errorCode === 'string' ? apiErr.errorCode : null;
    if (
      isApiErrorChangedBody(body)
      || code === AUTH_IDENTITY_ERRORS.CHANGED
      || errorCode === AUTH_IDENTITY_ERRORS.CHANGED
      || code === 'expected_user_id_mismatch'
      || errorCode === 'expected_user_id_mismatch'
      || apiErr.status === 401
      || apiErr.status === 403
    ) {
      return { reason: 'auth_scope_changed', allowCooldown: false, authScopeChanged: true };
    }
    if (code === REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY || body.trim() === REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY) {
      return { reason: REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY, allowCooldown: false };
    }
    if (code === REMOTE_VOICE_ERROR_CODES.PROVIDER_OFFLINE || code === REMOTE_VOICE_ERROR_CODES.PROVIDER_NOT_READY) {
      return { reason: activeTerminalReason || code, allowCooldown: true };
    }
    const rawMsg = typeof apiErr.message === 'string' && apiErr.message ? apiErr.message : 'ws_ticket_failed';
    const isNetworkOrServerUnavailable =
      apiErr.status === 0 || apiErr.status === 408 || apiErr.status === 429 || apiErr.status >= 500;
    return {
      reason: activeTerminalReason || rawMsg,
      allowCooldown: isNetworkOrServerUnavailable,
    };
  }
  const msg = err instanceof Error ? err.message : '';
  const reason = activeTerminalReason || (msg || 'ws_ticket_failed');
  if (NON_OFFLINE_TERMINATION_REASONS.has(reason)) {
    return { reason, allowCooldown: false, authScopeChanged: reason === 'auth_scope_changed' };
  }
  return { reason, allowCooldown: true };
}
const REMOTE_MIC_PERMISSION_TTL_MS = 300_000;
let _nativeRawPcmPermissionKnownGranted: boolean | null = null;
let _nativeRawPcmPermissionCheckedAt = 0;
let _nativeMicPermissionEpoch = 0;
let _webMicPermissionKnownGranted: boolean | null = null;
let _webMicPermissionCheckedAt = 0;
let _webMicPermissionAffirmativelyGranted = false;
let _webMicPermissionEpoch = 0;
let _observedWebPermissionStatus: PermissionStatus | null = null;
let _observedWebPermissionHandler: (() => void) | null = null;
let _preferredBuiltInMicDeviceId: string | null = null;
let _resolvedPcAppMicUid: string | null = null;
let _micDeviceCacheEpoch = 0;
let _micDeviceEnumEpoch = 0;
let _micDeviceResolvedEpoch = -1;
let _micDeviceResolvedAt = 0;
let _observedMediaDevices: MediaDevices | null = null;
let _observedDeviceChangeHandler: (() => void) | null = null;
const _unhealthyMicDeviceUntil = new Map<string, number>();
let _pendingMicDeviceWrite: Promise<unknown> | null = null;

function detachMicDeviceChangeListener(): void {
  if (_observedMediaDevices && _observedDeviceChangeHandler) {
    try {
      _observedMediaDevices.removeEventListener?.('devicechange', _observedDeviceChangeHandler);
    } catch { /* ignore */ }
  }
  _observedMediaDevices = null;
  _observedDeviceChangeHandler = null;
}

function attachMicDeviceChangeListener(mediaDevices: MediaDevices | undefined): void {
  if (!mediaDevices || typeof mediaDevices.addEventListener !== 'function') {
    detachMicDeviceChangeListener();
    return;
  }
  if (_observedMediaDevices === mediaDevices) return;
  detachMicDeviceChangeListener();
  const handler = () => {
    _micDeviceEnumEpoch += 1;
    _micDeviceResolvedEpoch = -1;
    _micDeviceResolvedAt = 0;
    _preferredBuiltInMicDeviceId = null;
    _resolvedPcAppMicUid = null;
    _unhealthyMicDeviceUntil.clear();
    _inFlightMicDeviceRefresh = null;
  };
  try {
    mediaDevices.addEventListener('devicechange', handler);
    _observedMediaDevices = mediaDevices;
    _observedDeviceChangeHandler = handler;
  } catch { /* ignore */ }
}

function isMicDeviceUnhealthy(deviceId: string | undefined, now = Date.now()): boolean {
  if (!deviceId) return false;
  const until = _unhealthyMicDeviceUntil.get(deviceId);
  if (until === undefined) return false;
  if (until <= now) {
    _unhealthyMicDeviceUntil.delete(deviceId);
    return false;
  }
  return true;
}

function markMicDeviceUnhealthy(deviceId: string | null | undefined, now = Date.now()): void {
  if (!deviceId) return;
  _unhealthyMicDeviceUntil.set(deviceId, now + REMOTE_MIC_UNHEALTHY_COOLDOWN_MS);
}
let _inFlightMicDeviceRefresh: { epoch: number; enumEpoch: number; uid: string | null; promise: Promise<string | undefined> } | null = null;
let _primedCapture: PrimedRemoteVoiceCapture | null = null;
let _pendingNativeRawPcmStopPromise: Promise<void> | null = null;
let _nativeStopBarrierEpoch = 0;
const _micPermissionListeners = new Set<() => void>();
let _inFlightRemoteMicProbe: Promise<void> | null = null;

/** Wait for any in-flight native raw PCM stop/abort hardware teardown to finish. */
export async function awaitPendingRemoteNativeMicRelease(): Promise<void> {
  while (_pendingNativeRawPcmStopPromise) {
    await _pendingNativeRawPcmStopPromise;
  }
}

export function isPendingRemoteNativeMicRelease(): boolean {
  return _pendingNativeRawPcmStopPromise !== null;
}

/** Detach any tracked prior native raw PCM stop promise so a fresh voice start never blocks behind it. */
export function clearPendingRemoteNativeMicRelease(): void {
  _nativeStopBarrierEpoch += 1;
  _pendingNativeRawPcmStopPromise = null;
}

function invokeTrackedNativeRawPcmStop(bridge: NativeRawPcmCapture): Promise<void> {
  const barrierEpoch = _nativeStopBarrierEpoch;
  let rawStop: Promise<unknown>;
  try {
    rawStop = Promise.resolve(bridge.stopRawPcmCapture());
  } catch {
    return barrierEpoch === _nativeStopBarrierEpoch
      ? (_pendingNativeRawPcmStopPromise ?? Promise.resolve())
      : Promise.resolve();
  }
  const prev = barrierEpoch === _nativeStopBarrierEpoch ? _pendingNativeRawPcmStopPromise : null;
  const bounded = withBoundedTimeout(
    rawStop.catch(() => {}),
    REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS,
    NATIVE_RAW_PCM_STOP_TIMEOUT_ERROR,
  ).catch(() => {}).then(() => undefined);
  const tracked = prev
    ? Promise.all([prev.catch(() => {}), bounded]).then(() => undefined)
    : bounded;
  if (barrierEpoch === _nativeStopBarrierEpoch) {
    _pendingNativeRawPcmStopPromise = tracked;
  }
  void tracked.finally(() => {
    if (_pendingNativeRawPcmStopPromise === tracked) {
      _pendingNativeRawPcmStopPromise = null;
    }
  });
  return tracked;
}

function notifyRemoteMicPermissionChanged(): void {
  for (const listener of [..._micPermissionListeners]) {
    try {
      listener();
    } catch {
      // Isolate subscribers.
    }
  }
}

export function subscribeRemoteMicPermissionChange(listener: () => void): () => void {
  _micPermissionListeners.add(listener);
  return () => {
    _micPermissionListeners.delete(listener);
  };
}

function emitState(): void {
  const snapshot = getRemoteVoiceState();
  for (const listener of [..._listeners]) {
    try {
      listener(snapshot);
    } catch {
      // Isolate subscribers.
    }
  }
}

export function getRemoteVoiceState(): RemoteVoiceClientState {
  return {
    ..._state,
    providers: [..._state.providers],
  };
}

export function subscribeRemoteVoiceState(
  listener: (state: RemoteVoiceClientState) => void,
): () => void {
  _listeners.add(listener);
  return () => {
    _listeners.delete(listener);
  };
}

export function clearRemoteVoiceFallbackNotice(): void {
  if (_state.fallbackNotice === null) return;
  _state = { ..._state, fallbackNotice: null };
  emitState();
}

export function setRemoteVoiceFallbackNotice(notice: string | null): void {
  if (_state.fallbackNotice === notice) return;
  _state = { ..._state, fallbackNotice: notice };
  emitState();
}

function isPermissionFresh(granted: boolean | null, checkedAt: number): boolean {
  if (granted !== true) return false;
  return Date.now() - checkedAt <= REMOTE_MIC_PERMISSION_TTL_MS;
}

function canWebAudioCapture(): boolean {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  return Boolean(nav?.mediaDevices?.getUserMedia && getAudioContextConstructor());
}

export function isWebMicPermissionAffirmativelyGranted(): boolean {
  if (_observedWebPermissionStatus && _observedWebPermissionStatus.state !== 'granted') {
    return false;
  }
  return _webMicPermissionAffirmativelyGranted
    && isPermissionFresh(_webMicPermissionKnownGranted, _webMicPermissionCheckedAt);
}

export function hasGrantedWebAudioCapture(): boolean {
  return canWebAudioCapture() && isWebMicPermissionAffirmativelyGranted();
}

export function isNativeRawPcmPermissionKnownGranted(): boolean {
  return getNativeRawPcmCapture() !== null
    && isPermissionFresh(_nativeRawPcmPermissionKnownGranted, _nativeRawPcmPermissionCheckedAt);
}

export function isWebMicPermissionKnownGranted(): boolean {
  if (
    _observedWebPermissionStatus
    && (_observedWebPermissionStatus.state === 'denied' || _observedWebPermissionStatus.state === 'prompt')
  ) {
    return false;
  }
  return isPermissionFresh(_webMicPermissionKnownGranted, _webMicPermissionCheckedAt);
}

export function hasRemoteVoiceCapturePrime(): boolean {
  const prime = _primedCapture;
  return Boolean(prime && !prime.cancelled && !prime.adopted);
}

export function getActiveRemoteVoiceCapturePrimeOwnerToken(): symbol | undefined {
  const prime = _primedCapture;
  return prime && !prime.cancelled && !prime.adopted ? prime.ownerToken : undefined;
}

export function canPrimeRemoteMicWithoutPrompt(): boolean {
  if (getNativeRawPcmCapture() !== null) {
    return isNativeRawPcmPermissionKnownGranted();
  }
  return hasGrantedWebAudioCapture();
}

export function isRemoteMicPermissionKnownGranted(): boolean {
  if (getNativeRawPcmCapture() !== null) {
    return isNativeRawPcmPermissionKnownGranted();
  }
  return canWebAudioCapture() && isWebMicPermissionKnownGranted();
}

export function hasExpiredRemoteMicPermissionCache(): boolean {
  const now = Date.now();
  if (getNativeRawPcmCapture() !== null) {
    return _nativeRawPcmPermissionKnownGranted === true && now - _nativeRawPcmPermissionCheckedAt > REMOTE_MIC_PERMISSION_TTL_MS;
  }
  return _webMicPermissionKnownGranted === true && now - _webMicPermissionCheckedAt > REMOTE_MIC_PERMISSION_TTL_MS;
}

export function markNativeRawPcmPermissionKnownGranted(granted: boolean): void {
  _nativeMicPermissionEpoch += 1;
  _nativeRawPcmPermissionKnownGranted = granted;
  _nativeRawPcmPermissionCheckedAt = granted ? Date.now() : 0;
  if (granted) {
    notifyRemoteMicPermissionChanged();
  }
}

export function markWebMicPermissionKnownGranted(granted: boolean): void {
  _webMicPermissionEpoch += 1;
  _webMicPermissionKnownGranted = granted;
  _webMicPermissionAffirmativelyGranted = granted;
  _webMicPermissionCheckedAt = granted ? Date.now() : 0;
  if (granted) {
    notifyRemoteMicPermissionChanged();
  }
}

function recordRuntimeWebCaptureSuccess(): void {
  _webMicPermissionEpoch += 1;
  _webMicPermissionKnownGranted = true;
  _webMicPermissionCheckedAt = Date.now();
  notifyRemoteMicPermissionChanged();
}

export function markRemoteMicPermissionKnownGranted(granted: boolean): void {
  if (getNativeRawPcmCapture() !== null) {
    markNativeRawPcmPermissionKnownGranted(granted);
    return;
  }
  markWebMicPermissionKnownGranted(granted);
}

function detachObservedWebPermissionStatus(): void {
  const prev = _observedWebPermissionStatus;
  const prevHandler = _observedWebPermissionHandler;
  _observedWebPermissionStatus = null;
  _observedWebPermissionHandler = null;
  if (!prev || !prevHandler) return;
  try {
    if (typeof prev.removeEventListener === 'function') {
      prev.removeEventListener('change', prevHandler);
    } else if (prev.onchange === prevHandler) {
      prev.onchange = null;
    }
  } catch { /* best effort */ }
}

function applyWebPermissionState(state: string | undefined): void {
  if (state === 'granted') {
    _webMicPermissionEpoch += 1;
    _webMicPermissionKnownGranted = true;
    _webMicPermissionAffirmativelyGranted = true;
    _webMicPermissionCheckedAt = Date.now();
    notifyRemoteMicPermissionChanged();
  } else if (state === 'denied' || state === 'prompt') {
    _webMicPermissionEpoch += 1;
    _webMicPermissionKnownGranted = false;
    _webMicPermissionAffirmativelyGranted = false;
    _webMicPermissionCheckedAt = 0;
  }
}

function syncObservedWebPermissionStatus(status: PermissionStatus): void {
  applyWebPermissionState(status?.state);
  if (_observedWebPermissionStatus === status) return;
  detachObservedWebPermissionStatus();
  const handler = () => {
    applyWebPermissionState(status?.state);
  };
  try {
    if (typeof status.addEventListener === 'function') {
      status.addEventListener('change', handler);
    } else {
      status.onchange = handler;
    }
    _observedWebPermissionStatus = status;
    _observedWebPermissionHandler = handler;
  } catch {
    // Some WebViews expose read-only PermissionStatus without listeners.
  }
}

export function invalidateRemoteMicPermissionCache(): void {
  _nativeMicPermissionEpoch += 1;
  _webMicPermissionEpoch += 1;
  _inFlightRemoteMicProbe = null;
  _nativeRawPcmPermissionKnownGranted = null;
  _nativeRawPcmPermissionCheckedAt = 0;
  _webMicPermissionKnownGranted = null;
  _webMicPermissionAffirmativelyGranted = false;
  _webMicPermissionCheckedAt = 0;
}

export function invalidateRemoteMicDeviceCache(pendingWrite?: Promise<unknown>): void {
  _micDeviceCacheEpoch += 1;
  _micDeviceEnumEpoch += 1;
  _micDeviceResolvedEpoch = -1;
  _micDeviceResolvedAt = 0;
  _preferredBuiltInMicDeviceId = null;
  _resolvedPcAppMicUid = null;
  _unhealthyMicDeviceUntil.clear();
  _inFlightMicDeviceRefresh = null;
  if (pendingWrite) {
    const tracked: Promise<unknown> = pendingWrite
      .catch(() => {})
      .finally(() => {
        if (_pendingMicDeviceWrite === tracked) {
          _pendingMicDeviceWrite = null;
        }
      });
    _pendingMicDeviceWrite = tracked;
  }
  if (_primedCapture && !_primedCapture.adopted) {
    cancelRemoteVoiceCapturePrime();
  }
}

export function resetRemoteVoiceClientState(next?: Partial<RemoteVoiceClientState>): void {
  cancelRemoteVoiceCapturePrime();
  _pendingNativeRawPcmStopPromise = null;
  _highestObservedNativeRawPcmOwner = 0;
  resetNativeRawPcmCaptureSupportForTesting();
  detachObservedWebPermissionStatus();
  detachMicDeviceChangeListener();
  invalidateRemoteMicPermissionCache();
  _pendingMicDeviceWrite = null;
  invalidateRemoteMicDeviceCache();
  _refreshEpoch += 1;
  _refreshSeq = 0;
  _latestAppliedRefreshSeq = 0;
  _activeRefreshTokens.clear();
  _providerOfflineCooldownUntil.clear();
  _providerRecoveryPending.clear();
  for (const timer of _cooldownRecoveryTimers.values()) {
    clearTimeout(timer);
  }
  _cooldownRecoveryTimers.clear();
  _inFlightRefresh = null;
  _state = {
    ...DEFAULT_STATE,
    ...(next ?? {}),
    providers: next?.providers ? [...next.providers] : [],
  };
  emitState();
}

export function resetRemoteVoiceClientForTesting(next?: Partial<RemoteVoiceClientState>): void {
  _identityKey = null;
  _memoryPrimaryByIdentity.clear();
  resetRemoteVoiceClientState(next);
}

async function refreshRemoteVoiceProvidersInternal(
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ state: RemoteVoiceClientState; ok: boolean }> {
  const fetchProvidersFn = readOptionalApiMethod('fetchRemoteVoiceProviders');
  if (!fetchProvidersFn) {
    return { state: getRemoteVoiceState(), ok: false };
  }
  if (options.signal?.aborted) {
    return { state: getRemoteVoiceState(), ok: false };
  }

  const epoch = _refreshEpoch;
  const refreshSeq = ++_refreshSeq;
  const refreshToken = Symbol('remote-voice-refresh');
  _activeRefreshTokens.add(refreshToken);
  let tokenReleased = false;
  const releaseRefreshToken = (): boolean => {
    if (tokenReleased) {
      return epoch === _refreshEpoch && _activeRefreshTokens.size > 0;
    }
    tokenReleased = true;
    if (epoch !== _refreshEpoch) return false;
    _activeRefreshTokens.delete(refreshToken);
    return _activeRefreshTokens.size > 0;
  };
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutMs = options.timeoutMs;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rejectAbortWait: ((err: Error) => void) | null = null;
  let callerAborted = false;
  const abortControllerWait = () => {
    controller?.abort();
    rejectAbortWait?.(new Error('aborted'));
  };
  const onCallerAbort = () => {
    callerAborted = true;
    const stillLoading = releaseRefreshToken();
    if (epoch === _refreshEpoch && !stillLoading && _state.loading) {
      _state = { ..._state, loading: false };
      emitState();
    }
    abortControllerWait();
  };
  if (options.signal) {
    options.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  if (controller && typeof timeoutMs === 'number' && timeoutMs > 0) {
    timer = setTimeout(abortControllerWait, timeoutMs);
  }

  _state = { ..._state, loading: true };
  emitState();

  let ok = false;
  try {
    if (epoch !== _refreshEpoch || options.signal?.aborted || callerAborted) {
      const stillLoading = releaseRefreshToken();
      if (epoch === _refreshEpoch && _state.loading !== stillLoading) {
        _state = { ..._state, loading: stillLoading };
        emitState();
      }
      return { state: getRemoteVoiceState(), ok: false };
    }
    const fetchPromise = Promise.resolve(
      fetchProvidersFn(controller ? { signal: controller.signal } : undefined),
    );
    void fetchPromise.catch(() => {});
    const shouldRaceAbort = Boolean(options.signal || (typeof timeoutMs === 'number' && timeoutMs > 0));
    const snap: RemoteVoiceProvidersSnapshot = shouldRaceAbort
      ? await Promise.race([
          fetchPromise,
          new Promise<never>((_res, rej) => {
            rejectAbortWait = rej;
            if (options.signal?.aborted || callerAborted) {
              rej(new Error('aborted'));
            }
          }),
        ])
      : await fetchPromise;
    const stillLoading = releaseRefreshToken();
    if (epoch !== _refreshEpoch) return { state: getRemoteVoiceState(), ok: false };
    if (options.signal?.aborted || callerAborted) {
      if (_state.loading !== stillLoading) {
        _state = { ..._state, loading: stillLoading };
        emitState();
      }
      return { state: getRemoteVoiceState(), ok: false };
    }
    if (refreshSeq < _latestAppliedRefreshSeq) {
      if (_state.loading !== stillLoading) {
        _state = { ..._state, loading: stillLoading };
        emitState();
      }
      return { state: getRemoteVoiceState(), ok: true };
    }
    _latestAppliedRefreshSeq = refreshSeq;
    const now = Date.now();
    const rawProviders = Array.isArray(snap.providers) ? snap.providers : [];
    const nextProviders = rawProviders.map((p) => (
      isProviderInOfflineCooldown(p.deviceId, now) && p.ready
        ? { ...p, ready: false }
        : p
    ));
    const localPref = readLocalPrimaryPref(_identityKey);
    const localPcDeviceId = getLocalPcAppRemoteDeviceId();
    const serverPrimary = snap.primaryDeviceId ?? null;
    let nextPrimary: string | null;
    if (localPref.found) {
      // Device-local selection is authoritative; never let server/other devices overwrite it.
      nextPrimary = localPref.value;
    } else if (isPcAppDesktop()) {
      // PC App desktop always defaults to local recognition and never inherits server primaryDeviceId.
      nextPrimary = null;
    } else if (serverPrimary && (!localPcDeviceId || serverPrimary !== localPcDeviceId)) {
      // One-time migration for non-PC clients upgrading with no local device preference yet.
      writeLocalPrimaryPref(_identityKey, serverPrimary);
      nextPrimary = serverPrimary;
    } else {
      nextPrimary = null;
    }
    for (const id of Array.from(_providerRecoveryPending)) {
      if (!isProviderInOfflineCooldown(id, now)) {
        const matched = nextProviders.find((p) => p.deviceId === id);
        if (nextPrimary !== id || matched?.ready === true) {
          _providerRecoveryPending.delete(id);
        }
      }
    }
    _state = {
      ..._state,
      primaryDeviceId: nextPrimary,
      canManageServerSharing: Boolean(snap.canManageServerSharing),
      canShareOwnProviderToServer: Boolean(snap.canShareOwnProviderToServer ?? snap.canManageServerSharing),
      providers: nextProviders,
      fetchedAt: now,
      loading: stillLoading,
    };
    ok = true;
    emitState();
  } catch {
    const stillLoading = releaseRefreshToken();
    if (epoch !== _refreshEpoch) return { state: getRemoteVoiceState(), ok: false };
    if (options.signal?.aborted || callerAborted) {
      if (_state.loading !== stillLoading) {
        _state = { ..._state, loading: stillLoading };
        emitState();
      }
      return { state: getRemoteVoiceState(), ok: false };
    }
    _state = { ..._state, loading: stillLoading };
    emitState();
  } finally {
    if (timer !== null) clearTimeout(timer);
    options.signal?.removeEventListener('abort', onCallerAbort);
    const stillLoading = releaseRefreshToken();
    if (epoch === _refreshEpoch && !stillLoading && _state.loading) {
      _state = { ..._state, loading: false };
      emitState();
    }
  }
  return { state: getRemoteVoiceState(), ok };
}

export async function refreshRemoteVoiceProviders(
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RemoteVoiceClientState> {
  if (_inFlightRefresh && !options.timeoutMs && !options.signal) {
    return _inFlightRefresh;
  }
  const run = refreshRemoteVoiceProvidersInternal(options).then((res) => res.state);
  if (!options.timeoutMs && !options.signal) {
    let wrapped!: Promise<RemoteVoiceClientState>;
    wrapped = run.finally(() => {
      if (_inFlightRefresh === wrapped) {
        _inFlightRefresh = null;
      }
    });
    _inFlightRefresh = wrapped;
    return wrapped;
  }
  return run;
}

let _primarySelectionSeq = 0;

export function getRemoteVoiceSelectionSeq(): number {
  return _primarySelectionSeq;
}

export async function selectPrimaryRemoteVoiceProvider(deviceId: string | null): Promise<void> {
  ++_primarySelectionSeq;
  const prev = _state.primaryDeviceId;
  clearProviderOfflineCooldown(prev);
  clearProviderOfflineCooldown(deviceId);
  writeLocalPrimaryPref(_identityKey, deviceId);
  _state = { ..._state, primaryDeviceId: deviceId, fallbackNotice: null };
  emitState();
}

export function applyConfirmedPrimaryRemoteVoiceProvider(deviceId: string | null): void {
  writeLocalPrimaryPref(_identityKey, deviceId);
  if (_state.primaryDeviceId === deviceId) {
    return;
  }
  clearProviderOfflineCooldown(_state.primaryDeviceId);
  clearProviderOfflineCooldown(deviceId);
  _state = { ..._state, primaryDeviceId: deviceId };
  emitState();
}

export async function updateRemoteVoiceNickname(
  deviceId: string,
  nickname: string | null,
): Promise<void> {
  const saveNickFn = readOptionalApiMethod('saveRemoteVoiceProviderNickname');
  if (!saveNickFn) throw new Error('remote_voice_api_unavailable');
  await saveNickFn(deviceId, nickname);
  await refreshRemoteVoiceProviders();
}

export async function toggleRemoteVoiceServerSharing(
  deviceId: string,
  shared: boolean,
  nickname?: string | null,
): Promise<void> {
  const shareFn = readOptionalApiMethod('setServerSharedRemoteVoiceProvider');
  if (!shareFn) throw new Error('remote_voice_api_unavailable');
  await shareFn(deviceId, shared, nickname);
  await refreshRemoteVoiceProviders();
}

export type RemoteVoiceRouteDecision =
  | { route: 'remote'; targetDeviceId: string; provider: RemoteVoiceProviderInfo }
  | { route: 'local'; reason: 'unconfigured' | 'self_device' }
  | { route: 'local_fallback'; reason: 'provider_offline' | 'provider_not_ready' | 'provider_busy' };

/**
 * Inspect whether voice recognition should route to a configured primary shared provider.
 * When `primaryDeviceId === null`, returns synchronously with zero network calls.
 * When `primaryDeviceId` is set, refreshes stale/offline state with bounded timeouts
 * (`REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS` / `REMOTE_VOICE_FRESHNESS_TIMEOUT_MS`)
 * so a primary PC coming back online automatically switches back on the next utterance.
 */
export async function resolveRemoteVoiceRoute(
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<RemoteVoiceRouteDecision> {
  const initial = _state;
  if (!initial.primaryDeviceId) {
    return { route: 'local', reason: 'unconfigured' };
  }

  const localDeviceId = getLocalPcAppRemoteDeviceId();
  if (localDeviceId && initial.primaryDeviceId === localDeviceId) {
    return { route: 'local', reason: 'self_device' };
  }

  const now = Date.now();
  if (isProviderInOfflineCooldown(initial.primaryDeviceId, now)) {
    if (now - initial.fetchedAt >= REMOTE_VOICE_CACHE_FRESH_MS && !_inFlightRefresh) {
      void refreshRemoteVoiceProviders();
    }
    return { route: 'local_fallback', reason: 'provider_offline' };
  }

  const cachedPrimary = initial.providers.find((p) => p.deviceId === initial.primaryDeviceId);
  const age = now - initial.fetchedAt;
  if (cachedPrimary && cachedPrimary.ready && age <= REMOTE_VOICE_CACHE_FRESH_MS) {
    if (cachedPrimary.busy) {
      void refreshRemoteVoiceProviders();
    }
    return { route: 'remote', targetDeviceId: cachedPrimary.deviceId, provider: cachedPrimary };
  }

  const refreshResult = await refreshRemoteVoiceProvidersInternal({
    timeoutMs:
      options.timeoutMs
      ?? (cachedPrimary && cachedPrimary.ready
        ? REMOTE_VOICE_STALE_CACHE_CHECK_TIMEOUT_MS
        : REMOTE_VOICE_FRESHNESS_TIMEOUT_MS),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const latest = refreshResult.state;

  const primaryId = latest.primaryDeviceId;
  if (!primaryId) {
    return { route: 'local', reason: 'unconfigured' };
  }
  const freshLocalDeviceId = getLocalPcAppRemoteDeviceId();
  if (freshLocalDeviceId && primaryId === freshLocalDeviceId) {
    return { route: 'local', reason: 'self_device' };
  }

  if (isProviderInOfflineCooldown(primaryId)) {
    return { route: 'local_fallback', reason: 'provider_offline' };
  }

  if (!refreshResult.ok && cachedPrimary && cachedPrimary.ready) {
    return { route: 'local_fallback', reason: 'provider_offline' };
  }

  const provider = latest.providers.find((p) => p.deviceId === primaryId);
  if (!provider) {
    return { route: 'local_fallback', reason: 'provider_offline' };
  }
  if (!provider.ready) {
    return { route: 'local_fallback', reason: 'provider_not_ready' };
  }
  if (provider.busy) {
    return { route: 'local_fallback', reason: 'provider_busy' };
  }
  return { route: 'remote', targetDeviceId: provider.deviceId, provider };
}

export function hasOnlinePrimaryRemoteProvider(): boolean {
  const id = _state.primaryDeviceId;
  if (!id) return false;
  const localId = getLocalPcAppRemoteDeviceId();
  if (localId && id === localId) return false;
  if (isProviderInOfflineCooldown(id)) return false;
  const match = _state.providers.find((p) => p.deviceId === id);
  return Boolean(match && match.ready);
}

export function isPrimaryRemoteProviderInCooldown(): boolean {
  const id = _state.primaryDeviceId;
  if (!id) return false;
  const localId = getLocalPcAppRemoteDeviceId();
  if (localId && id === localId) return false;
  return isProviderInOfflineCooldown(id);
}

export function isPrimaryRemoteProviderPendingRecovery(): boolean {
  const id = _state.primaryDeviceId;
  if (!id) return false;
  const localId = getLocalPcAppRemoteDeviceId();
  if (localId && id === localId) return false;
  if (isProviderInOfflineCooldown(id)) return false;
  return _providerRecoveryPending.has(id);
}

export function installRemoteVoiceAutoRefresh(): () => void {
  if (typeof window === 'undefined') return () => {};
  const onOnline = () => {
    void refreshRemoteVoiceProviders();
  };
  const onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void refreshRemoteVoiceProviders();
    }
  };
  window.addEventListener('online', onOnline);
  document?.addEventListener?.('visibilitychange', onVisible);
  void refreshRemoteVoiceProviders();
  return () => {
    window.removeEventListener('online', onOnline);
    document?.removeEventListener?.('visibilitychange', onVisible);
  };
}

function floatToInt16Sample(sample: number): number {
  const clamped = Math.max(-1, Math.min(1, sample));
  return clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
}

/**
 * Stateful streaming resampler that preserves continuous fractional phase,
 * tail samples, and 2nd-order Butterworth low-pass anti-aliasing filter state
 * across audio callbacks so no samples are dropped and no phase clicks occur.
 */
export class StreamingPcmResampler {
  private readonly sourceRate: number;
  private readonly targetRate: number;
  private readonly ratio: number;
  private readonly isIdentity: boolean;
  private readonly filterEnabled: boolean;
  private readonly b0: number = 1;
  private readonly b1: number = 0;
  private readonly b2: number = 0;
  private readonly a1: number = 0;
  private readonly a2: number = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private tail: Float32Array = new Float32Array(0);
  private pos = 0;

  constructor(sourceRate: number, targetRate = REMOTE_VOICE_SAMPLE_RATE) {
    this.sourceRate = sourceRate > 0 ? sourceRate : targetRate;
    this.targetRate = targetRate > 0 ? targetRate : REMOTE_VOICE_SAMPLE_RATE;
    this.isIdentity = Math.abs(this.sourceRate - this.targetRate) < 1;
    this.ratio = this.sourceRate / this.targetRate;
    this.filterEnabled = !this.isIdentity && this.sourceRate > this.targetRate;

    if (this.filterEnabled) {
      // Causal 2nd-order Butterworth LPF at 0.45 * targetRate (7.2 kHz for 16 kHz output)
      // to suppress aliasing above Nyquist while leaving speech band untouched.
      const cutoff = Math.min(0.45 * this.targetRate, 0.48 * this.sourceRate);
      const ita = 1 / Math.tan((Math.PI * cutoff) / this.sourceRate);
      const q = Math.SQRT2;
      const b0 = 1 / (1 + q * ita + ita * ita);
      this.b0 = b0;
      this.b1 = 2 * b0;
      this.b2 = b0;
      this.a1 = 2 * (ita * ita - 1) * b0;
      this.a2 = -(1 - q * ita + ita * ita) * b0;
    }
  }

  private applyLowPass(input: Float32Array): Float32Array {
    if (!this.filterEnabled) return input;
    const out = new Float32Array(input.length);
    let { x1, x2, y1, y2 } = this;
    const { b0, b1, b2, a1, a2 } = this;
    for (let i = 0; i < input.length; i += 1) {
      const x0 = input[i]!;
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 + a1 * y1 + a2 * y2;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
      out[i] = y0;
    }
    this.x1 = x1;
    this.x2 = x2;
    this.y1 = y1;
    this.y2 = y2;
    return out;
  }

  push(input: Float32Array): Int16Array {
    if (input.length === 0) return new Int16Array(0);
    if (this.isIdentity) {
      const out = new Int16Array(input.length);
      for (let i = 0; i < input.length; i += 1) {
        out[i] = floatToInt16Sample(input[i]!);
      }
      return out;
    }

    const filtered = this.applyLowPass(input);
    const combined = new Float32Array(this.tail.length + filtered.length);
    if (this.tail.length > 0) combined.set(this.tail, 0);
    combined.set(filtered, this.tail.length);

    if (combined.length < 2) {
      this.tail = combined;
      return new Int16Array(0);
    }

    const samples: number[] = [];
    let pos = this.pos;
    const lastReadable = combined.length - 1;
    while (pos < lastReadable) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = combined[idx]!;
      const s1 = combined[idx + 1]!;
      const interpolated = s0 + (s1 - s0) * frac;
      samples.push(floatToInt16Sample(interpolated));
      pos += this.ratio;
    }

    const consumed = Math.min(combined.length, Math.floor(pos));
    this.tail = combined.subarray(consumed).slice();
    this.pos = pos - consumed;
    return Int16Array.from(samples);
  }

  flush(): Int16Array {
    if (this.isIdentity || this.tail.length === 0) {
      this.tail = new Float32Array(0);
      this.pos = 0;
      return new Int16Array(0);
    }
    const samples: number[] = [];
    let pos = this.pos;
    while (pos < this.tail.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = this.tail[idx]!;
      const s1 = this.tail[Math.min(this.tail.length - 1, idx + 1)]!;
      samples.push(floatToInt16Sample(s0 + (s1 - s0) * frac));
      pos += this.ratio;
    }
    this.tail = new Float32Array(0);
    this.pos = 0;
    return Int16Array.from(samples);
  }

  reset(): void {
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
    this.tail = new Float32Array(0);
    this.pos = 0;
  }
}

export function downsampleFloat32ToInt16Le(input: Float32Array, sourceRate: number, targetRate = REMOTE_VOICE_SAMPLE_RATE): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (sourceRate <= 0 || Math.abs(sourceRate - targetRate) < 1) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      out[i] = floatToInt16Sample(input[i]!);
    }
    return out;
  }
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += input[j]!;
      count += 1;
    }
    const sample = count > 0 ? sum / count : input[Math.min(input.length - 1, start)]!;
    out[i] = floatToInt16Sample(sample);
  }
  return out;
}

export function encodeInt16PcmToBase64(samples: Int16Array): string {
  const buf = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buf);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i]!, true);
  }
  const bytes = new Uint8Array(buf);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, i + step);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export interface ActiveRemoteVoiceSessionHandle {
  stop: (abort?: boolean) => Promise<void>;
  /** Stop local mic / native capture immediately while preserving buffered PCM for drain/fallback. */
  stopCapture?: () => Promise<void>;
  /** Consume any buffered pre-fallback PCM queued on this session before transitioning to local fallback. */
  consumeFallbackPcm?: () => Int16Array | undefined;
  /** Resolves as soon as local microphone / native capture hardware is released (before remote WS drain finishes). */
  micReleased?: Promise<void>;
}

export interface PrimeRemoteVoiceCaptureOptions {
  /** Allow interactive OS/browser permission prompt when state isn't yet known granted. Keep false on t=0 pointerdown. */
  allowPrompt?: boolean;
  /** Restrict passive prime to Web Audio only (never invoke preemptive native capture bridge). */
  captureMode?: 'auto' | 'web_only';
  /** Re-evaluated before async native capture bridge calls when prime has not yet been adopted by a hold. */
  shouldPreservePlaybackOnPrime?: () => boolean;
  /** Optional ownership tag used to scope finish/drain/cancel operations to a single utterance. */
  ownerToken?: symbol;
  /** Fired once local mic / native raw PCM capture begins recording into the pre-roll queue. */
  onCaptureStarted?: () => void;
  /** Fired with live audio levels while pre-rolling before WS session adoption. */
  onLevel?: (level: number) => void;
  /** Fired once on the first valid non-zero captured audio frame. */
  onValidAudioFrame?: (info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs?: number;
    permissionPromptPending?: boolean;
  }) => void;
  /** Fired when an in-flight permission check/prompt settles after the first frame or without a prompt. */
  onPermissionPromptSettled?: (info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs: number;
  }) => void;
  /** Fired if pre-roll mic setup fails prior to adoption. */
  onError?: (reason: string, isPermissionDenied?: boolean) => void;
}

export interface RemoteVoiceFallbackInfo {
  bufferedPcm?: Int16Array;
  stoppedByCaller?: boolean;
}

export interface StartRemoteVoiceSessionPayloadResolution {
  valid: boolean;
  hotwords?: string[];
  allowSharedHotwords?: boolean;
}

export interface StartRemoteVoiceSessionOptions {
  targetDeviceId: string;
  primeOwnerToken?: symbol;
  locale?: string;
  hotwords?: string[];
  postProcessHotwords?: Pick<CompiledVoiceHotwords, 'terms' | 'asrTerms' | 'replacements'> | readonly string[];
  allowSharedHotwords?: boolean;
  resolveStartPayload?: () => StartRemoteVoiceSessionPayloadResolution;
  onResult: (text: string, isFinal: boolean) => void;
  onLevel?: (level: number) => void;
  onValidAudioFrame?: (info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs?: number;
    permissionPromptPending?: boolean;
  }) => void;
  onPermissionPromptSettled?: (info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs: number;
  }) => void;
  onSessionCreated?: (handle: ActiveRemoteVoiceSessionHandle) => void;
  onCaptureStarted?: (handle: ActiveRemoteVoiceSessionHandle) => void;
  onEnd?: () => void;
  onError?: (code: string) => void;
  onFallback?: (reason: string, info?: RemoteVoiceFallbackInfo) => boolean | void;
  signal?: AbortSignal;
  readyTimeoutMs?: number;
  stopDrainMs?: number;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  sendStallTimeoutMs?: number;
  maxBufferedBytes?: number;
  maxBusyRetries?: number;
  busyRetryDelayMs?: number;
  fetchTicket?: (options?: { signal?: AbortSignal }) => Promise<{ ticket: string }>;
  getWsBaseUrl?: () => string;
  createSocket?: (url: string) => WebSocket;
  createOpusEncoder?: () => Promise<RemoteVoiceOpusEncoder | null>;
  opusInitTimeoutMs?: number;
  preferredCodecs?: readonly RemoteVoiceAudioCodec[];
}

function makeSessionId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `rv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

interface RemoteAudioGraph {
  stream: MediaStream;
  audioCtx: AudioContext;
  sourceNode: MediaStreamAudioSourceNode;
  processorNode: ScriptProcessorNode;
  gainNode: GainNode;
  resampler: StreamingPcmResampler | null;
  cleanupStartupWatchdog?: () => void;
}

interface AudioFrameSink {
  active: boolean;
  onFrame: (level: number, samples: Int16Array) => void;
  onError?: (reason: string) => void;
}

let _nativeRawPcmAttemptSeq = 0;
let _highestObservedNativeRawPcmOwner = 0;

interface NativeCaptureState {
  bridge: NativeRawPcmCapture;
  listenerPromise: Promise<{ remove: () => Promise<void> }> | null;
  attemptSeq?: number;
  captureToken: string;
  minNativeOwner: number;
  nativeOwner?: number;
  permissionPromptMs?: number;
  promptCheckPending?: boolean;
  startSettled?: boolean;
  startInvoked?: boolean;
  stopBeforeStartInvoked?: boolean;
  stopped?: boolean;
  stopDispatched?: boolean;
  drainingStop?: boolean;
}

function hasNonZeroInt16Sample(samples: Int16Array): boolean {
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i] !== 0) return true;
  }
  return false;
}

function createNativeCaptureState(bridge: NativeRawPcmCapture): NativeCaptureState {
  const attemptSeq = ++_nativeRawPcmAttemptSeq;
  return {
    bridge,
    listenerPromise: null,
    attemptSeq,
    captureToken: `raw_${attemptSeq}_${Math.random().toString(36).slice(2, 8)}`,
    minNativeOwner: _highestObservedNativeRawPcmOwner,
  };
}

function isNativeRawPcmHardwareFatalReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && /^native_raw_pcm_capture_failed:/i.test(reason);
}

function handleIncomingNativeRawPcmEvent(
  ev: StreamingSpeechRawPcmEvent,
  nativeState: NativeCaptureState,
  sink: AudioFrameSink,
  isChunkActive: () => boolean,
  isErrorActive: () => boolean,
  onTerminalError: (reason: string) => void,
): void {
  if (
    !isChunkActive()
    || !sink.active
    || nativeState.stopped
    || (nativeState.attemptSeq !== undefined && nativeState.attemptSeq !== _nativeRawPcmAttemptSeq)
  ) {
    return;
  }
  if (typeof ev.captureToken === 'string' && ev.captureToken.length > 0 && ev.captureToken !== nativeState.captureToken) {
    return;
  }
  if (typeof ev.owner === 'number' && Number.isFinite(ev.owner)) {
    if (nativeState.nativeOwner !== undefined) {
      if (ev.owner !== nativeState.nativeOwner) {
        return;
      }
    } else if (ev.owner <= nativeState.minNativeOwner || ev.owner < _highestObservedNativeRawPcmOwner) {
      return;
    }
    nativeState.nativeOwner = ev.owner;
    if (ev.owner > _highestObservedNativeRawPcmOwner) {
      _highestObservedNativeRawPcmOwner = ev.owner;
    }
  }
  const errorDetail = typeof ev.error === 'string' ? ev.error.trim() : '';
  if (errorDetail.length > 0) {
    if (!isErrorActive()) {
      return;
    }
    sink.active = false;
    void teardownNativeCapture(nativeState, false);
    onTerminalError(errorDetail);
    return;
  }
  const samples = decodeBase64ToInt16Pcm(ev.pcmBase64);
  const level = typeof ev.level === 'number' && Number.isFinite(ev.level) ? ev.level : 0;
  sink.onFrame(level, samples);
}

interface PrimedRemoteVoiceCapture {
  ownerToken: symbol;
  cancelled: boolean;
  adopted: boolean;
  stopOnReady: boolean;
  captureEnded: boolean;
  captureReady: boolean;
  finishPromise: Promise<void> | null;
  failedReason: string | null;
  failedPermission: boolean;
  webAttempted: boolean;
  micDeviceEpoch: number | null;
  graph: RemoteAudioGraph | null;
  native: NativeCaptureState | null;
  pcmQueue: number[];
  hasLevel: boolean;
  lastLevel: number;
  firstValidFrameReported: boolean;
  sink: AudioFrameSink;
  onCaptureStarted: (() => void) | null;
  onLevel: ((level: number) => void) | null;
  onValidAudioFrame?: ((info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs?: number;
    permissionPromptPending?: boolean;
  }) => void) | null;
  onPermissionPromptSettled?: ((info: {
    backend: 'remote_native_raw_pcm' | 'remote_web_audio';
    permissionPromptMs: number;
  }) => void) | null;
  onError: ((reason: string, isPermissionDenied?: boolean) => void) | null;
  onAdoptedReady: ((prime: PrimedRemoteVoiceCapture) => void) | null;
  onAdoptedError: ((reason: string) => void) | null;
  fallbackGraphPending: boolean;
  isFallbackTargetActive: ((stalledGraph: RemoteAudioGraph | null) => boolean) | null;
  clearFallbackGraph: ((stalledGraph: RemoteAudioGraph) => void) | null;
  onFallbackGraphReady: ((graph: RemoteAudioGraph) => boolean) | null;
  onFallbackGraphError: ((reason: string) => void) | null;
  micPromise: Promise<MediaStream | null>;
}

const REMOTE_MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  channelCount: 1,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: true,
};

const BUILTIN_MIC_LABEL_RE = /\b(built[- ]?in|internal|iphone|ipad|android|phone|bottom|front|back)\b|内置|内建|手机|听筒|主麦克风/i;
const HEADSET_OR_BT_MIC_LABEL_RE = /\b(airpods|bluetooth|headset|headphone|earbud|earphone|hands[- ]?free|hfp|sco|wireless)\b|蓝牙|耳机|耳麦/i;

function isDesktopMicEnvironment(): boolean {
  if (isPcAppDesktop()) return true;
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent ?? '';
  if (/Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return false;
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(pointer: coarse)').matches && !window.matchMedia('(any-pointer: fine)').matches) {
        return false;
      }
    } catch {
      // Ignore matchMedia failures in minimal environments.
    }
  }
  return /Macintosh|Mac OS X|Windows|Linux|X11|CrOS/i.test(ua);
}

const RESTRICTED_PC_APP_MIC_TRANSPORTS = new Set(['continuity', 'airplay', 'virtual']);

export type PcAppMicDeviceInfo = {
  uid: string;
  name: string;
  transport?: string;
  isPhysical?: boolean;
  isDefault?: boolean;
  clamshellClosed?: boolean;
};

export type BrowserMicDeviceInfo = Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'> & {
  groupId?: string;
};

function isSafePhysicalPcAppMic(device: PcAppMicDeviceInfo): boolean {
  if (device.isPhysical !== true) return false;
  const transport = (device.transport ?? '').trim().toLowerCase();
  if (RESTRICTED_PC_APP_MIC_TRANSPORTS.has(transport)) return false;
  if (transport === 'builtin' && device.clamshellClosed === true) return false;
  return true;
}

function isRestrictedOrClosedPcAppMic(device: PcAppMicDeviceInfo): boolean {
  if (device.isPhysical === false) return true;
  const transport = (device.transport ?? '').trim().toLowerCase();
  if (RESTRICTED_PC_APP_MIC_TRANSPORTS.has(transport)) return true;
  if (transport === 'builtin' && device.clamshellClosed === true) return true;
  return false;
}

function normalizeDefaultInputLabel(label: string): string {
  const normalized = label.trim().toLowerCase();
  if (!normalized) return '';
  const dashIdx = normalized.indexOf(' - ');
  return dashIdx >= 0 ? normalized.slice(dashIdx + 3).trim() : normalized;
}

function doesLabelBelongToOtherPcDeviceName(
  rawLabel: string,
  targetName: string,
  pcDevices: ReadonlyArray<PcAppMicDeviceInfo>,
): boolean {
  const candidateLabel = rawLabel.trim().toLowerCase();
  if (!candidateLabel) return false;
  const exactOtherOwners = pcDevices.filter((d) => {
    const name = d.name.trim().toLowerCase();
    return name.length > 0 && name !== targetName && name === candidateLabel;
  });
  if (exactOtherOwners.length > 0) return true;
  return pcDevices.some((d) => {
    const name = d.name.trim().toLowerCase();
    return name.length > 0
      && name !== targetName
      && (candidateLabel.includes(name) || name.includes(candidateLabel));
  });
}

function resolveUniqueGroupDeviceId(
  groupId: string,
  inputs: ReadonlyArray<BrowserMicDeviceInfo>,
): string | undefined {
  const normalized = groupId.trim();
  if (!normalized) return undefined;
  const matches = inputs.filter((d) => (d.groupId ?? '').trim() === normalized);
  return matches.length === 1 ? matches[0]!.deviceId : undefined;
}

function doesDefaultInputMatchTarget(
  defaultInput: BrowserMicDeviceInfo | undefined,
  targetName: string,
  pcDevices: ReadonlyArray<PcAppMicDeviceInfo>,
  inputs: ReadonlyArray<BrowserMicDeviceInfo>,
): boolean {
  if (!defaultInput) return false;
  const defaultGroupId = (defaultInput.groupId ?? '').trim();
  if (defaultGroupId.length > 0) {
    const sameGroupInputs = inputs.filter((d) => (d.groupId ?? '').trim() === defaultGroupId);
    if (sameGroupInputs.length > 0) {
      const hasForeignOrRestricted = sameGroupInputs.some((entry) => {
        const entryLabel = (entry.label ?? '').trim();
        if (!entryLabel) return false;
        if (doesLabelBelongToOtherPcDeviceName(entryLabel, targetName, pcDevices)) return true;
        const normalizedLabel = entryLabel.toLowerCase();
        return pcDevices.some((d) => {
          const name = d.name.trim().toLowerCase();
          return name.length > 0
            && isRestrictedOrClosedPcAppMic(d)
            && (normalizedLabel === name || normalizedLabel.includes(name) || name.includes(normalizedLabel));
        });
      });
      if (hasForeignOrRestricted) return false;
      const anyMatchesTarget = sameGroupInputs.some((entry) => {
        const entryLabel = (entry.label ?? '').trim().toLowerCase();
        if (!entryLabel) return true;
        return entryLabel === targetName || entryLabel.includes(targetName) || targetName.includes(entryLabel);
      });
      if (!anyMatchesTarget) return false;
    }
  }
  const rawLabel = (defaultInput.label ?? '').trim();
  if (!rawLabel) return true;
  const stripped = normalizeDefaultInputLabel(rawLabel);
  if (!stripped) return true;
  const matchesTarget = stripped === targetName
    || stripped.includes(targetName)
    || targetName.includes(stripped);
  if (!matchesTarget) return false;
  return !doesLabelBelongToOtherPcDeviceName(stripped, targetName, pcDevices);
}

function collectPcAppMicCandidates(
  targetName: string,
  inputs: ReadonlyArray<BrowserMicDeviceInfo>,
): BrowserMicDeviceInfo[] {
  const exactMatches = inputs.filter((d) => (d.label ?? '').trim().toLowerCase() === targetName);
  if (exactMatches.length > 0) return exactMatches;
  return inputs.filter((d) => {
    const label = (d.label ?? '').trim().toLowerCase();
    return label.length > 0 && (label.includes(targetName) || targetName.includes(label));
  });
}

const MAX_MIC_FALLBACK_ATTEMPTS = 4;

export function resolvePcAppPhysicalFallbackDeviceId(
  excludedBrowserDeviceId: string,
  excludedPcUid: string,
  pcDevices: ReadonlyArray<PcAppMicDeviceInfo>,
  mediaDevicesList: ReadonlyArray<BrowserMicDeviceInfo>,
  options?: {
    excludedBrowserDeviceIds?: ReadonlySet<string>;
    sameNamePhysicalOnly?: boolean;
  },
): string | undefined {
  const inputs = mediaDevicesList.filter(
    (d) =>
      d.kind === 'audioinput'
      && typeof d.deviceId === 'string'
      && d.deviceId.trim().length > 0
      && d.deviceId !== 'communications'
      && d.deviceId !== 'default',
  );
  const defaultInput = mediaDevicesList.find(
    (d) => d.kind === 'audioinput' && d.deviceId === 'default',
  );
  const uniqueDefaultDeviceId = defaultInput
    ? resolveUniqueGroupDeviceId(defaultInput.groupId ?? '', inputs)
    : undefined;
  const excludedIds = new Set<string>(options?.excludedBrowserDeviceIds);
  if (excludedBrowserDeviceId) excludedIds.add(excludedBrowserDeviceId);
  if (excludedBrowserDeviceId === 'default' && uniqueDefaultDeviceId) {
    excludedIds.add(uniqueDefaultDeviceId);
  }
  if (excludedBrowserDeviceId && uniqueDefaultDeviceId === excludedBrowserDeviceId) {
    excludedIds.add('default');
  }
  // When 'default' cannot be uniquely mapped to one concrete browser deviceId
  // (empty or shared groupId), never return the 'default' alias during failover.
  const forbidDefaultAlias = Boolean(options?.sameNamePhysicalOnly)
    || (Boolean(excludedBrowserDeviceId) && !uniqueDefaultDeviceId);

  const excludedPc = pcDevices.find((d) => d.uid === excludedPcUid);
  const excludedTargetName = excludedPc?.name.trim().toLowerCase() ?? '';
  const excludedSameNameGroup = excludedTargetName
    ? pcDevices.filter((d) => d.name.trim().toLowerCase() === excludedTargetName)
    : [];
  const hasSafeSameNameGroup = excludedSameNameGroup.length > 1
    && excludedSameNameGroup.every(isSafePhysicalPcAppMic);
  if (options?.sameNamePhysicalOnly && !hasSafeSameNameGroup) {
    return undefined;
  }

  const isSameNameSibling = (d: PcAppMicDeviceInfo): boolean => (
    hasSafeSameNameGroup && d.name.trim().toLowerCase() === excludedTargetName
  );

  const candidates = pcDevices
    .filter((d) => {
      if (!d.uid || d.uid === excludedPcUid) return false;
      if (!isSafePhysicalPcAppMic(d)) return false;
      if (options?.sameNamePhysicalOnly && !isSameNameSibling(d)) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      // Prefer verified safe same-name siblings before unrelated mics (even if
      // an unrelated third mic is currently the OS default or listed earlier).
      const sameNameDiff = Number(isSameNameSibling(b)) - Number(isSameNameSibling(a));
      if (sameNameDiff !== 0) return sameNameDiff;
      return Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault));
    });
  for (const candidate of candidates) {
    const matched = matchPcAppMicDeviceDetailed(
      candidate.uid,
      pcDevices,
      mediaDevicesList,
      {
        excludedBrowserDeviceIds: excludedIds,
        forbidDefaultAlias,
      },
    );
    if (matched.status !== 'matched') continue;
    const deviceId = matched.deviceId;
    if (!deviceId || excludedIds.has(deviceId)) continue;
    if (forbidDefaultAlias && deviceId === 'default') continue;
    if (isMicDeviceUnhealthy(deviceId)) continue;
    return deviceId;
  }
  return undefined;
}

async function withBoundedMicPromise<T>(promise: Promise<T>, timeoutMs: number, timeoutError: string): Promise<T> {
  void promise.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutError)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

type PcAppMicMatchResult =
  | { status: 'matched'; deviceId: string }
  | { status: 'ambiguous' }
  | { status: 'unmatched' };

function matchPcAppMicDeviceDetailed(
  selectedUid: string | null | undefined,
  pcDevices: ReadonlyArray<PcAppMicDeviceInfo>,
  mediaDevicesList: ReadonlyArray<BrowserMicDeviceInfo>,
  options?: { excludedBrowserDeviceIds?: ReadonlySet<string>; forbidDefaultAlias?: boolean },
): PcAppMicMatchResult {
  const trimmed = typeof selectedUid === 'string' ? selectedUid.trim() : '';
  if (!trimmed || trimmed === 'auto') return { status: 'unmatched' };
  const matchedPc = pcDevices.find((d) => d.uid === trimmed);
  const targetName = (matchedPc?.name ?? trimmed).trim().toLowerCase();
  if (!targetName) return { status: 'unmatched' };
  const defaultInput = mediaDevicesList.find(
    (d) =>
      d.kind === 'audioinput'
      && d.deviceId === 'default',
  );
  const inputs = mediaDevicesList.filter(
    (d) =>
      d.kind === 'audioinput'
      && typeof d.deviceId === 'string'
      && d.deviceId.trim().length > 0
      && d.deviceId !== 'communications'
      && d.deviceId !== 'default',
  );
  if (inputs.length === 0) return { status: 'unmatched' };
  const sameNamePcDevices = matchedPc
    ? pcDevices.filter((d) => d.name.trim().toLowerCase() === targetName)
    : [];
  // Classify mixed same-name groups (physical + restricted/non-physical/closed)
  // as ambiguous BEFORE rejecting a standalone restricted device, so selecting
  // either member of a colliding pair fails closed as mic_ambiguous.
  if (matchedPc && sameNamePcDevices.length > 1 && sameNamePcDevices.some(isRestrictedOrClosedPcAppMic)) {
    return { status: 'ambiguous' };
  }
  // Reject explicitly restricted, non-physical, or clamshell-closed built-in
  // standalone devices BEFORE any single- or multi-candidate match fast path.
  if (matchedPc && isRestrictedOrClosedPcAppMic(matchedPc)) {
    return { status: 'unmatched' };
  }
  const sameNamePcCount = matchedPc ? sameNamePcDevices.length : 1;
  const matchedCandidates = collectPcAppMicCandidates(targetName, inputs);
  if (matchedCandidates.length === 0) return { status: 'unmatched' };

  const isExactSingle = sameNamePcCount === 1
    && matchedCandidates.length === 1
    && (matchedCandidates[0]!.label ?? '').trim().toLowerCase() === targetName;
  if (isExactSingle) {
    return { status: 'matched', deviceId: matchedCandidates[0]!.deviceId };
  }

  if (sameNamePcCount === 1 && matchedCandidates.length === 1) {
    const candidate = matchedCandidates[0]!;
    const candidateLabel = (candidate.label ?? '').trim().toLowerCase();
    // Reverse ownership check against ALL native devices (including Continuity/AirPlay/Virtual):
    // never let a physical device's substring match steal a browser label owned by another UID.
    if (matchedPc) {
      const exactOwners = pcDevices.filter((d) => d.name.trim().toLowerCase() === candidateLabel);
      if (exactOwners.some((d) => d.uid !== trimmed)) {
        return { status: 'unmatched' };
      }
      const partialOwners = pcDevices.filter((d) => {
        const name = d.name.trim().toLowerCase();
        return name.length > 0 && (candidateLabel.includes(name) || name.includes(candidateLabel));
      });
      if (partialOwners.some((d) => d.uid !== trimmed)) {
        return { status: 'ambiguous' };
      }
    }
    return { status: 'matched', deviceId: candidate.deviceId };
  }

  // Multiple same-name CoreAudio UIDs or multiple matching browser entries:
  // Check 1: Fail closed if ANY same-name native device is restricted, non-physical,
  // or a clamshell-closed built-in mic, or if any candidate label belongs to another device name.
  if (matchedPc && sameNamePcDevices.some(isRestrictedOrClosedPcAppMic)) {
    return { status: 'ambiguous' };
  }
  const hasForeignCandidate = matchedPc && matchedCandidates.some((c) =>
    doesLabelBelongToOtherPcDeviceName(c.label ?? '', targetName, pcDevices));
  if (hasForeignCandidate) {
    return { status: 'ambiguous' };
  }

  const excludedIds = options?.excludedBrowserDeviceIds;
  const forbidDefaultAlias = Boolean(options?.forbidDefaultAlias);
  const eligibleCandidates = matchedCandidates.filter((c) => (
    !excludedIds || !excludedIds.has(c.deviceId)
  ));

  // Check 2: Disambiguate using OS default flag + Chromium's 'default' entry / groupId.
  const defaultMatchesTarget = doesDefaultInputMatchTarget(defaultInput, targetName, pcDevices, inputs);
  const defaultGroupId = (defaultInput?.groupId ?? '').trim();
  if (matchedPc?.isDefault === true && defaultMatchesTarget) {
    if (defaultGroupId.length > 0) {
      const groupMatches = matchedCandidates.filter(
        (c) => (c.groupId ?? '').trim() === defaultGroupId,
      );
      if (groupMatches.length === 1) {
        const chosen = groupMatches[0]!.deviceId;
        if (!excludedIds?.has(chosen)) {
          return { status: 'matched', deviceId: chosen };
        }
      }
    }
    if (
      defaultInput
      && !forbidDefaultAlias
      && !excludedIds?.has('default')
    ) {
      return { status: 'matched', deviceId: 'default' };
    }
  }
  if (
    matchedPc?.isDefault === false
    && sameNamePcDevices.filter((d) => d.isDefault === true).length === 1
    && matchedCandidates.length === 2
    && defaultMatchesTarget
    && defaultGroupId.length > 0
  ) {
    const defaultGroupMatches = matchedCandidates.filter(
      (c) => (c.groupId ?? '').trim() === defaultGroupId,
    );
    if (defaultGroupMatches.length === 1) {
      const other = matchedCandidates.find(
        (c) => (c.groupId ?? '').trim() !== defaultGroupId,
      );
      if (other && !excludedIds?.has(other.deviceId)) {
        return { status: 'matched', deviceId: other.deviceId };
      }
    }
  }

  // Check 3: Safe identical-physical-mic fallback when EVERY same-name native device
  // is explicitly verified safe and physical (never Continuity/AirPlay/Virtual/clamshell-closed).
  if (
    matchedPc
    && sameNamePcDevices.length > 1
    && sameNamePcDevices.every(isSafePhysicalPcAppMic)
  ) {
    const healthy = eligibleCandidates.find((c) => !isMicDeviceUnhealthy(c.deviceId));
    if (healthy) {
      return { status: 'matched', deviceId: healthy.deviceId };
    }
  }

  return { status: 'ambiguous' };
}

async function acquireStalledMicFallbackStream(
  mediaDevices: MediaDevices,
  stalledDeviceId: string,
  selectedPcUid: string | null,
  isStillActive: () => boolean,
  excludedBrowserDeviceIds?: ReadonlySet<string>,
  sameNamePhysicalOnly = false,
): Promise<{ stream: MediaStream; deviceId: string | null }> {
  if (!isPcAppDesktop() || !selectedPcUid || selectedPcUid === 'auto') {
    const stream = await acquireRemoteMicStream(mediaDevices, null, isStillActive);
    return { stream, deviceId: null };
  }
  const voice = getPcAppBridge()?.voice;
  const [pcDevices, browserDevices] = await withBoundedMicPromise(
    Promise.all([
      voice?.getInputDevices ? voice.getInputDevices().catch(() => []) : Promise.resolve([]),
      typeof mediaDevices.enumerateDevices === 'function'
        ? mediaDevices.enumerateDevices().catch(() => [])
        : Promise.resolve([]),
    ]),
    REMOTE_MIC_RESOLVE_TIMEOUT_MS,
    `mic_unavailable:${selectedPcUid}`,
  );
  if (!isStillActive()) {
    throw new Error('mic_cancelled');
  }
  const safePcDevices = Array.isArray(pcDevices) ? pcDevices : [];
  const safeBrowserDevices = Array.isArray(browserDevices) ? browserDevices : [];
  // On initial capture (before any stream has opened), fail closed immediately
  // if the explicitly selected device is ambiguous so a third unrelated mic is
  // never opened silently in place of a mixed-safety or unverified collision.
  if (!stalledDeviceId) {
    const selectedMatch = matchPcAppMicDeviceDetailed(selectedPcUid, safePcDevices, safeBrowserDevices);
    if (selectedMatch.status === 'ambiguous') {
      throw new Error(`mic_ambiguous:${selectedPcUid}`);
    }
  }
  const fallbackDeviceId = resolvePcAppPhysicalFallbackDeviceId(
    stalledDeviceId,
    selectedPcUid,
    safePcDevices,
    safeBrowserDevices,
    { excludedBrowserDeviceIds, sameNamePhysicalOnly },
  );
  if (!fallbackDeviceId) {
    const selectedMatch = matchPcAppMicDeviceDetailed(selectedPcUid, safePcDevices, safeBrowserDevices);
    if (selectedMatch.status === 'ambiguous') {
      throw new Error(`mic_ambiguous:${selectedPcUid}`);
    }
    throw new Error(stalledDeviceId ? `mic_stalled:${selectedPcUid}` : `mic_unavailable:${selectedPcUid}`);
  }
  if (!isStillActive()) {
    throw new Error('mic_cancelled');
  }
  const stream = await acquireRemoteMicStream(mediaDevices, fallbackDeviceId, isStillActive, false, true);
  return { stream, deviceId: fallbackDeviceId };
}

export function matchPcAppMicDeviceId(
  selectedUid: string | null | undefined,
  pcDevices: ReadonlyArray<PcAppMicDeviceInfo>,
  mediaDevicesList: ReadonlyArray<BrowserMicDeviceInfo>,
): string | undefined {
  const res = matchPcAppMicDeviceDetailed(selectedUid, pcDevices, mediaDevicesList);
  return res.status === 'matched' ? res.deviceId : undefined;
}

export function selectPreferredBuiltInMicDeviceId(
  devices: ReadonlyArray<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>,
): string | undefined {
  const inputs = devices.filter(
    (d) => d.kind === 'audioinput' && typeof d.deviceId === 'string' && d.deviceId.trim().length > 0 && d.deviceId !== 'communications',
  );
  if (inputs.length === 0) return undefined;
  const explicitBuiltIn = inputs.find((d) => {
    const label = (d.label ?? '').trim();
    return label.length > 0 && BUILTIN_MIC_LABEL_RE.test(label) && !HEADSET_OR_BT_MIC_LABEL_RE.test(label);
  });
  if (explicitBuiltIn) return explicitBuiltIn.deviceId;
  const hasHeadset = inputs.some((d) => HEADSET_OR_BT_MIC_LABEL_RE.test(d.label ?? ''));
  if (hasHeadset) {
    const nonHeadset = inputs.find((d) => {
      const label = (d.label ?? '').trim();
      return label.length > 0 && !HEADSET_OR_BT_MIC_LABEL_RE.test(label);
    });
    if (nonHeadset) return nonHeadset.deviceId;
  }
  return undefined;
}

function normalizePcAppMicUid(raw: unknown): string {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'auto';
}

async function refreshPreferredBuiltInMicDeviceId(
  expectedEpoch = _micDeviceCacheEpoch,
  knownPcUid?: string,
  expectedEnumEpoch = _micDeviceEnumEpoch,
): Promise<string | undefined> {
  const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  attachMicDeviceChangeListener(mediaDevices);
  const canCommit = () => expectedEpoch === _micDeviceCacheEpoch && expectedEnumEpoch === _micDeviceEnumEpoch;
  if (isPcAppDesktop()) {
    const voice = getPcAppBridge()?.voice;
    const readSelected = voice?.getInputDevice ?? voice?.getSelectedInputDevice;
    if (!readSelected || !mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') {
      if (canCommit()) {
        _resolvedPcAppMicUid = knownPcUid ?? 'auto';
        _preferredBuiltInMicDeviceId = null;
        _micDeviceResolvedEpoch = expectedEpoch;
        _micDeviceResolvedAt = Date.now();
      }
      return undefined;
    }
    try {
      const selectedUid = knownPcUid !== undefined
        ? knownPcUid
        : normalizePcAppMicUid(await readSelected());
      if (selectedUid === 'auto') {
        if (canCommit()) {
          _resolvedPcAppMicUid = 'auto';
          _preferredBuiltInMicDeviceId = null;
          _micDeviceResolvedEpoch = expectedEpoch;
          _micDeviceResolvedAt = Date.now();
        }
        return undefined;
      }
      const [pcDevices, devices] = await Promise.all([
        voice?.getInputDevices ? voice.getInputDevices().catch(() => []) : Promise.resolve([]),
        mediaDevices.enumerateDevices(),
      ]);
      const matched = Array.isArray(devices)
        ? matchPcAppMicDeviceId(selectedUid, Array.isArray(pcDevices) ? pcDevices : [], devices)
        : undefined;
      if (canCommit()) {
        _resolvedPcAppMicUid = selectedUid;
        _preferredBuiltInMicDeviceId = matched ?? null;
        _micDeviceResolvedEpoch = expectedEpoch;
        _micDeviceResolvedAt = Date.now();
        return matched;
      }
      return undefined;
    } catch {
      if (canCommit()) {
        _resolvedPcAppMicUid = knownPcUid ?? null;
        _preferredBuiltInMicDeviceId = null;
        _micDeviceResolvedEpoch = expectedEpoch;
        _micDeviceResolvedAt = 0;
      }
      return undefined;
    }
  }
  if (isDesktopMicEnvironment()) {
    // Desktop browsers must follow the OS default input (never force a clamshell-muted built-in mic).
    if (canCommit()) {
      _preferredBuiltInMicDeviceId = null;
      _micDeviceResolvedEpoch = expectedEpoch;
    }
    return undefined;
  }
  if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') return undefined;
  try {
    const devices = await mediaDevices.enumerateDevices();
    const selected = Array.isArray(devices) ? selectPreferredBuiltInMicDeviceId(devices) : undefined;
    if (canCommit()) {
      _preferredBuiltInMicDeviceId = selected ?? null;
      _micDeviceResolvedEpoch = expectedEpoch;
      return selected;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type PcAppMicSelectionState = 'auto' | 'explicit' | 'unknown';

async function ensureRemoteMicDeviceResolved(
  timeoutMs?: number,
): Promise<{ deviceId: string | undefined; epoch: number; pcUid: string | null; selectionState: PcAppMicSelectionState }> {
  if (!isPcAppDesktop()) {
    if (_preferredBuiltInMicDeviceId === null) {
      void refreshPreferredBuiltInMicDeviceId();
    }
    return { deviceId: _preferredBuiltInMicDeviceId ?? undefined, epoch: _micDeviceCacheEpoch, pcUid: 'auto', selectionState: 'auto' };
  }
  let observedUid: string | null = null;
  let observedState: PcAppMicSelectionState = 'unknown';
  let observedEpoch: number | null = null;
  let observedEnumEpoch: number | null = null;
  const resolveLoop = async (): Promise<{ deviceId: string | undefined; epoch: number; pcUid: string | null; selectionState: PcAppMicSelectionState }> => {
    while (true) {
      while (_pendingMicDeviceWrite) {
        await _pendingMicDeviceWrite;
      }
      const epoch = _micDeviceCacheEpoch;
      const enumEpoch = _micDeviceEnumEpoch;
      const voice = getPcAppBridge()?.voice;
      const readSelected = voice?.getInputDevice ?? voice?.getSelectedInputDevice;
      let liveUid: string;
      if (!readSelected) {
        liveUid = 'auto';
      } else {
        try {
          liveUid = normalizePcAppMicUid(await readSelected());
        } catch {
          return { deviceId: undefined, epoch, pcUid: null, selectionState: 'unknown' };
        }
      }
      if (epoch !== _micDeviceCacheEpoch || enumEpoch !== _micDeviceEnumEpoch || _pendingMicDeviceWrite) {
        continue;
      }
      observedUid = liveUid;
      observedState = liveUid === 'auto' ? 'auto' : 'explicit';
      observedEpoch = epoch;
      observedEnumEpoch = enumEpoch;
      if (_resolvedPcAppMicUid !== null && _resolvedPcAppMicUid !== liveUid) {
        _unhealthyMicDeviceUntil.clear();
        _micDeviceResolvedAt = 0;
      }
      const unmatchedStillFresh = _preferredBuiltInMicDeviceId === null
        && _micDeviceResolvedAt > 0
        && (Date.now() - _micDeviceResolvedAt) < REMOTE_MIC_UNMATCHED_CACHE_TTL_MS;
      if (
        _micDeviceResolvedEpoch === epoch
        && _resolvedPcAppMicUid === liveUid
        && (liveUid === 'auto' || _preferredBuiltInMicDeviceId !== null || unmatchedStillFresh)
      ) {
        const cached = _preferredBuiltInMicDeviceId ?? undefined;
        // Explicit user-selected hardware devices must always be retried on a fresh manual start.
        return {
          deviceId: (liveUid !== 'auto' || !isMicDeviceUnhealthy(cached)) ? cached : undefined,
          epoch,
          pcUid: liveUid,
          selectionState: observedState,
        };
      }
      let inflight = _inFlightMicDeviceRefresh;
      if (!inflight || inflight.epoch !== epoch || inflight.enumEpoch !== enumEpoch || inflight.uid !== liveUid) {
        const promise = refreshPreferredBuiltInMicDeviceId(epoch, liveUid, enumEpoch).finally(() => {
          if (_inFlightMicDeviceRefresh?.promise === promise) {
            _inFlightMicDeviceRefresh = null;
          }
        });
        inflight = { epoch, enumEpoch, uid: liveUid, promise };
        _inFlightMicDeviceRefresh = inflight;
      }
      const resolved = await inflight.promise;
      if (
        epoch === _micDeviceCacheEpoch
        && enumEpoch === _micDeviceEnumEpoch
        && !_pendingMicDeviceWrite
        && _resolvedPcAppMicUid === liveUid
      ) {
        return {
          deviceId: (liveUid !== 'auto' || !isMicDeviceUnhealthy(resolved)) ? resolved : undefined,
          epoch,
          pcUid: liveUid,
          selectionState: observedState,
        };
      }
    }
  };
  const resolution = resolveLoop();
  if (timeoutMs === undefined || timeoutMs <= 0) {
    return resolution;
  }
  void resolution.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      resolution,
      new Promise<{ deviceId: string | undefined; epoch: number; pcUid: string | null; selectionState: PcAppMicSelectionState }>((resolve) => {
        timer = setTimeout(() => {
          if (
            !_pendingMicDeviceWrite
            && observedState !== 'unknown'
            && observedEpoch === _micDeviceCacheEpoch
            && observedEnumEpoch === _micDeviceEnumEpoch
          ) {
            resolve({ deviceId: undefined, epoch: observedEpoch, pcUid: observedUid, selectionState: observedState });
            return;
          }
          resolve({ deviceId: undefined, epoch: _micDeviceCacheEpoch, pcUid: null, selectionState: 'unknown' });
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function buildMicConstraints(deviceId?: string | null, exact = false): MediaTrackConstraints {
  return deviceId
    ? { ...REMOTE_MIC_AUDIO_CONSTRAINTS, deviceId: exact ? { exact: deviceId } : { ideal: deviceId } }
    : REMOTE_MIC_AUDIO_CONSTRAINTS;
}

export function decodeBase64ToInt16Pcm(pcmBase64: string): Int16Array {
  if (!pcmBase64) return new Int16Array(0);
  const binary = atob(pcmBase64);
  const len = Math.floor(binary.length / 2);
  const bytes = new Uint8Array(len * 2);
  for (let i = 0; i < len * 2; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const out = new Int16Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = view.getInt16(i * 2, true);
  }
  return out;
}

function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new NativeRawPcmTimeoutError(timeoutMessage));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function startNativeRawPcmCaptureWithTimeout(
  nativeState: NativeCaptureState,
  onChunk: (ev: StreamingSpeechRawPcmEvent) => void,
  shouldStart: () => boolean,
  allowPrompt: boolean,
): Promise<boolean> {
  if (isPendingRemoteNativeMicRelease()) {
    await awaitPendingRemoteNativeMicRelease();
  }
  if (!shouldStart()) return false;
  const { bridge } = nativeState;
  const mayPromptNative = allowPrompt && !isNativeRawPcmPermissionKnownGranted();
  nativeState.promptCheckPending = mayPromptNative;
  try {
    if (!allowPrompt && supportsNativeRawPcmStartWithoutPrompt(bridge)) {
      // Register on the native bridge before starting, without waiting for the
      // listener handle acknowledgement to come back to JavaScript.
      const listener = bridge.addListener(STREAMING_SPEECH_RAW_PCM_EVENT, onChunk);
      nativeState.listenerPromise = listener;
      nativeState.startInvoked = true;
      const start = bridge.startRawPcmCaptureWithoutPrompt!({ captureToken: nativeState.captureToken });
      const [, startResult] = await withBoundedTimeout(
        Promise.all([listener, start]),
        REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS,
        NATIVE_RAW_PCM_START_TIMEOUT_ERROR,
      );
      if (
        startResult
        && typeof startResult === 'object'
        && typeof startResult.owner === 'number'
        && Number.isFinite(startResult.owner)
      ) {
        nativeState.nativeOwner = startResult.owner;
        if (startResult.owner > _highestObservedNativeRawPcmOwner) {
          _highestObservedNativeRawPcmOwner = startResult.owner;
        }
      }
      const promptMs = (startResult as { permissionPromptMs?: unknown } | void)?.permissionPromptMs;
      if (typeof promptMs === 'number' && Number.isFinite(promptMs) && promptMs > 0) {
        nativeState.permissionPromptMs = promptMs;
      }
      return true;
    }
    if (!allowPrompt && typeof bridge.checkPermissions === 'function') {
      const checked = await withBoundedTimeout(
        bridge.checkPermissions(),
        REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS,
        NATIVE_RAW_PCM_START_TIMEOUT_ERROR,
      );
      if (!shouldStart()) return false;
      if (checked?.speechRecognition !== 'granted') {
        markNativeRawPcmPermissionKnownGranted(false);
        throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
      }
    }
    if (!shouldStart()) return false;
    const listenerP = nativeState.bridge.addListener(STREAMING_SPEECH_RAW_PCM_EVENT, onChunk);
    nativeState.listenerPromise = listenerP;
    await withBoundedTimeout(
      listenerP,
      REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS,
      NATIVE_RAW_PCM_START_TIMEOUT_ERROR,
    );
    if (!shouldStart()) return false;
    nativeState.startInvoked = true;
    const startResult = await withBoundedTimeout(
      nativeState.bridge.startRawPcmCapture({ captureToken: nativeState.captureToken }),
      REMOTE_VOICE_NATIVE_CAPTURE_START_TIMEOUT_MS,
      NATIVE_RAW_PCM_START_TIMEOUT_ERROR,
    );
    if (
      startResult
      && typeof startResult === 'object'
      && typeof startResult.owner === 'number'
      && Number.isFinite(startResult.owner)
    ) {
      nativeState.nativeOwner = startResult.owner;
      if (startResult.owner > _highestObservedNativeRawPcmOwner) {
        _highestObservedNativeRawPcmOwner = startResult.owner;
      }
    }
    const promptMs = (startResult as { permissionPromptMs?: unknown } | void)?.permissionPromptMs;
    if (typeof promptMs === 'number' && Number.isFinite(promptMs) && promptMs > 0) {
      nativeState.permissionPromptMs = promptMs;
    }
    return true;
  } finally {
    nativeState.promptCheckPending = false;
    nativeState.startSettled = true;
  }
}

function removeNativeListener(listenerPromise: Promise<{ remove: () => Promise<void> }> | null): void {
  if (!listenerPromise) return;
  void listenerPromise.then((handle) => handle?.remove?.()).catch(() => {});
}

async function teardownNativeCapture(
  native: NativeCaptureState,
  awaitStop: boolean,
  forceLateStopAfterPending = false,
): Promise<void> {
  const isSupersededAttempt =
    native.attemptSeq !== undefined && _nativeRawPcmAttemptSeq !== native.attemptSeq;
  if (native.stopped) {
    if (forceLateStopAfterPending && !isSupersededAttempt) {
      native.stopDispatched = true;
      await invokeTrackedNativeRawPcmStop(native.bridge);
    }
    return;
  }
  if (native.drainingStop) {
    if (!awaitStop) {
      native.stopped = true;
      native.drainingStop = false;
      const listenerPromise = native.listenerPromise;
      native.listenerPromise = null;
      removeNativeListener(listenerPromise);
    }
    return;
  }
  if (isSupersededAttempt) {
    native.stopped = true;
    const listenerPromise = native.listenerPromise;
    native.listenerPromise = null;
    removeNativeListener(listenerPromise);
    return;
  }
  if (awaitStop) {
    native.drainingStop = true;
    native.stopDispatched = true;
    if (!native.startInvoked) {
      native.stopBeforeStartInvoked = true;
    }
    await invokeTrackedNativeRawPcmStop(native.bridge);
    await Promise.resolve();
    native.drainingStop = false;
    native.stopped = true;
    const listenerPromise = native.listenerPromise;
    native.listenerPromise = null;
    if (listenerPromise) {
      try {
        const handle = await withBoundedTimeout(
          listenerPromise,
          REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS,
          'native_raw_pcm_listener_timeout',
        );
        await withBoundedTimeout(
          handle?.remove?.() ?? Promise.resolve(),
          REMOTE_VOICE_NATIVE_CAPTURE_STOP_TIMEOUT_MS,
          'native_raw_pcm_listener_remove_timeout',
        );
      } catch { /* ignore */ }
    }
    return;
  }
  native.stopped = true;
  const listenerPromise = native.listenerPromise;
  native.listenerPromise = null;
  removeNativeListener(listenerPromise);
  native.stopDispatched = true;
  if (!native.startInvoked) {
    native.stopBeforeStartInvoked = true;
  }
  await invokeTrackedNativeRawPcmStop(native.bridge);
}

function getAudioContextConstructor(): (new (options?: AudioContextOptions) => AudioContext) | null {
  return (globalThis as { AudioContext?: new (options?: AudioContextOptions) => AudioContext; webkitAudioContext?: new (options?: AudioContextOptions) => AudioContext }).AudioContext
    || (globalThis as { webkitAudioContext?: new (options?: AudioContextOptions) => AudioContext }).webkitAudioContext
    || null;
}

function isMicPermissionDeniedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && /permission|notallowed/i.test(message);
}

export function formatMicCaptureErrorReason(err: unknown): string {
  if (err && typeof err === 'object') {
    const rawName = (err as { name?: unknown }).name;
    const rawMessage = (err as { message?: unknown }).message;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    const message = typeof rawMessage === 'string' ? rawMessage.trim() : '';
    if (name && name !== 'Error') {
      if (!message || message === name || message.startsWith(`${name}:`)) {
        return message || name;
      }
      return `${name}: ${message}`;
    }
    if (message) return message;
  }
  return 'mic_unavailable';
}

export async function acquireRemoteMicStream(
  mediaDevices: Pick<MediaDevices, 'getUserMedia'>,
  deviceId?: string | null,
  canRetry: () => boolean = () => true,
  allowUnconstrainedFallback = true,
  exactDeviceId = false,
): Promise<MediaStream> {
  try {
    return await mediaDevices.getUserMedia({ audio: buildMicConstraints(deviceId, exactDeviceId) });
  } catch (err) {
    if (!allowUnconstrainedFallback || isMicPermissionDeniedError(err) || !canRetry()) {
      throw err;
    }
    return mediaDevices.getUserMedia({ audio: true });
  }
}

function stopMediaStreamTracks(micStream: MediaStream | null | undefined): void {
  if (!micStream) return;
  try {
    micStream.getTracks().forEach((t) => t.stop());
  } catch { /* ignore */ }
}

function teardownRemoteAudioGraph(
  graph: RemoteAudioGraph,
  flushResampler: boolean,
  onFlushSamples?: (samples: Int16Array) => void,
): void {
  graph.cleanupStartupWatchdog?.();
  graph.cleanupStartupWatchdog = undefined;
  if (graph.resampler) {
    if (flushResampler) {
      onFlushSamples?.(graph.resampler.flush());
    }
    graph.resampler = null;
  }
  try {
    graph.processorNode.onaudioprocess = null;
    graph.processorNode.disconnect();
  } catch { /* ignore */ }
  try { graph.sourceNode.disconnect(); } catch { /* ignore */ }
  try { graph.gainNode.disconnect(); } catch { /* ignore */ }
  try { void graph.audioCtx.close(); } catch { /* ignore */ }
  stopMediaStreamTracks(graph.stream);
}

interface RemoteAudioStartupWatchdog {
  timeoutMs: number;
  onStalled: (reason: 'zero_callbacks' | 'track_ended') => void;
}

function buildRemoteAudioGraph(
  AC: new (options?: AudioContextOptions) => AudioContext,
  micStream: MediaStream,
  sink: AudioFrameSink,
  startupWatchdog?: RemoteAudioStartupWatchdog,
): RemoteAudioGraph {
  let ctx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let gainNode: GainNode | null = null;
  let cleanupWatchdog: (() => void) | undefined;
  try {
    try {
      ctx = new AC({ sampleRate: REMOTE_VOICE_SAMPLE_RATE });
    } catch {
      ctx = new AC();
    }
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      void ctx.resume().catch(() => {});
    }
    const sourceRate = ctx.sampleRate || REMOTE_VOICE_SAMPLE_RATE;
    const bufferSize = sourceRate <= 24_000 ? 1024 : 2048;
    const resampler = new StreamingPcmResampler(sourceRate, REMOTE_VOICE_SAMPLE_RATE);
    sourceNode = ctx.createMediaStreamSource(micStream);
    processorNode = ctx.createScriptProcessor(bufferSize, 1, 1);
    gainNode = ctx.createGain();
    gainNode.gain.value = 0;

    const graph: RemoteAudioGraph = {
      stream: micStream,
      audioCtx: ctx,
      sourceNode,
      processorNode,
      gainNode,
      resampler,
    };

    let sawAudioProcess = false;
    if (startupWatchdog) {
      let cleaned = false;
      let stalled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const tracks = typeof micStream.getAudioTracks === 'function'
        ? micStream.getAudioTracks()
        : (typeof micStream.getTracks === 'function' ? micStream.getTracks() : []);
      const onTrackEnded = () => {
        triggerStall('track_ended');
      };
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        for (const track of tracks) {
          try { track.removeEventListener?.('ended', onTrackEnded); } catch { /* ignore */ }
        }
      };
      const triggerStall = (reason: 'zero_callbacks' | 'track_ended') => {
        if (cleaned || stalled || sawAudioProcess || !sink.active) return;
        stalled = true;
        cleanup();
        startupWatchdog.onStalled(reason);
      };
      for (const track of tracks) {
        try { track.addEventListener?.('ended', onTrackEnded); } catch { /* ignore */ }
      }
      if (tracks.some((track) => track.readyState === 'ended')) {
        queueMicrotask(() => triggerStall('track_ended'));
      } else {
        timer = setTimeout(() => triggerStall('zero_callbacks'), startupWatchdog.timeoutMs);
      }
      cleanupWatchdog = cleanup;
      graph.cleanupStartupWatchdog = cleanup;
    }

    processorNode.onaudioprocess = (ev: AudioProcessingEvent) => {
      if (!sink.active) return;
      if (!sawAudioProcess) {
        sawAudioProcess = true;
        cleanupWatchdog?.();
      }
      const input = ev.inputBuffer.getChannelData(0);
      let sum = 0;
      for (let i = 0; i < input.length; i += 1) {
        const s = input[i]!;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / Math.max(1, input.length));
      const level = Math.min(1, rms * 3);
      const samples = graph.resampler ? graph.resampler.push(input) : new Int16Array(0);
      sink.onFrame(level, samples);
    };

    sourceNode.connect(processorNode);
    processorNode.connect(gainNode);
    gainNode.connect(ctx.destination);
    return graph;
  } catch (err) {
    cleanupWatchdog?.();
    try {
      if (processorNode) {
        processorNode.onaudioprocess = null;
        processorNode.disconnect();
      }
    } catch { /* ignore */ }
    try { sourceNode?.disconnect(); } catch { /* ignore */ }
    try { gainNode?.disconnect(); } catch { /* ignore */ }
    try { if (ctx) void ctx.close(); } catch { /* ignore */ }
    stopMediaStreamTracks(micStream);
    throw err;
  }
}

/**
 * Quietly query microphone permission via the Permissions API without prompting.
 * Caches known-granted state so `primeRemoteVoiceCapture()` can start zero-delay
 * pre-roll capture on `pointerdown` without ever risking an unexpected prompt on taps.
 */
function refreshWebMicPermissionFromQuery(expectedEpoch = _webMicPermissionEpoch): Promise<void> {
  try {
    const permissions = typeof navigator !== 'undefined' ? navigator.permissions : undefined;
    const query = permissions?.query;
    if (permissions && typeof query === 'function') {
      return Promise.resolve(query.call(permissions, { name: 'microphone' as PermissionName }))
        .then((status) => {
          if (expectedEpoch !== _webMicPermissionEpoch) return;
          if (status) {
            syncObservedWebPermissionStatus(status);
          }
        })
        .catch(() => {
          // Ignore unsupported Permissions API queries (fail closed until affirmative live grant).
        });
    }
  } catch {
    // Ignore synchronous Permissions API query throws (fail closed until affirmative live grant).
  }
  return Promise.resolve();
}

export async function probeRemoteMicPermission(options?: { forceRefresh?: boolean }): Promise<void> {
  if (options?.forceRefresh) {
    _nativeRawPcmPermissionKnownGranted = null;
    _nativeRawPcmPermissionCheckedAt = 0;
    _webMicPermissionKnownGranted = null;
    _webMicPermissionCheckedAt = 0;
    _inFlightRemoteMicProbe = null;
  } else if (_inFlightRemoteMicProbe) {
    return _inFlightRemoteMicProbe;
  }

  const nativeProbeEpoch = ++_nativeMicPermissionEpoch;
  const webProbeEpoch = ++_webMicPermissionEpoch;
  const nativeCapture = getNativeRawPcmCapture();
  const nativeProbe = nativeCapture?.checkPermissions
    ? nativeCapture.checkPermissions()
        .then((status) => {
          if (nativeProbeEpoch !== _nativeMicPermissionEpoch) return;
          if (status?.speechRecognition === 'granted') {
            _nativeRawPcmPermissionKnownGranted = true;
            _nativeRawPcmPermissionCheckedAt = Date.now();
            notifyRemoteMicPermissionChanged();
          } else if (
            status?.speechRecognition === 'denied'
            || status?.speechRecognition === 'prompt'
            || status?.speechRecognition === 'prompt-with-rationale'
          ) {
            _nativeRawPcmPermissionKnownGranted = false;
            _nativeRawPcmPermissionCheckedAt = 0;
          }
        })
        .catch(() => {})
    : Promise.resolve();

  const webProbe = refreshWebMicPermissionFromQuery(webProbeEpoch);

  let probePromise!: Promise<void>;
  probePromise = (async () => {
    try {
      await Promise.all([nativeProbe, webProbe]);
      if (isPcAppDesktop()) {
        await ensureRemoteMicDeviceResolved();
      } else {
        await refreshPreferredBuiltInMicDeviceId();
      }
    } finally {
      if (_inFlightRemoteMicProbe === probePromise) {
        _inFlightRemoteMicProbe = null;
      }
    }
  })();
  _inFlightRemoteMicProbe = probePromise;
  return probePromise;
}

/**
 * Start local PCM pre-roll capture for shared/remote voice.
 * By default (`allowPrompt: false`, used on `pointerdown`), only starts when the active
 * route's mic permission is already known granted so taps never trigger OS permission dialogs.
 * With `allowPrompt: true` (used after hold activation), starts local capture immediately
 * while WS/route setup proceeds in parallel, emitting `onCaptureStarted` and `onLevel`.
 */
export function primeRemoteVoiceCapture(options?: PrimeRemoteVoiceCaptureOptions): boolean {
  const allowPrompt = options?.allowPrompt === true;
  const webOnly = options?.captureMode === 'web_only';
  const nativeCapture = webOnly ? null : getNativeRawPcmCapture();
  const nav = typeof navigator !== 'undefined' ? navigator : undefined;
  const AC = getAudioContextConstructor();
  const canWebAudio = Boolean(nav?.mediaDevices?.getUserMedia && AC);
  const nativeKnownGranted = nativeCapture ? isNativeRawPcmPermissionKnownGranted() : false;
  const webKnownGranted = canWebAudio && isWebMicPermissionAffirmativelyGranted();
  if (webOnly) {
    if (!canWebAudio) return false;
    if (!allowPrompt && !webKnownGranted) return false;
  } else {
    if (!nativeCapture && !canWebAudio) return false;
    if (!allowPrompt) {
      if (nativeCapture) {
        if (!nativeKnownGranted) return false;
      } else if (!webKnownGranted) {
        return false;
      }
    }
  }

  if (_primedCapture && !_primedCapture.cancelled && !_primedCapture.adopted) {
    if (_primedCapture.failedReason === null && !_primedCapture.stopOnReady && !_primedCapture.captureEnded) {
      if (options?.ownerToken !== undefined) _primedCapture.ownerToken = options.ownerToken;
      if (options?.onCaptureStarted) _primedCapture.onCaptureStarted = options.onCaptureStarted;
      if (options?.onLevel) _primedCapture.onLevel = options.onLevel;
      if (options?.onValidAudioFrame) _primedCapture.onValidAudioFrame = options.onValidAudioFrame;
      if (options?.onPermissionPromptSettled) _primedCapture.onPermissionPromptSettled = options.onPermissionPromptSettled;
      if (options?.onError) _primedCapture.onError = options.onError;
      if (_primedCapture.captureReady) {
        _primedCapture.onCaptureStarted?.();
        if (_primedCapture.hasLevel) {
          _primedCapture.onLevel?.(_primedCapture.lastLevel);
        }
      }
      return true;
    }
    _primedCapture = null;
  }

  const enqueuePrimeSamples = (samples: Int16Array) => {
    if (samples.length === 0) return;
    for (let i = 0; i < samples.length; i += 1) {
      prime.pcmQueue.push(samples[i]!);
    }
    if (prime.pcmQueue.length > MAX_PRE_READY_PCM_SAMPLES) {
      prime.pcmQueue.splice(0, prime.pcmQueue.length - MAX_PRE_READY_PCM_SAMPLES);
    }
  };

  let primeFirstValidFrameReported = false;
  let primePromptMs = 0;

  const sink: AudioFrameSink = {
    active: true,
    onFrame: (level, samples) => {
      prime.lastLevel = level;
      prime.hasLevel = true;
      if (!primeFirstValidFrameReported && hasNonZeroInt16Sample(samples)) {
        primeFirstValidFrameReported = true;
        prime.firstValidFrameReported = true;
        const backend = prime.webAttempted ? 'remote_web_audio' : 'remote_native_raw_pcm';
        const promptMs = backend === 'remote_native_raw_pcm'
          ? (prime.native?.permissionPromptMs ?? 0)
          : primePromptMs;
        const permissionPromptPending = backend === 'remote_native_raw_pcm' && Boolean(prime.native?.promptCheckPending);
        prime.onValidAudioFrame?.({
          backend,
          ...(promptMs > 0 ? { permissionPromptMs: promptMs } : {}),
          ...(permissionPromptPending ? { permissionPromptPending: true } : {}),
        });
      }
      if (!prime.adopted) {
        prime.onLevel?.(level);
      }
      enqueuePrimeSamples(samples);
    },
  };

  const prime: PrimedRemoteVoiceCapture = {
    ownerToken: options?.ownerToken ?? Symbol('remote-voice-prime'),
    cancelled: false,
    adopted: false,
    stopOnReady: false,
    captureEnded: false,
    captureReady: false,
    finishPromise: null,
    failedReason: null,
    failedPermission: false,
    webAttempted: false,
    micDeviceEpoch: null,
    graph: null,
    native: nativeCapture
      ? createNativeCaptureState(nativeCapture)
      : null,
    pcmQueue: [],
    hasLevel: false,
    lastLevel: 0,
    firstValidFrameReported: false,
    sink,
    onCaptureStarted: options?.onCaptureStarted ?? null,
    onLevel: options?.onLevel ?? null,
    onValidAudioFrame: options?.onValidAudioFrame ?? null,
    onPermissionPromptSettled: options?.onPermissionPromptSettled ?? null,
    onError: options?.onError ?? null,
    onAdoptedReady: null,
    onAdoptedError: null,
    fallbackGraphPending: false,
    isFallbackTargetActive: null,
    clearFallbackGraph: null,
    onFallbackGraphReady: null,
    onFallbackGraphError: null,
    micPromise: Promise.resolve(null),
  };
  _primedCapture = prime;

  const startWebPrime = (): Promise<MediaStream | null> => {
    const startWithAcquiredMic = (): Promise<MediaStream | null> => {
      if (prime.cancelled || prime.stopOnReady) {
        return Promise.resolve(null);
      }
      const acquireWithDevice = (
        deviceId: string | null,
        epoch: number,
        selectedPcUid: string | null,
        selectionState: PcAppMicSelectionState,
      ): Promise<MediaStream | null> => {
        if (prime.cancelled || prime.stopOnReady) {
          return Promise.resolve(null);
        }
        if (isPcAppDesktop() && epoch !== _micDeviceCacheEpoch) {
          return startWithAcquiredMic();
        }
        if (isPcAppDesktop() && selectionState === 'unknown') {
          prime.webAttempted = true;
          return Promise.reject(new Error('mic_selection_unavailable'));
        }
        const isExplicitPcMic = isPcAppDesktop() && selectionState === 'explicit' && Boolean(selectedPcUid);
        const isActive = () => !prime.cancelled && !prime.stopOnReady && (!isPcAppDesktop() || epoch === _micDeviceCacheEpoch);
        const allowUnconstrainedFallback = !isExplicitPcMic;
        prime.micDeviceEpoch = epoch;
        prime.webAttempted = true;
        const mayPromptWeb = _observedWebPermissionStatus?.state === 'prompt' && typeof performance !== 'undefined';
        const webPromptStart = mayPromptWeb ? performance.now() : 0;
        const onAcquired = (acquired: MediaStream, effectiveDeviceId: string | null): MediaStream | null => {
            if (mayPromptWeb && typeof performance !== 'undefined') {
              primePromptMs += Math.max(0, performance.now() - webPromptStart);
            }
            recordRuntimeWebCaptureSuccess();
            void refreshWebMicPermissionFromQuery();
            if (!isPcAppDesktop() && _preferredBuiltInMicDeviceId === null) {
              void refreshPreferredBuiltInMicDeviceId();
            }
            if (prime.cancelled) {
              stopMediaStreamTracks(acquired);
              return null;
            }
            if (isPcAppDesktop() && epoch !== _micDeviceCacheEpoch) {
              stopMediaStreamTracks(acquired);
              if (prime.stopOnReady) {
                prime.sink.active = false;
                prime.captureEnded = true;
                prime.captureReady = true;
                if (prime.adopted) {
                  prime.onAdoptedReady?.(prime);
                }
                return null;
              }
              if (!prime.cancelled) {
                throw new Error('mic_selection_unavailable');
              }
              return null;
            }
            if (prime.stopOnReady) {
              stopMediaStreamTracks(acquired);
              prime.sink.active = false;
              prime.captureEnded = true;
              prime.captureReady = true;
              if (prime.adopted) {
                prime.onAdoptedReady?.(prime);
              }
              return null;
            }
            const usedDirectFallback = isExplicitPcMic && deviceId === null;
            let audioGraph!: RemoteAudioGraph;
            const handleGraphFailure = (reason: string, permissionDenied: boolean) => {
              if (prime.adopted) {
                prime.onFallbackGraphError?.(reason);
              } else {
                prime.failedReason = reason;
                prime.failedPermission = permissionDenied;
                if (_primedCapture === prime) {
                  _primedCapture = null;
                }
                prime.onError?.(reason, permissionDenied);
              }
            };
            const startupWatchdog: RemoteAudioStartupWatchdog | undefined = effectiveDeviceId !== null
              ? {
                  timeoutMs: REMOTE_MIC_STARTUP_WATCHDOG_MS,
                  onStalled: () => {
                    const isSessionActive = () => prime.adopted
                      ? Boolean(prime.isFallbackTargetActive?.(null))
                      : (
                          !prime.cancelled
                          && !prime.stopOnReady
                          && !prime.captureEnded
                          && prime.sink.active
                        );
                    const isEpochCurrent = () => !isPcAppDesktop() || epoch === _micDeviceCacheEpoch;
                    const isStillActive = () => isSessionActive() && isEpochCurrent();
                    const matchesStalled = prime.adopted
                      ? Boolean(prime.isFallbackTargetActive?.(audioGraph))
                      : (isSessionActive() && prime.graph === audioGraph);
                    if (!matchesStalled) return;
                    if (!isEpochCurrent()) {
                      if (prime.adopted) {
                        prime.clearFallbackGraph?.(audioGraph);
                      } else if (prime.graph === audioGraph) {
                        prime.graph = null;
                      }
                      teardownRemoteAudioGraph(audioGraph, false);
                      handleGraphFailure('mic_selection_unavailable', false);
                      return;
                    }
                    markMicDeviceUnhealthy(effectiveDeviceId);
                    if (prime.adopted) {
                      prime.clearFallbackGraph?.(audioGraph);
                    } else if (prime.graph === audioGraph) {
                      prime.graph = null;
                    }
                    teardownRemoteAudioGraph(audioGraph, false);
                    if (usedDirectFallback) {
                      handleGraphFailure(`mic_stalled:${effectiveDeviceId}`, false);
                      return;
                    }
                    const attemptedFallbackIds = new Set<string>([effectiveDeviceId]);
                    const runPrimeFallbackAttempt = (stalledId: string, sameNamePhysicalOnly: boolean): void => {
                      attemptedFallbackIds.add(stalledId);
                      prime.fallbackGraphPending = true;
                      void acquireStalledMicFallbackStream(
                        nav!.mediaDevices,
                        stalledId,
                        selectedPcUid,
                        isStillActive,
                        attemptedFallbackIds,
                        sameNamePhysicalOnly,
                      )
                        .then(({ stream: fallbackStream, deviceId: fallbackDeviceId }) => {
                          if (!isStillActive()) {
                            stopMediaStreamTracks(fallbackStream);
                            prime.fallbackGraphPending = false;
                            if (isSessionActive() && !isEpochCurrent()) {
                              handleGraphFailure('mic_selection_unavailable', false);
                            }
                            return;
                          }
                          let fallbackGraph!: RemoteAudioGraph;
                          const fallbackWatchdog: RemoteAudioStartupWatchdog | undefined = fallbackDeviceId !== null
                            ? {
                                timeoutMs: REMOTE_MIC_STARTUP_WATCHDOG_MS,
                                onStalled: () => {
                                  const matchesFallback = prime.adopted
                                    ? Boolean(prime.isFallbackTargetActive?.(fallbackGraph))
                                    : (isSessionActive() && prime.graph === fallbackGraph);
                                  if (!matchesFallback) return;
                                  if (!isEpochCurrent()) {
                                    if (prime.adopted) {
                                      prime.clearFallbackGraph?.(fallbackGraph);
                                    } else if (prime.graph === fallbackGraph) {
                                      prime.graph = null;
                                    }
                                    teardownRemoteAudioGraph(fallbackGraph, false);
                                    handleGraphFailure('mic_selection_unavailable', false);
                                    return;
                                  }
                                  markMicDeviceUnhealthy(fallbackDeviceId);
                                  attemptedFallbackIds.add(fallbackDeviceId);
                                  if (prime.adopted) {
                                    prime.clearFallbackGraph?.(fallbackGraph);
                                  } else if (prime.graph === fallbackGraph) {
                                    prime.graph = null;
                                  }
                                  teardownRemoteAudioGraph(fallbackGraph, false);
                                  if (
                                    attemptedFallbackIds.size < MAX_MIC_FALLBACK_ATTEMPTS
                                    && (stalledId === 'default' || sameNamePhysicalOnly)
                                  ) {
                                    runPrimeFallbackAttempt(fallbackDeviceId, true);
                                    return;
                                  }
                                  handleGraphFailure(`mic_stalled:${fallbackDeviceId}`, false);
                                },
                              }
                            : undefined;
                          fallbackGraph = buildRemoteAudioGraph(AC!, fallbackStream, prime.sink, fallbackWatchdog);
                          if (prime.adopted) {
                            const accepted = prime.onFallbackGraphReady?.(fallbackGraph) ?? false;
                            if (!accepted) {
                              teardownRemoteAudioGraph(fallbackGraph, false);
                            }
                          } else {
                            prime.graph = fallbackGraph;
                          }
                          prime.fallbackGraphPending = false;
                        })
                        .catch((err) => {
                          prime.fallbackGraphPending = false;
                          if (isSessionActive() && !isEpochCurrent()) {
                            handleGraphFailure('mic_selection_unavailable', false);
                            return;
                          }
                          if (!isStillActive()) return;
                          const permissionDenied = isMicPermissionDeniedError(err);
                          if (permissionDenied) {
                            markWebMicPermissionKnownGranted(false);
                          }
                          handleGraphFailure(formatMicCaptureErrorReason(err), permissionDenied);
                        });
                    };
                    runPrimeFallbackAttempt(effectiveDeviceId, false);
                  },
                }
              : undefined;
            audioGraph = buildRemoteAudioGraph(AC!, acquired, prime.sink, startupWatchdog);
            prime.graph = audioGraph;
            prime.captureReady = true;
            if (prime.adopted) {
              prime.onAdoptedReady?.(prime);
            } else {
              prime.onCaptureStarted?.();
              if (prime.hasLevel) {
                prime.onLevel?.(prime.lastLevel);
              }
            }
            return acquired;
        };
        if (isExplicitPcMic && deviceId === null) {
          return acquireStalledMicFallbackStream(nav!.mediaDevices, '', selectedPcUid, isActive)
            .then(({ stream, deviceId: effectiveDeviceId }) => onAcquired(stream, effectiveDeviceId))
            .catch((err) => {
              if (!prime.cancelled && !prime.stopOnReady && isPcAppDesktop() && epoch !== _micDeviceCacheEpoch) {
                throw new Error('mic_selection_unavailable');
              }
              throw err;
            });
        }
        return acquireRemoteMicStream(
          nav!.mediaDevices,
          deviceId,
          isActive,
          allowUnconstrainedFallback,
          isExplicitPcMic && deviceId !== null,
        ).then((acquired) => {
          if (isPcAppDesktop() && epoch !== _micDeviceCacheEpoch && !prime.cancelled && !prime.stopOnReady) {
            stopMediaStreamTracks(acquired);
            return startWithAcquiredMic();
          }
          return onAcquired(acquired, deviceId);
        });
      };
      const run = isPcAppDesktop()
        ? ensureRemoteMicDeviceResolved(REMOTE_MIC_RESOLVE_TIMEOUT_MS).then(({ deviceId, epoch, pcUid, selectionState }) =>
            acquireWithDevice(deviceId ?? null, epoch, pcUid, selectionState))
        : acquireWithDevice(_preferredBuiltInMicDeviceId, _micDeviceCacheEpoch, 'auto', 'auto');
      return run.catch((err) => {
          const permissionDenied = isMicPermissionDeniedError(err);
          if (permissionDenied) {
            markWebMicPermissionKnownGranted(false);
          }
          if (prime.stopOnReady) {
            prime.sink.active = false;
            prime.captureEnded = true;
            prime.captureReady = true;
            if (prime.adopted) {
              prime.onAdoptedReady?.(prime);
            }
            return null;
          }
          const reason = formatMicCaptureErrorReason(err);
          prime.failedReason = reason;
          prime.failedPermission = permissionDenied;
          if (_primedCapture === prime && !prime.adopted) {
            _primedCapture = null;
          }
          if (!prime.cancelled) {
            if (prime.adopted) {
              prime.onAdoptedError?.(reason);
            } else {
              prime.onError?.(reason, permissionDenied);
            }
          }
          return null;
        });
    };

    if (!allowPrompt) {
      const failClosed = () => {
        if (prime.stopOnReady) {
          prime.sink.active = false;
          prime.captureEnded = true;
          prime.captureReady = true;
          return null;
        }
        markWebMicPermissionKnownGranted(false);
        prime.cancelled = true;
        if (_primedCapture === prime && !prime.adopted) {
          _primedCapture = null;
        }
        return null;
      };
      if (prime.cancelled || prime.stopOnReady) {
        return Promise.resolve(failClosed());
      }
      if (_observedWebPermissionStatus) {
        if (_observedWebPermissionStatus.state !== 'granted') {
          return Promise.resolve(failClosed());
        }
        return startWithAcquiredMic();
      }
      const query = nav?.permissions?.query;
      if (!nav?.permissions || typeof query !== 'function') {
        return Promise.resolve(failClosed());
      }
      try {
        return Promise.resolve(query.call(nav.permissions, { name: 'microphone' as PermissionName }))
          .then((liveStatus) => {
            if (prime.cancelled || prime.stopOnReady) {
              return failClosed();
            }
            if (liveStatus) {
              syncObservedWebPermissionStatus(liveStatus);
              if (liveStatus.state === 'granted') {
                return startWithAcquiredMic();
              }
            }
            return failClosed();
          })
          .catch(() => failClosed());
      } catch {
        return Promise.resolve(failClosed());
      }
    }
    return startWithAcquiredMic();
  };

  if (nativeCapture && prime.native) {
    const nativeState = prime.native;
    const isNativeCaptureAllowed = (): boolean =>
      !prime.cancelled
      && (prime.adopted || !options?.shouldPreservePlaybackOnPrime?.());
    prime.micPromise = startNativeRawPcmCaptureWithTimeout(
      nativeState,
      (ev: StreamingSpeechRawPcmEvent) => {
        handleIncomingNativeRawPcmEvent(
          ev,
          nativeState,
          prime.sink,
          () => !prime.cancelled,
          () => !prime.cancelled,
          (detail) => {
            const permissionDenied = isMicPermissionDeniedError({ message: detail });
            if (permissionDenied) {
              markNativeRawPcmPermissionKnownGranted(false);
            }
            const reason = permissionDenied ? detail : `native_raw_pcm_capture_failed:${detail}`;
            prime.failedReason = reason;
            prime.failedPermission = permissionDenied;
            prime.native = null;
            prime.sink.active = false;
            prime.captureEnded = true;
            if (prime.adopted) {
              const onError = prime.sink.onError ?? prime.onAdoptedError;
              prime.sink.onError = undefined;
              prime.onAdoptedError = null;
              onError?.(reason);
            } else {
              const onError = prime.onError;
              prime.onError = null;
              prime.onCaptureStarted = null;
              prime.onLevel = null;
              onError?.(reason, permissionDenied);
            }
          },
        );
      },
      isNativeCaptureAllowed,
      allowPrompt,
    )
      .then(async (started) => {
        if (!prime.cancelled) {
          prime.onPermissionPromptSettled?.({
            backend: 'remote_native_raw_pcm',
            permissionPromptMs: nativeState.permissionPromptMs ?? 0,
          });
        }
        if (nativeState.drainingStop) {
          return null;
        }
        if (!started || prime.cancelled || prime.failedReason !== null) {
          if (prime.native === nativeState) {
            prime.native = null;
          }
          if (!nativeState.drainingStop) {
            void teardownNativeCapture(nativeState, false, Boolean(started));
          }
          if (prime.cancelled || prime.failedReason !== null) {
            return null;
          }
          if (prime.stopOnReady) {
            prime.sink.active = false;
            prime.captureEnded = true;
            prime.captureReady = true;
            if (prime.adopted) {
              prime.onAdoptedReady?.(prime);
            }
            return null;
          }
          if (!prime.adopted && options?.shouldPreservePlaybackOnPrime?.()) {
            if (canWebAudio && isWebMicPermissionKnownGranted()) {
              return startWebPrime();
            }
            prime.cancelled = true;
            if (_primedCapture === prime) {
              _primedCapture = null;
            }
            return null;
          }
          if (canWebAudio && !prime.stopOnReady && (allowPrompt || isWebMicPermissionKnownGranted())) {
            return startWebPrime();
          }
          const reason = 'native_raw_pcm_start_failed';
          prime.failedReason = reason;
          prime.failedPermission = false;
          if (_primedCapture === prime && !prime.adopted) {
            _primedCapture = null;
          }
          if (prime.adopted) {
            prime.onAdoptedError?.(reason);
          } else {
            prime.onError?.(reason, false);
          }
          return null;
        }
        markNativeRawPcmPermissionKnownGranted(true);
        if (prime.stopOnReady) {
          if (prime.native === nativeState && !nativeState.drainingStop && !nativeState.stopped) {
            prime.native = null;
            await teardownNativeCapture(nativeState, true);
            prime.sink.active = false;
            prime.captureEnded = true;
            prime.captureReady = true;
          } else if (nativeState.stopBeforeStartInvoked && !nativeState.drainingStop) {
            void teardownNativeCapture(nativeState, false, true);
          }
          if (prime.adopted) {
            prime.onAdoptedReady?.(prime);
          }
          return null;
        }
        prime.captureReady = true;
        if (prime.adopted) {
          prime.onAdoptedReady?.(prime);
        } else {
          prime.onCaptureStarted?.();
          if (prime.hasLevel) {
            prime.onLevel?.(prime.lastLevel);
          }
        }
        return null;
      })
      .catch((err) => {
        if (!prime.cancelled) {
          prime.onPermissionPromptSettled?.({
            backend: 'remote_native_raw_pcm',
            permissionPromptMs: nativeState.permissionPromptMs ?? 0,
          });
        }
        if (!nativeState.drainingStop && !nativeState.stopped) {
          void teardownNativeCapture(nativeState, false);
        }
        if (prime.native === nativeState) {
          prime.native = null;
        }
        const permissionDenied = isMicPermissionDeniedError(err);
        if (isCapacitorUnimplementedError(err)) {
          markNativeRawPcmCaptureUnsupported();
        }
        if (permissionDenied) {
          markNativeRawPcmPermissionKnownGranted(false);
        }
        if (prime.stopOnReady) {
          // Release-to-send is an irreversible capture-closed state: never acquire fallback mic
          // on a late start failure, and keep buffered PCM. Only suppress error surfacing when
          // stop itself invalidated startup or pre-roll PCM was already captured.
          prime.sink.active = false;
          prime.captureEnded = true;
          prime.captureReady = true;
          const reason = formatMicCaptureErrorReason(err);
          const causedByStopOrHasPcm =
            prime.pcmQueue.length > 0
            || (nativeState.stopDispatched && /stopped before ready/i.test(reason));
          if (!causedByStopOrHasPcm) {
            prime.failedReason = reason;
            prime.failedPermission = permissionDenied;
            if (_primedCapture === prime && !prime.adopted) {
              _primedCapture = null;
            }
            if (!prime.cancelled) {
              if (prime.adopted) {
                prime.onAdoptedError?.(reason);
              } else {
                prime.onError?.(reason, permissionDenied);
              }
            }
          } else if (prime.adopted) {
            prime.onAdoptedReady?.(prime);
          }
          return null;
        }
        if (!prime.cancelled && !permissionDenied && canWebAudio && (allowPrompt || isWebMicPermissionKnownGranted())) {
          return startWebPrime();
        }
        const reason = formatMicCaptureErrorReason(err);
        prime.failedReason = reason;
        prime.failedPermission = permissionDenied;
        if (_primedCapture === prime && !prime.adopted) {
          _primedCapture = null;
        }
        if (!prime.cancelled) {
          if (prime.adopted) {
            prime.onAdoptedError?.(reason);
          } else {
            prime.onError?.(reason, permissionDenied);
          }
        }
        return null;
      });
    return true;
  }

  prime.micPromise = startWebPrime();

  return true;
}

/**
 * Stop an un-adopted pre-roll capture's hardware microphone immediately while keeping
 * its buffered PCM samples alive in `_primedCapture` so an in-flight `startRemoteVoiceSession`
 * can still adopt and flush the utterance once the WebSocket handshake completes.
 */
export async function finishRemoteVoiceCapturePrime(expectedOwnerToken?: symbol): Promise<void> {
  const prime = _primedCapture;
  if (!prime || prime.adopted || prime.cancelled || prime.captureEnded) return;
  if (expectedOwnerToken !== undefined && prime.ownerToken !== expectedOwnerToken) return;
  if (prime.finishPromise) {
    await prime.finishPromise;
    return;
  }
  prime.stopOnReady = true;
  const task = (async () => {
    if (prime.native) {
      const nativeState = prime.native;
      prime.native = null;
      await teardownNativeCapture(nativeState, true);
      if (!prime.webAttempted) {
        prime.sink.active = false;
        prime.captureEnded = true;
        prime.captureReady = true;
        return;
      }
    }
    if (!prime.captureReady) {
      await prime.micPromise.catch(() => null);
      if (!prime.captureReady || prime.cancelled || prime.adopted || prime.captureEnded) return;
    }
    if (prime.graph) {
      const audioGraph = prime.graph;
      prime.graph = null;
      teardownRemoteAudioGraph(audioGraph, true, (samples) => {
        appendBoundedSamples(prime.pcmQueue, samples, MAX_PRE_READY_PCM_SAMPLES);
      });
    }
    if (prime.native) {
      const nativeState = prime.native;
      prime.native = null;
      await teardownNativeCapture(nativeState, true);
    }
    prime.sink.active = false;
    prime.captureEnded = true;
  })();
  prime.finishPromise = task;
  try {
    await task;
  } finally {
    if (prime.finishPromise === task) {
      prime.finishPromise = null;
    }
  }
}

/** Silently abort and tear down an un-adopted remote voice pre-roll capture. */
export function cancelRemoteVoiceCapturePrime(expectedOwnerToken?: symbol): void {
  const prime = _primedCapture;
  if (!prime || prime.adopted) return;
  if (expectedOwnerToken !== undefined && prime.ownerToken !== expectedOwnerToken) return;
  _primedCapture = null;
  prime.cancelled = true;
  prime.fallbackGraphPending = false;
  prime.isFallbackTargetActive = null;
  prime.clearFallbackGraph = null;
  prime.onFallbackGraphReady = null;
  prime.onFallbackGraphError = null;
  prime.onCaptureStarted = null;
  prime.onLevel = null;
  prime.onValidAudioFrame = null;
  prime.onPermissionPromptSettled = null;
  prime.onError = null;
  prime.sink.active = false;
  prime.pcmQueue.length = 0;
  if (prime.graph) {
    teardownRemoteAudioGraph(prime.graph, false);
    prime.graph = null;
  }
  if (prime.native) {
    void teardownNativeCapture(prime.native, false);
    prime.native = null;
  }
}

/**
 * Stop an un-adopted pre-roll capture and return its preserved 16kHz Int16 PCM samples
 * so a local fallback recognizer can transcribe speech spoken before fallback completed.
 */
export async function drainRemoteVoiceCapturePrimePcm(expectedOwnerToken?: symbol): Promise<Int16Array> {
  const prime = _primedCapture;
  if (!prime || prime.adopted || prime.cancelled) return new Int16Array(0);
  if (expectedOwnerToken !== undefined && prime.ownerToken !== expectedOwnerToken) return new Int16Array(0);
  if (!prime.captureEnded) {
    await finishRemoteVoiceCapturePrime(expectedOwnerToken);
  }
  if (_primedCapture === prime) {
    _primedCapture = null;
  }
  prime.onCaptureStarted = null;
  prime.onLevel = null;
  prime.onError = null;
  prime.sink.active = false;
  if (prime.cancelled || prime.pcmQueue.length === 0) {
    prime.pcmQueue.length = 0;
    prime.cancelled = true;
    return new Int16Array(0);
  }
  const drained = Int16Array.from(prime.pcmQueue);
  prime.pcmQueue.length = 0;
  prime.cancelled = true;
  return drained;
}

export async function startRemoteVoiceSession(
  opts: StartRemoteVoiceSessionOptions,
): Promise<
  | { ok: true; cancelled?: false; handle: ActiveRemoteVoiceSessionHandle }
  | { ok: false; cancelled: boolean; reason: string; bufferedPcm?: Int16Array }
> {
  const entryPrimeToken = opts.primeOwnerToken ?? getActiveRemoteVoiceCapturePrimeOwnerToken();
  let sessionId = makeSessionId();
  const readyTimeoutMs = opts.readyTimeoutMs ?? REMOTE_VOICE_CLIENT_PRE_READY_TIMEOUT_MS;
  const maxBusyRetries = Math.max(0, opts.maxBusyRetries ?? REMOTE_VOICE_CLIENT_BUSY_RETRIES);
  const busyRetryDelayMs = Math.max(10, opts.busyRetryDelayMs ?? REMOTE_VOICE_CLIENT_BUSY_RETRY_DELAY_MS);
  const stopDrainMs = opts.stopDrainMs ?? REMOTE_VOICE_CLIENT_STOP_DRAIN_MS;
  const pingIntervalMs = opts.pingIntervalMs ?? REMOTE_VOICE_CLIENT_PING_INTERVAL_MS;
  const pongTimeoutMs = opts.pongTimeoutMs ?? REMOTE_VOICE_CLIENT_PONG_TIMEOUT_MS;
  const sendStallTimeoutMs = opts.sendStallTimeoutMs ?? REMOTE_VOICE_CLIENT_SEND_STALL_TIMEOUT_MS;
  const maxBufferedBytes = opts.maxBufferedBytes ?? REMOTE_VOICE_CLIENT_MAX_BUFFERED_BYTES;

  let cancelled = false;
  let terminated = false;
  let terminalReason: string | null = null;
  let stoppedByCaller = false;
  let stopSent = false;
  let readySettled = false;
  let readyReceived = false;
  let endReceived = false;
  let hasDeliveredTranscript = false;
  let hasDeliveredFinalTranscript = false;
  let lastNonEmptyText = '';
  let sessionFilterHotwords:
    | Pick<CompiledVoiceHotwords, 'terms' | 'asrTerms' | 'replacements'>
    | readonly string[]
    | undefined = opts.postProcessHotwords ?? opts.hotwords;
  let resolveReady!: (outcome: { ok: boolean; reason?: string }) => void;
  const readyPromise = new Promise<{ ok: boolean; reason?: string }>((res) => {
    resolveReady = res;
  });
  let micReleasedSettled = false;
  let resolveMicReleased!: () => void;
  const micReleasedPromise = new Promise<void>((res) => {
    resolveMicReleased = res;
  });
  const markMicReleased = () => {
    if (micReleasedSettled) return;
    micReleasedSettled = true;
    resolveMicReleased();
  };
  let resolveEnd: (() => void) | null = null;
  let graph: RemoteAudioGraph | null = null;
  let activeNative: NativeCaptureState | null = null;
  let pendingDirectNative: { state: NativeCaptureState; sink: AudioFrameSink; promise: Promise<unknown> } | null = null;
  let activeSink: AudioFrameSink | null = null;
  let adoptedPrime: PrimedRemoteVoiceCapture | null = null;
  let ws: WebSocket | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let busyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let busyRetryCount = 0;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;
  let offlineCleanup: (() => void) | null = null;
  let connectPhase: 'ticket' | 'ws_open' | 'ws_ready' = 'ticket';
  let lastInboundAt = 0;
  let bufferedSinceAt: number | null = null;
  let lastBufferedBytes = 0;
  const ticketAbortCtrl = new AbortController();
  const pcmQueue: number[] = [];
  const fallbackPcmQueue: number[] = [];
  const wantsOpus = !opts.preferredCodecs || opts.preferredCodecs.includes(REMOTE_VOICE_AUDIO_CODEC_OPUS);
  let negotiatedCodec: RemoteVoiceAudioCodec = REMOTE_VOICE_AUDIO_CODEC_PCM16;
  let opusEncoder: RemoteVoiceOpusEncoder | null = null;
  let opusEncoderSettled = !wantsOpus;
  let opusStartSent = false;
  let opusLookaheadFlushed = false;
  const opusPendingPackets: string[] = [];
  const releaseOpusEncoder = () => {
    const enc = opusEncoder;
    opusEncoder = null;
    opusPendingPackets.length = 0;
    if (enc) {
      enc.free();
    }
  };
  let opusEncoderInitPromise: Promise<RemoteVoiceOpusEncoder | null> | null = null;
  if (wantsOpus) {
    const factory = opts.createOpusEncoder ?? createRemoteVoiceOpusEncoder;
    opusEncoderInitPromise = Promise.resolve()
      .then(() => factory())
      .catch(() => null)
      .then((enc) => {
        opusEncoderSettled = true;
        if (!enc) return null;
        if (cancelled || terminated || endReceived || opusStartSent) {
          enc.free();
          return null;
        }
        opusEncoder = enc;
        return enc;
      });
  }

  const enqueueSamples = (samples: Int16Array) => {
    if (samples.length === 0) return;
    appendBoundedSamples(pcmQueue, samples, readyReceived ? Number.MAX_SAFE_INTEGER : MAX_PRE_READY_PCM_SAMPLES);
    if (!cancelled) {
      appendBoundedSamples(fallbackPcmQueue, samples, MAX_FALLBACK_PCM_SAMPLES);
    }
  };

  const consumeFallbackPcm = (): Int16Array | undefined => {
    if (cancelled || fallbackPcmQueue.length === 0) {
      fallbackPcmQueue.length = 0;
      return undefined;
    }
    const copy = Int16Array.from(fallbackPcmQueue);
    fallbackPcmQueue.length = 0;
    return copy;
  };

  let audioDrainPromise: Promise<void> | null = null;

  const drainOrAbortAudio = (abort: boolean): Promise<void> | null => {
    if (abort) {
      const nativeStops: Promise<void>[] = [];
      if (activeSink) {
        activeSink.active = false;
        activeSink = null;
      }
      if (pendingDirectNative) {
        pendingDirectNative.sink.active = false;
        nativeStops.push(teardownNativeCapture(pendingDirectNative.state, false));
        pendingDirectNative = null;
      }
      if (adoptedPrime) {
        adoptedPrime.cancelled = true;
        adoptedPrime.fallbackGraphPending = false;
        adoptedPrime.isFallbackTargetActive = null;
        adoptedPrime.clearFallbackGraph = null;
        adoptedPrime.onFallbackGraphReady = null;
        adoptedPrime.onFallbackGraphError = null;
        adoptedPrime.sink.active = false;
        adoptedPrime.pcmQueue.length = 0;
        adoptedPrime.onAdoptedReady = null;
        adoptedPrime.onAdoptedError = null;
        if (adoptedPrime.graph) {
          teardownRemoteAudioGraph(adoptedPrime.graph, false);
          adoptedPrime.graph = null;
        }
        if (adoptedPrime.native) {
          nativeStops.push(teardownNativeCapture(adoptedPrime.native, false));
          adoptedPrime.native = null;
        }
        adoptedPrime = null;
      }
      if (graph) {
        const activeGraph = graph;
        graph = null;
        teardownRemoteAudioGraph(activeGraph, false);
      }
      if (activeNative) {
        const nativeState = activeNative;
        activeNative = null;
        nativeStops.push(teardownNativeCapture(nativeState, false));
      }
      if (nativeStops.length > 0) {
        const nativeRelease = Promise.all(nativeStops).then(() => undefined, () => undefined);
        void nativeRelease.finally(markMicReleased);
        return nativeRelease;
      }
      markMicReleased();
      return null;
    }

    if (audioDrainPromise) {
      return audioDrainPromise;
    }

    const primeRef = adoptedPrime;
    const activeGraphRef = graph;
    const nativeRef = activeNative;
    const directNativeRef = pendingDirectNative;

    if (directNativeRef) {
      pendingDirectNative = null;
      directNativeRef.sink.active = false;
    }

    let unstartedPrimeNative: NativeCaptureState | null = null;
    const cancelUnstartedPrime = (prime: PrimedRemoteVoiceCapture) => {
      if (!cancelled && prime.pcmQueue.length > 0) {
        const primeSamples = Int16Array.from(prime.pcmQueue);
        appendBoundedSamples(pcmQueue, primeSamples, readyReceived ? Number.MAX_SAFE_INTEGER : MAX_PRE_READY_PCM_SAMPLES);
        appendBoundedSamples(fallbackPcmQueue, primeSamples, MAX_FALLBACK_PCM_SAMPLES);
      }
      prime.cancelled = true;
      prime.stopOnReady = true;
      prime.fallbackGraphPending = false;
      prime.isFallbackTargetActive = null;
      prime.clearFallbackGraph = null;
      prime.onFallbackGraphReady = null;
      prime.onFallbackGraphError = null;
      prime.sink.active = false;
      prime.pcmQueue.length = 0;
      prime.onAdoptedReady = null;
      prime.onAdoptedError = null;
      if (prime.graph) {
        const pg = prime.graph;
        prime.graph = null;
        teardownRemoteAudioGraph(pg, !cancelled, enqueueSamples);
      }
      if (prime.native) {
        unstartedPrimeNative = prime.native;
        prime.native = null;
      }
      if (adoptedPrime === prime) {
        adoptedPrime = null;
      }
    };

    const primeHasCaptureOrAudio = Boolean(
      primeRef
      && (
        primeRef.captureReady
        || primeRef.captureEnded
        || primeRef.pcmQueue.length > 0
        || primeRef.hasLevel
      ),
    );
    if (primeRef && !primeHasCaptureOrAudio) {
      cancelUnstartedPrime(primeRef);
    }

    const activePrimeRef = !primeHasCaptureOrAudio ? null : primeRef;
    const primeHasNativePending = Boolean(
      activePrimeRef && (activePrimeRef.native || (!activePrimeRef.captureReady && !activePrimeRef.captureEnded && activePrimeRef.failedReason === null)),
    );

    if (!unstartedPrimeNative && !primeHasNativePending && !nativeRef && !directNativeRef) {
      if (activePrimeRef) {
        cancelUnstartedPrime(activePrimeRef);
      }
      if (activeGraphRef) {
        graph = null;
        teardownRemoteAudioGraph(activeGraphRef, !cancelled, enqueueSamples);
      }
      if (activeSink) {
        activeSink.active = false;
        activeSink = null;
      }
      markMicReleased();
      return null;
    }

    const drainTask = (async () => {
      if (unstartedPrimeNative) {
        await teardownNativeCapture(unstartedPrimeNative, false);
      }
      if (directNativeRef) {
        await teardownNativeCapture(directNativeRef.state, false);
      }
      if (activePrimeRef) {
        activePrimeRef.stopOnReady = true;
        if (activePrimeRef.native) {
          const pn = activePrimeRef.native;
          activePrimeRef.native = null;
          await teardownNativeCapture(pn, true);
        } else if (!activePrimeRef.captureReady && !activePrimeRef.captureEnded && activePrimeRef.failedReason === null) {
          await activePrimeRef.micPromise.catch(() => null);
        }
        if (activePrimeRef.graph) {
          const pg = activePrimeRef.graph;
          activePrimeRef.graph = null;
          teardownRemoteAudioGraph(pg, !cancelled, enqueueSamples);
        }
        if (activePrimeRef.native) {
          const pn = activePrimeRef.native;
          activePrimeRef.native = null;
          await teardownNativeCapture(pn, true);
        }
        if (!cancelled && activePrimeRef.pcmQueue.length > 0) {
          const primeSamples = Int16Array.from(activePrimeRef.pcmQueue);
          appendBoundedSamples(pcmQueue, primeSamples, readyReceived ? Number.MAX_SAFE_INTEGER : MAX_PRE_READY_PCM_SAMPLES);
          appendBoundedSamples(fallbackPcmQueue, primeSamples, MAX_FALLBACK_PCM_SAMPLES);
        }
        activePrimeRef.cancelled = true;
        activePrimeRef.fallbackGraphPending = false;
        activePrimeRef.isFallbackTargetActive = null;
        activePrimeRef.clearFallbackGraph = null;
        activePrimeRef.onFallbackGraphReady = null;
        activePrimeRef.onFallbackGraphError = null;
        activePrimeRef.sink.active = false;
        activePrimeRef.pcmQueue.length = 0;
        activePrimeRef.onAdoptedReady = null;
        activePrimeRef.onAdoptedError = null;
        if (adoptedPrime === activePrimeRef) {
          adoptedPrime = null;
        }
      }
      if (graph) {
        const activeGraph = graph;
        graph = null;
        teardownRemoteAudioGraph(activeGraph, !cancelled, enqueueSamples);
      }
      if (activeNative) {
        const nativeState = activeNative;
        activeNative = null;
        await teardownNativeCapture(nativeState, true);
      }
      if (activeSink) {
        activeSink.active = false;
        activeSink = null;
      }
      markMicReleased();
    })();
    audioDrainPromise = drainTask;
    return drainTask;
  };

  const runAfterDrain = (abortDrain: boolean, fn: () => void) => {
    const p = drainOrAbortAudio(abortDrain);
    if (p) {
      void p.finally(fn);
    } else {
      fn();
    }
  };

  const stopCaptureBeforeDrain = async () => {
    const p = drainOrAbortAudio(false);
    if (p) await p;
  };

  const clearBusyRetryTimer = () => {
    if (busyRetryTimer !== null) {
      clearTimeout(busyRetryTimer);
      busyRetryTimer = null;
    }
  };

  const cleanupWs = () => {
    clearBusyRetryTimer();
    releaseOpusEncoder();
    if (!ticketAbortCtrl.signal.aborted) {
      ticketAbortCtrl.abort();
    }
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    if (livenessTimer !== null) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    if (offlineCleanup) {
      offlineCleanup();
      offlineCleanup = null;
    }
    if (ws) {
      const socket = ws;
      ws = null;
      try {
        socket.close(1000, 'session_done');
      } catch { /* ignore */ }
    }
  };

  let handlePreReadyFailure!: (
    reason: string,
    termOpts?: { forceCooldown?: boolean; suppressCooldown?: boolean },
  ) => void;
  let handlePostReadyFailure!: (reason: string) => void;

  const failActiveTransport = (reason: string) => {
    if (!readySettled) {
      handlePreReadyFailure(reason);
    } else {
      handlePostReadyFailure(reason);
    }
  };

  const checkWsSendBackpressure = (now: number): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN || !readyReceived || terminated || cancelled || endReceived) {
      return true;
    }
    const buffered = typeof ws.bufferedAmount === 'number' && Number.isFinite(ws.bufferedAmount)
      ? ws.bufferedAmount
      : 0;
    if (buffered <= 0) {
      bufferedSinceAt = null;
      lastBufferedBytes = 0;
      return true;
    }
    if (buffered >= maxBufferedBytes) {
      failActiveTransport('ws_send_stalled');
      return false;
    }
    if (bufferedSinceAt === null || buffered < lastBufferedBytes) {
      bufferedSinceAt = now;
      lastBufferedBytes = buffered;
      return true;
    }
    lastBufferedBytes = buffered;
    if (now - bufferedSinceAt >= sendStallTimeoutMs) {
      failActiveTransport('ws_send_stalled');
      return false;
    }
    return true;
  };

  const flushPcmChunks = (forceRemainder: boolean) => {
    if (!ws || ws.readyState !== WebSocket.OPEN || !readyReceived || terminated || cancelled) return;
    if (!checkWsSendBackpressure(Date.now())) return;
    if (negotiatedCodec === REMOTE_VOICE_AUDIO_CODEC_OPUS && opusEncoder) {
      const frameSamples = opusEncoder.frameSamples || REMOTE_VOICE_OPUS_FRAME_SAMPLES;
      const frameDurationMs = opusEncoder.frameDurationMs || REMOTE_VOICE_OPUS_FRAME_MS;
      try {
        while (pcmQueue.length >= frameSamples) {
          const rawSlice = pcmQueue.splice(0, frameSamples);
          const frame = Int16Array.from(rawSlice);
          const packet = opusEncoder.encodeFrame(frame);
          if (packet.byteLength > 0) {
            opusPendingPackets.push(encodeBytesToBase64(packet));
          }
          if (opusPendingPackets.length >= REMOTE_VOICE_OPUS_BATCH_PACKETS) {
            const batch = opusPendingPackets.splice(0, REMOTE_VOICE_OPUS_BATCH_PACKETS);
            ws.send(JSON.stringify({
              type: 'voice.session.audio',
              sessionId,
              codec: REMOTE_VOICE_AUDIO_CODEC_OPUS,
              opusPacketsBase64: batch,
              frameDurationMs,
            }));
            if (!checkWsSendBackpressure(Date.now())) return;
          }
        }
        if (forceRemainder && !opusLookaheadFlushed) {
          const tail = pcmQueue.length > 0 ? Int16Array.from(pcmQueue.splice(0, pcmQueue.length)) : new Int16Array(0);
          const flushedPackets = typeof opusEncoder.flushWithLookahead === 'function'
            ? opusEncoder.flushWithLookahead(tail)
            : (tail.length > 0 ? [opusEncoder.encodePaddedTail(tail)] : []);
          opusLookaheadFlushed = true;
          for (let i = 0; i < flushedPackets.length; i += 1) {
            const pkt = flushedPackets[i]!;
            if (pkt.byteLength > 0) {
              opusPendingPackets.push(encodeBytesToBase64(pkt));
            }
          }
          while (opusPendingPackets.length > 0) {
            const batch = opusPendingPackets.splice(0, REMOTE_VOICE_OPUS_BATCH_PACKETS);
            ws.send(JSON.stringify({
              type: 'voice.session.audio',
              sessionId,
              codec: REMOTE_VOICE_AUDIO_CODEC_OPUS,
              opusPacketsBase64: batch,
              frameDurationMs,
            }));
            if (!checkWsSendBackpressure(Date.now())) return;
          }
        }
      } catch {
        failActiveTransport('ws_send_failed');
      }
      return;
    }
    const maxSamples = Math.floor(REMOTE_VOICE_MAX_PCM_CHUNK_BYTES / 2);
    while (pcmQueue.length >= PCM_TARGET_CHUNK_SAMPLES || (forceRemainder && pcmQueue.length > 0)) {
      const take = Math.min(maxSamples, forceRemainder ? pcmQueue.length : PCM_TARGET_CHUNK_SAMPLES);
      const chunk = pcmQueue.splice(0, take);
      const int16 = new Int16Array(chunk);
      const pcmBase64 = encodeInt16PcmToBase64(int16);
      try {
        ws.send(JSON.stringify({ type: 'voice.session.audio', sessionId, pcmBase64 }));
      } catch {
        failActiveTransport('ws_send_failed');
        break;
      }
      if (!checkWsSendBackpressure(Date.now())) break;
    }
  };

  const settleReady = (outcome: { ok: boolean; reason?: string }) => {
    if (readySettled) return;
    if (outcome.ok && (terminated || cancelled)) return;
    readySettled = true;
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    resolveReady(outcome);
  };

  let setupFailed = false;
  const beginTermination = (
    reason: string,
    termOpts?: { forceCooldown?: boolean; suppressCooldown?: boolean },
  ): boolean => {
    if (cancelled || terminated) return false;
    clearBusyRetryTimer();
    terminated = true;
    terminalReason = reason;
    setupFailed = true;
    if (!ticketAbortCtrl.signal.aborted) {
      ticketAbortCtrl.abort();
    }
    if (readyTimer !== null) {
      clearTimeout(readyTimer);
      readyTimer = null;
    }
    const allowCooldown =
      !termOpts?.suppressCooldown
      && !NON_OFFLINE_TERMINATION_REASONS.has(reason)
      && (termOpts?.forceCooldown || shouldTriggerOfflineCooldown(reason));
    if (allowCooldown) {
      markProviderOfflineCooldown(opts.targetDeviceId);
    }
    return true;
  };

  const dispatchPostReadyFailure = (reason: string) => {
    if (cancelled) return;
    if (stoppedByCaller && hasDeliveredTranscript && fallbackPcmQueue.length === 0) {
      opts.onError?.(reason);
      return;
    }
    const bufferedPcm = consumeFallbackPcm();
    const handled = opts.onFallback?.(reason, { bufferedPcm, stoppedByCaller });
    if (!opts.onFallback || handled === false) {
      opts.onError?.(reason);
    }
  };

  handlePreReadyFailure = (
    reason: string,
    termOpts?: { forceCooldown?: boolean; suppressCooldown?: boolean },
  ) => {
    if (!beginTermination(reason, termOpts)) return;
    runAfterDrain(false, () => {
      cleanupWs();
      settleReady({ ok: false, reason });
    });
  };

  handlePostReadyFailure = (reason: string) => {
    endReceived = true;
    if (!beginTermination(reason)) return;
    runAfterDrain(cancelled, () => {
      cleanupWs();
      resolveEnd?.();
      dispatchPostReadyFailure(reason);
    });
  };

  const startPostReadyLiveness = () => {
    if (livenessTimer !== null) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    lastInboundAt = Date.now();
    livenessTimer = setInterval(() => {
      if (cancelled || terminated || endReceived || !ws) {
        if (livenessTimer !== null) {
          clearInterval(livenessTimer);
          livenessTimer = null;
        }
        return;
      }
      const now = Date.now();
      if (!checkWsSendBackpressure(now)) return;
      if (now - lastInboundAt >= pongTimeoutMs) {
        handlePostReadyFailure('ws_heartbeat_timeout');
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          handlePostReadyFailure('ws_send_failed');
        }
      }
    }, pingIntervalMs);
  };

  const cancelOrStopEarly = (): Promise<void> | null => {
    clearBusyRetryTimer();
    cancelled = true;
    terminated = true;
    terminalReason = 'cancelled';
    if (!ticketAbortCtrl.signal.aborted) {
      ticketAbortCtrl.abort();
    }
    const nativeAbortDrain = drainOrAbortAudio(true);
    pcmQueue.length = 0;
    fallbackPcmQueue.length = 0;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'voice.session.abort', sessionId }));
      } catch { /* ignore */ }
    }
    resolveEnd?.();
    cleanupWs();
    settleReady({ ok: false, reason: 'cancelled' });
    return nativeAbortDrain;
  };

  if (opts.signal?.aborted) {
    if (entryPrimeToken) {
      cancelRemoteVoiceCapturePrime(entryPrimeToken);
    }
    return { ok: false, cancelled: true, reason: 'cancelled' };
  }
  const onAbortSignal = () => {
    void cancelOrStopEarly();
  };
  opts.signal?.addEventListener('abort', onAbortSignal, { once: true });

  const handle: ActiveRemoteVoiceSessionHandle = {
    micReleased: micReleasedPromise,
    consumeFallbackPcm,
    stopCapture: async () => {
      stoppedByCaller = true;
      await stopCaptureBeforeDrain();
      await micReleasedPromise;
    },
    stop: async (abort = false) => {
      if (abort) {
        const nativeAbortDrain = cancelOrStopEarly();
        if (nativeAbortDrain) {
          await nativeAbortDrain;
        }
        return;
      }
      stoppedByCaller = true;
      if (busyRetryTimer !== null && !readyReceived && !readySettled) {
        clearBusyRetryTimer();
        await stopCaptureBeforeDrain();
        handlePreReadyFailure(REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY);
        await readyPromise;
        cleanupWs();
        return;
      }
      await stopCaptureBeforeDrain();
      if (!readyReceived) {
        const outcome = await readyPromise;
        if (!outcome.ok || cancelled || terminated || !readyReceived) {
          cleanupWs();
          return;
        }
      }
      flushPcmChunks(true);
      let stopDrainTimedOut = false;
      if (ws && ws.readyState === WebSocket.OPEN && !endReceived) {
        if (!stopSent) {
          stopSent = true;
          try {
            ws.send(JSON.stringify({ type: 'voice.session.stop', sessionId }));
          } catch { /* ignore */ }
        }
        await new Promise<void>((res) => {
          let settled = false;
          let drainTimer: ReturnType<typeof setTimeout> | null = null;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (drainTimer !== null) {
              clearTimeout(drainTimer);
              drainTimer = null;
            }
            resolveEnd = null;
            res();
          };
          resolveEnd = finish;
          drainTimer = setTimeout(() => {
            stopDrainTimedOut = true;
            finish();
          }, stopDrainMs);
        });
      }
      if (stopDrainTimedOut && !cancelled && !endReceived) {
        endReceived = true;
        const didTerminate = beginTermination('stop_drain_timeout');
        cleanupWs();
        if (didTerminate) {
          dispatchPostReadyFailure('stop_drain_timeout');
        }
        return;
      }
      cleanupWs();
    },
  };

  try {
    opts.onSessionCreated?.(handle);
    const nativeCapture = getNativeRawPcmCapture();
    const nav = typeof navigator !== 'undefined' ? navigator : undefined;
    const AC = getAudioContextConstructor();
    const canWebAudio = Boolean(nav?.mediaDevices?.getUserMedia && AC);
    if (!nativeCapture && !nav?.mediaDevices?.getUserMedia) {
      if (entryPrimeToken) cancelRemoteVoiceCapturePrime(entryPrimeToken);
      return { ok: false, cancelled: false, reason: 'get_user_media_unavailable' };
    }
    if (!nativeCapture && !AC) {
      if (entryPrimeToken) cancelRemoteVoiceCapturePrime(entryPrimeToken);
      return { ok: false, cancelled: false, reason: 'audio_context_unavailable' };
    }

    const fetchTicketFn = opts.fetchTicket ?? readOptionalApiMethod('fetchRemoteVoiceWsTicket');
    if (!fetchTicketFn) {
      const drainedPrime = entryPrimeToken
        ? await drainRemoteVoiceCapturePrimePcm(entryPrimeToken)
        : new Int16Array(0);
      return {
        ok: false,
        cancelled: false,
        reason: 'ws_ticket_unavailable',
        ...(drainedPrime.length > 0 ? { bufferedPcm: drainedPrime } : {}),
      };
    }

    let sessionFirstValidFrameReported = false;
    let directWebPromptMs = 0;
    const onSessionFrame = (level: number, samples: Int16Array) => {
      if (cancelled) return;
      if (!sessionFirstValidFrameReported && hasNonZeroInt16Sample(samples)) {
        sessionFirstValidFrameReported = true;
        const currentNative = activeNative ?? pendingDirectNative?.state ?? null;
        const backend = currentNative ? 'remote_native_raw_pcm' : 'remote_web_audio';
        const promptMs = backend === 'remote_native_raw_pcm'
          ? (currentNative?.permissionPromptMs ?? 0)
          : directWebPromptMs;
        const permissionPromptPending = backend === 'remote_native_raw_pcm' && Boolean(currentNative?.promptCheckPending);
        opts.onValidAudioFrame?.({
          backend,
          ...(promptMs > 0 ? { permissionPromptMs: promptMs } : {}),
          ...(permissionPromptPending ? { permissionPromptPending: true } : {}),
        });
      }
      opts.onLevel?.(level);
      enqueueSamples(samples);
      if (!terminated && !setupFailed) {
        flushPcmChunks(false);
      }
    };

    const failAudioSetup = (reason: string) => {
      if (cancelled || terminated || setupFailed || stoppedByCaller) return;
      if (!readySettled) {
        handlePreReadyFailure(reason, { suppressCooldown: true });
        return;
      }
      if (!readyReceived || endReceived) return;
      if (ws && ws.readyState === WebSocket.OPEN && !stopSent) {
        try {
          ws.send(JSON.stringify({ type: 'voice.session.abort', sessionId }));
        } catch { /* ignore */ }
      }
      if (!beginTermination(reason, { suppressCooldown: true })) return;
      endReceived = true;
      runAfterDrain(cancelled, () => {
        cleanupWs();
        resolveEnd?.();
        dispatchPostReadyFailure(reason);
      });
    };

    const startCapturePipeline = (
      micStream: MediaStream,
      sink: AudioFrameSink,
      requestedDeviceId: string | null = null,
      selectedPcUid: string | null = null,
      usedDirectFallback = false,
      micDeviceEpoch?: number,
    ): boolean => {
      if (cancelled || terminated || setupFailed || stoppedByCaller) {
        stopMediaStreamTracks(micStream);
        return false;
      }
      let builtGraph!: RemoteAudioGraph;
      const startupWatchdog: RemoteAudioStartupWatchdog | undefined = requestedDeviceId !== null
        ? {
            timeoutMs: REMOTE_MIC_STARTUP_WATCHDOG_MS,
            onStalled: () => {
              const isSessionActive = () => (
                !cancelled && !terminated && !setupFailed && !stoppedByCaller && activeSink === sink
              );
              const isEpochCurrent = () => (
                !isPcAppDesktop() || micDeviceEpoch === undefined || micDeviceEpoch === _micDeviceCacheEpoch
              );
              const isStillActive = () => isSessionActive() && isEpochCurrent();
              if (!isSessionActive() || graph !== builtGraph) return;
              if (!isEpochCurrent()) {
                graph = null;
                teardownRemoteAudioGraph(builtGraph, false);
                failAudioSetup('mic_selection_unavailable');
                return;
              }
              markMicDeviceUnhealthy(requestedDeviceId);
              graph = null;
              teardownRemoteAudioGraph(builtGraph, false);
              if (usedDirectFallback) {
                failAudioSetup(`mic_stalled:${requestedDeviceId}`);
                return;
              }
              const attemptedFallbackIds = new Set<string>([requestedDeviceId]);
              const runDirectFallbackAttempt = (stalledId: string, sameNamePhysicalOnly: boolean): void => {
                attemptedFallbackIds.add(stalledId);
                void acquireStalledMicFallbackStream(
                  nav!.mediaDevices,
                  stalledId,
                  selectedPcUid,
                  isStillActive,
                  attemptedFallbackIds,
                  sameNamePhysicalOnly,
                )
                  .then(({ stream: fallbackStream, deviceId: fallbackDeviceId }) => {
                    if (!isStillActive()) {
                      stopMediaStreamTracks(fallbackStream);
                      if (isSessionActive() && !isEpochCurrent()) {
                        failAudioSetup('mic_selection_unavailable');
                      }
                      return;
                    }
                    let fallbackGraph!: RemoteAudioGraph;
                    const fallbackWatchdog: RemoteAudioStartupWatchdog | undefined = fallbackDeviceId !== null
                      ? {
                          timeoutMs: REMOTE_MIC_STARTUP_WATCHDOG_MS,
                          onStalled: () => {
                            if (!isSessionActive() || graph !== fallbackGraph) return;
                            if (!isEpochCurrent()) {
                              graph = null;
                              teardownRemoteAudioGraph(fallbackGraph, false);
                              failAudioSetup('mic_selection_unavailable');
                              return;
                            }
                            markMicDeviceUnhealthy(fallbackDeviceId);
                            attemptedFallbackIds.add(fallbackDeviceId);
                            graph = null;
                            teardownRemoteAudioGraph(fallbackGraph, false);
                            if (
                              attemptedFallbackIds.size < MAX_MIC_FALLBACK_ATTEMPTS
                              && (stalledId === 'default' || sameNamePhysicalOnly)
                            ) {
                              runDirectFallbackAttempt(fallbackDeviceId, true);
                              return;
                            }
                            failAudioSetup(`mic_stalled:${fallbackDeviceId}`);
                          },
                        }
                      : undefined;
                    fallbackGraph = buildRemoteAudioGraph(AC!, fallbackStream, sink, fallbackWatchdog);
                    graph = fallbackGraph;
                  })
                  .catch((err) => {
                    if (isMicPermissionDeniedError(err)) {
                      markWebMicPermissionKnownGranted(false);
                    }
                    if (isSessionActive() && !isEpochCurrent()) {
                      failAudioSetup('mic_selection_unavailable');
                      return;
                    }
                    if (isStillActive()) {
                      failAudioSetup(formatMicCaptureErrorReason(err));
                    }
                  });
              };
              runDirectFallbackAttempt(requestedDeviceId, false);
            },
          }
        : undefined;
      builtGraph = buildRemoteAudioGraph(AC!, micStream, sink, startupWatchdog);
      activeSink = sink;
      graph = builtGraph;
      opts.onCaptureStarted?.(handle);
      return true;
    };

    const startWebFallbackCapture = (): Promise<MediaStream | null> => {
      if (cancelled || terminated || setupFailed || stoppedByCaller || !canWebAudio || !nav?.mediaDevices?.getUserMedia) {
        return Promise.resolve(null);
      }
      const directSink: AudioFrameSink = {
        active: true,
        onFrame: onSessionFrame,
      };
      const mayPromptWeb = _observedWebPermissionStatus?.state === 'prompt' && typeof performance !== 'undefined';
      const webPromptStart = mayPromptWeb ? performance.now() : 0;
      const isActive = () => !cancelled && !terminated && !setupFailed && !stoppedByCaller;
      const runAcquire = (deviceId: string | null, epoch: number, selectedPcUid: string | null, selectionState: PcAppMicSelectionState) => {
        if (!isActive()) {
          return Promise.resolve(null);
        }
        if (isPcAppDesktop() && (epoch !== _micDeviceCacheEpoch || selectionState === 'unknown')) {
          return Promise.reject(new Error('mic_selection_unavailable'));
        }
        const isActiveForEpoch = () => isActive() && (!isPcAppDesktop() || epoch === _micDeviceCacheEpoch);
        const isExplicitPcMic = isPcAppDesktop() && selectionState === 'explicit' && Boolean(selectedPcUid);
        const allowUnconstrainedFallback = !isExplicitPcMic;
        if (isExplicitPcMic && deviceId === null) {
          return acquireStalledMicFallbackStream(nav.mediaDevices, '', selectedPcUid, isActiveForEpoch)
            .then(({ stream: acquired, deviceId: effectiveDeviceId }) => ({
              acquired,
              deviceId: effectiveDeviceId,
              selectedPcUid,
              epoch,
              usedDirectFallback: true,
            }))
            .catch((err) => {
              if (isActive() && isPcAppDesktop() && epoch !== _micDeviceCacheEpoch) {
                throw new Error('mic_selection_unavailable');
              }
              throw err;
            });
        }
        return acquireRemoteMicStream(
          nav.mediaDevices,
          deviceId,
          isActiveForEpoch,
          allowUnconstrainedFallback,
          isExplicitPcMic && deviceId !== null,
        ).then((acquired) => ({ acquired, deviceId, selectedPcUid, epoch, usedDirectFallback: false }));
      };
      if (!isPcAppDesktop() && _preferredBuiltInMicDeviceId === null) {
        void refreshPreferredBuiltInMicDeviceId();
      }
      const acquirePromise = isPcAppDesktop()
        ? ensureRemoteMicDeviceResolved(REMOTE_MIC_RESOLVE_TIMEOUT_MS).then(({ deviceId, epoch, pcUid, selectionState }) =>
            runAcquire(deviceId ?? null, epoch, pcUid, selectionState))
        : runAcquire(_preferredBuiltInMicDeviceId, _micDeviceCacheEpoch, 'auto', 'auto');
      return acquirePromise
        .then((res) => {
          if (!res) return null;
          const { acquired, deviceId, selectedPcUid, epoch, usedDirectFallback } = res;
          if (isPcAppDesktop() && epoch !== _micDeviceCacheEpoch) {
            stopMediaStreamTracks(acquired);
            if (isActive()) {
              failAudioSetup('mic_selection_unavailable');
            }
            return null;
          }
          if (mayPromptWeb && typeof performance !== 'undefined') {
            directWebPromptMs += Math.max(0, performance.now() - webPromptStart);
          }
          recordRuntimeWebCaptureSuccess();
          void refreshWebMicPermissionFromQuery();
          if (!isPcAppDesktop() && _preferredBuiltInMicDeviceId === null) {
            void refreshPreferredBuiltInMicDeviceId();
          }
          if (!startCapturePipeline(acquired, directSink, deviceId, selectedPcUid, usedDirectFallback, epoch)) return null;
          return acquired;
        })
        .catch((err) => {
          if (isMicPermissionDeniedError(err)) {
            markWebMicPermissionKnownGranted(false);
          }
          if (!cancelled && !terminated && !setupFailed && !stoppedByCaller) {
            failAudioSetup(formatMicCaptureErrorReason(err));
          }
          return null;
        });
    };

    const adoptPrimedCapture = (prime: PrimedRemoteVoiceCapture) => {
      if (cancelled) {
        prime.cancelled = true;
        prime.sink.active = false;
        prime.pcmQueue.length = 0;
        if (prime.graph) {
          teardownRemoteAudioGraph(prime.graph, false);
          prime.graph = null;
        }
        if (prime.native) {
          void teardownNativeCapture(prime.native, false);
          prime.native = null;
        }
        adoptedPrime = null;
        return;
      }
      if (terminated || setupFailed || stoppedByCaller) {
        // Non-abort drain owns extracting prime.pcmQueue after prime.micPromise / stopOnReady
        // drain completes; clearing here while drainOrAbortAudio awaits :1265 would lose pre-roll/tail PCM.
        if (adoptedPrime === prime) {
          return;
        }
        if (prime.pcmQueue.length > 0) {
          const primeSamples = Int16Array.from(prime.pcmQueue);
          appendBoundedSamples(pcmQueue, primeSamples, readyReceived ? Number.MAX_SAFE_INTEGER : MAX_PRE_READY_PCM_SAMPLES);
          appendBoundedSamples(fallbackPcmQueue, primeSamples, MAX_FALLBACK_PCM_SAMPLES);
        }
        prime.cancelled = true;
        prime.sink.active = false;
        prime.pcmQueue.length = 0;
        if (prime.graph) {
          teardownRemoteAudioGraph(prime.graph, true, enqueueSamples);
          prime.graph = null;
        }
        if (prime.native) {
          void teardownNativeCapture(prime.native, true);
          prime.native = null;
        }
        return;
      }
      if (!prime.graph && !prime.native && !prime.captureEnded && !prime.fallbackGraphPending) return;
      if (prime.graph) {
        graph = prime.graph;
        prime.graph = null;
      }
      if (prime.native) {
        activeNative = prime.native;
        prime.native = null;
      }
      if (!prime.fallbackGraphPending) {
        adoptedPrime = null;
      }
      if (!prime.captureEnded) {
        activeSink = prime.sink;
        prime.isFallbackTargetActive = (stalled) => (
          !cancelled && !terminated && !setupFailed && !stoppedByCaller && activeSink === prime.sink
          && (stalled === null || graph === stalled)
        );
        prime.clearFallbackGraph = (stalled) => {
          if (graph === stalled) graph = null;
        };
        prime.onFallbackGraphReady = (fallbackGraph) => {
          if (adoptedPrime === prime) {
            adoptedPrime = null;
          }
          if (cancelled || terminated || setupFailed || stoppedByCaller || activeSink !== prime.sink) {
            return false;
          }
          graph = fallbackGraph;
          return true;
        };
        prime.onFallbackGraphError = (reason) => {
          if (adoptedPrime === prime) {
            adoptedPrime = null;
          }
          failAudioSetup(reason);
        };
      }
      if (prime.pcmQueue.length > 0) {
        const primeSamples = Int16Array.from(prime.pcmQueue);
        appendBoundedSamples(pcmQueue, primeSamples, readyReceived ? Number.MAX_SAFE_INTEGER : MAX_PRE_READY_PCM_SAMPLES);
        if (!cancelled) {
          appendBoundedSamples(fallbackPcmQueue, primeSamples, MAX_FALLBACK_PCM_SAMPLES);
        }
        prime.pcmQueue.length = 0;
      }
      if (!prime.captureEnded) {
        prime.sink.onFrame = onSessionFrame;
        prime.sink.onError = failAudioSetup;
      }
      opts.onCaptureStarted?.(handle);
      if (!prime.captureEnded && prime.hasLevel) {
        opts.onLevel?.(prime.lastLevel);
      }
    };

    const candidatePrime = _primedCapture
      && !_primedCapture.cancelled
      && !_primedCapture.adopted
      && entryPrimeToken !== undefined
      && _primedCapture.ownerToken === entryPrimeToken
      && (!isPcAppDesktop() || !_primedCapture.webAttempted || _primedCapture.micDeviceEpoch === _micDeviceCacheEpoch)
      ? _primedCapture
      : null;
    if (candidatePrime && candidatePrime.failedReason !== null) {
      const primeErr = candidatePrime.failedReason;
      const primePermDenied = candidatePrime.failedPermission;
      _primedCapture = null;
      if (primePermDenied || isNativeRawPcmHardwareFatalReason(primeErr)) {
        opts.signal?.removeEventListener('abort', onAbortSignal);
        markMicReleased();
        return { ok: false, cancelled: false, reason: primeErr };
      }
    }

    let micPromise: Promise<MediaStream | null>;
    if (candidatePrime && candidatePrime.failedReason === null) {
      candidatePrime.adopted = true;
      _primedCapture = null;
      adoptedPrime = candidatePrime;
      if (candidatePrime.captureReady && (candidatePrime.graph || candidatePrime.native || candidatePrime.captureEnded || candidatePrime.fallbackGraphPending)) {
        if (candidatePrime.firstValidFrameReported) {
          sessionFirstValidFrameReported = true;
        }
        if (opts.onPermissionPromptSettled) {
          candidatePrime.onPermissionPromptSettled = opts.onPermissionPromptSettled;
        }
        adoptPrimedCapture(candidatePrime);
        micPromise = candidatePrime.micPromise;
      } else {
        if (candidatePrime.firstValidFrameReported) {
          sessionFirstValidFrameReported = true;
        }
        if (opts.onPermissionPromptSettled) {
          candidatePrime.onPermissionPromptSettled = opts.onPermissionPromptSettled;
        }
        candidatePrime.onAdoptedReady = adoptPrimedCapture;
        let nativeFallbackPromise: Promise<MediaStream | null> | null = null;
        candidatePrime.onAdoptedError = (reason) => {
          if (cancelled || terminated || setupFailed || stoppedByCaller) {
            return;
          }
          if (
            !isNativeRawPcmHardwareFatalReason(reason)
            && candidatePrime.native === null
            && !candidatePrime.webAttempted
            && canWebAudio
            && !candidatePrime.failedPermission
          ) {
            adoptedPrime = null;
            nativeFallbackPromise = startWebFallbackCapture();
            return;
          }
          failAudioSetup(reason);
        };
        micPromise = candidatePrime.micPromise.then((res) => nativeFallbackPromise ?? res);
      }
    } else if (nativeCapture) {
      if (!isPcAppDesktop() && _preferredBuiltInMicDeviceId === null) {
        void refreshPreferredBuiltInMicDeviceId();
      }
      const directSink: AudioFrameSink = {
        active: true,
        onFrame: onSessionFrame,
        onError: failAudioSetup,
      };
      const nativeState: NativeCaptureState = createNativeCaptureState(nativeCapture);
      const pendingEntry: { state: NativeCaptureState; sink: AudioFrameSink; promise: Promise<unknown> } = {
        state: nativeState,
        sink: directSink,
        promise: Promise.resolve(),
      };
      pendingDirectNative = pendingEntry;
      micPromise = startNativeRawPcmCaptureWithTimeout(
        nativeState,
        (ev: StreamingSpeechRawPcmEvent) => {
          handleIncomingNativeRawPcmEvent(
            ev,
            nativeState,
            directSink,
            () => !cancelled,
            () => !(cancelled || terminated || setupFailed || stoppedByCaller),
            (detail) => {
              const permissionDenied = isMicPermissionDeniedError({ message: detail });
              if (permissionDenied) {
                markNativeRawPcmPermissionKnownGranted(false);
              }
              const reason = permissionDenied ? detail : `native_raw_pcm_capture_failed:${detail}`;
              if (activeNative === nativeState) {
                activeNative = null;
              }
              failAudioSetup(reason);
            },
          );
        },
        () => !(cancelled || terminated || setupFailed || stoppedByCaller),
        true,
      )
        .then((started) => {
          if (pendingDirectNative === pendingEntry) pendingDirectNative = null;
          if (!cancelled) {
            opts.onPermissionPromptSettled?.({
              backend: 'remote_native_raw_pcm',
              permissionPromptMs: nativeState.permissionPromptMs ?? 0,
            });
          }
          if (cancelled || terminated || setupFailed || stoppedByCaller) {
            directSink.active = false;
            if (!nativeState.drainingStop && !nativeState.stopped) {
              void teardownNativeCapture(nativeState, false, Boolean(started));
            }
            return null;
          }
          if (!started) {
            directSink.active = false;
            if (!nativeState.drainingStop && !nativeState.stopped) {
              void teardownNativeCapture(nativeState, false, false);
            }
            if (canWebAudio) {
              return startWebFallbackCapture();
            }
            failAudioSetup('native_raw_pcm_start_failed');
            return null;
          }
          markNativeRawPcmPermissionKnownGranted(true);
          activeSink = directSink;
          activeNative = nativeState;
          if (!terminated && !setupFailed && !stoppedByCaller) {
            opts.onCaptureStarted?.(handle);
          }
          return null;
        })
        .catch((err) => {
          if (pendingDirectNative === pendingEntry) pendingDirectNative = null;
          if (!cancelled) {
            opts.onPermissionPromptSettled?.({
              backend: 'remote_native_raw_pcm',
              permissionPromptMs: nativeState.permissionPromptMs ?? 0,
            });
          }
          directSink.active = false;
          if (!nativeState.drainingStop && !nativeState.stopped) {
            void teardownNativeCapture(nativeState, false);
          }
          if (isCapacitorUnimplementedError(err)) {
            markNativeRawPcmCaptureUnsupported();
          }
          if (isMicPermissionDeniedError(err)) {
            markNativeRawPcmPermissionKnownGranted(false);
            if (!cancelled && !terminated && !setupFailed && !stoppedByCaller) {
              failAudioSetup(formatMicCaptureErrorReason(err));
            }
            return null;
          }
          if (canWebAudio && !cancelled && !terminated && !setupFailed && !stoppedByCaller) {
            return startWebFallbackCapture();
          }
          if (!cancelled && !terminated && !setupFailed && !stoppedByCaller) {
            failAudioSetup(formatMicCaptureErrorReason(err));
          }
          return null;
        });
      pendingEntry.promise = micPromise;
    } else {
      micPromise = startWebFallbackCapture();
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      const onOffline = () => {
        if (cancelled || terminated || endReceived) return;
        failActiveTransport('network_offline');
      };
      window.addEventListener('offline', onOffline);
      offlineCleanup = () => {
        window.removeEventListener('offline', onOffline);
      };
    }

    if (nav?.onLine === false) {
      handlePreReadyFailure('network_offline');
    }

    const armReadyPhaseTimer = () => {
      if (cancelled || terminated || readySettled) return;
      if (readyTimer !== null) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      readyTimer = setTimeout(() => {
        const inBusyBackoff = busyRetryTimer !== null;
        if (inBusyBackoff) {
          clearBusyRetryTimer();
        }
        const timeoutReason = inBusyBackoff
          ? REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY
          : connectPhase === 'ticket'
            ? 'ws_ticket_timeout'
            : connectPhase === 'ws_open'
              ? 'ws_open_timeout'
              : 'ready_timeout';
        if (!beginTermination(timeoutReason)) return;
        if (!inBusyBackoff && ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'voice.session.abort', sessionId })); } catch { /* ignore */ }
        }
        runAfterDrain(false, () => {
          cleanupWs();
          settleReady({ ok: false, reason: timeoutReason });
        });
      }, readyTimeoutMs);
    };
    armReadyPhaseTimer();

    const ticketPromise = cancelled || terminated
      ? Promise.reject(new Error(terminalReason || 'cancelled'))
      : fetchTicketFn({ signal: ticketAbortCtrl.signal });

    const ticketRace = await Promise.race([
      ticketPromise.then(
        (res) => ({ ok: true as const, res }),
        (err) => {
          const classified = classifyTicketFetchError(
            err,
            cancelled || Boolean(opts.signal?.aborted),
            terminalReason,
          );
          if (!cancelled && !terminated) {
            handlePreReadyFailure(classified.reason, {
              forceCooldown: classified.allowCooldown,
              suppressCooldown: !classified.allowCooldown,
            });
          }
          return readyPromise.then((outcome) => ({ ok: false as const, outcome }));
        },
      ),
      readyPromise.then((outcome) => ({ ok: false as const, outcome })),
    ]);
    if (!ticketRace.ok) {
      void ticketPromise.catch(() => {});
      void micPromise.catch(() => {});
      opts.signal?.removeEventListener('abort', onAbortSignal);
      const drainP = drainOrAbortAudio(cancelled);
      if (drainP) await drainP;
      cleanupWs();
      const bufferedPcm = cancelled ? undefined : consumeFallbackPcm();
      return {
        ok: false,
        cancelled,
        reason: ticketRace.outcome.reason || terminalReason || 'cancelled',
        ...(bufferedPcm && bufferedPcm.length > 0 ? { bufferedPcm } : {}),
      };
    }
    const ticketRes = ticketRace.res;
    if (cancelled) {
      drainOrAbortAudio(true);
      cleanupWs();
      fallbackPcmQueue.length = 0;
      return { ok: false, cancelled: true, reason: 'cancelled' };
    }
    if (terminated) {
      const drainP = drainOrAbortAudio(false);
      if (drainP) await drainP;
      cleanupWs();
      const bufferedPcm = consumeFallbackPcm();
      return {
        ok: false,
        cancelled: false,
        reason: terminalReason || 'remote_start_failed',
        ...(bufferedPcm && bufferedPcm.length > 0 ? { bufferedPcm } : {}),
      };
    }

    const preConnectPayload = opts.resolveStartPayload?.();
    if (preConnectPayload && !preConnectPayload.valid) {
      cancelled = true;
      opts.signal?.removeEventListener('abort', onAbortSignal);
      const drainP = drainOrAbortAudio(true);
      if (drainP) await drainP;
      cleanupWs();
      markMicReleased();
      fallbackPcmQueue.length = 0;
      return { ok: false, cancelled: true, reason: 'auth_scope_changed' };
    }

    // Both production default loader and injected test factories share the exact same
    // cancellable, bounded readiness wait before opening WS (keeping ws.open strictly synchronous).
    // Cap budget at 50% of readyTimeoutMs so cold WASM compilation never starves ws_open / ready_timeout.
    if (opusEncoderInitPromise && !opusEncoderSettled) {
      const initBudgetMs = Math.max(10, Math.min(opts.opusInitTimeoutMs ?? 400, Math.floor(readyTimeoutMs * 0.5)));
      let initTimer: ReturnType<typeof setTimeout> | null = null;
      const initTimeoutP = new Promise<void>((res) => {
        initTimer = setTimeout(res, initBudgetMs);
      });
      try {
        await Promise.race([
          opusEncoderInitPromise.then(() => undefined),
          readyPromise.then(() => undefined),
          initTimeoutP,
        ]);
      } finally {
        if (initTimer !== null) {
          clearTimeout(initTimer);
          initTimer = null;
        }
      }
      if (cancelled || terminated) {
        opts.signal?.removeEventListener('abort', onAbortSignal);
        const drainP = drainOrAbortAudio(cancelled);
        if (drainP) await drainP;
        cleanupWs();
        const bufferedPcm = cancelled ? undefined : consumeFallbackPcm();
        return {
          ok: false,
          cancelled,
          reason: cancelled ? 'cancelled' : (terminalReason || 'remote_start_failed'),
          ...(bufferedPcm && bufferedPcm.length > 0 ? { bufferedPcm } : {}),
        };
      }
    }

    connectPhase = 'ws_open';
    const wsBase = opts.getWsBaseUrl ? opts.getWsBaseUrl() : getApiBaseUrlSafe();
    const wsUrl = `${wsBase.replace(/^http/, 'ws').replace(/\/$/, '')}${REMOTE_VOICE_WS_PATH}?ticket=${encodeURIComponent(ticketRes.ticket)}`;
    ws = opts.createSocket ? opts.createSocket(wsUrl) : new WebSocket(wsUrl);

    const sendVoiceSessionStart = (isRetry = false) => {
      if (cancelled || terminated || readySettled || !ws) return;
      if (isRetry && (stoppedByCaller || opts.signal?.aborted || ws.readyState !== WebSocket.OPEN)) {
        return;
      }
      const livePayload = opts.resolveStartPayload?.();
      if (livePayload && !livePayload.valid) {
        if (beginTermination('auth_scope_changed')) {
          cancelled = true;
          runAfterDrain(true, () => {
            cleanupWs();
            settleReady({ ok: false, reason: 'auth_scope_changed' });
          });
        }
        return;
      }
      const startHotwords = livePayload ? livePayload.hotwords : opts.hotwords;
      const startAllowSharedHotwords = livePayload ? livePayload.allowSharedHotwords : opts.allowSharedHotwords;
      sessionFilterHotwords = opts.postProcessHotwords ?? startHotwords;
      const advertisedCodecs: RemoteVoiceAudioCodec[] =
        opusEncoder !== null
          ? [REMOTE_VOICE_AUDIO_CODEC_OPUS, REMOTE_VOICE_AUDIO_CODEC_PCM16]
          : [REMOTE_VOICE_AUDIO_CODEC_PCM16];
      opusStartSent = true;
      try {
        ws.send(JSON.stringify({
          type: 'voice.session.start',
          sessionId,
          targetDeviceId: opts.targetDeviceId,
          ...(opts.locale ? { locale: opts.locale } : {}),
          ...(startHotwords && startHotwords.length > 0 ? { hotwords: startHotwords } : {}),
          ...(startAllowSharedHotwords === true ? { allowSharedHotwords: true } : {}),
          sampleRate: REMOTE_VOICE_SAMPLE_RATE,
          supportedCodecs: advertisedCodecs,
        }));
      } catch {
        if (beginTermination('ws_send_failed')) {
          runAfterDrain(false, () => {
            cleanupWs();
            settleReady({ ok: false, reason: 'ws_send_failed' });
          });
        }
      }
    };

    ws.addEventListener('open', () => {
      connectPhase = 'ws_ready';
      if (cancelled || terminated || !ws) return;
      sendVoiceSessionStart();
    });

    ws.addEventListener('message', (event) => {
      if (cancelled || terminated) return;
      let frame: RemoteVoiceServerFrame;
      try {
        frame = JSON.parse(String((event as MessageEvent).data)) as RemoteVoiceServerFrame;
      } catch {
        return;
      }
      if (!frame || typeof frame !== 'object') return;
      lastInboundAt = Date.now();
      if (frame.type === 'pong') return;
      if (!('sessionId' in frame) || frame.sessionId !== sessionId) {
        return;
      }
      if (frame.type === 'voice.session.ready') {
        if (readySettled || terminated || cancelled) return;
        if (frame.codec === REMOTE_VOICE_AUDIO_CODEC_OPUS && opusEncoder !== null) {
          negotiatedCodec = REMOTE_VOICE_AUDIO_CODEC_OPUS;
        } else {
          negotiatedCodec = REMOTE_VOICE_AUDIO_CODEC_PCM16;
          releaseOpusEncoder();
        }
        readyReceived = true;
        clearProviderOfflineCooldown(opts.targetDeviceId);
        // For Opus, stop() exclusively owns final tail/lookahead flushing so stop-before-ready
        // never emits duplicate lookahead packets.
        flushPcmChunks(negotiatedCodec === REMOTE_VOICE_AUDIO_CODEC_OPUS ? false : true);
        if (terminated || cancelled) return;
        settleReady({ ok: true });
        startPostReadyLiveness();
        return;
      }
      if (frame.type === 'voice.session.result') {
        const resolved = resolveSessionTranscriptResult(frame.text, frame.isFinal, lastNonEmptyText, sessionFilterHotwords);
        lastNonEmptyText = resolved.nextLastNonEmptyText;
        if (!resolved.emit) {
          return;
        }
        if (resolved.text.trim()) {
          hasDeliveredTranscript = true;
          if (frame.isFinal) {
            hasDeliveredFinalTranscript = true;
          }
        }
        opts.onResult(resolved.text, frame.isFinal);
        return;
      }
      if (frame.type === 'voice.session.end') {
        endReceived = true;
        if (!readySettled) {
          if (!beginTermination('ws_closed')) return;
          runAfterDrain(cancelled, () => {
            cleanupWs();
            resolveEnd?.();
            settleReady({ ok: false, reason: 'ws_closed' });
          });
          return;
        }
        if (!stoppedByCaller && !hasDeliveredFinalTranscript && !cancelled && opts.onFallback) {
          const endReason = hasDeliveredTranscript ? 'remote_session_ended_unexpected' : 'remote_session_ended_empty';
          if (!beginTermination(endReason)) return;
          runAfterDrain(false, () => {
            cleanupWs();
            resolveEnd?.();
            dispatchPostReadyFailure(endReason);
          });
          return;
        }
        if (stoppedByCaller && !hasDeliveredTranscript && fallbackPcmQueue.length > 0 && !cancelled && opts.onFallback) {
          if (!beginTermination('remote_session_ended_empty')) return;
          runAfterDrain(false, () => {
            cleanupWs();
            resolveEnd?.();
            const bufferedPcm = consumeFallbackPcm();
            const handled = opts.onFallback?.('remote_session_ended_empty', { bufferedPcm, stoppedByCaller: true });
            if (handled === false) {
              opts.onEnd?.();
            }
          });
          return;
        }
        if (!beginTermination('session_end')) return;
        fallbackPcmQueue.length = 0;
        runAfterDrain(cancelled, () => {
          cleanupWs();
          resolveEnd?.();
          opts.onEnd?.();
        });
        return;
      }
      if (frame.type === 'voice.session.error') {
        if (
          frame.code === REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY
          && !readySettled
          && !cancelled
          && !terminated
          && !stoppedByCaller
          && !opts.signal?.aborted
          && busyRetryCount < maxBusyRetries
        ) {
          busyRetryCount += 1;
          clearBusyRetryTimer();
          busyRetryTimer = setTimeout(() => {
            busyRetryTimer = null;
            if (
              cancelled
              || terminated
              || stoppedByCaller
              || readySettled
              || opts.signal?.aborted
              || !ws
              || ws.readyState !== WebSocket.OPEN
            ) {
              if (!cancelled && !terminated && !readySettled) {
                handlePreReadyFailure(
                  stoppedByCaller ? REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY : 'ws_closed',
                );
              }
              return;
            }
            sessionId = makeSessionId();
            sendVoiceSessionStart(true);
          }, busyRetryDelayMs);
          return;
        }
        endReceived = true;
        if (!beginTermination(frame.code)) return;
        runAfterDrain(cancelled, () => {
          cleanupWs();
          resolveEnd?.();
          if (!readySettled) {
            settleReady({ ok: false, reason: frame.code });
            return;
          }
          dispatchPostReadyFailure(frame.code);
        });
      }
    });

    ws.addEventListener('error', () => {
      failActiveTransport('ws_error');
    });

    ws.addEventListener('close', () => {
      if (cancelled || terminated || endReceived) return;
      endReceived = true;
      if (!beginTermination('ws_closed')) return;
      runAfterDrain(cancelled, () => {
        cleanupWs();
        resolveEnd?.();
        if (!readySettled) {
          settleReady({ ok: false, reason: 'ws_closed' });
          return;
        }
        dispatchPostReadyFailure('ws_closed');
      });
    });

    const outcome = await readyPromise;
    opts.signal?.removeEventListener('abort', onAbortSignal);
    if (!outcome.ok) {
      setupFailed = true;
      const drainP = drainOrAbortAudio(cancelled);
      if (drainP) await drainP;
      cleanupWs();
      const bufferedPcm = cancelled ? undefined : consumeFallbackPcm();
      return {
        ok: false,
        cancelled,
        reason: outcome.reason || terminalReason || 'remote_start_failed',
        ...(bufferedPcm && bufferedPcm.length > 0 ? { bufferedPcm } : {}),
      };
    }
    void micPromise;
    return { ok: true, handle };
  } catch (err) {
    opts.signal?.removeEventListener('abort', onAbortSignal);
    const drainP = drainOrAbortAudio(cancelled);
    if (drainP) await drainP;
    cleanupWs();
    const bufferedPcm = cancelled ? undefined : consumeFallbackPcm();
    return {
      ok: false,
      cancelled,
      reason: cancelled ? 'cancelled' : (terminalReason || (err instanceof Error ? err.message : 'remote_start_failed')),
      ...(bufferedPcm && bufferedPcm.length > 0 ? { bufferedPcm } : {}),
    };
  }
}
