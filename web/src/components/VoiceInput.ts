/**
 * VoiceInput — speech recognition wrapper.
 * Native Android/iOS use our shared offline streaming bridge when installed;
 * older shells retain the existing @capgo platform recognizer. On desktop browsers (Chrome / Edge / Safari) it falls back to
 * the Web Speech API (window.SpeechRecognition / webkitSpeechRecognition).
 * Firefox has no Web Speech API, so the button is hidden there.
 * Both paths share the same callback contract: onResult receives the FULL
 * cumulative transcript of the current session each time (the overlay replaces
 * the prior voice segment with it), plus an isFinal flag.
 */
import {
  formatActiveVoiceServiceLabel,
  getNativeHapticFeedback,
  getNativeRawPcmCapture,
  getNativeSpeechRecognition,
  getPlatformFallbackSpeechRecognition,
  getVoiceRecognitionEngine,
  isIosNativePlatform,
  isNativeTranscribePcmSupported,
  isOpenNativeAppSettingsAvailable,
  isStreamingSpeechAvailable,
  openNativeAppSettings,
  releaseNativeAudioSession,
  setVoiceRecognitionEngine as persistVoiceRecognitionEngine,
  supportsNativeSpeechStartWithoutPrompt,
  transcribeNativePcm,
  VOICE_ENGINE_STORAGE_KEY,
  type ActiveVoiceServiceInfo,
  type ActiveVoiceServiceKind,
  type NativePermissionStatus,
  type NativeSpeechRecognition,
  type VoiceRecognitionEngine,
} from '../voice-recognition-backend.js';
import { UI_LOCALE_FOLLOW_SYSTEM } from '@shared/ui-locale.js';
import {
  REMOTE_VOICE_ERROR_CODES,
  type RemoteVoiceProviderInfo,
} from '@shared/remote-voice.js';
import {
  applyVoiceHotwordPostProcess,
  stripVoiceHotwordHallucination,
  type CompiledVoiceHotwords,
} from '@shared/voice-hotwords.js';
import {
  getActiveVoiceHotwordProject,
  getCompiledVoiceHotwordsForProject,
  getShareHotwordsWithOthers,
  getVoiceHotwordsScopeSnapshot,
  isVoiceHotwordsScopeValid,
  normalizeVoiceHotwordProjectKey,
  resolveRemoteVoiceHotwordsForProvider,
  subscribeVoiceHotwordsChange,
  type VoiceHotwordProjectInput,
  type VoiceHotwordsScopeSnapshot,
} from '../voice-hotwords.js';
import type { PluginListenerHandle } from '@capacitor/core';
import {
  getPcAppBridge,
  isPcAppInlineVoiceSupported,
  isPcAppVoicePermissionsGranted,
  type PcAppBridge,
  type PcAppSpeechModelChoice,
  type PcAppVoiceEvent,
} from '../native-platform.js';
import { getLocalPcAppRemoteDeviceId } from '../remote-voice-provider.js';
import { getTtsState, isTtsVoiceCaptureActive, setTtsVoiceCaptureActive, stopSpeaking } from '../tts.js';
export { normalizeVoiceWaveformLevel } from '../voice-waveform.js';
import {
  REMOTE_VOICE_CLIENT_HTTP_ASR_STOP_DRAIN_MS,
  awaitPendingRemoteNativeMicRelease,
  cancelRemoteVoiceCapturePrime,
  canPrimeRemoteMicWithoutPrompt,
  clearPendingRemoteNativeMicRelease,
  clearRemoteVoiceFallbackNotice,
  drainRemoteVoiceCapturePrimePcm,
  encodeInt16PcmToBase64,
  finishRemoteVoiceCapturePrime,
  getActiveRemoteVoiceCapturePrimeOwnerToken,
  getRemoteVoiceState,
  hasExpiredRemoteMicPermissionCache,
  hasGrantedWebAudioCapture,
  hasOnlinePrimaryRemoteProvider,
  hasRemoteVoiceCapturePrime,
  invalidateRemoteMicPermissionCache,
  isPendingRemoteNativeMicRelease,
  isPrimaryRemoteProviderInCooldown,
  isPrimaryRemoteProviderPendingRecovery,
  isRemoteMicPermissionKnownGranted,
  isWebMicPermissionKnownGranted,
  markNativeRawPcmPermissionKnownGranted,
  markWebMicPermissionKnownGranted,
  primeRemoteVoiceCapture,
  probeRemoteMicPermission,
  refreshRemoteVoiceProviders,
  resolveRemoteVoiceRoute,
  setRemoteVoiceFallbackNotice,
  startRemoteVoiceSession,
  subscribeRemoteMicPermissionChange,
  type ActiveRemoteVoiceSessionHandle,
  type RemoteVoiceFallbackInfo,
} from '../remote-voice-client.js';

export {
  formatActiveVoiceServiceLabel,
  getVoiceRecognitionEngine,
  isIosNativePlatform,
  isStreamingSpeechAvailable,
  openNativeAppSettings,
  VOICE_ENGINE_STORAGE_KEY,
  type ActiveVoiceServiceInfo,
  type ActiveVoiceServiceKind,
  type VoiceRecognitionEngine,
};

export function canSwitchVoiceEngine(): boolean {
  return isCapacitorNative() && isStreamingSpeechAvailable();
}

export type VoiceLanguageMode = 'follow' | 'auto';
export const VOICE_LANG_STORAGE_KEY = 'imcodes_voice_lang';

/** Read the persisted speech recognition language mode ('follow' UI language by default, or 'auto'). */
export function getVoiceLanguageMode(): VoiceLanguageMode {
  try {
    const saved = globalThis.localStorage?.getItem(VOICE_LANG_STORAGE_KEY);
    return saved === 'auto' ? 'auto' : 'follow';
  } catch {
    return 'follow';
  }
}

/** Persist the speech recognition language mode ('follow' or 'auto'). */
export function setVoiceLanguageMode(mode: VoiceLanguageMode): void {
  try {
    globalThis.localStorage?.setItem(VOICE_LANG_STORAGE_KEY, mode);
  } catch { /* localStorage may be unavailable in restricted contexts */ }
}

/** Resolve the native speech-recognition locale for the active voice mode, or undefined in auto-detect mode. */
export function pickRecognitionLocale(preferredLang?: string): string | undefined {
  if (getVoiceLanguageMode() === 'auto') return undefined;
  return pickLocale(preferredLang);
}

/** Resolve the user's active UI language preference first, then system navigator language, then <html lang>. */
function resolvePreferredLanguageTag(preferredLang?: string): string {
  if (typeof preferredLang === 'string' && preferredLang.trim()) {
    return preferredLang.trim();
  }
  try {
    const saved = globalThis.localStorage?.getItem('imcodes_lang');
    if (typeof saved === 'string') {
      const trimmed = saved.trim();
      if (trimmed && trimmed !== UI_LOCALE_FOLLOW_SYSTEM) {
        return trimmed;
      }
    }
  } catch { /* localStorage may be unavailable in restricted contexts */ }
  // Prefer system/browser language before static <html lang="en"> from index.html when imcodes_lang is unset,
  // matching i18n detectUiLanguage() so a Chinese OS with English fallback HTML doesn't force English ASR.
  const sysLang = typeof navigator !== 'undefined' ? resolveSystemLanguageTag() : '';
  if (sysLang) return sysLang;
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang?.trim() : '';
  if (docLang) return docLang;
  return 'en-US';
}

/** Native (Capacitor) speech-recognition locale tags. */
export function pickLocale(preferredLang?: string): string {
  const lang = resolvePreferredLanguageTag(preferredLang).toLowerCase();
  if (lang.startsWith('zh')) {
    return lang.includes('tw') || lang.includes('hk') || lang.includes('hant') ? 'zh-Hant' : 'zh-Hans';
  }
  if (lang.startsWith('ja')) return 'ja-JP';
  if (lang.startsWith('ko')) return 'ko-KR';
  if (lang.startsWith('es')) return 'es-ES';
  if (lang.startsWith('ru')) return 'ru-RU';
  return 'en-US';
}

function mapWebLocaleTag(rawTag: string, preserveOtherRegion = false): string {
  const trimmed = rawTag.trim();
  const lang = trimmed.toLowerCase();
  if (lang.startsWith('zh')) {
    return lang.includes('tw') || lang.includes('hk') || lang.includes('hant') ? 'zh-TW' : 'zh-CN';
  }
  if (lang.startsWith('ja')) return 'ja-JP';
  if (lang.startsWith('ko')) return 'ko-KR';
  if (lang.startsWith('es')) return 'es-ES';
  if (lang.startsWith('ru')) return 'ru-RU';
  if (preserveOtherRegion && trimmed.includes('-')) return trimmed;
  return 'en-US';
}

function resolveSystemLanguageTag(): string {
  if (typeof navigator !== 'undefined') {
    const langs = Array.isArray(navigator.languages) ? navigator.languages : [];
    for (const entry of langs) {
      if (typeof entry === 'string' && entry.trim()) return entry.trim();
    }
    if (typeof navigator.language === 'string' && navigator.language.trim()) {
      return navigator.language.trim();
    }
  }
  return '';
}

/** Web Speech API auto-mode fallback locale from browser system language (ignores `<html lang>` and `imcodes_lang`). */
export function pickWebAutoLocale(): string {
  return mapWebLocaleTag(resolveSystemLanguageTag() || 'en-US', true);
}

/** Web Speech API locale tags (BCP-47, region-specific). */
export function pickWebLocale(preferredLang?: string): string {
  return mapWebLocaleTag(resolvePreferredLanguageTag(preferredLang), false);
}

export function isCapacitorNative(): boolean {
  return !!(globalThis as any).Capacitor?.isNativePlatform?.();
}

export function canOpenNativeAppSettings(): boolean {
  return isCapacitorNative() && isOpenNativeAppSettingsAvailable();
}

export function isPcAppNativeSpeech(): boolean {
  if (isCapacitorNative()) return false;
  return isPcAppInlineVoiceSupported();
}

function isNative(): boolean {
  return isCapacitorNative() || isPcAppNativeSpeech();
}

function getWebSpeechCtor(): any {
  const g = globalThis as any;
  return g.SpeechRecognition || g.webkitSpeechRecognition || null;
}

function isWebSpeechAvailable(): boolean {
  return !isNative() && !!getWebSpeechCtor();
}

export function isAvailable(): boolean {
  return (
    isNative()
    || isWebSpeechAvailable()
    || hasOnlinePrimaryRemoteProvider()
    || isPrimaryRemoteProviderInCooldown()
    || isPrimaryRemoteProviderPendingRecovery()
  );
}

let _pcAppDeniedTarget: 'mic' | 'speech' | null = null;

export function getPcAppPermissionDeniedTarget(): 'mic' | 'speech' | null {
  return _pcAppDeniedTarget;
}

export function clearPcAppPermissionDeniedTarget(): void {
  _pcAppDeniedTarget = null;
}

function createPcAppSpeechRecognition(bridge: PcAppBridge): Omit<NativeSpeechRecognition, 'start' | 'addListener'> & {
  checkPermissions: () => Promise<{ speechRecognition: 'granted' | 'denied' | 'prompt' }>;
  start: (options?: { language?: string; initialPcmBase64?: string; finalizeOnly?: boolean; hotwords?: string[]; fallbackReason?: string }) => Promise<{ matches?: string[] } | void>;
  addListener: (eventName: string, listenerFunc: (data: any) => void) => Promise<PluginListenerHandle>;
} {
  const voice = bridge.voice!;
  const listeners = new Map<string, Set<(data: any) => void>>();
  let ipcUnsub: (() => void) | null = null;

  const dispatch = (eventName: string, payload: unknown) => {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const fn of [...set]) {
      fn(payload);
    }
  };

  const ensureSubscribed = () => {
    if (ipcUnsub || typeof voice.subscribe !== 'function') return;
    ipcUnsub = voice.subscribe((ev: PcAppVoiceEvent) => {
      if (!ev || typeof ev.type !== 'string') return;
      if (ev.type === 'loading') {
        dispatch('listeningState', { status: 'loading', ...(ev.variant ? { variant: ev.variant } : {}) });
      } else if (ev.type === 'start') {
        dispatch('listeningState', { status: 'started' });
      } else if (ev.type === 'result') {
        dispatch('partialResults', { matches: [ev.text], isFinal: ev.isFinal });
      } else if (ev.type === 'level') {
        dispatch('audioLevel', { level: ev.value });
      } else if (ev.type === 'error') {
        if (ev.code === 'permission_denied') {
          _pcAppDeniedTarget = ev.target ?? 'mic';
          dispatch('recognitionError', { message: 'permission_denied' });
        } else {
          dispatch('recognitionError', { message: ev.message || ev.code || 'Speech recognition failed' });
        }
      } else if (ev.type === 'end') {
        dispatch('listeningState', { status: 'stopped' });
      }
    });
  };

  const mapPerms = (perms?: { mic?: string; speech?: string } | null): 'granted' | 'denied' | 'prompt' => {
    if (!perms) return 'denied';
    if (isPcAppVoicePermissionsGranted(perms as { mic: any; speech: any })) {
      _pcAppDeniedTarget = null;
      return 'granted';
    }
    if (perms.mic === 'not-determined' || perms.speech === 'not-determined') {
      return 'prompt';
    }
    _pcAppDeniedTarget = perms.mic !== 'granted' ? 'mic' : 'speech';
    return 'denied';
  };

  return {
    available: async () => ({ available: voice.isNativeSpeechSupported?.() === true }),
    checkPermissions: async () => {
      const perms = await voice.getPermissions?.();
      return { speechRecognition: mapPerms(perms) };
    },
    requestPermissions: async () => {
      if (typeof voice.getPermissions === 'function') {
        const existing = await voice.getPermissions().catch(() => null);
        if (existing && isPcAppVoicePermissionsGranted(existing)) {
          _pcAppDeniedTarget = null;
          return { speechRecognition: 'granted', prompted: false };
        }
        if (existing && existing.mic !== 'not-determined' && existing.speech !== 'not-determined') {
          const mapped = mapPerms(existing);
          return { speechRecognition: mapped === 'granted' ? 'granted' : 'denied', prompted: false };
        }
      }
      const perms = await voice.requestPermissions?.();
      const mapped = mapPerms(perms);
      return { speechRecognition: mapped === 'granted' ? 'granted' : 'denied' };
    },
    start: async (options?: { language?: string; initialPcmBase64?: string; finalizeOnly?: boolean; hotwords?: string[]; fallbackReason?: string }) => {
      ensureSubscribed();
      const res = await voice.startListening?.({
        ...(options?.language ? { locale: options.language } : {}),
        ...(options?.initialPcmBase64 ? { initialPcmBase64: options.initialPcmBase64 } : {}),
        ...(options?.finalizeOnly ? { finalizeOnly: true } : {}),
        ...(options?.hotwords && options.hotwords.length > 0 ? { hotwords: options.hotwords } : {}),
        ...(options?.fallbackReason ? { fallbackReason: options.fallbackReason } : {}),
      });
      if (!res || res.ok !== true) {
        if (res?.error === 'permission_denied') {
          _pcAppDeniedTarget = res.target ?? 'mic';
          throw new Error('permission_denied');
        }
        throw new Error(res?.error || 'Speech recognition failed to start');
      }
      _pcAppDeniedTarget = null;
      return { matches: [] };
    },
    stop: async () => {
      await voice.stopListening?.({ abort: false });
      ipcUnsub?.();
      ipcUnsub = null;
    },
    abort: async () => {
      await voice.stopListening?.({ abort: true });
      ipcUnsub?.();
      ipcUnsub = null;
    },
    addListener: async (eventName: string, listenerFunc: (data: any) => void) => {
      ensureSubscribed();
      let set = listeners.get(eventName);
      if (!set) {
        set = new Set();
        listeners.set(eventName, set);
      }
      set.add(listenerFunc);
      return {
        remove: async () => {
          set?.delete(listenerFunc);
          let hasAny = false;
          for (const s of listeners.values()) {
            if (s.size > 0) {
              hasAny = true;
              break;
            }
          }
          if (!hasAny) {
            ipcUnsub?.();
            ipcUnsub = null;
          }
        },
      };
    },
  } as unknown as Omit<NativeSpeechRecognition, 'start' | 'addListener'> & {
    abort?: () => Promise<void>;
    checkPermissions: () => Promise<{ speechRecognition: 'granted' | 'denied' | 'prompt' }>;
    start: (options?: { language?: string; initialPcmBase64?: string; finalizeOnly?: boolean; hotwords?: string[] }) => Promise<{ matches?: string[] } | void>;
    addListener: (eventName: string, listenerFunc: (data: any) => void) => Promise<PluginListenerHandle>;
  };
}

interface CaptureOwner {
  id: number;
  retired: boolean;
  latencyAttemptToken?: symbol;
  hotwords?: CompiledVoiceHotwords;
  scope?: VoiceHotwordsScopeSnapshot;
  hasAudioLevel?: boolean;
  maxAudioLevel?: number;
  lastTrustedRealText?: string;
  lastNonEmptyText?: string;
  preFallbackText?: string;
  fallbackReason?: string;
  localResultReceived?: boolean;
  replacePreFallbackOnNonEmpty?: boolean;
  emittedPendingSingleHotword?: boolean;
  rawLocalText?: string;
  rawLocalIsFinal?: boolean;
  lastTrustedLiveLocalText?: string;
  initialPcmRecovered?: boolean;
  unrecoveredInitialPcm?: Int16Array;
  finalResultEmitted?: boolean;
  pendingInitialPcm?: { promise: Promise<void>; abort: () => void };
  unstartedBufferedPcm?: Int16Array;
  bufferedPcmConsumed?: boolean;
  notifiedListening?: boolean;
  normalStopRequested?: boolean;
  pendingFallback?: { promise: Promise<void>; abort: () => void };
  pendingPreReadyWait?: Promise<void>;
  resolvePreReadyWait?: () => void;
  onResult: ((text: string, isFinal: boolean) => void) | null;
  onListeningChange: ((listening: boolean) => void) | null;
  onError: ((error: string) => void) | null;
}

interface NativeSession {
  generation: number;
  owner: CaptureOwner;
  primaryRecognition?: NativeSpeechRecognition;
  recognition: NativeSpeechRecognition & { abort?: () => Promise<void> };
  isPcApp?: boolean;
  isFallback?: boolean;
  initialPcmBase64?: string;
  fallbackPcm?: Int16Array;
  text: string | null;
  final: boolean;
  aborted: boolean;
  retired: boolean;
  stopStarted: boolean;
  abortSent?: boolean;
  errorReported?: boolean;
  recognitionError?: string;
  primed: boolean;
  deferAudioPause: boolean;
  captureStarted: boolean;
  startInvoked: boolean;
  nativeInvoked?: boolean;
  inFlightRecoveryStop?: Promise<void> | null;
  accountKey: string | null;
  scopeEpoch: number;
  startedHotwordsKey?: string;
  captureToken?: string;
  supportsNativeCaptureSignal?: boolean;
  latencyReleasedReported?: boolean;
  listeningStateHandle?: PluginListenerHandle | null;
  abortPendingStart?: (() => void) | null;
  prefixSignal?: AbortSignal;
  handles: PluginListenerHandle[];
}

interface PrewarmCacheEntry {
  primary: NativeSpeechRecognition;
  effective: NativeSpeechRecognition;
  checkedAt: number;
  permissionGranted: boolean;
  available: boolean;
  verifiedByPrewarm?: boolean;
}

const PREWARM_CACHE_TTL_MS = 15_000;
/** Longer window used only by synchronous `pointerdown` gesture priming once mic permission was confirmed. */
const NATIVE_PRIME_CACHE_TTL_MS = 300_000;
/** Upper bound for quick native capability/permission checks during prewarm and start setup. */
export const NATIVE_PREWARM_CALL_TIMEOUT_MS = 3_500;
/** Upper bound for interactive native OS permission requests. */
export const NATIVE_PERMISSION_TIMEOUT_MS = 15_000;
/** Upper bound for native `recognition.start()` before falling back or failing out of `'starting'`. */
export const NATIVE_START_TIMEOUT_MS = 15_000;
/** Upper bound for normal native `stop()` drain (>15s so legitimate slow drains pass without timing out). */
export const NATIVE_STOP_DRAIN_MS = 20_000;
/** Bounded drain timeout for PC App local Qwen3-ASR segmented finalize drain (matches PC IPC 45s budget). */
export const PC_APP_FINALIZE_DRAIN_MS = 46_000;
/** Short cleanup bound when stopping an unsettled native `start()` that never began capture (`!captureStarted`). */
export const NATIVE_UNSTARTED_STOP_DRAIN_MS = 2_000;
/** Upper bound waiting for Web Speech `onstart`/`onaudiostart`/`onresult` after `rec.start()`. */
export const WEB_START_CONFIRM_TIMEOUT_MS = 5_000;

class VoiceTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoiceTimeoutError';
  }
}

class SilentSpeculativeAbortError extends Error {
  constructor() {
    super('Speculative prime aborted safely');
    this.name = 'SilentSpeculativeAbortError';
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => {
      timer = null;
      reject(new VoiceTimeoutError(message));
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(value);
      },
      (err) => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        reject(err);
      },
    );
  });
}

interface WebSession {
  generation: number;
  owner: CaptureOwner;
  rec: any;
  retired: boolean;
  ended: boolean;
  primed: boolean;
  deferAudioPause: boolean;
  captureStarted: boolean;
  accountKey: string | null;
  scopeEpoch: number;
  lastText: string;
  emittedFinal: boolean;
  earlyError: string | null;
  startConfirmTimer: ReturnType<typeof setTimeout> | null;
}

interface PrimedWebOutcome {
  generation: number;
  error: string | null;
  text: string | null;
  endedWithCapture: boolean;
  recoverableSilentStop?: boolean;
  accountKey?: string | null;
  scopeEpoch?: number;
  startedHotwordsKey?: string;
}

let _listening = false;
let _generation = 0;
let _ownerSeq = 0;
let _localNativeCaptureSeq = 0;
let _intentSeq = 0;
let _latestStartIntent = 0;
let _freshStartEpoch = 0;
let _lastStopIntent = 0;
let _pendingStart: { promise: Promise<boolean>; generation: number; session: NativeSession } | null = null;
let _pendingStop: Promise<void> | null = null;
let _pendingStopIsPlatformFallback = false;
let _pendingStopMaxWaitMs = NATIVE_STOP_DRAIN_MS + 1_000;

export type VoiceFirstFrameSource = 'native_tap_signal' | 'remote_pcm_frame' | 'audio_level_fallback';

export interface VoiceStartupLatencyEntry {
  seq: number;
  kind: 'first' | 'after_release';
  backend: string;
  /** First valid frame source; `native_tap_signal` / `remote_pcm_frame` reflect tap arrival over the JS bridge. */
  firstFrameSource?: VoiceFirstFrameSource;
  /** True when `firstFrameAtMs` includes native-to-JS bridge dispatch latency (JS monotonic `performance.now()`). */
  includesBridgeDispatch?: boolean;
  pressAtMs: number;
  firstFrameAtMs: number;
  startupMs: number;
  excludedPromptMs: number;
  hadPermissionPrompt: boolean;
  releaseGapMs: number | null;
}

interface VoiceLatencyAttempt {
  token: symbol;
  pressAtMs: number;
  excludedPromptMs: number;
  hadPermissionPrompt: boolean;
  promptExclusionApplied: boolean;
  pendingPromptCount: number;
  awaitingRemotePromptSettlement: boolean;
  pendingFirstFrame: {
    backend: string;
    atMs: number;
    firstFrameSource?: VoiceFirstFrameSource;
    includesBridgeDispatch?: boolean;
  } | null;
  recorded: boolean;
  released: boolean;
  releaseGapMs: number | null;
  kind: 'first' | 'after_release';
}

const MAX_VOICE_LATENCY_RECORDS = 16;
const MAX_ACTIVE_LATENCY_ATTEMPTS = 32;
let _voiceLatencySeq = 0;
let _lastVoiceCaptureReleasedAtMs: number | null = null;
const _voiceStartupLatencyHistory: VoiceStartupLatencyEntry[] = [];
const _voiceLatencyAttempts = new Map<symbol, VoiceLatencyAttempt>();
let _primedLatencyAttemptToken: symbol | null = null;
let _currentGestureLatencyToken: symbol | null = null;
let _pendingRemoteStopAttemptToken: symbol | null = null;

function nowMonotonicMs(): number {
  const perf = typeof globalThis !== 'undefined' ? (globalThis as { performance?: { now?: () => number } }).performance : undefined;
  if (perf && typeof perf.now === 'function') {
    return perf.now();
  }
  return Date.now();
}

function publishVoiceStartupLatencySnapshot(): void {
  try {
    (globalThis as Record<string, unknown>).__IMCODES_VOICE_LATENCY__ = [..._voiceStartupLatencyHistory];
  } catch { /* ignore read-only globals */ }
}

function createVoiceLatencyAttempt(nowMs = nowMonotonicMs()): VoiceLatencyAttempt {
  const token = Symbol('voice-latency-attempt');
  const attempt: VoiceLatencyAttempt = {
    token,
    pressAtMs: nowMs,
    excludedPromptMs: 0,
    hadPermissionPrompt: false,
    promptExclusionApplied: false,
    pendingPromptCount: 0,
    awaitingRemotePromptSettlement: false,
    pendingFirstFrame: null,
    recorded: false,
    released: false,
    releaseGapMs: _lastVoiceCaptureReleasedAtMs !== null
      ? Math.max(0, Math.round((nowMs - _lastVoiceCaptureReleasedAtMs) * 100) / 100)
      : null,
    kind: _lastVoiceCaptureReleasedAtMs === null ? 'first' : 'after_release',
  };
  _voiceLatencyAttempts.set(token, attempt);
  if (_voiceLatencyAttempts.size > MAX_ACTIVE_LATENCY_ATTEMPTS) {
    const oldestKey = _voiceLatencyAttempts.keys().next().value;
    if (oldestKey !== undefined && oldestKey !== token) {
      _voiceLatencyAttempts.delete(oldestKey);
    }
  }
  return attempt;
}

/** Mark the user-press timestamp on the JS monotonic clock (`performance.now()`) for startup-to-first-frame measurement. */
export function markVoicePressTimestamp(
  nowMsOrOptions?: number | { nowMs?: number; keepIfPrimed?: boolean },
): symbol {
  const keepIfPrimed = typeof nowMsOrOptions === 'object' && nowMsOrOptions !== null
    ? nowMsOrOptions.keepIfPrimed === true
    : false;
  const nowMs = typeof nowMsOrOptions === 'number'
    ? nowMsOrOptions
    : (nowMsOrOptions?.nowMs ?? nowMonotonicMs());
  if (keepIfPrimed) {
    const existingToken = _primedLatencyAttemptToken ?? _currentGestureLatencyToken;
    const existing = existingToken ? _voiceLatencyAttempts.get(existingToken) : undefined;
    if (existing && !existing.released) {
      return existing.token;
    }
  }
  const attempt = createVoiceLatencyAttempt(nowMs);
  _currentGestureLatencyToken = attempt.token;
  return attempt.token;
}

function claimLatencyAttemptTokenForPrime(): symbol {
  const existingToken = _primedLatencyAttemptToken ?? _currentGestureLatencyToken;
  const existing = existingToken ? _voiceLatencyAttempts.get(existingToken) : undefined;
  if (existing && !existing.released) {
    return existing.token;
  }
  const attempt = createVoiceLatencyAttempt();
  _currentGestureLatencyToken = attempt.token;
  return attempt.token;
}

function claimLatencyAttemptTokenForStart(): symbol {
  const primedToken = _primedLatencyAttemptToken;
  if (primedToken) {
    _primedLatencyAttemptToken = null;
    const primedAttempt = _voiceLatencyAttempts.get(primedToken);
    if (primedAttempt && !primedAttempt.released) {
      if (_currentGestureLatencyToken === primedToken) {
        _currentGestureLatencyToken = null;
      }
      return primedToken;
    }
  }
  const gestureToken = _currentGestureLatencyToken;
  if (gestureToken) {
    _currentGestureLatencyToken = null;
    const gestureAttempt = _voiceLatencyAttempts.get(gestureToken);
    if (gestureAttempt && !gestureAttempt.released) {
      return gestureToken;
    }
  }
  return createVoiceLatencyAttempt().token;
}

function cancelVoiceLatencyAttempt(attemptToken: symbol | undefined): void {
  if (!attemptToken) return;
  if (_primedLatencyAttemptToken === attemptToken) {
    _primedLatencyAttemptToken = null;
  }
  if (_currentGestureLatencyToken === attemptToken) {
    _currentGestureLatencyToken = null;
  }
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (attempt && !attempt.recorded) {
    attempt.released = true;
    _voiceLatencyAttempts.delete(attemptToken);
  }
}

function finalizeVoiceLatencyAttempt(
  attempt: VoiceLatencyAttempt,
  backend: string,
  firstFrameAtMs: number,
  firstFrameSource?: VoiceFirstFrameSource,
  includesBridgeDispatch?: boolean,
): void {
  if (attempt.recorded || attempt.released) return;
  attempt.recorded = true;
  attempt.pendingFirstFrame = null;
  const startupMs = Math.max(0, Math.round((firstFrameAtMs - attempt.pressAtMs - attempt.excludedPromptMs) * 100) / 100);
  const entry: VoiceStartupLatencyEntry = {
    seq: ++_voiceLatencySeq,
    kind: attempt.kind,
    backend,
    ...(firstFrameSource ? { firstFrameSource } : {}),
    ...(includesBridgeDispatch !== undefined ? { includesBridgeDispatch } : {}),
    pressAtMs: Math.round(attempt.pressAtMs * 100) / 100,
    firstFrameAtMs: Math.round(firstFrameAtMs * 100) / 100,
    startupMs,
    excludedPromptMs: Math.round(attempt.excludedPromptMs * 100) / 100,
    hadPermissionPrompt: attempt.hadPermissionPrompt,
    releaseGapMs: attempt.releaseGapMs,
  };
  _voiceStartupLatencyHistory.push(entry);
  if (_voiceStartupLatencyHistory.length > MAX_VOICE_LATENCY_RECORDS) {
    _voiceStartupLatencyHistory.splice(0, _voiceStartupLatencyHistory.length - MAX_VOICE_LATENCY_RECORDS);
  }
  publishVoiceStartupLatencySnapshot();
  console.info(
    `[voice:latency] #${entry.seq} (${entry.kind}${entry.releaseGapMs !== null ? `, gap=${entry.releaseGapMs}ms` : ''}) backend=${entry.backend} source=${entry.firstFrameSource ?? 'unknown'} startupMs=${entry.startupMs}ms excludedPromptMs=${entry.excludedPromptMs}ms${entry.includesBridgeDispatch ? ' (includesBridgeDispatch)' : ''}`,
  );
}

function beginVoicePermissionPromptCheck(attemptToken: symbol | undefined): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.released || attempt.recorded) return;
  attempt.pendingPromptCount += 1;
}

function settleVoicePermissionPromptCheck(
  attemptToken: symbol | undefined,
  durationMs: number,
  didActualPrompt: boolean,
): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.released) return;
  if (attempt.pendingPromptCount > 0) {
    attempt.pendingPromptCount -= 1;
  }
  if (!attempt.recorded && didActualPrompt && Number.isFinite(durationMs) && durationMs > 0) {
    attempt.hadPermissionPrompt = true;
    if (!attempt.promptExclusionApplied) {
      attempt.excludedPromptMs += durationMs;
      attempt.promptExclusionApplied = true;
    }
  }
  if (
    !attempt.recorded
    && !attempt.awaitingRemotePromptSettlement
    && attempt.pendingPromptCount === 0
    && attempt.pendingFirstFrame !== null
  ) {
    finalizeVoiceLatencyAttempt(
      attempt,
      attempt.pendingFirstFrame.backend,
      attempt.pendingFirstFrame.atMs,
      attempt.pendingFirstFrame.firstFrameSource,
      attempt.pendingFirstFrame.includesBridgeDispatch,
    );
  }
}

function settleRemoteVoicePermissionPrompt(
  attemptToken: symbol | undefined,
  permissionPromptMs: number,
): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.released) return;
  attempt.awaitingRemotePromptSettlement = false;
  if (!attempt.recorded && Number.isFinite(permissionPromptMs) && permissionPromptMs > 0) {
    attempt.hadPermissionPrompt = true;
    if (!attempt.promptExclusionApplied) {
      attempt.excludedPromptMs += permissionPromptMs;
      attempt.promptExclusionApplied = true;
    }
  }
  if (
    !attempt.recorded
    && attempt.pendingPromptCount === 0
    && attempt.pendingFirstFrame !== null
  ) {
    finalizeVoiceLatencyAttempt(
      attempt,
      attempt.pendingFirstFrame.backend,
      attempt.pendingFirstFrame.atMs,
      attempt.pendingFirstFrame.firstFrameSource,
      attempt.pendingFirstFrame.includesBridgeDispatch,
    );
  }
}

function noteVoiceFirstValidAudioFrame(
  attemptToken: symbol | undefined,
  backend: string,
  info?: {
    extraPromptMs?: number;
    permissionPromptPending?: boolean;
    firstFrameSource?: VoiceFirstFrameSource;
    includesBridgeDispatch?: boolean;
  },
): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.recorded || attempt.released) return;
  const atMs = nowMonotonicMs();
  const extraPromptMs = info?.extraPromptMs ?? 0;
  if (Number.isFinite(extraPromptMs) && extraPromptMs > 0) {
    attempt.hadPermissionPrompt = true;
    if (!attempt.promptExclusionApplied) {
      attempt.excludedPromptMs += extraPromptMs;
      attempt.promptExclusionApplied = true;
    }
  }
  if (info?.permissionPromptPending) {
    attempt.awaitingRemotePromptSettlement = true;
  }
  if (attempt.pendingPromptCount > 0 || attempt.awaitingRemotePromptSettlement) {
    if (!attempt.pendingFirstFrame) {
      attempt.pendingFirstFrame = {
        backend,
        atMs,
        ...(info?.firstFrameSource ? { firstFrameSource: info.firstFrameSource } : {}),
        ...(info?.includesBridgeDispatch !== undefined ? { includesBridgeDispatch: info.includesBridgeDispatch } : {}),
      };
    }
    return;
  }
  finalizeVoiceLatencyAttempt(attempt, backend, atMs, info?.firstFrameSource, info?.includesBridgeDispatch);
}

function markVoiceCaptureReleasedForToken(
  attemptToken: symbol | undefined,
  nowMs = nowMonotonicMs(),
): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.released) return;
  attempt.released = true;
  _voiceLatencyAttempts.delete(attemptToken);
  if (_primedLatencyAttemptToken === attemptToken) {
    _primedLatencyAttemptToken = null;
  }
  if (_currentGestureLatencyToken === attemptToken) {
    _currentGestureLatencyToken = null;
  }
  _lastVoiceCaptureReleasedAtMs = _lastVoiceCaptureReleasedAtMs === null
    ? nowMs
    : Math.max(_lastVoiceCaptureReleasedAtMs, nowMs);
}

function retireVoiceLatencyAttemptWithoutReleaseStamp(attemptToken: symbol | undefined): void {
  if (!attemptToken) return;
  const attempt = _voiceLatencyAttempts.get(attemptToken);
  if (!attempt || attempt.released) return;
  attempt.released = true;
  _voiceLatencyAttempts.delete(attemptToken);
  if (_primedLatencyAttemptToken === attemptToken) {
    _primedLatencyAttemptToken = null;
  }
  if (_currentGestureLatencyToken === attemptToken) {
    _currentGestureLatencyToken = null;
  }
}

export function getVoiceStartupLatencyHistory(): VoiceStartupLatencyEntry[] {
  return [..._voiceStartupLatencyHistory];
}

export function clearVoiceStartupLatencyHistory(): void {
  _voiceStartupLatencyHistory.length = 0;
  _voiceLatencySeq = 0;
  _lastVoiceCaptureReleasedAtMs = null;
  _voiceLatencyAttempts.clear();
  _primedLatencyAttemptToken = null;
  _currentGestureLatencyToken = null;
  _pendingRemoteStopAttemptToken = null;
  publishVoiceStartupLatencySnapshot();
}

function isPlatformFallbackSession(session: NativeSession | null | undefined): boolean {
  return Boolean(session && !session.isPcApp && session.recognition === getPlatformFallbackSpeechRecognition());
}

function setPendingStop(
  promise: Promise<void>,
  maxWaitMs: number,
  isPlatformFallback = false,
): void {
  _pendingStopMaxWaitMs = maxWaitMs;
  _pendingStopIsPlatformFallback = isPlatformFallback || (_pendingStop !== null && _pendingStopIsPlatformFallback);
  _pendingStop = promise;
  syncTtsVoiceSuppression();
}

function clearPendingStopIfCurrent(promise: Promise<void>): void {
  if (_pendingStop === promise) {
    _pendingStop = null;
    _pendingStopIsPlatformFallback = false;
  }
  syncTtsVoiceSuppression();
}
let _nativeSession: NativeSession | null = null;
let _activeOwner: CaptureOwner | null = null;
let _prewarmCache: PrewarmCacheEntry | null = null;
let _lastAuthorizedPrewarm: PrewarmCacheEntry | null = null;
let _prewarmEpoch = 0;
let _prewarmInFlight: {
  promise: Promise<void>;
  remoteProbePromise: Promise<void>;
  requestPermission: boolean;
  recognition: NativeSpeechRecognition;
  epoch: number;
} | null = null;
const _primeReadinessListeners = new Set<() => void>();

function notifyPrimeReadinessChanged(): void {
  for (const listener of [..._primeReadinessListeners]) {
    try {
      listener();
    } catch {
      // Isolate subscribers.
    }
  }
}

export function subscribePrimeReadiness(listener: () => void): () => void {
  _primeReadinessListeners.add(listener);
  return () => {
    _primeReadinessListeners.delete(listener);
  };
}

subscribeRemoteMicPermissionChange(notifyPrimeReadinessChanged);
let _onLevel: ((level: number) => void) | null = null;
let _onModelLoading: ((loading: boolean, variant?: string) => void) | null = null;
let _modelLoadingActive = false;
let _onError: ((error: string) => void) | null = null;
let _scopedCallbacks: {
  intent: number;
  onLevel?: (level: number) => void;
  onModelLoading?: (loading: boolean, variant?: string) => void;
} | null = null;

function emitAudioLevel(level: number): void {
  (_scopedCallbacks?.onLevel ?? _onLevel)?.(level);
}

function clearScopedCallbacks(intent?: number): void {
  if (!_scopedCallbacks) return;
  if (intent !== undefined && _scopedCallbacks.intent !== intent) return;
  _scopedCallbacks = null;
}
let _lastError: string | null = null;

let _activeService: ActiveVoiceServiceInfo | null = null;
const _activeServiceListeners = new Set<(info: ActiveVoiceServiceInfo | null) => void>();
let _pcModelQuerySeq = 0;
let _cachedPcModelBridge: PcAppBridge['voice'] | null = null;
let _cachedPcModelChoice: PcAppSpeechModelChoice | null = null;

function isSameActiveVoiceService(a: ActiveVoiceServiceInfo | null, b: ActiveVoiceServiceInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.label === b.label && Boolean(a.isFallback) === Boolean(b.isFallback);
}

function setActiveVoiceService(next: ActiveVoiceServiceInfo | null): void {
  if (isSameActiveVoiceService(_activeService, next)) return;
  _activeService = next;
  for (const listener of [..._activeServiceListeners]) {
    try {
      listener(_activeService);
    } catch { /* keep notifying remaining listeners */ }
  }
}

export function getActiveVoiceService(): ActiveVoiceServiceInfo | null {
  return _activeService;
}

export function subscribeActiveVoiceService(
  listener: (info: ActiveVoiceServiceInfo | null) => void,
): () => void {
  _activeServiceListeners.add(listener);
  return () => {
    _activeServiceListeners.delete(listener);
  };
}

function formatRemoteProviderDisplayLabel(provider: RemoteVoiceProviderInfo): string {
  const displayName = provider.displayName?.trim() ?? '';
  const modelLabel = provider.modelLabel?.trim() ?? '';
  if (provider.providerKind === 'http_asr') {
    return displayName || modelLabel;
  }
  if (!modelLabel || displayName.includes(modelLabel)) {
    return displayName || modelLabel;
  }
  return displayName ? `${displayName} (${modelLabel})` : modelLabel;
}

function buildRemoteActiveService(provider: RemoteVoiceProviderInfo): ActiveVoiceServiceInfo {
  return {
    kind: provider.providerKind === 'http_asr' ? 'remote_http_asr' : 'remote_desktop',
    label: formatRemoteProviderDisplayLabel(provider),
  };
}

function syncPcModelCacheBridge(): void {
  const currentVoice = getPcAppBridge()?.voice ?? null;
  if (currentVoice !== _cachedPcModelBridge) {
    _cachedPcModelBridge = currentVoice;
    _cachedPcModelChoice = null;
  }
}

function resolvePcModelDisplayLabel(choice?: PcAppSpeechModelChoice | null): string | undefined {
  if (choice === 'qwen3-1.7b') return 'Qwen3-ASR 1.7B';
  if (choice === 'qwen3-0.6b') return 'Qwen3-ASR 0.6B';
  return undefined;
}

function parsePcModelVariantChoice(variant?: string): PcAppSpeechModelChoice | null {
  const normalized = variant?.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized === '1.7b' || normalized === 'qwen3-1.7b') return 'qwen3-1.7b';
  if (normalized === '0.6b' || normalized === 'qwen3-0.6b') return 'qwen3-0.6b';
  if (normalized === 'system') return 'system';
  return null;
}

function buildLocalActiveService(options?: {
  recognizer?: NativeSpeechRecognition;
  isFallback?: boolean;
}): ActiveVoiceServiceInfo {
  const isFallback = options?.isFallback === true;
  if (isPcAppNativeSpeech()) {
    syncPcModelCacheBridge();
    const label = resolvePcModelDisplayLabel(_cachedPcModelChoice);
    return {
      kind: 'local_pc_model',
      ...(label ? { label } : {}),
      ...(isFallback ? { isFallback: true } : {}),
    };
  }
  if (isCapacitorNative()) {
    const useBuiltin = isStreamingSpeechAvailable() && getVoiceRecognitionEngine() === 'builtin';
    const isFallbackPlatform = useBuiltin && options?.recognizer
      ? options.recognizer === getPlatformFallbackSpeechRecognition()
      : false;
    return {
      kind: useBuiltin && !isFallbackPlatform ? 'local_builtin' : 'local_system',
      ...(isFallback ? { isFallback: true } : {}),
    };
  }
  return {
    kind: 'local_web',
    ...(isFallback ? { isFallback: true } : {}),
  };
}

function refreshPcAppSpeechModelForSession(
  owner: CaptureOwner,
  generation: number,
  isFallback: boolean,
): void {
  if (!isPcAppNativeSpeech()) return;
  syncPcModelCacheBridge();
  const voice = getPcAppBridge()?.voice;
  if (!voice) return;
  const querySeq = ++_pcModelQuerySeq;
  const readPromise = typeof voice.getSpeechModelStatus === 'function'
    ? voice.getSpeechModelStatus().then((status) => status?.activeBackend ?? status?.selectedModel ?? null)
    : typeof voice.getSpeechModel === 'function'
      ? voice.getSpeechModel()
      : null;
  if (!readPromise) return;
  void Promise.resolve(readPromise)
    .then((choice) => {
      if (
        querySeq !== _pcModelQuerySeq
        || generation !== _generation
        || !isOwnerCurrent(owner)
      ) {
        return;
      }
      if (choice === 'system' || choice === 'qwen3-0.6b' || choice === 'qwen3-1.7b') {
        syncPcModelCacheBridge();
        _cachedPcModelChoice = choice;
      }
      if (_activeService === null || _activeService.kind !== 'local_pc_model') {
        return;
      }
      const label = resolvePcModelDisplayLabel(_cachedPcModelChoice);
      setActiveVoiceService({
        kind: 'local_pc_model',
        ...(label ? { label } : {}),
        ...(isFallback ? { isFallback: true } : {}),
      });
    })
    .catch(() => {});
}

function setModelLoadingState(loading: boolean, variant?: string): void {
  if (!loading && !_modelLoadingActive) return;
  _modelLoadingActive = loading;
  (_scopedCallbacks?.onModelLoading ?? _onModelLoading)?.(loading, variant);
}

function clearPrewarmCaches(): void {
  _prewarmCache = null;
  _lastAuthorizedPrewarm = null;
}

/**
 * Returns true whenever any local, remote, or in-flight capture/stop/handoff owner holds or is
 * draining microphone / AVAudioSession hardware so idle prewarm or preference setters never
 * preempt an active recording or ongoing flush.
 */
function hasActiveAudioCaptureForReleaseGuard(): boolean {
  if (_pendingStop || _pendingRemoteStop || _pendingRemoteAbort || _pendingFinalizePromise) {
    return true;
  }
  if (_pendingLocalHandoff) {
    return true;
  }
  if (_listening || _activeRemoteSession !== null) {
    return true;
  }
  if (_pendingRemoteStart && !_pendingRemoteStart.aborted) {
    return true;
  }
  if (_nativeSession && !_nativeSession.retired && !_nativeSession.aborted) {
    return true;
  }
  if (_pendingStart && !_pendingStart.session.retired && !_pendingStart.session.aborted) {
    return true;
  }
  if (_webSession && !_webSession.retired && !_webSession.ended) {
    return true;
  }
  if (_pendingDeferredRemotePrime) {
    return true;
  }
  if (typeof hasRemoteVoiceCapturePrime === 'function' && hasRemoteVoiceCapturePrime()) {
    return true;
  }
  return false;
}

/** Persist the native speech engine preference and invalidate cached recognizer prewarm state. */
export function setVoiceRecognitionEngine(engine: VoiceRecognitionEngine): void {
  persistVoiceRecognitionEngine(engine);
  clearPrewarmCaches();
  _prewarmEpoch++;
  if (engine === 'system' && !hasActiveAudioCaptureForReleaseGuard()) {
    void releaseNativeAudioSession({ onlyIfIdle: true });
  }
}

function setAuthorizedPrewarmEntry(entry: PrewarmCacheEntry): void {
  if (entry.permissionGranted && entry.available) {
    _lastAuthorizedPrewarm = entry;
    notifyPrimeReadinessChanged();
  } else {
    _lastAuthorizedPrewarm = null;
  }
}

// --- Web Speech API fallback state (desktop & mobile browsers) ---
let _webSession: WebSession | null = null;
let _primedOutcome: PrimedWebOutcome | null = null;
let _webDrainCancel: (() => void) | null = null;
let _webStream: MediaStream | null = null;
let _webAudioCtx: AudioContext | null = null;
let _webLevelRAF: number | null = null;

function isSessionScopeValid(session: { accountKey: string | null; scopeEpoch: number }): boolean {
  return isVoiceHotwordsScopeValid({
    accountKey: session.accountKey,
    epoch: session.scopeEpoch,
  });
}

function recordPrimedOutcome(params: {
  generation: number;
  error: string | null;
  text: string | null;
  endedWithCapture: boolean;
  recoverableSilentStop?: boolean;
  session?: { accountKey: string | null; scopeEpoch: number };
  scope?: VoiceHotwordsScopeSnapshot;
  startedHotwordsKey?: string;
}): void {
  const accountKey = params.session
    ? params.session.accountKey
    : (params.scope ?? getVoiceHotwordsScopeSnapshot()).accountKey;
  const scopeEpoch = params.session
    ? params.session.scopeEpoch
    : (params.scope ?? getVoiceHotwordsScopeSnapshot()).epoch;
  _primedOutcome = {
    generation: params.generation,
    error: params.error,
    text: params.text,
    endedWithCapture: params.endedWithCapture,
    ...(params.recoverableSilentStop ? { recoverableSilentStop: true } : {}),
    accountKey,
    scopeEpoch,
    ...(params.startedHotwordsKey !== undefined ? { startedHotwordsKey: params.startedHotwordsKey } : {}),
  };
}

// --- Shared remote ASR session state ---
interface EagerRemoteStartState {
  intent: number;
  scope: VoiceHotwordsScopeSnapshot;
  latencyAttemptToken?: symbol;
  aborted: boolean;
  releasedToSend: boolean;
  captureStarted: boolean;
  listeningNotified: boolean;
  failedReason: string | null;
  failedPermission: boolean;
  hasAudioLevel?: boolean;
  maxAudioLevel?: number;
  onListeningChange?: (listening: boolean) => void;
  adoptedOwner: CaptureOwner | null;
  activeHandle?: ActiveRemoteVoiceSessionHandle;
  primeOwnerToken: symbol;
  abortCtrl: AbortController;
  retryAbortCtrl: AbortController;
  wakeBusyDrainWait?: (() => void) | null;
  handoffPromise: Promise<void>;
  resolveHandoff: () => void;
  donePromise: Promise<void>;
  resolveDone: () => void;
}
interface HotwordsSessionContext {
  scope: VoiceHotwordsScopeSnapshot;
  projectKey: string | null;
  termsKey: string;
}

let _pendingRemoteAbort: AbortController | null = null;
let _pendingRemoteStart: EagerRemoteStartState | null = null;
let _activeRemoteSession: {
  handle: ActiveRemoteVoiceSessionHandle;
  owner: CaptureOwner;
  generation: number;
  context: HotwordsSessionContext;
} | null = null;
let _pendingRemoteStop: Promise<void> | null = null;
let _pendingDeferredRemotePrime = false;
let _remoteGesturePrimeEpoch = 0;
let _pendingRemoteStopAbort: (() => void) | null = null;
let _pendingSelfRouteAbort: AbortController | null = null;
let _pendingFinalizeAbort: (() => void) | null = null;
let _pendingFinalizePromise: Promise<void> | null = null;
let _pendingLocalHandoff: {
  promise: Promise<boolean>;
  hasRecoverableBufferedPcm: boolean;
  finish: (abort: boolean) => void;
} | null = null;
let _lastObservedAuthScope: VoiceHotwordsScopeSnapshot = getVoiceHotwordsScopeSnapshot();

function isStartIntentSuperseded(
  startIntent: number,
  freshEpoch: number,
  scope: VoiceHotwordsScopeSnapshot,
  options?: { allowNormalStopRelease?: boolean },
): boolean {
  if (freshEpoch !== _freshStartEpoch || startIntent !== _latestStartIntent) {
    return true;
  }
  if (!options?.allowNormalStopRelease && startIntent < _lastStopIntent) {
    return true;
  }
  return !isVoiceHotwordsScopeValid(scope);
}

function cancelPendingDeferredRemotePrime(): void {
  _remoteGesturePrimeEpoch += 1;
  _pendingDeferredRemotePrime = false;
}

function clearListeningIfNoNewerCapture(expectedIntent: number, expectedFreshEpoch?: number): void {
  if (expectedFreshEpoch !== undefined && expectedFreshEpoch !== _freshStartEpoch) {
    return;
  }
  if (
    _intentSeq === expectedIntent
    || (!_activeOwner && !_pendingRemoteStart && !_activeRemoteSession && !_nativeSession && !_webSession && !_pendingStart)
  ) {
    _listening = false;
    syncTtsVoiceSuppression();
  }
}

function cancelPendingEagerRemoteStart(eager: EagerRemoteStartState, abortEager: boolean): void {
  if (abortEager) {
    eager.aborted = true;
    eager.abortCtrl.abort();
  } else {
    eager.releasedToSend = true;
  }
  eager.wakeBusyDrainWait?.();
  eager.retryAbortCtrl.abort();
  if (!abortEager) {
    return;
  }
  if (_pendingRemoteStart === eager) {
    _pendingRemoteStart = null;
  }
  cancelVoiceLatencyAttempt(eager.latencyAttemptToken);
  cancelRemoteVoiceCapturePrime(eager.primeOwnerToken);
  if (eager.listeningNotified) {
    eager.listeningNotified = false;
    _listening = false;
    eager.onListeningChange?.(false);
  }
  if (eager.adoptedOwner) {
    retireOwner(eager.adoptedOwner);
  }
  eager.resolveHandoff();
  eager.resolveDone();
}

function invalidateVoiceSessionsOnAuthScopeChange(): void {
  _pendingLocalHandoff?.finish(true);
  _primedOutcome = null;
  _listening = false;
  cancelPendingDeferredRemotePrime();
  cancelRemoteVoiceCapturePrime();
  if (_webSession) {
    void stopWebListening(true);
  }
  if (_pendingStart || _nativeSession) {
    const pending = _pendingStart;
    const session = pending?.session ?? _nativeSession;
    _pendingStart = null;
    if (session) {
      const shouldStop = shouldStopNativeSessionOnAbort(session, Boolean(session.startInvoked || _pendingStop));
      void beginNativeSessionAbort(session, shouldStop && !session.stopStarted ? (pending?.promise ?? null) : null, shouldStop);
    }
  }
  if (_pendingRemoteStart && !_pendingRemoteStart.aborted) {
    cancelPendingEagerRemoteStart(_pendingRemoteStart, true);
  }
  if (_pendingRemoteAbort) {
    const ctrl = _pendingRemoteAbort;
    _pendingRemoteAbort = null;
    ctrl.abort();
  }
  if (_pendingRemoteStopAbort) {
    const abortPendingStop = _pendingRemoteStopAbort;
    _pendingRemoteStopAbort = null;
    abortPendingStop();
  }
  if (_activeRemoteSession) {
    const active = _activeRemoteSession;
    _activeRemoteSession = null;
    retireOwner(active.owner);
    void beginPendingRemoteStop(active.handle, active.owner, active.generation, true);
  }
  if (_pendingFinalizeAbort) {
    const abortFinalize = _pendingFinalizeAbort;
    _pendingFinalizeAbort = null;
    abortFinalize();
  }
  if (_activeOwner && (!_activeOwner.scope || !isVoiceHotwordsScopeValid(_activeOwner.scope))) {
    retireOwner(_activeOwner);
  }
  if (!_activeOwner && !_listening && !_pendingStart && !_activeRemoteSession) {
    setActiveVoiceService(null);
  }
  syncTtsVoiceSuppression();
}

subscribeVoiceHotwordsChange(() => {
  const nextScope = getVoiceHotwordsScopeSnapshot();
  if (
    nextScope.accountKey === _lastObservedAuthScope.accountKey
    && nextScope.epoch === _lastObservedAuthScope.epoch
  ) {
    return;
  }
  _lastObservedAuthScope = nextScope;
  invalidateVoiceSessionsOnAuthScopeChange();
});

function trackPendingFinalize(promise: Promise<void>): Promise<void> {
  _pendingFinalizePromise = promise;
  return promise.finally(() => {
    if (_pendingFinalizePromise === promise) {
      _pendingFinalizePromise = null;
    }
  });
}

function canPcAppSystemFinalizePcm(): boolean {
  return getPcAppBridge()?.voice?.supportsSystemPcmFinalize === true;
}

function canFinalizeBufferedPcm(): boolean {
  if (isPcAppNativeSpeech()) {
    const voice = getPcAppBridge()?.voice;
    if (!voice || (voice.supportsPcmFinalize !== true && typeof voice.finalizePcmListening !== 'function')) {
      return false;
    }
    syncPcModelCacheBridge();
    return _cachedPcModelChoice !== 'system' || canPcAppSystemFinalizePcm();
  }
  if (isCapacitorNative()) {
    return isNativeTranscribePcmSupported() || isNativeTranscribePcmSupported('system');
  }
  return false;
}

function encodeInitialPcmForLocalStart(initialPcm?: Int16Array): string | undefined {
  if (!initialPcm || initialPcm.length === 0) return undefined;
  if (isPcAppNativeSpeech()) {
    syncPcModelCacheBridge();
    if (_cachedPcModelChoice === 'system' && !canPcAppSystemFinalizePcm()) return undefined;
    return encodeInt16PcmToBase64(initialPcm);
  }
  if (isCapacitorNative() && isStreamingSpeechAvailable() && getVoiceRecognitionEngine() !== 'system') {
    return encodeInt16PcmToBase64(initialPcm);
  }
  return undefined;
}

function getUnconsumedOwnerBufferedPcm(owner: CaptureOwner | null, session?: NativeSession | null): Int16Array | undefined {
  if (!owner || owner.retired || owner.bufferedPcmConsumed) return undefined;
  if (owner.pendingInitialPcm || owner.initialPcmRecovered || owner.pendingFallback) return undefined;
  if (owner.lastNonEmptyText?.trim() || owner.lastTrustedRealText?.trim()) return undefined;
  const pcm = owner.unstartedBufferedPcm ?? session?.fallbackPcm;
  return pcm && pcm.length > 0 ? pcm : undefined;
}

function startSystemPrefixTranscriptionIfRecognizerCannotAcceptInitialPcm(
  session: NativeSession,
  target: NativeSpeechRecognition,
  options?: { preferSystemEngine?: boolean },
): void {
  if (session.isPcApp || target !== getPlatformFallbackSpeechRecognition()) return;
  if (session.owner.unrecoveredInitialPcm) return;
  const pcm = getUnconsumedOwnerBufferedPcm(session.owner, session);
  if (!pcm || !isCapacitorNative()) return;
  const preferSystem = Boolean(options?.preferSystemEngine) || getVoiceRecognitionEngine() === 'system';
  const engine: 'builtin' | 'system' = preferSystem && isNativeTranscribePcmSupported('system')
    ? 'system'
    : (isNativeTranscribePcmSupported() ? 'builtin' : 'system');
  if (!isNativeTranscribePcmSupported(engine)) return;
  session.owner.bufferedPcmConsumed = true;
  session.owner.unstartedBufferedPcm = undefined;
  session.fallbackPcm = undefined;
  startSystemInitialPcmPrefixTranscription(session.owner, pcm, session.prefixSignal, {
    engine,
    fallbackToSystem: true,
  });
}

function ensureOwnerBufferedPcmFinalization(
  owner: CaptureOwner,
  session: NativeSession | null,
  options?: { reason?: string; trackGlobalPending?: boolean },
): Promise<void> | null {
  if (owner.pendingFallback) {
    return owner.pendingFallback.promise;
  }
  const pcm = getUnconsumedOwnerBufferedPcm(owner, session);
  if (!pcm || !canFinalizeBufferedPcm() || !isOwnerCurrent(owner)) {
    return null;
  }
  owner.bufferedPcmConsumed = true;
  owner.unstartedBufferedPcm = undefined;
  if (session) {
    session.fallbackPcm = undefined;
  }
  if (options?.reason) {
    setRemoteVoiceFallbackNotice(options.reason);
    owner.fallbackReason = owner.fallbackReason || options.reason;
  }
  freezeOwnerPreFallbackBaseline(owner);
  const finalizeCtrl = new AbortController();
  const abortFinalize = () => finalizeCtrl.abort();
  if (options?.trackGlobalPending) {
    _pendingFinalizeAbort = abortFinalize;
  }
  const rawPromise = finalizeBufferedSpeechOnOwner(owner, pcm, finalizeCtrl.signal).finally(() => {
    if (options?.trackGlobalPending && _pendingFinalizeAbort === abortFinalize) {
      _pendingFinalizeAbort = null;
    }
    if (owner.pendingFallback?.abort === abortFinalize) {
      owner.pendingFallback = undefined;
    }
  });
  const promise = options?.trackGlobalPending ? trackPendingFinalize(rawPromise) : rawPromise;
  owner.pendingFallback = { promise, abort: abortFinalize };
  return promise;
}

async function drainUnstartedOwnerBufferedPcmOnStop(
  owner: CaptureOwner | null,
  session: NativeSession | null,
  stopFailure: string | null,
): Promise<void> {
  if (!owner) return;
  const canRescue = isOwnerCurrent(owner)
    && !session?.aborted
    && (!session || _nativeSession === null || _nativeSession === session || !session.captureStarted);
  if (!canRescue) return;
  if (owner.pendingInitialPcm) {
    await owner.pendingInitialPcm.promise;
  } else if (owner.pendingFallback) {
    await owner.pendingFallback.promise;
  } else {
    const p = ensureOwnerBufferedPcmFinalization(owner, session, {
      reason: owner.fallbackReason,
      trackGlobalPending: true,
    });
    if (p) {
      await p;
    }
  }
  if (isOwnerCurrent(owner) && !session?.aborted) {
    if (owner.initialPcmRecovered && !owner.finalResultEmitted && (owner.lastNonEmptyText || owner.preFallbackText)) {
      owner.finalResultEmitted = true;
      owner.onResult?.((owner.lastNonEmptyText ?? owner.preFallbackText)!, true);
    }
    reportMissingFallbackContinuationIfNeeded(owner, stopFailure);
  }
}

function freezeOwnerPreFallbackBaseline(owner: CaptureOwner): void {
  if (owner.preFallbackText) return;
  const baseline = owner.hotwords
    ? (owner.lastTrustedRealText ?? owner.lastNonEmptyText)
    : (owner.lastNonEmptyText ?? owner.lastTrustedRealText);
  if (baseline) {
    owner.preFallbackText = baseline;
  }
}

async function finalizeBufferedSpeechOnOwner(
  owner: CaptureOwner,
  bufferedPcm: Int16Array,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted || !isOwnerCurrent(owner) || bufferedPcm.length === 0 || !canFinalizeBufferedPcm()) {
    return;
  }
  freezeOwnerPreFallbackBaseline(owner);
  const pcmBase64 = encodeInt16PcmToBase64(bufferedPcm);
  const locale = pickRecognitionLocale();
  const ownerHotwords = owner.hotwords?.asrTerms ?? owner.hotwords?.terms;
  if (isPcAppNativeSpeech()) {
    const bridge = getPcAppBridge();
    if (!bridge?.voice) return;
    const choicePromise = typeof bridge.voice.getSpeechModelStatus === 'function'
      ? bridge.voice.getSpeechModelStatus().then((status) => status?.activeBackend ?? status?.selectedModel ?? null)
      : typeof bridge.voice.getSpeechModel === 'function'
        ? bridge.voice.getSpeechModel()
        : null;
    if (choicePromise) {
      const choice = await choicePromise.catch(() => null);
      if (choice === 'system' || choice === 'qwen3-0.6b' || choice === 'qwen3-1.7b') {
        syncPcModelCacheBridge();
        _cachedPcModelChoice = choice;
      }
      if ((choice === 'system' && !canPcAppSystemFinalizePcm()) || signal.aborted || !isOwnerCurrent(owner)) {
        return;
      }
    }
    const rec = createPcAppSpeechRecognition(bridge);
    setActiveVoiceService(buildLocalActiveService({ recognizer: rec, isFallback: true }));
    const handles: PluginListenerHandle[] = [];
    let settled = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((res) => {
      resolveDone = res;
    });
    const finish = () => {
      if (settled) return;
      settled = true;
      resolveDone();
    };
    const onAbort = () => {
      finish();
      void bridge.voice?.stopListening?.({ abort: true }).catch(() => {});
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      handles.push(await rec.addListener('partialResults', (data: { matches?: string[]; isFinal?: boolean }) => {
        if (signal.aborted || !isOwnerCurrent(owner)) return;
        const text = data.matches?.[0] ?? '';
        if (text.trim() || data.isFinal) {
          emitOwnerResult(owner, text, Boolean(data.isFinal));
        }
      }));
      handles.push(await rec.addListener('recognitionError', (err: { message?: string }) => {
        if (!signal.aborted && isOwnerCurrent(owner) && err?.message) {
          reportOwnerError(owner, err.message);
        }
        finish();
      }));
      handles.push(await rec.addListener('listeningState', (state: { status?: string }) => {
        if (state?.status === 'stopped') {
          finish();
        }
      }));
      if (signal.aborted || !isOwnerCurrent(owner)) return;
      const fallbackReason = owner.fallbackReason?.trim();
      if (typeof bridge.voice.finalizePcmListening === 'function') {
        const res = await bridge.voice.finalizePcmListening({
          ...(locale ? { locale } : {}),
          pcmBase64,
          ...(ownerHotwords && ownerHotwords.length > 0 ? { hotwords: ownerHotwords } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
        });
        if (!res || res.ok !== true) {
          throw new Error(res?.error || 'Speech recognition failed to start');
        }
      } else {
        await rec.start({
          ...(locale ? { language: locale } : {}),
          initialPcmBase64: pcmBase64,
          finalizeOnly: true,
          ...(ownerHotwords && ownerHotwords.length > 0 ? { hotwords: ownerHotwords } : {}),
          ...(fallbackReason ? { fallbackReason } : {}),
        });
      }
      if (!signal.aborted) {
        await withTimeout(donePromise, getNativeStopDrainTimeoutMs(null), 'PC voice finalize timed out').catch(() => {
          void bridge.voice?.stopListening?.({ abort: true }).catch(() => {});
        });
      }
    } catch (err) {
      if (!signal.aborted && isOwnerCurrent(owner)) {
        const msg = err instanceof Error ? err.message : String(err ?? 'Speech recognition failed');
        if (msg) reportOwnerError(owner, msg);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      await Promise.allSettled(handles.map((h) => h.remove()));
      if (!_activeRemoteSession && !_nativeSession && !_webSession && !_pendingStart) {
        setActiveVoiceService(null);
      }
    }
    return;
  }

  setActiveVoiceService(buildLocalActiveService({ recognizer: getNativeSpeechRecognition(), isFallback: true }));
  let abortTimer: (( ) => void) | null = null;
  const abortPromise = new Promise<{ aborted: true }>((res) => {
    const onAbort = () => res({ aborted: true });
    abortTimer = onAbort;
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const raced = await Promise.race([
      withTimeout(
        transcribeNativePcm({
          pcmBase64,
          ...(locale ? { language: locale } : {}),
          ...(ownerHotwords && ownerHotwords.length > 0 && isStreamingSpeechAvailable() && getVoiceRecognitionEngine() !== 'system'
            ? { hotwords: ownerHotwords }
            : {}),
          fallbackToSystem: true,
        }),
        NATIVE_STOP_DRAIN_MS,
        'Offline transcription timed out',
      ),
      abortPromise,
    ]);
    if ('aborted' in raced || signal.aborted || !isOwnerCurrent(owner)) return;
    if (raced.ok) {
      if (raced.text.trim()) {
        emitOwnerResult(owner, raced.text, true);
      } else if (owner.lastNonEmptyText ?? owner.lastTrustedRealText) {
        emitOwnerResult(owner, '', true);
      } else if (!signal.aborted && isOwnerCurrent(owner)) {
        reportOwnerError(owner, owner.fallbackReason || 'No speech recognized');
      }
    } else if (!signal.aborted && isOwnerCurrent(owner)) {
      reportOwnerError(owner, raced.error || owner.fallbackReason || 'Offline transcription failed');
    }
  } catch (err) {
    if (!signal.aborted && isOwnerCurrent(owner)) {
      reportOwnerError(owner, err instanceof Error ? err.message : 'Offline transcription failed');
    }
  } finally {
    if (abortTimer) {
      signal.removeEventListener('abort', abortTimer);
    }
    if (!_activeRemoteSession && !_nativeSession && !_webSession && !_pendingStart) {
      setActiveVoiceService(null);
    }
  }
}

function createCaptureOwner(
  onResult: (text: string, isFinal: boolean) => void,
  onListeningChange?: (listening: boolean) => void,
  onError?: (error: string) => void,
  hotwords?: CompiledVoiceHotwords,
  scope: VoiceHotwordsScopeSnapshot = getVoiceHotwordsScopeSnapshot(),
  latencyAttemptToken?: symbol,
): CaptureOwner {
  return {
    id: ++_ownerSeq,
    retired: false,
    ...(latencyAttemptToken ? { latencyAttemptToken } : {}),
    ...(hotwords ? { hotwords } : {}),
    scope,
    onResult,
    onListeningChange: onListeningChange ?? null,
    onError: onError ?? null,
  };
}

function isOwnerCurrent(owner: CaptureOwner | null): boolean {
  return !!owner
    && !owner.retired
    && _activeOwner === owner
    && (!owner.scope || isVoiceHotwordsScopeValid(owner.scope));
}

function setOwnerListening(owner: CaptureOwner | null, next: boolean): void {
  if (!isOwnerCurrent(owner)) return;
  _listening = next;
  syncTtsVoiceSuppression();
  if (owner!.notifiedListening === next) return;
  owner!.notifiedListening = next;
  owner!.onListeningChange?.(next);
  if (!next && !_activeOwner && !_pendingStart && !_activeRemoteSession) {
    clearScopedCallbacks();
  }
}

const SILENT_AUDIO_LEVEL_THRESHOLD = 0.03;

function recordOwnerAudioLevel(owner: CaptureOwner | null | undefined, rawLevel: number): void {
  if (!owner || owner.retired) return;
  const level = Number.isFinite(rawLevel) ? Math.max(0, rawLevel) : 0;
  owner.hasAudioLevel = true;
  if (owner.maxAudioLevel === undefined || level > owner.maxAudioLevel) {
    owner.maxAudioLevel = level;
  }
}

function isOwnerSilentAudio(owner: CaptureOwner | null | undefined): boolean {
  return Boolean(owner?.hasAudioLevel && (owner.maxAudioLevel ?? 0) < SILENT_AUDIO_LEVEL_THRESHOLD);
}

function isAsciiWordChar(ch: string): boolean {
  return ch !== '' && /[a-z0-9\u00c0-\u024f]/i.test(ch);
}

function isSeamBoundaryOk(before: string, matched: string, after: string): boolean {
  const leftOk = !before
    || !isAsciiWordChar(before.slice(-1))
    || !isAsciiWordChar(matched.charAt(0));
  const rightOk = !after
    || !isAsciiWordChar(after.charAt(0))
    || !isAsciiWordChar(matched.slice(-1));
  return leftOk && rightOk;
}

function mergeVoiceFallbackTranscript(prev: string, next: string): string {
  const p = prev.trim();
  const n = next.trim();
  if (!p) return next;
  if (!n) return prev;
  const pClean = p.replace(/[,.!?;:，。！？；：、]+$/u, '');
  if (!pClean) return next;
  const pLower = p.toLowerCase();
  const pCleanLower = pClean.toLowerCase();
  const nLower = n.toLowerCase();
  if (nLower === pCleanLower || nLower === pLower) {
    return next;
  }
  if (nLower.startsWith(pLower) && isSeamBoundaryOk('', p, n.slice(p.length))) {
    return next;
  }
  if (nLower.startsWith(pCleanLower) && isSeamBoundaryOk('', pClean, n.slice(pClean.length))) {
    return next;
  }
  if (pCleanLower.endsWith(nLower)) {
    const beforeOverlap = pClean.slice(0, pClean.length - n.length);
    if (isSeamBoundaryOk(beforeOverlap, n, '')) {
      return prev;
    }
  }
  const maxOverlap = Math.min(pClean.length, n.length);
  for (let len = maxOverlap; len >= 1; len--) {
    if (pCleanLower.slice(-len) !== nLower.slice(0, len)) continue;
    const beforeLeft = pClean.slice(0, pClean.length - len);
    const afterRight = n.slice(len);
    const matched = n.slice(0, len);
    if (len === 1) {
      // Single-char overlap only merges bounded ASCII standalone words (e.g. "a", "I"), never substrings or CJK chars.
      if (
        isAsciiWordChar(matched)
        && (!beforeLeft || /\s/.test(beforeLeft.slice(-1)))
        && (!afterRight || /\s/.test(afterRight.charAt(0)))
      ) {
        return `${beforeLeft}${n}`;
      }
      continue;
    }
    if (isSeamBoundaryOk(beforeLeft, matched, afterRight)) {
      return `${beforeLeft}${n}`;
    }
  }
  const prevLast = p.slice(-1);
  const nextFirst = n.charAt(0);
  const cjkOrPunctBoundary =
    /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，。！？；：、]/u.test(prevLast)
    || /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，。！？；：、]/u.test(nextFirst);
  return cjkOrPunctBoundary ? `${p}${n}` : `${p} ${n}`;
}

function resolveOwnerMergedText(owner: CaptureOwner, text: string): string {
  if (!owner.preFallbackText) return text;
  if (owner.replacePreFallbackOnNonEmpty) return text;
  return mergeVoiceFallbackTranscript(owner.preFallbackText, text);
}

function emitOwnerResult(
  owner: CaptureOwner | null,
  text: string,
  isFinal: boolean,
  options?: { trackRawLocal?: boolean },
): void {
  if (!isOwnerCurrent(owner)) return;
  const currentOwner = owner!;
  if (options?.trackRawLocal !== false) {
    currentOwner.rawLocalText = text;
    currentOwner.rawLocalIsFinal = isFinal;
  }
  if (!currentOwner.hotwords) {
    if (text.trim().length > 0) {
      if (options?.trackRawLocal !== false) {
        currentOwner.lastTrustedLiveLocalText = text;
      }
      const resolved = resolveOwnerMergedText(currentOwner, text);
      currentOwner.lastNonEmptyText = resolved;
      currentOwner.localResultReceived = true;
      if (isFinal) currentOwner.finalResultEmitted = true;
      currentOwner.onResult?.(resolved, isFinal);
      return;
    }
    const preserved = currentOwner.lastNonEmptyText ?? currentOwner.preFallbackText;
    if (preserved) {
      if (isFinal) {
        currentOwner.finalResultEmitted = true;
        currentOwner.onResult?.(preserved, true);
      }
      return;
    }
    if (isFinal) currentOwner.finalResultEmitted = true;
    currentOwner.onResult?.(text, isFinal);
    return;
  }

  const processed = applyVoiceHotwordPostProcess(text, currentOwner.hotwords);
  const filtered = stripVoiceHotwordHallucination(processed, currentOwner.hotwords, {
    silentAudio: isOwnerSilentAudio(currentOwner),
  });

  const wasSuppressed = processed.trim().length > 0 && filtered.length === 0;
  if (wasSuppressed) {
    const preserved = currentOwner.lastTrustedRealText ?? currentOwner.preFallbackText;
    if (preserved) {
      if (isFinal) {
        currentOwner.finalResultEmitted = true;
        currentOwner.onResult?.(preserved, true);
      }
      return;
    }
    if (currentOwner.emittedPendingSingleHotword) {
      currentOwner.emittedPendingSingleHotword = false;
      if (isFinal) currentOwner.finalResultEmitted = true;
      currentOwner.onResult?.('', isFinal);
    }
    return;
  }

  const hasNonHotwordContent =
    processed.trim().length > 0
    && stripVoiceHotwordHallucination(processed, currentOwner.hotwords, { silentAudio: true }).length > 0;
  if (hasNonHotwordContent) {
    if (options?.trackRawLocal !== false) {
      currentOwner.lastTrustedLiveLocalText = filtered;
    }
    const resolved = resolveOwnerMergedText(currentOwner, filtered);
    currentOwner.lastTrustedRealText = resolved;
    currentOwner.lastNonEmptyText = resolved;
    currentOwner.localResultReceived = true;
    currentOwner.emittedPendingSingleHotword = false;
    if (isFinal) currentOwner.finalResultEmitted = true;
    currentOwner.onResult?.(resolved, isFinal);
    return;
  } else if (filtered.trim().length > 0 && !currentOwner.lastTrustedRealText && !currentOwner.preFallbackText) {
    currentOwner.emittedPendingSingleHotword = true;
  } else if (filtered.length === 0) {
    const preserved = currentOwner.lastTrustedRealText ?? currentOwner.preFallbackText;
    if (preserved) {
      if (isFinal) {
        currentOwner.finalResultEmitted = true;
        currentOwner.onResult?.(preserved, true);
      }
      return;
    }
    currentOwner.emittedPendingSingleHotword = false;
  }
  const resolved = filtered.trim().length > 0
    ? resolveOwnerMergedText(currentOwner, filtered)
    : filtered;
  if (resolved.trim().length > 0 && !currentOwner.emittedPendingSingleHotword) {
    currentOwner.lastNonEmptyText = resolved;
    currentOwner.localResultReceived = true;
  }
  if (isFinal) currentOwner.finalResultEmitted = true;
  currentOwner.onResult?.(resolved, isFinal);
}

const _stoppedSessionRecognitions = new WeakMap<NativeSession, WeakSet<NativeSpeechRecognition>>();

function canSessionStopRecognition(
  session: NativeSession,
  targetRecognition: NativeSpeechRecognition,
): boolean {
  if (session.generation !== _generation) return false;
  if (session.retired || session.aborted || session.stopStarted || session.owner.retired) return false;
  if (_nativeSession !== session) return false;
  if (_pendingStop) return false;
  if (_pendingStart && _pendingStart.session !== session) return false;
  if (_stoppedSessionRecognitions.get(session)?.has(targetRecognition)) return false;
  return true;
}

/** Stop the shared native plugin at most once per timed-out recognizer while this session still owns hardware. */
function stopRecognitionOnceIfOwned(
  session: NativeSession,
  targetRecognition: NativeSpeechRecognition,
): Promise<void> {
  if (!canSessionStopRecognition(session, targetRecognition)) return Promise.resolve();
  let stopped = _stoppedSessionRecognitions.get(session);
  if (!stopped) {
    stopped = new WeakSet<NativeSpeechRecognition>();
    _stoppedSessionRecognitions.set(session, stopped);
  }
  stopped.add(targetRecognition);
  return Promise.resolve(targetRecognition.stop()).catch(() => {});
}

function isRecognitionAvailabilityReady(
  status: { available?: boolean; downloading?: boolean } | null | undefined,
): boolean {
  return Boolean(status?.available) && !status?.downloading;
}

function isRecognitionDownloading(
  status: { available?: boolean; downloading?: boolean } | null | undefined,
): boolean {
  return Boolean(status?.downloading);
}

function reportMissingFallbackContinuationIfNeeded(
  owner: CaptureOwner | null,
  explicitError?: string | null,
): boolean {
  if (!owner || !isOwnerCurrent(owner)) return false;
  if (owner.preFallbackText && !owner.localResultReceived) {
    emitOwnerResult(owner, '', true);
    reportOwnerError(owner, explicitError || owner.fallbackReason || 'provider_offline');
    return true;
  }
  if (explicitError) {
    reportOwnerError(owner, explicitError);
    return true;
  }
  return false;
}

function finalizeWebSessionOutcome(
  session: WebSession,
  reason: 'onend' | 'timeout' | 'stop_error' | 'abort',
  abort: boolean,
): void {
  const rec = session.rec;
  const currentOwner = session.owner;
  const ownerActive = !abort && reason !== 'abort' && isOwnerCurrent(currentOwner);
  const hasDeliveredLocalSpeech = Boolean(session.lastText.trim() || currentOwner.localResultReceived);
  const preservedPriorText = session.lastText || currentOwner.lastNonEmptyText || currentOwner.preFallbackText || '';
  const hasAnySpeech = Boolean(preservedPriorText.trim());
  const wasAlreadyFinalized = session.emittedFinal && hasDeliveredLocalSpeech;

  // Clear session state BEFORE caller callbacks to avoid re-entrant stop/abort loops.
  session.ended = true;
  session.retired = true;
  clearWebRecHandlers(rec);
  if (_webSession === session) _webSession = null;
  _generation++;
  stopWebLevelMeter();

  if (ownerActive && hasAnySpeech && !session.emittedFinal) {
    session.emittedFinal = true;
    emitOwnerResult(currentOwner, session.lastText || '', true);
  }

  if (ownerActive) {
    const explicitErr = reason === 'stop_error'
      ? 'Speech recognition stop failed'
      : reason === 'timeout' && hasAnySpeech && !wasAlreadyFinalized
        ? 'stop_drain_timeout'
        : null;
    reportMissingFallbackContinuationIfNeeded(currentOwner, explicitErr);
  }

  setOwnerListening(currentOwner, false);
  if (isOwnerCurrent(currentOwner)) {
    retireOwner(currentOwner);
  }
  syncTtsVoiceSuppression();
}

function reportOwnerError(owner: CaptureOwner | null, error: string): void {
  if (!isOwnerCurrent(owner)) return;
  setModelLoadingState(false);
  clearPrewarmCaches();
  _lastError = error;
  (owner!.onError ?? _onError)?.(error);
}

function retireOwner(
  owner: CaptureOwner | null,
  clearActiveService = true,
  preserveListeningForFallback = false,
): void {
  if (!owner || owner.retired) return;
  const keepActiveForEagerRemote = Boolean(
    preserveListeningForFallback
    || (_pendingRemoteStart
      && !_pendingRemoteStart.aborted
      && _pendingRemoteStart.captureStarted
      && !_pendingRemoteStart.releasedToSend),
  );
  if (_activeOwner === owner) {
    setModelLoadingState(false);
    if (!keepActiveForEagerRemote) {
      _listening = false;
      if (clearActiveService) {
        setActiveVoiceService(null);
      }
    }
    _activeOwner = null;
  }
  if (!keepActiveForEagerRemote && owner.notifiedListening) {
    _listening = false;
    owner.notifiedListening = false;
    owner.onListeningChange?.(false);
  }
  owner.retired = true;
  owner.pendingInitialPcm?.abort();
  owner.pendingInitialPcm = undefined;
  owner.unrecoveredInitialPcm = undefined;
  owner.lastTrustedLiveLocalText = undefined;
  owner.unstartedBufferedPcm = undefined;
  owner.pendingFallback?.abort();
  owner.pendingFallback = undefined;
  owner.resolvePreReadyWait?.();
  owner.resolvePreReadyWait = undefined;
  owner.onResult = null;
  owner.onListeningChange = null;
  owner.onError = null;
  syncTtsVoiceSuppression();
}

function claimActiveOwner(nextOwner: CaptureOwner): void {
  if (_activeOwner && _activeOwner !== nextOwner) {
    // Coalescing updates callbacks without dropping active capture state unless explicitly retired.
    _activeOwner.retired = true;
    _activeOwner.pendingInitialPcm?.abort();
    _activeOwner.pendingInitialPcm = undefined;
    _activeOwner.unrecoveredInitialPcm = undefined;
    _activeOwner.lastTrustedLiveLocalText = undefined;
    _activeOwner.unstartedBufferedPcm = undefined;
    _activeOwner.pendingFallback?.abort();
    _activeOwner.pendingFallback = undefined;
    _activeOwner.onResult = null;
    _activeOwner.onListeningChange = null;
    _activeOwner.onError = null;
  }
  _activeOwner = nextOwner;
}

async function removeHandle(handle: PluginListenerHandle | null): Promise<void> {
  if (!handle) return;
  try {
    await handle.remove();
  } catch { /* best effort listener cleanup */ }
}

async function cleanupSessionListeners(
  session: NativeSession | null,
  options?: { keepListeningStateForRelease?: boolean },
): Promise<void> {
  if (!session) return;
  const keepListeningState = options?.keepListeningStateForRelease === true && Boolean(session.listeningStateHandle);
  const retainedListeningHandle = keepListeningState ? session.listeningStateHandle ?? null : null;
  const handlesToRemove: PluginListenerHandle[] = [];
  const existing = session.handles.splice(0);
  for (const h of existing) {
    if (retainedListeningHandle && h === retainedListeningHandle) {
      session.handles.push(h);
    } else {
      handlesToRemove.push(h);
    }
  }
  if (!keepListeningState) {
    session.listeningStateHandle = null;
  }
  if (handlesToRemove.length === 0) return;
  await withTimeout(
    Promise.allSettled(handlesToRemove.map((handle) => removeHandle(handle))),
    NATIVE_PREWARM_CALL_TIMEOUT_MS,
    'Speech listener cleanup timed out',
  ).catch(() => {});
  syncTtsVoiceSuppression();
}

function isUnadoptedDeferredPrime(): boolean {
  if (_activeRemoteSession === null && _pendingRemoteAbort === null) {
    const nativePrime = _nativeSession && !_nativeSession.retired && !_nativeSession.aborted
      ? _nativeSession
      : (_pendingStart && !_pendingStart.session.retired && !_pendingStart.session.aborted ? _pendingStart.session : null);
    if (nativePrime?.primed && nativePrime.deferAudioPause && !_webSession) {
      return true;
    }
    if (_webSession && !_webSession.retired && !_webSession.ended && _webSession.primed && _webSession.deferAudioPause && !nativePrime) {
      return true;
    }
  }
  return false;
}

function shouldSuppressTtsForVoiceCapture(): boolean {
  if (_pendingStop !== null || _listening || _activeRemoteSession !== null || _pendingRemoteAbort !== null) {
    return true;
  }
  if (isUnadoptedDeferredPrime()) {
    return false;
  }
  if (_pendingRemoteStart && !_pendingRemoteStart.aborted && !_pendingRemoteStart.releasedToSend) {
    return true;
  }
  if (_nativeSession && !_nativeSession.retired && !_nativeSession.aborted) {
    return true;
  }
  if (_pendingStart && !_pendingStart.session.retired && !_pendingStart.session.aborted) {
    return true;
  }
  if (_webSession && !_webSession.retired && !_webSession.ended) {
    return true;
  }
  return false;
}

function syncTtsVoiceSuppression(): void {
  setTtsVoiceCaptureActive(shouldSuppressTtsForVoiceCapture());
}

/** Pause app-owned playback before activating a recording audio session. This
 * avoids a simultaneous playback/record route transition; never change the
 * system volume or attempt to control other apps. Resumption is user-owned. */
function pauseBackgroundAudio(): void {
  for (const media of document.querySelectorAll<HTMLMediaElement>('audio, video')) {
    if (media.tagName === 'VIDEO' && (media.muted || media.defaultMuted)) continue;
    try { if (!media.paused) media.pause(); } catch { /* best effort */ }
  }
  if (!isTtsVoiceCaptureActive()) {
    syncTtsVoiceSuppression();
    if (!isTtsVoiceCaptureActive()) {
      void stopSpeaking();
    }
  }
}

async function attachSessionListeners(
  recognition: NativeSpeechRecognition,
  session: NativeSession,
  shouldKeep?: () => boolean,
): Promise<boolean> {
  const { generation } = session;
  let aborted = false;

  const isSessionLive = (): boolean =>
    !aborted
    && (shouldKeep ? shouldKeep() : true)
    && !session.retired
    && !session.aborted
    && !session.owner.retired
    && _nativeSession === session
    && isSessionScopeValid(session);

  const registrations: Array<readonly [any, (data: any) => void]> = [
    ['partialResults', (data: { matches?: string[]; isFinal?: boolean }) => {
      if (!isSessionLive() || session.final || !data.matches?.length) return;
      setModelLoadingState(false);
      const text = data.matches[0];
      const final = data.isFinal === true;
      // Native owns committed + unfixed text and emits a cumulative snapshot,
      // not an append-only delta. Corrections may shorten the unfixed tail.
      // Keep this listener through stop ACK so its final short tail is retained.
      if (typeof text !== 'string' || (!final && session.text === text)) return;
      session.captureStarted = true;
      if (!_listening && generation === _generation) {
        setOwnerListening(session.owner, true);
      }
      session.text = text;
      session.final = final;
      emitOwnerResult(session.owner, text, final);
    }],
    // Audio level listener (emitted from native at ~15-20fps; ignore while primed or after stop advances generation)
    ['audioLevel', (data: any) => {
      if (!isSessionLive() || session.primed || generation !== _generation) return;
      const level = data.level ?? 0;
      if (Number.isFinite(level) && level > 0 && !session.supportsNativeCaptureSignal) {
        const backend = session.isPcApp
          ? 'local_pc_model'
          : (recognition === getPlatformFallbackSpeechRecognition() ? 'local_system' : 'local_builtin');
        noteVoiceFirstValidAudioFrame(session.owner.latencyAttemptToken, backend, {
          firstFrameSource: 'audio_level_fallback',
          includesBridgeDispatch: false,
        });
      }
      recordOwnerAudioLevel(session.owner, level);
      emitAudioLevel(level);
    }],
    ['listeningState', (data: {
      status?: string;
      variant?: string;
      reason?: string;
      captureToken?: string;
      epoch?: number;
      hadPermissionPrompt?: boolean;
      excludedPromptMs?: number;
    }) => {
      const matchesCaptureToken =
        typeof data.captureToken === 'string'
        && data.captureToken.length > 0
        && typeof session.captureToken === 'string'
        && session.captureToken.length > 0
        && data.captureToken === session.captureToken;
      if (data.status === 'firstFrame') {
        if (
          !aborted
          && !session.aborted
          && !session.retired
          && !session.owner.retired
          && matchesCaptureToken
        ) {
          session.supportsNativeCaptureSignal = true;
          const extraPromptMs =
            data.hadPermissionPrompt && typeof data.excludedPromptMs === 'number' && Number.isFinite(data.excludedPromptMs)
              ? data.excludedPromptMs
              : 0;
          noteVoiceFirstValidAudioFrame(session.owner.latencyAttemptToken, 'local_builtin', {
            ...(extraPromptMs > 0 ? { extraPromptMs } : {}),
            firstFrameSource: 'native_tap_signal',
            includesBridgeDispatch: true,
          });
        }
        return;
      }
      if (data.status === 'audioReleased') {
        if (
          !aborted
          && !session.latencyReleasedReported
          && matchesCaptureToken
        ) {
          session.supportsNativeCaptureSignal = true;
          session.latencyReleasedReported = true;
          markVoiceCaptureReleasedForToken(session.owner.latencyAttemptToken);
          if (session.aborted && session.listeningStateHandle) {
            const handle = session.listeningStateHandle;
            session.listeningStateHandle = null;
            const idx = session.handles.indexOf(handle);
            if (idx >= 0) session.handles.splice(idx, 1);
            void removeHandle(handle);
          }
        }
        return;
      }
      if (!isSessionLive() || generation !== _generation) return;
      if (data.status === 'loading') {
        const variant = typeof data.variant === 'string' ? data.variant : undefined;
        setModelLoadingState(true, variant);
        if (isPcAppNativeSpeech()) {
          const parsedChoice = parsePcModelVariantChoice(variant);
          if (parsedChoice) {
            syncPcModelCacheBridge();
            _cachedPcModelChoice = parsedChoice;
            if (_activeService?.kind === 'local_pc_model') {
              const label = resolvePcModelDisplayLabel(parsedChoice);
              setActiveVoiceService({
                kind: 'local_pc_model',
                ...(label ? { label } : {}),
                ...(session.isFallback ? { isFallback: true } : {}),
              });
            }
          }
        }
        return;
      }
      if (data.status === 'started') {
        setModelLoadingState(false);
        session.captureStarted = true;
        setOwnerListening(session.owner, true);
        return;
      }
      setModelLoadingState(false);
      const isExplicitCleanStop =
        data.reason === 'final'
        || data.reason === 'user_stop'
        || data.reason === 'no_speech'
        || data.reason === 'interrupted';
      if (session.primed) {
        const hadCapture = session.captureStarted || session.text !== null;
        const bufferedText = session.text;
        const isPlatformRecognizer = recognition === getPlatformFallbackSpeechRecognition();
        const unexpectedPlatformEmptyStop = Boolean(
          isPlatformRecognizer
          && !session.stopStarted
          && !session.aborted
          && !session.owner.normalStopRequested
          && !isExplicitCleanStop
          && (!bufferedText || !bufferedText.trim()),
        );
        const primedError = session.recognitionError ?? _lastError;
        session.retired = true;
        if (_nativeSession === session) _nativeSession = null;
        if (_pendingStart?.session === session) _pendingStart = null;
        void cleanupSessionListeners(session);
        _generation++;
        if (hadCapture && !unexpectedPlatformEmptyStop && !primedError) {
          recordPrimedOutcome({
            generation: _generation,
            error: null,
            text: bufferedText,
            endedWithCapture: true,
            session,
            startedHotwordsKey: session.startedHotwordsKey,
          });
        } else {
          const recoverableSilentStop = !primedError && !unexpectedPlatformEmptyStop;
          if (!recoverableSilentStop) {
            clearPrewarmCaches();
          }
          recordPrimedOutcome({
            generation: _generation,
            error: primedError ?? (
              unexpectedPlatformEmptyStop
                ? 'Speech recognition stopped unexpectedly'
                : 'Speech recognition stopped before capture started'
            ),
            text: null,
            endedWithCapture: false,
            recoverableSilentStop,
            session,
          });
        }
        setOwnerListening(session.owner, false);
        retireOwner(session.owner);
        return;
      }
      if (
        recognition === getPlatformFallbackSpeechRecognition()
        && session.captureStarted
        && !session.stopStarted
        && !session.owner.normalStopRequested
        && !session.aborted
        && !session.errorReported
        && !_lastError
        && !isExplicitCleanStop
        && (!session.text || !session.text.trim())
      ) {
        session.errorReported = true;
        session.recognitionError = 'Speech recognition stopped unexpectedly';
        reportOwnerError(session.owner, 'Speech recognition stopped unexpectedly');
      }
      // Serialize cleanup with the next start; a late stopped event from this
      // recognizer cannot tear down a new language session.
      void stopListening();
    }],
    ['recognitionError', (data: any) => {
      if (!isSessionLive()) return;
      const message = typeof data?.message === 'string' && data.message.trim()
        ? data.message.trim()
        : 'Speech recognition error';
      const isBenignNoSpeech = /^no[\s_-]*speech(\s+detected)?$/i.test(message);
      if (isBenignNoSpeech && !session.primed) {
        console.warn('[voice] benign no-speech recognition stop:', message);
        void stopListening();
        return;
      }
      console.warn('[voice] recognitionError:', message);
      session.errorReported = true;
      session.recognitionError = message;
      if (session.primed) {
        clearPrewarmCaches();
        session.retired = true;
        if (shouldStopNativeSessionOnAbort(session, Boolean(session.startInvoked))) {
          session.stopStarted = true;
          trackPendingNativeStop(dispatchNativeAbortStop(session), NATIVE_ABORT_DRAIN_MS, session);
        }
        if (_nativeSession === session) _nativeSession = null;
        if (_pendingStart?.session === session) _pendingStart = null;
        void cleanupSessionListeners(session);
        _generation++;
        recordPrimedOutcome({
          generation: _generation,
          error: message,
          text: null,
          endedWithCapture: false,
          session,
        });
        setOwnerListening(session.owner, false);
        retireOwner(session.owner);
        return;
      }
      reportOwnerError(session.owner, message);
      void stopListening();
    }],
  ];

  try {
    const outcomes = await Promise.all(
      registrations.map(async ([eventName, handler]) => {
        let abandoned = false;
        const registrationPromise = Promise.resolve(recognition.addListener(eventName, handler)).then(
          async (handle) => {
            if (abandoned || aborted || !isSessionLive() || generation !== _generation) {
              await removeHandle(handle);
              return null;
            }
            return handle;
          },
        );
        const handle = await withTimeout(
          registrationPromise,
          NATIVE_PREWARM_CALL_TIMEOUT_MS,
          'Speech listener registration timed out',
        ).catch((err) => {
          abandoned = true;
          throw err;
        });
        if (!handle || !isSessionLive() || generation !== _generation) {
          if (handle) {
            await removeHandle(handle);
          }
          return false;
        }
        session.handles.push(handle);
        if (eventName === 'listeningState') {
          session.listeningStateHandle = handle;
        }
        return true;
      }),
    );

    if (outcomes.some((ok) => !ok) || !isSessionLive() || generation !== _generation) {
      aborted = true;
      await cleanupSessionListeners(session);
      return false;
    }

    return true;
  } catch (err) {
    aborted = true;
    await cleanupSessionListeners(session);
    throw err;
  }
}

interface FallbackResolveResult {
  recognizer: NativeSpeechRecognition | null;
  error: string | null;
  skippedPermissionPrompt?: boolean;
}

function resolveUsableFallbackRecognizer(
  primary: NativeSpeechRecognition,
  requestPermission: boolean | (() => boolean) = true,
): Promise<NativeSpeechRecognition | null> {
  return resolveUsableFallbackRecognizerDetailed(primary, requestPermission).then((res) => res.recognizer);
}

function resolveUsableFallbackRecognizerDetailed(
  primary: NativeSpeechRecognition,
  requestPermission: boolean | (() => boolean) = true,
): Promise<FallbackResolveResult> {
  if (isPcAppNativeSpeech()) return Promise.resolve({ recognizer: null, error: null });
  return resolveUsableFallbackRecognizerInner(primary, requestPermission);
}

async function resolveUsableFallbackRecognizerInner(
  primary: NativeSpeechRecognition,
  requestPermission: boolean | (() => boolean) = true,
): Promise<FallbackResolveResult> {
  if (getVoiceRecognitionEngine() === 'system') return { recognizer: null, error: null };
  const fallback = getPlatformFallbackSpeechRecognition();
  if (!fallback || fallback === primary || typeof fallback.available !== 'function') {
    return { recognizer: null, error: null };
  }
  try {
    const checkPerms = (
      fallback as NativeSpeechRecognition & {
        checkPermissions?: () => Promise<{ speechRecognition?: string }>;
      }
    ).checkPermissions;
    let granted = false;
    if (typeof checkPerms === 'function') {
      const checked = await withTimeout(
        checkPerms(),
        NATIVE_PREWARM_CALL_TIMEOUT_MS,
        'Fallback permission check timed out',
      ).catch(() => ({ speechRecognition: undefined }));
      granted = checked?.speechRecognition === 'granted';
    }
    const allowRequest = typeof requestPermission === 'function' ? requestPermission() : requestPermission;
    if (!granted && !allowRequest) {
      return { recognizer: null, error: null, skippedPermissionPrompt: true };
    }
    const [perms, avail] = await Promise.all([
      granted
        ? Promise.resolve({ speechRecognition: 'granted' })
        : (typeof fallback.requestPermissions === 'function'
            ? withTimeout(
                fallback.requestPermissions(),
                NATIVE_PERMISSION_TIMEOUT_MS,
                'Fallback permission request timed out',
              )
            : Promise.resolve({ speechRecognition: 'granted' })),
      withTimeout(
        fallback.available(),
        NATIVE_PREWARM_CALL_TIMEOUT_MS,
        'Fallback availability check timed out',
      ),
    ]);
    if (perms?.speechRecognition !== 'granted') {
      return { recognizer: null, error: 'permission_denied' };
    }
    return { recognizer: avail?.available ? fallback : null, error: null };
  } catch (err) {
    const msg = err instanceof Error && err.message.trim() ? err.message.trim() : String(err ?? '');
    const mapped = /permission|denied|not allowed/i.test(msg) ? 'permission_denied' : (msg || null);
    return { recognizer: null, error: mapped };
  }
}

function getFreshPrewarmCache(primary: NativeSpeechRecognition): PrewarmCacheEntry | null {
  if (!_prewarmCache) return null;
  if (
    _prewarmCache.primary !== primary
    || Date.now() - _prewarmCache.checkedAt > PREWARM_CACHE_TTL_MS
  ) {
    _prewarmCache = null;
    return null;
  }
  return _prewarmCache;
}

function getPrimeReadyPrewarmCache(primary: NativeSpeechRecognition): PrewarmCacheEntry | null {
  if (!_lastAuthorizedPrewarm) return null;
  if (
    _lastAuthorizedPrewarm.primary !== primary
    || !_lastAuthorizedPrewarm.permissionGranted
    || !_lastAuthorizedPrewarm.available
    || Date.now() - _lastAuthorizedPrewarm.checkedAt > NATIVE_PRIME_CACHE_TTL_MS
  ) {
    _lastAuthorizedPrewarm = null;
    return null;
  }
  return _lastAuthorizedPrewarm;
}

function isAuthorizedPrewarmCacheExpired(primary: NativeSpeechRecognition): boolean {
  return Boolean(
    _lastAuthorizedPrewarm
    && _lastAuthorizedPrewarm.primary === primary
    && _lastAuthorizedPrewarm.permissionGranted
    && _lastAuthorizedPrewarm.available
    && Date.now() - _lastAuthorizedPrewarm.checkedAt > NATIVE_PRIME_CACHE_TTL_MS,
  );
}

function getPrewarmExtendedCache(primary: NativeSpeechRecognition): PrewarmCacheEntry | null {
  const entry = getPrimeReadyPrewarmCache(primary);
  return entry?.verifiedByPrewarm ? entry : null;
}

/** Pre-warm native speech permissions and recognizer availability so hold-to-talk
 * starts without an extra IPC permission/availability roundtrip on finger down.
 * Idempotent and deduplicated across concurrent callers; never throws. */
export async function prewarm(options?: { requestPermission?: boolean; forceRefresh?: boolean }): Promise<void> {
  const forceRefresh = options?.forceRefresh === true;
  if (forceRefresh) {
    _prewarmEpoch += 1;
    clearPrewarmCaches();
    invalidateRemoteMicPermissionCache();
  }
  const hasRemotePrimary = getRemoteVoiceState().primaryDeviceId !== null;
  const remoteProbePromise = (hasRemotePrimary || hasOnlinePrimaryRemoteProvider() || !isNative() || getNativeRawPcmCapture() !== null || isStreamingSpeechAvailable())
    ? withTimeout(
        probeRemoteMicPermission({ forceRefresh }),
        NATIVE_PREWARM_CALL_TIMEOUT_MS,
        'Remote mic permission probe timed out',
      ).catch(() => {})
    : Promise.resolve();
  if (!isNative()) {
    await remoteProbePromise;
    notifyPrimeReadinessChanged();
    return;
  }
  // Skip local MLX/ONNX recognizer prewarm entirely whenever a remote voice provider is primary
  // on Capacitor native (including older shells that ignore { audioOnly: true }), while still
  // completing the remote mic permission probe for zero-delay hold-to-talk priming.
  if (hasRemotePrimary && isCapacitorNative()) {
    await remoteProbePromise;
    notifyPrimeReadinessChanged();
    return;
  }
  const requestPermission = options?.requestPermission !== false;
  let recognition: NativeSpeechRecognition;
  try {
    recognition = isPcAppNativeSpeech()
      ? createPcAppSpeechRecognition(getPcAppBridge()!)
      : getNativeSpeechRecognition();
  } catch {
    return;
  }

  const cached = forceRefresh ? null : getFreshPrewarmCache(recognition);
  const primeStillValid = forceRefresh ? false : getPrimeReadyPrewarmCache(recognition) !== null;
  if (cached && primeStillValid && (cached.permissionGranted || !requestPermission)) {
    await remoteProbePromise;
    notifyPrimeReadinessChanged();
    return;
  }

  if (_prewarmInFlight) {
    const inflight = _prewarmInFlight;
    const sameEngine = inflight.epoch === _prewarmEpoch && inflight.recognition === recognition;
    const shouldAwaitOnly = !forceRefresh && sameEngine && (inflight.requestPermission || !requestPermission);
    await Promise.all([inflight.promise, inflight.remoteProbePromise, remoteProbePromise]);
    if (shouldAwaitOnly) {
      notifyPrimeReadinessChanged();
      return;
    }
    if (sameEngine) {
      const afterWait = getFreshPrewarmCache(recognition);
      if (afterWait && afterWait.permissionGranted && getPrimeReadyPrewarmCache(recognition) !== null) {
        notifyPrimeReadinessChanged();
        return;
      }
    }
  }

  const startEpoch = _prewarmEpoch;
  const runPromise = (async () => {
    try {
      if (
        !isPcAppNativeSpeech()
        && recognition === getPlatformFallbackSpeechRecognition()
        && !hasActiveAudioCaptureForReleaseGuard()
      ) {
        await releaseNativeAudioSession({ onlyIfIdle: true });
      }
      // Warm native audio graph / MLX Metal shaders / ONNX decoder in parallel with
      // permission & availability checks; ignore absence or rejection on fallback plugins.
      // Defense in depth: never warm local weights if remote voice became primary mid-flight.
      if (!isCapacitorNative() || getRemoteVoiceState().primaryDeviceId === null) {
        void Promise.resolve(recognition.prewarm?.()).catch(() => {});
      }

      const checkPerms = (
        recognition as NativeSpeechRecognition & {
          checkPermissions?: () => Promise<{ speechRecognition?: string }>;
        }
      ).checkPermissions;

      let permissionGranted = false;
      if (typeof checkPerms === 'function') {
        const checked = await withTimeout(
          checkPerms(),
          NATIVE_PREWARM_CALL_TIMEOUT_MS,
          'Permission check timed out',
        ).catch(() => ({ speechRecognition: undefined }));
        permissionGranted = checked?.speechRecognition === 'granted';
        if (permissionGranted && isCapacitorNative() && getNativeRawPcmCapture() !== null) {
          markNativeRawPcmPermissionKnownGranted(true);
        }
        if (!permissionGranted) {
          _lastAuthorizedPrewarm = null;
          if (isCapacitorNative() && getNativeRawPcmCapture() !== null) {
            markNativeRawPcmPermissionKnownGranted(false);
          }
        }
      }

      if (!permissionGranted && requestPermission) {
        const perms = await withTimeout(
          recognition.requestPermissions(),
          NATIVE_PERMISSION_TIMEOUT_MS,
          'Permission request timed out',
        ).catch(() => ({ speechRecognition: 'denied' }));
        permissionGranted = perms?.speechRecognition === 'granted';
        if (!permissionGranted) {
          clearPrewarmCaches();
          return;
        }
      }

      const available = await withTimeout(
        recognition.available(),
        NATIVE_PREWARM_CALL_TIMEOUT_MS,
        'Availability check timed out',
      ).catch(() => ({ available: false }));
      let effective: NativeSpeechRecognition | null = isRecognitionAvailabilityReady(available) ? recognition : null;
      if (!effective && (permissionGranted || requestPermission)) {
        effective = await resolveUsableFallbackRecognizer(recognition, requestPermission);
        if (effective) {
          permissionGranted = true;
        }
      }

      if (!effective) {
        if (startEpoch === _prewarmEpoch) clearPrewarmCaches();
        return;
      }

      if (startEpoch !== _prewarmEpoch) return;

      const entry: PrewarmCacheEntry = {
        primary: recognition,
        effective,
        checkedAt: Date.now(),
        permissionGranted,
        available: true,
        verifiedByPrewarm: true,
      };
      _prewarmCache = entry;
      setAuthorizedPrewarmEntry(entry);
      if (isCapacitorNative() && permissionGranted && getNativeRawPcmCapture() !== null) {
        markNativeRawPcmPermissionKnownGranted(true);
      }
    } catch {
      if (startEpoch === _prewarmEpoch) clearPrewarmCaches();
    }
  })();

  const entry = {
    promise: runPromise,
    remoteProbePromise,
    requestPermission,
    recognition,
    epoch: startEpoch,
  };
  _prewarmInFlight = entry;
  try {
    await Promise.all([runPromise, remoteProbePromise]);
    notifyPrimeReadinessChanged();
  } finally {
    if (_prewarmInFlight === entry) {
      _prewarmInFlight = null;
    }
  }
}

export function isNativeMicPermissionKnownGranted(): boolean {
  if (!isCapacitorNative()) return true;
  if (getRemoteVoiceState().primaryDeviceId !== null) {
    return isRemoteMicPermissionKnownGranted();
  }
  try {
    const recognition = getNativeSpeechRecognition();
    return !!(getPrimeReadyPrewarmCache(recognition) || getFreshPrewarmCache(recognition)?.permissionGranted);
  } catch {
    return false;
  }
}

/**
 * Ensure native mic permission is checked/requested on Capacitor (Android/iOS) before
 * hold-to-talk enters active capture so OS dialog `pointercancel` interruptions never
 * flash a false `permission_denied` banner.
 */
export async function ensureNativeMicPermissionForHold(): Promise<{ granted: boolean; prompted: boolean }> {
  if (!isCapacitorNative()) return { granted: true, prompted: false };
  if (isNativeMicPermissionKnownGranted()) return { granted: true, prompted: false };

  const remotePrimary = getRemoteVoiceState().primaryDeviceId !== null;
  let bridge: {
    checkPermissions?: () => Promise<NativePermissionStatus>;
    requestPermissions?: () => Promise<NativePermissionStatus>;
  };
  try {
    bridge = remotePrimary
      ? (getNativeRawPcmCapture() ?? getNativeSpeechRecognition())
      : getNativeSpeechRecognition();
  } catch {
    return { granted: false, prompted: false };
  }

  if (_prewarmInFlight?.requestPermission) {
    await withTimeout(
      _prewarmInFlight.promise,
      NATIVE_PERMISSION_TIMEOUT_MS,
      'Speech prewarm permission timed out',
    ).catch(() => {});
    if (isNativeMicPermissionKnownGranted()) {
      return { granted: true, prompted: true };
    }
  }

  try {
    if (typeof bridge.checkPermissions === 'function') {
      const checked = await withTimeout(
        bridge.checkPermissions(),
        NATIVE_PREWARM_CALL_TIMEOUT_MS,
        'Permission check timed out',
      ).catch(() => ({ speechRecognition: undefined }));
      if (checked?.speechRecognition === 'granted') {
        if (getNativeRawPcmCapture() !== null) {
          markNativeRawPcmPermissionKnownGranted(true);
        }
        if (!remotePrimary) {
          void prewarm({ requestPermission: false });
        }
        return { granted: true, prompted: false };
      }
    }
    if (typeof bridge.requestPermissions !== 'function') {
      return { granted: true, prompted: false };
    }
    const permAttemptToken = _primedLatencyAttemptToken ?? _currentGestureLatencyToken ?? undefined;
    const promptStartMs = nowMonotonicMs();
    beginVoicePermissionPromptCheck(permAttemptToken);
    let perms: NativePermissionStatus = {};
    try {
      perms = await withTimeout(
        bridge.requestPermissions(),
        NATIVE_PERMISSION_TIMEOUT_MS,
        'Permission request timed out',
      );
    } finally {
      const promptDurationMs =
        typeof perms?.permissionPromptMs === 'number' && Number.isFinite(perms.permissionPromptMs) && perms.permissionPromptMs > 0
          ? perms.permissionPromptMs
          : Math.max(0, nowMonotonicMs() - promptStartMs);
      const didPrompt = typeof bridge.checkPermissions === 'function'
        ? perms?.prompted !== false
        : (perms?.prompted === true || (typeof perms?.permissionPromptMs === 'number' && perms.permissionPromptMs > 0));
      settleVoicePermissionPromptCheck(permAttemptToken, promptDurationMs, didPrompt);
    }
    const granted = perms?.speechRecognition === 'granted';
    if (granted) {
      if (getNativeRawPcmCapture() !== null) {
        markNativeRawPcmPermissionKnownGranted(true);
      }
      if (!remotePrimary) {
        void prewarm({ requestPermission: false });
      }
    } else {
      if (getNativeRawPcmCapture() !== null) {
        markNativeRawPcmPermissionKnownGranted(false);
      }
      clearPrewarmCaches();
    }
    return { granted, prompted: true };
  } catch {
    if (getNativeRawPcmCapture() !== null) {
      markNativeRawPcmPermissionKnownGranted(false);
    }
    clearPrewarmCaches();
    return { granted: false, prompted: true };
  }
}

function serializeHotwordsTerms(terms: readonly string[] | undefined): string {
  return terms && terms.length > 0 ? terms.join('\u0000') : '';
}

function canAcceptHotwordsForRecognition(recognition: NativeSpeechRecognition | undefined): boolean {
  if (!recognition) return false;
  if (isPcAppNativeSpeech()) return true;
  return isStreamingSpeechAvailable()
    && getVoiceRecognitionEngine() !== 'system'
    && recognition !== getPlatformFallbackSpeechRecognition();
}

function getExpectedNativeRecognitionForHotwords(): NativeSpeechRecognition | undefined {
  if (isPcAppNativeSpeech()) return undefined;
  try {
    return getNativeSpeechRecognition();
  } catch {
    return undefined;
  }
}

function getExpectedNativeHotwordsKey(terms: readonly string[] | undefined): string {
  if (isPcAppNativeSpeech()) {
    return serializeHotwordsTerms(terms);
  }
  const canPass = isStreamingSpeechAvailable()
    && getVoiceRecognitionEngine() !== 'system'
    && getExpectedNativeRecognitionForHotwords() !== getPlatformFallbackSpeechRecognition();
  return serializeHotwordsTerms(canPass ? terms : undefined);
}

function captureHotwordsSessionContext(options?: { projectKey?: VoiceHotwordProjectInput }): {
  compiledHotwords: CompiledVoiceHotwords;
  context: HotwordsSessionContext;
} {
  const scope = getVoiceHotwordsScopeSnapshot();
  const hasExplicitProjectKey = Boolean(options && 'projectKey' in options);
  const projectKey = hasExplicitProjectKey
    ? normalizeVoiceHotwordProjectKey(options!.projectKey ?? null)
    : getActiveVoiceHotwordProject();
  const compiledHotwords = hasExplicitProjectKey
    ? getCompiledVoiceHotwordsForProject(options!.projectKey ?? null)
    : getCompiledVoiceHotwordsForProject();
  return {
    compiledHotwords,
    context: {
      scope,
      projectKey,
      termsKey: serializeHotwordsTerms(compiledHotwords.asrTerms ?? compiledHotwords.terms),
    },
  };
}

function retireNativeSessionOwnerIfNotStopping(session: NativeSession): void {
  if (!session.stopStarted || session.aborted) {
    retireOwner(session.owner);
  }
}

async function startListeningInternal(session: NativeSession): Promise<boolean> {
  const { generation } = session;
  const primaryRecognition = session.primaryRecognition ?? session.recognition;
  let recognition = session.recognition;
  _lastError = null;

  const isSessionStarting = (): boolean =>
    generation === _generation
    && !session.retired
    && !session.aborted
    && !session.owner.retired
    && isSessionScopeValid(session);

  const prevSession = _nativeSession;
  if (!isSessionStarting()) return false;
  if (prevSession && prevSession !== session) {
    prevSession.retired = true;
    _nativeSession = null;
    if (!prevSession.stopStarted && prevSession.startInvoked && prevSession.recognition !== recognition) {
      prevSession.stopStarted = true;
      await trackPendingNativeStop(
        Promise.resolve(prevSession.recognition.stop()).catch(() => {}),
        NATIVE_ABORT_DRAIN_MS,
        prevSession,
      );
      if (!isSessionStarting()) return false;
    }
    await cleanupSessionListeners(prevSession);
    if (!isSessionStarting()) return false;
  }
  _nativeSession = session;
  syncTtsVoiceSuppression();
  if (isPcAppNativeSpeech()) {
    refreshPcAppSpeechModelForSession(session.owner, generation, Boolean(session.isFallback));
  }

  const startSilentNativePermCheck = (target: NativeSpeechRecognition): Promise<boolean> | null => {
    if (!session.primed) return null;
    const checkPerms = (
      target as NativeSpeechRecognition & {
        checkPermissions?: () => Promise<{ speechRecognition?: string }>;
      }
    ).checkPermissions;
    if (typeof checkPerms !== 'function') {
      return Promise.resolve(false);
    }
    return withTimeout(
      checkPerms(),
      NATIVE_PREWARM_CALL_TIMEOUT_MS,
      'Permission check timed out',
    )
      .then((checked) => checked?.speechRecognition === 'granted')
      .catch(() => false);
  };

  try {
    let listenersArmed = true;
    let attached = false;
    let initialPermCheckPromise: Promise<boolean> | null = null;
    let primedListeners: Promise<boolean> | null = null;
    if (session.primed) {
      const primeReady = getPrimeReadyPrewarmCache(primaryRecognition);
      if (!primeReady) {
        session.retired = true;
        if (_nativeSession === session) _nativeSession = null;
        retireOwner(session.owner);
        return false;
      }
      recognition = primeReady.effective;
      session.recognition = primeReady.effective;
      setActiveVoiceService(buildLocalActiveService({
        recognizer: recognition,
        isFallback: Boolean(session.isFallback || recognition !== primaryRecognition),
      }));
      if (supportsNativeSpeechStartWithoutPrompt(recognition)) {
        // Queue every listener registration before start on the same bridge.
        // Events can be handled as soon as they arrive, before the handles resolve.
        primedListeners = attachSessionListeners(recognition, session, () => listenersArmed);
      } else {
        initialPermCheckPromise = startSilentNativePermCheck(recognition);
        attached = await attachSessionListeners(recognition, session, () => listenersArmed);
      }
    } else {
      // Only wait on an active in-flight prewarm (to avoid duplicate OS permission prompts);
      // never let a slow passive prewarm block an immediate mic press.
      const cachedOrPrimeReady = getFreshPrewarmCache(recognition) ?? getPrewarmExtendedCache(recognition);
      if (!cachedOrPrimeReady && _prewarmInFlight?.requestPermission) {
        await withTimeout(
          _prewarmInFlight.promise,
          NATIVE_PREWARM_CALL_TIMEOUT_MS,
          'Speech prewarm timed out',
        ).catch(() => {});
        if (!isSessionStarting()) {
          await cleanupSessionListeners(session);
          if (_nativeSession === session) _nativeSession = null;
          retireNativeSessionOwnerIfNotStopping(session);
          return false;
        }
      }

      const prewarmed = getFreshPrewarmCache(recognition) ?? getPrewarmExtendedCache(recognition);
      if (prewarmed && prewarmed.permissionGranted && prewarmed.available) {
        recognition = prewarmed.effective;
        session.recognition = prewarmed.effective;
        setActiveVoiceService(buildLocalActiveService({
          recognizer: recognition,
          isFallback: Boolean(session.isFallback || recognition !== primaryRecognition),
        }));
        attached = await attachSessionListeners(recognition, session, () => listenersArmed);
      } else if (prewarmed && prewarmed.available) {
        recognition = prewarmed.effective;
        session.recognition = prewarmed.effective;
        setActiveVoiceService(buildLocalActiveService({
          recognizer: recognition,
          isFallback: Boolean(session.isFallback || recognition !== primaryRecognition),
        }));
        const listenerPromise = attachSessionListeners(recognition, session, () => listenersArmed);
        listenerPromise.catch(() => {});
        const permAttemptToken = session.owner.latencyAttemptToken;
        const promptStartMs = nowMonotonicMs();
        beginVoicePermissionPromptCheck(permAttemptToken);
        let perms: NativePermissionStatus = {};
        try {
          perms = await withTimeout(
            recognition.requestPermissions(),
            NATIVE_PERMISSION_TIMEOUT_MS,
            'Speech permission timed out',
          );
        } finally {
          const elapsedMs = Math.max(0, nowMonotonicMs() - promptStartMs);
          const didPrompt =
            perms?.prompted === true
            || (typeof perms?.permissionPromptMs === 'number' && perms.permissionPromptMs > 0)
            || (perms?.prompted !== false && elapsedMs >= 250);
          const promptDurationMs =
            typeof perms?.permissionPromptMs === 'number' && Number.isFinite(perms.permissionPromptMs) && perms.permissionPromptMs > 0
              ? perms.permissionPromptMs
              : elapsedMs;
          settleVoicePermissionPromptCheck(permAttemptToken, promptDurationMs, didPrompt);
        }
        if (!isSessionStarting()) {
          session.retired = true;
          await cleanupSessionListeners(session);
          if (_nativeSession === session) _nativeSession = null;
          retireNativeSessionOwnerIfNotStopping(session);
          return false;
        }
        if (perms.speechRecognition !== 'granted') {
          console.warn('[voice] microphone permission denied');
          reportOwnerError(session.owner, 'permission_denied');
          session.retired = true;
          await cleanupSessionListeners(session);
          if (_nativeSession === session) _nativeSession = null;
          retireOwner(session.owner);
          return false;
        }
        prewarmed.permissionGranted = true;
        setAuthorizedPrewarmEntry({
          primary: primaryRecognition,
          effective: recognition,
          checkedAt: Date.now(),
          permissionGranted: true,
          available: true,
        });
        if (isCapacitorNative() && getNativeRawPcmCapture() !== null) {
          markNativeRawPcmPermissionKnownGranted(true);
        }
        attached = await listenerPromise;
      } else {
        let keepPrimaryListeners = true;
        const listenerPromise = attachSessionListeners(recognition, session, () => keepPrimaryListeners && listenersArmed);
        listenerPromise.catch(() => {});
        const permAttemptToken = session.owner.latencyAttemptToken;
        const promptStartMs = nowMonotonicMs();
        beginVoicePermissionPromptCheck(permAttemptToken);
        let resolvedPerms: NativePermissionStatus = {};
        const permPromise = Promise.resolve(withTimeout(
          recognition.requestPermissions(),
          NATIVE_PERMISSION_TIMEOUT_MS,
          'Speech permission timed out',
        )).then((permsRes) => {
          resolvedPerms = permsRes;
          return permsRes;
        }).finally(() => {
          const elapsedMs = Math.max(0, nowMonotonicMs() - promptStartMs);
          const didPrompt =
            resolvedPerms?.prompted === true
            || (typeof resolvedPerms?.permissionPromptMs === 'number' && resolvedPerms.permissionPromptMs > 0)
            || (resolvedPerms?.prompted !== false && elapsedMs >= 250);
          const promptDurationMs =
            typeof resolvedPerms?.permissionPromptMs === 'number' && Number.isFinite(resolvedPerms.permissionPromptMs) && resolvedPerms.permissionPromptMs > 0
              ? resolvedPerms.permissionPromptMs
              : elapsedMs;
          settleVoicePermissionPromptCheck(permAttemptToken, promptDurationMs, didPrompt);
        });
        const [perms, available] = await Promise.all([
          permPromise,
          withTimeout(
            recognition.available(),
            NATIVE_PREWARM_CALL_TIMEOUT_MS,
            'Speech availability check timed out',
          ).catch(() => ({ available: false })),
        ]);
        if (!isSessionStarting()) {
          session.retired = true;
          await cleanupSessionListeners(session);
          if (_nativeSession === session) _nativeSession = null;
          retireNativeSessionOwnerIfNotStopping(session);
          return false;
        }
        if (perms.speechRecognition !== 'granted') {
          console.warn('[voice] microphone permission denied');
          reportOwnerError(session.owner, 'permission_denied');
          session.retired = true;
          await cleanupSessionListeners(session);
          if (_nativeSession === session) _nativeSession = null;
          retireOwner(session.owner);
          return false;
        }
        if (isCapacitorNative() && getNativeRawPcmCapture() !== null) {
          markNativeRawPcmPermissionKnownGranted(true);
        }
        if (!isRecognitionAvailabilityReady(available)) {
          keepPrimaryListeners = false;
          await cleanupSessionListeners(session);
          const fallbackResult = await resolveUsableFallbackRecognizerDetailed(recognition);
          if (!isSessionStarting()) {
            await cleanupSessionListeners(session);
            if (_nativeSession === session) _nativeSession = null;
            retireNativeSessionOwnerIfNotStopping(session);
            return false;
          }
          const fallback = fallbackResult.recognizer;
          if (fallback) {
            console.warn('[voice] custom offline speech unavailable, falling back to platform recognizer');
            recognition = fallback;
            session.recognition = fallback;
            session.isFallback = true;
            setActiveVoiceService(buildLocalActiveService({ recognizer: fallback, isFallback: true }));
            attached = await attachSessionListeners(recognition, session, () => listenersArmed);
            if (attached) {
              const fallbackEntry: PrewarmCacheEntry = {
                primary: primaryRecognition,
                effective: fallback,
                checkedAt: Date.now(),
                permissionGranted: true,
                available: true,
              };
              if (isRecognitionDownloading(available)) {
                _prewarmCache = fallbackEntry;
              }
              setAuthorizedPrewarmEntry(fallbackEntry);
            }
          } else {
            const errMsg = fallbackResult.error ?? 'Offline speech model unavailable';
            console.warn('[voice] speech recognition unavailable:', errMsg);
            reportOwnerError(session.owner, errMsg);
            session.retired = true;
            if (_nativeSession === session) _nativeSession = null;
            retireOwner(session.owner);
            return false;
          }
        } else {
          attached = await listenerPromise;
          if (attached) {
            setAuthorizedPrewarmEntry({
              primary: primaryRecognition,
              effective: recognition,
              checkedAt: Date.now(),
              permissionGranted: true,
              available: true,
            });
          }
        }
      }
    }

    if ((!attached && !primedListeners) || !isSessionStarting() || _nativeSession !== session) {
      await cleanupSessionListeners(session);
      if (_nativeSession === session) _nativeSession = null;
      retireNativeSessionOwnerIfNotStopping(session);
      return false;
    }

    const locale = pickRecognitionLocale();
    const effectiveLocale = locale ?? (recognition !== primaryRecognition ? pickWebAutoLocale() : undefined);
    startSystemPrefixTranscriptionIfRecognizerCannotAcceptInitialPcm(session, recognition, {
      preferSystemEngine: !session.isPcApp && recognition !== primaryRecognition,
    });
    const fallbackReason = session.owner.fallbackReason?.trim();
    const startOpts = {
      ...(effectiveLocale ? { language: effectiveLocale } : {}),
      partialResults: true,
      popup: false,
      addPunctuation: true,
      ...(session.isPcApp && fallbackReason ? { fallbackReason } : {}),
    };
    if (!session.primed || !session.deferAudioPause) {
      session.deferAudioPause = false;
      pauseBackgroundAudio();
    }
    const awaitSessionStartCall = async (
      target: NativeSpeechRecognition,
      opts: Record<string, unknown>,
      speculativePermCheckPromise: Promise<boolean> | null = null,
      withoutPrompt = false,
    ): Promise<unknown> => {
      if (speculativePermCheckPromise !== null) {
        const permGranted = await speculativePermCheckPromise;
        if (!isSessionStarting()) {
          throw new SilentSpeculativeAbortError();
        }
        if (!permGranted) {
          clearPrewarmCaches();
          if (session.primed) {
            throw new SilentSpeculativeAbortError();
          }
          const permAttemptToken = session.owner.latencyAttemptToken;
          const hasCheckPermissions = typeof (target as NativeSpeechRecognition & { checkPermissions?: () => Promise<NativePermissionStatus> }).checkPermissions === 'function';
          const promptStartMs = nowMonotonicMs();
          beginVoicePermissionPromptCheck(permAttemptToken);
          let perms: NativePermissionStatus = {};
          try {
            perms = await withTimeout(
              target.requestPermissions(),
              NATIVE_PERMISSION_TIMEOUT_MS,
              'Speech permission timed out',
            );
          } finally {
            const promptDurationMs =
              typeof perms?.permissionPromptMs === 'number' && Number.isFinite(perms.permissionPromptMs) && perms.permissionPromptMs > 0
                ? perms.permissionPromptMs
                : Math.max(0, nowMonotonicMs() - promptStartMs);
            const didPrompt = hasCheckPermissions
              ? perms?.prompted !== false
              : (perms?.prompted === true || (typeof perms?.permissionPromptMs === 'number' && perms.permissionPromptMs > 0));
            settleVoicePermissionPromptCheck(permAttemptToken, promptDurationMs, didPrompt);
          }
          if (!isSessionStarting()) {
            throw new SilentSpeculativeAbortError();
          }
          if (perms?.speechRecognition !== 'granted') {
            throw new Error('Speech permission denied');
          }
        }
      }
      if (!isSessionStarting()) {
        throw new SilentSpeculativeAbortError();
      }
      if (session.primed && session.deferAudioPause && isActivePlaybackToPreserveOnPrime()) {
        throw new SilentSpeculativeAbortError();
      }
      if (!session.primed && session.deferAudioPause) {
        session.deferAudioPause = false;
        pauseBackgroundAudio();
      }
      if (!isPcAppNativeSpeech() && target === getPlatformFallbackSpeechRecognition()) {
        await releaseNativeAudioSession();
        if (!isSessionStarting()) {
          throw new SilentSpeculativeAbortError();
        }
      }
      const canPassHotwords = canAcceptHotwordsForRecognition(target);
      const ownerHotwords = canPassHotwords
        ? (session.owner.hotwords?.asrTerms ?? session.owner.hotwords?.terms)
        : undefined;
      const supportsNativeCaptureSignal =
        !session.isPcApp
        && isIosNativePlatform()
        && isStreamingSpeechAvailable()
        && target !== getPlatformFallbackSpeechRecognition();
      if (supportsNativeCaptureSignal) {
        session.supportsNativeCaptureSignal = true;
        session.captureToken = `local_${++_localNativeCaptureSeq}_${Math.random().toString(36).slice(2, 8)}`;
      } else {
        session.supportsNativeCaptureSignal = false;
        session.captureToken = undefined;
      }
      const effectiveOpts: Record<string, unknown> = {
        ...opts,
        ...(ownerHotwords && ownerHotwords.length > 0 ? { hotwords: ownerHotwords } : {}),
        ...(supportsNativeCaptureSignal && session.captureToken ? { captureToken: session.captureToken } : {}),
      };
      session.startInvoked = true;
      session.nativeInvoked = true;
      session.startedHotwordsKey = serializeHotwordsTerms(canPassHotwords ? ownerHotwords : undefined);
      const startCall = withTimeout(
        withoutPrompt ? target.startWithoutPrompt!(effectiveOpts) : target.start(effectiveOpts),
        NATIVE_START_TIMEOUT_MS,
        'Speech recognition timed out',
      );
      return new Promise<unknown>((resolve, reject) => {
        let settled = false;
        const finishResolve = (v: unknown) => {
          if (settled) return;
          settled = true;
          session.abortPendingStart = null;
          resolve(v);
        };
        const finishReject = (err: unknown) => {
          if (settled) return;
          settled = true;
          session.abortPendingStart = null;
          reject(err);
        };
        session.abortPendingStart = () => {
          finishReject(new Error('Speech start cancelled'));
        };
        if (!isSessionStarting()) {
          session.abortPendingStart();
          return;
        }
        startCall.then(finishResolve, finishReject);
      });
    };

    const initialStartOpts = {
      ...startOpts,
      ...(session.initialPcmBase64 && (isPcAppNativeSpeech() || recognition !== getPlatformFallbackSpeechRecognition())
        ? { initialPcmBase64: session.initialPcmBase64 }
        : {}),
    };
    const isAlreadyRunningError = (err: unknown): boolean =>
      /already\s*running/i.test(err instanceof Error ? err.message : String(err ?? ''));
    const runStartWithAlreadyRunningRecovery = async (
      target: NativeSpeechRecognition,
      opts: Record<string, unknown>,
      permCheckPromise: Promise<boolean> | null,
      initialPrimedListeners: Promise<boolean> | null,
    ): Promise<void> => {
      const retryWithoutPrompt = initialPrimedListeners !== null && supportsNativeSpeechStartWithoutPrompt(target);
      try {
        const start = awaitSessionStartCall(target, opts, permCheckPromise, initialPrimedListeners !== null);
        if (initialPrimedListeners) {
          const verifyListeners = initialPrimedListeners.then((registered) => {
            if (!registered) throw new SilentSpeculativeAbortError();
          }).catch((err) => {
            void stopRecognitionOnceIfOwned(session, target);
            throw err;
          });
          await Promise.all([start, verifyListeners]);
        } else {
          await start;
        }
        return;
      } catch (firstErr) {
        if (firstErr instanceof SilentSpeculativeAbortError) {
          throw firstErr;
        }
        if (!isSessionStarting()) {
          throw new SilentSpeculativeAbortError();
        }
        if (!isAlreadyRunningError(firstErr)) {
          throw firstErr;
        }
        if (initialPrimedListeners) {
          await initialPrimedListeners.catch(() => false);
        }
        let lastErr: unknown = firstErr;
        for (const settleDelayMs of [40, 80, 120]) {
          listenersArmed = false;
          await cleanupSessionListeners(session);
          session.startInvoked = false;
          session.captureStarted = false;
          if (!isSessionStarting()) {
            throw new SilentSpeculativeAbortError();
          }
          session.nativeInvoked = true;
          const recoveryStop = withTimeout(
            Promise.resolve(target.stop()),
            NATIVE_PREWARM_CALL_TIMEOUT_MS,
            'Timed out stopping busy speech recognizer',
          ).catch(() => {});
          session.inFlightRecoveryStop = recoveryStop;
          try {
            await recoveryStop;
          } finally {
            if (session.inFlightRecoveryStop === recoveryStop) {
              session.inFlightRecoveryStop = null;
            }
          }
          if (!isSessionStarting()) {
            throw new SilentSpeculativeAbortError();
          }
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (session.abortPendingStart === finish) {
                session.abortPendingStart = null;
              }
              resolve();
            };
            const timer = setTimeout(finish, settleDelayMs);
            session.abortPendingStart = finish;
            if (!isSessionStarting()) finish();
          });
          if (!isSessionStarting()) {
            throw new SilentSpeculativeAbortError();
          }
          listenersArmed = true;
          const reattached = await attachSessionListeners(target, session, () => listenersArmed);
          if (!reattached || !isSessionStarting() || _nativeSession !== session) {
            throw new SilentSpeculativeAbortError();
          }
          try {
            await awaitSessionStartCall(target, opts, null, retryWithoutPrompt);
            return;
          } catch (retryErr) {
            if (retryErr instanceof SilentSpeculativeAbortError) {
              throw retryErr;
            }
            if (!isSessionStarting()) {
              throw new SilentSpeculativeAbortError();
            }
            lastErr = retryErr;
            if (!isAlreadyRunningError(retryErr)) {
              throw retryErr;
            }
          }
        }
        throw lastErr;
      }
    };

    const runFallbackStartWithRetries = async (
      target: NativeSpeechRecognition,
      opts: Record<string, unknown>,
      speculativePermCheckPromise: Promise<boolean> | null,
      initialPrimedListeners: Promise<boolean> | null,
    ): Promise<void> => {
      try {
        await runStartWithAlreadyRunningRecovery(target, opts, speculativePermCheckPromise, initialPrimedListeners);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (
          err instanceof SilentSpeculativeAbortError
          || session.primed
          || !session.isFallback
          || !isSessionStarting()
          || /permission|denied|not allowed/i.test(msg)
        ) {
          throw err;
        }
        let lastRetryErr: unknown = err;
        for (const retryDelayMs of [60, 140]) {
          listenersArmed = false;
          await cleanupSessionListeners(session);
          session.startInvoked = false;
          session.captureStarted = false;
          if (!isSessionStarting() || (session.owner.scope && !isVoiceHotwordsScopeValid(session.owner.scope))) {
            throw new SilentSpeculativeAbortError();
          }
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (session.abortPendingStart === finish) {
                session.abortPendingStart = null;
              }
              resolve();
            };
            const timer = setTimeout(finish, retryDelayMs);
            session.abortPendingStart = finish;
            if (!isSessionStarting()) finish();
          });
          if (!isSessionStarting() || (session.owner.scope && !isVoiceHotwordsScopeValid(session.owner.scope))) {
            throw new SilentSpeculativeAbortError();
          }
          listenersArmed = true;
          const reattached = await attachSessionListeners(target, session, () => listenersArmed);
          if (!reattached || !isSessionStarting() || _nativeSession !== session) {
            throw new SilentSpeculativeAbortError();
          }
          try {
            await runStartWithAlreadyRunningRecovery(target, opts, null, initialPrimedListeners);
            return;
          } catch (retryErr) {
            if (retryErr instanceof SilentSpeculativeAbortError) {
              throw retryErr;
            }
            const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr ?? '');
            if (/permission|denied|not allowed/i.test(retryMsg)) {
              throw retryErr;
            }
            lastRetryErr = retryErr;
          }
        }
        throw lastRetryErr;
      }
    };

    try {
      await runFallbackStartWithRetries(recognition, initialStartOpts, initialPermCheckPromise, primedListeners);
    } catch (startErr) {
      if (startErr instanceof SilentSpeculativeAbortError) {
        throw startErr;
      }
      if (!isSessionStarting()) {
        session.retired = true;
        await cleanupSessionListeners(session);
        if (_nativeSession === session) _nativeSession = null;
        retireNativeSessionOwnerIfNotStopping(session);
        return false;
      }
      clearPrewarmCaches();
      const timedOutPrimary = startErr instanceof VoiceTimeoutError;
      const stopPrimaryPromise = timedOutPrimary
        ? stopRecognitionOnceIfOwned(session, recognition)
        : null;
      const startMsg = startErr instanceof Error ? startErr.message : String(startErr ?? '');
      if (!/permission|denied|not allowed/i.test(startMsg)) {
        let fallbackResult = await resolveUsableFallbackRecognizerDetailed(
          recognition,
          () => !session.primed && isSessionStarting(),
        );
        if (!fallbackResult.recognizer && fallbackResult.skippedPermissionPrompt && !session.primed && isSessionStarting()) {
          fallbackResult = await resolveUsableFallbackRecognizerDetailed(
            recognition,
            () => !session.primed && isSessionStarting(),
          );
        }
        const fallback = fallbackResult.recognizer;
        if (fallback && isSessionStarting()) {
          console.warn('[voice] custom offline speech start failed, falling back to platform recognizer:', startMsg);
          await withTimeout(
            stopPrimaryPromise ?? stopRecognitionOnceIfOwned(session, recognition),
            NATIVE_PREWARM_CALL_TIMEOUT_MS,
            'Timed out stopping failed recognizer before fallback',
          ).catch(() => {});
          if (!isSessionStarting()) {
            await cleanupSessionListeners(session);
            if (_nativeSession === session) _nativeSession = null;
            retireNativeSessionOwnerIfNotStopping(session);
            return false;
          }
          listenersArmed = false;
          await cleanupSessionListeners(session);
          session.startInvoked = false;
          recognition = fallback;
          session.recognition = fallback;
          session.isFallback = true;
          setActiveVoiceService(buildLocalActiveService({ recognizer: fallback, isFallback: true }));
          const fallbackPermCheckPromise = startSilentNativePermCheck(recognition);
          listenersArmed = true;
          const fallbackAttached = await attachSessionListeners(recognition, session, () => listenersArmed);
          if (!fallbackAttached || !isSessionStarting() || _nativeSession !== session) {
            await cleanupSessionListeners(session);
            if (_nativeSession === session) _nativeSession = null;
            retireNativeSessionOwnerIfNotStopping(session);
            return false;
          }
          startSystemPrefixTranscriptionIfRecognizerCannotAcceptInitialPcm(session, recognition);
          const fallbackLocale = locale ?? pickWebAutoLocale();
          const fallbackOpts = {
            ...startOpts,
            ...(fallbackLocale ? { language: fallbackLocale } : {}),
          };
          await runFallbackStartWithRetries(recognition, fallbackOpts, fallbackPermCheckPromise, null);
        } else {
          if (session.primed) {
            await withTimeout(
              stopPrimaryPromise ?? stopRecognitionOnceIfOwned(session, recognition),
              NATIVE_PREWARM_CALL_TIMEOUT_MS,
              'Timed out stopping failed recognizer',
            ).catch(() => {});
            throw new SilentSpeculativeAbortError();
          }
          if (fallbackResult.error) {
            throw new Error(fallbackResult.error);
          }
          throw startErr;
        }
      } else {
        throw startErr;
      }
    }

    if (!isSessionStarting()) {
      // Only stop native capture if this session wasn't already aborted/stopped and no newer session owns or is starting the shared plugin.
      if (!session.stopStarted && !_nativeSession && !_pendingStart) {
        session.stopStarted = true;
        try {
          await withTimeout(
            recognition.stop(),
            NATIVE_PREWARM_CALL_TIMEOUT_MS,
            'Stale speech stop timed out',
          );
        } catch { /* stale start cleanup */ }
      }
      session.retired = true;
      await cleanupSessionListeners(session);
      if (_nativeSession === session) _nativeSession = null;
      retireNativeSessionOwnerIfNotStopping(session);
      return false;
    }

    session.captureStarted = true;
    if (session.initialPcmBase64 && (session.isPcApp || recognition !== getPlatformFallbackSpeechRecognition())) {
      session.owner.bufferedPcmConsumed = true;
      session.owner.unstartedBufferedPcm = undefined;
      session.fallbackPcm = undefined;
    }
    if (!session.primed && session.deferAudioPause) {
      session.deferAudioPause = false;
      pauseBackgroundAudio();
    }
    setOwnerListening(session.owner, true);
    return true;
  } catch (err) {
    if (err instanceof SilentSpeculativeAbortError) {
      session.retired = true;
      await cleanupSessionListeners(session);
      if (_nativeSession === session) _nativeSession = null;
      retireNativeSessionOwnerIfNotStopping(session);
      syncTtsVoiceSuppression();
      return false;
    }
    console.warn('[voice] start failed:', err);
    if (err instanceof VoiceTimeoutError) {
      stopRecognitionOnceIfOwned(session, session.recognition);
    }
    if (isSessionStarting()) {
      const msg = err instanceof Error ? err.message : String(err ?? 'Failed to start speech recognition');
      const mapped = /permission|denied|not allowed/i.test(msg) ? 'permission_denied' : msg;
      const canRescueFallbackPcm =
        !session.primed
        && mapped !== 'permission_denied'
        && (Boolean(getUnconsumedOwnerBufferedPcm(session.owner, session)) || Boolean(session.owner.pendingInitialPcm) || Boolean(session.owner.initialPcmRecovered))
        && canFinalizeBufferedPcm()
        && (!session.owner.scope || isVoiceHotwordsScopeValid(session.owner.scope))
        && isOwnerCurrent(session.owner);
      if (canRescueFallbackPcm) {
        const owner = session.owner;
        if (session.isFallback) {
          setRemoteVoiceFallbackNotice(mapped);
          owner.fallbackReason = owner.fallbackReason || mapped;
        }
        freezeOwnerPreFallbackBaseline(owner);
        const finalizePromise = !owner.pendingInitialPcm && !owner.initialPcmRecovered
          ? ensureOwnerBufferedPcmFinalization(owner, session, {
              reason: session.isFallback ? mapped : undefined,
              trackGlobalPending: true,
            })
          : null;
        session.retired = true;
        await cleanupSessionListeners(session);
        if (_nativeSession === session) _nativeSession = null;
        if (owner.pendingInitialPcm || owner.initialPcmRecovered) {
          if (owner.pendingInitialPcm) {
            await owner.pendingInitialPcm.promise;
          }
          if (isOwnerCurrent(owner)) {
            const recoveredText = (owner.lastNonEmptyText ?? owner.preFallbackText)?.trim() ?? '';
            if (recoveredText) {
              if (!owner.finalResultEmitted) {
                owner.finalResultEmitted = true;
                owner.onResult?.((owner.lastNonEmptyText ?? owner.preFallbackText)!, true);
              }
            } else {
              reportOwnerError(owner, owner.fallbackReason || mapped);
            }
          }
          setOwnerListening(owner, false);
          retireOwner(owner);
          syncTtsVoiceSuppression();
          return Boolean((owner.lastNonEmptyText ?? owner.lastTrustedRealText)?.trim());
        }
        if (finalizePromise) {
          await finalizePromise;
        }
        if (isOwnerCurrent(owner) && owner.preFallbackText && !owner.finalResultEmitted) {
          owner.finalResultEmitted = true;
          owner.onResult?.((owner.lastNonEmptyText ?? owner.preFallbackText)!, true);
        }
        setOwnerListening(owner, false);
        retireOwner(owner);
        syncTtsVoiceSuppression();
        return Boolean((owner.lastNonEmptyText ?? owner.lastTrustedRealText)?.trim());
      }
      if (session.primed) {
        const recoverableSilentStop = /cancelled during startup/i.test(mapped);
        if (!recoverableSilentStop) {
          clearPrewarmCaches();
        }
        _generation++;
        recordPrimedOutcome({
          generation: _generation,
          error: mapped,
          text: null,
          endedWithCapture: false,
          recoverableSilentStop,
          session,
        });
      } else {
        reportOwnerError(session.owner, mapped);
      }
      setOwnerListening(session.owner, false);
      retireOwner(session.owner);
    } else {
      retireNativeSessionOwnerIfNotStopping(session);
    }
    session.retired = true;
    await cleanupSessionListeners(session);
    if (_nativeSession === session) _nativeSession = null;
    syncTtsVoiceSuppression();
    return false;
  }
}

// --- Web Speech API fallback (desktop browsers) ---

function stopWebLevelMeter(): void {
  if (_webLevelRAF != null) {
    cancelAnimationFrame(_webLevelRAF);
    _webLevelRAF = null;
  }
  if (_webStream) {
    _webStream.getTracks().forEach((t) => t.stop());
    _webStream = null;
  }
  if (_webAudioCtx) {
    try { void _webAudioCtx.close(); } catch { /* already closed */ }
    _webAudioCtx = null;
  }
}

/** Best-effort waveform levels via Web Audio. Failure must not break recognition. */
function shouldSkipWebLevelMeter(): boolean {
  // Touch-capable browsers (including iPad Safari "Request Desktop Website" and
  // Android Chrome "Desktop site" where UA omits Mobile/iPad tokens) share an
  // exclusive mic capture route with Web SpeechRecognition.
  return typeof navigator !== 'undefined' && (navigator.maxTouchPoints ?? 0) > 0;
}

async function startWebLevelMeter(generation: number): Promise<void> {
  // Transcript ownership intentionally survives Stop until final/onend, but
  // microphone/RAF ownership ends immediately when capture stops.
  const isCapturing = (): boolean => generation === _generation && _listening;
  try {
    if (shouldSkipWebLevelMeter()) return;
    if (!isCapturing() || !navigator.mediaDevices?.getUserMedia) return;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!isCapturing()) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    _webStream = stream;
    const AC = (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext;
    if (!AC) return;
    const ctx: AudioContext = new AC();
    _webAudioCtx = ctx;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    const data = new Uint8Array(analyser.frequencyBinCount);
    const tick = (): void => {
      if (!isCapturing()) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      const level = Math.min(1, rms * 3);
      if (level > 0) {
        noteVoiceFirstValidAudioFrame(_webSession?.generation === generation ? _webSession.owner.latencyAttemptToken : undefined, 'local_web', {
          firstFrameSource: 'audio_level_fallback',
          includesBridgeDispatch: false,
        });
      }
      if (_webSession?.generation === generation) {
        recordOwnerAudioLevel(_webSession.owner, level);
      }
      emitAudioLevel(level);
      if (isCapturing()) _webLevelRAF = requestAnimationFrame(tick);
    };
    _webLevelRAF = requestAnimationFrame(tick);
  } catch { /* no level meter; recognition still works */ }
}

function clearWebRecHandlers(rec: any): void {
  if (!rec) return;
  rec.onstart = null;
  rec.onaudiostart = null;
  rec.onend = null;
  rec.onresult = null;
  rec.onerror = null;
}

function clearWebStartConfirmTimer(session: WebSession | null): void {
  if (!session || session.startConfirmTimer === null) return;
  clearTimeout(session.startConfirmTimer);
  session.startConfirmTimer = null;
}

function interruptPendingWebStopSync(): void {
  const prevSessionOwner = _webSession?.owner ?? null;
  if (_webSession) {
    clearWebStartConfirmTimer(_webSession);
    _webSession.retired = true;
    _webSession.ended = true;
    const prevRec = _webSession.rec;
    _webSession = null;
    clearWebRecHandlers(prevRec);
    try {
      prevRec.abort?.();
    } catch { /* best effort */ }
  }
  const drainCancel = _webDrainCancel;
  _webDrainCancel = null;
  // Retire only the prior session owner before resolving drainCancel so buffered
  // final text cannot emit into a restarted caller, without touching a newly
  // claimed _activeOwner when no prior _webSession existed.
  if (prevSessionOwner) {
    retireOwner(prevSessionOwner);
  }
  _generation++;
  _pendingStop = null;
  _listening = false;
  stopWebLevelMeter();
  syncTtsVoiceSuppression();
  drainCancel?.();
}

function startWebListening(
  owner: CaptureOwner,
  options?: { primed?: boolean; deferAudioPause?: boolean; isFallback?: boolean; scope?: VoiceHotwordsScopeSnapshot },
): boolean {
  const primed = options?.primed === true;
  const deferAudioPause = options?.deferAudioPause === true;
  const isFallback = options?.isFallback === true;
  const scope = options?.scope ?? getVoiceHotwordsScopeSnapshot();
  const Ctor = getWebSpeechCtor();
  if (!Ctor) {
    if (!primed) {
      reportOwnerError(owner, 'Speech recognition is not available');
      retireOwner(owner);
    }
    return false;
  }
  _lastError = null;
  _primedOutcome = null;
  setActiveVoiceService(buildLocalActiveService({ isFallback }));

  // Tear down any prior instance (and any pending drain timer) so a fresh start never hits InvalidStateError.
  _webDrainCancel?.();
  _webDrainCancel = null;
  if (_webSession) {
    clearWebStartConfirmTimer(_webSession);
    _webSession.retired = true;
    const prevRec = _webSession.rec;
    _webSession = null;
    clearWebRecHandlers(prevRec);
    try {
      prevRec.abort();
    } catch { /* best effort */ }
  }
  stopWebLevelMeter();

  const generation = ++_generation;
  try {
    const rec = new Ctor();
    const session: WebSession = {
      generation,
      owner,
      rec,
      retired: false,
      ended: false,
      primed,
      deferAudioPause,
      captureStarted: false,
      accountKey: scope.accountKey,
      scopeEpoch: scope.epoch,
      lastText: '',
      emittedFinal: false,
      earlyError: null,
      startConfirmTimer: null,
    };
    const confirmWebCapture = (): void => {
      if (session.retired || generation !== _generation || !isOwnerCurrent(session.owner)) return;
      clearWebStartConfirmTimer(session);
      if (session.captureStarted) return;
      session.captureStarted = true;
      if (!isNative()) {
        markWebMicPermissionKnownGranted(true);
      }
      setOwnerListening(session.owner, true);
      if (!session.primed) {
        void startWebLevelMeter(generation);
      }
    };
    rec.lang = getVoiceLanguageMode() === 'auto' ? pickWebAutoLocale() : pickWebLocale();
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onstart = confirmWebCapture;
    rec.onaudiostart = confirmWebCapture;
    rec.onresult = (event: any): void => {
      if (session.retired || generation !== _generation || !isOwnerCurrent(session.owner)) return;
      if (!event?.results?.length) return;
      confirmWebCapture();
      let txt = '';
      for (let i = 0; i < event.results.length; i++) {
        txt += event.results[i][0]?.transcript ?? '';
      }
      const trimmed = txt.trim();
      const last = event.results[event.results.length - 1];
      const isFinal = !!last?.isFinal;
      if (trimmed.length > 0) {
        session.lastText = trimmed;
        session.emittedFinal = isFinal;
      }
      emitOwnerResult(session.owner, trimmed, isFinal);
    };
    rec.onerror = (e: any): void => {
      // 'no-speech' / 'aborted' are routine; only surface real failures.
      if (e?.error && e.error !== 'no-speech' && e.error !== 'aborted') {
        console.warn('[voice] web speech error:', e.error);
        if (!session.retired && generation === _generation && isOwnerCurrent(session.owner)) {
          const errStr = String(e.error);
          const mapped = /not-allowed|service-not-allowed|permission/i.test(errStr) ? 'permission_denied' : errStr;
          if (mapped === 'permission_denied' && !isNative()) {
            markWebMicPermissionKnownGranted(false);
          }
          if (session.primed) {
            clearWebStartConfirmTimer(session);
            session.earlyError = mapped;
            session.ended = true;
            session.retired = true;
            clearWebRecHandlers(rec);
            if (_webSession === session) _webSession = null;
            _generation++;
            recordPrimedOutcome({
              generation: _generation,
              error: mapped,
              text: null,
              endedWithCapture: false,
              session,
            });
            retireOwner(session.owner);
            stopWebLevelMeter();
            try { rec.abort?.(); } catch { /* already ended */ }
            return;
          }
          clearWebStartConfirmTimer(session);
          reportOwnerError(session.owner, mapped);
          void stopListening({ abort: true });
        }
      }
    };
    rec.onend = (): void => {
      if (session.retired || generation !== _generation || !isOwnerCurrent(session.owner)) return;
      clearWebStartConfirmTimer(session);
      if (!session.captureStarted) {
        const err = session.earlyError ?? _lastError ?? 'permission_denied';
        session.ended = true;
        session.retired = true;
        clearWebRecHandlers(rec);
        if (_webSession === session) _webSession = null;
        _generation++;
        if (session.primed) {
          recordPrimedOutcome({
            generation: _generation,
            error: err,
            text: null,
            endedWithCapture: false,
            session,
          });
          retireOwner(session.owner);
          stopWebLevelMeter();
          return;
        }
        reportMissingFallbackContinuationIfNeeded(session.owner, err);
        retireOwner(session.owner);
        stopWebLevelMeter();
        return;
      }
      if (session.primed) {
        if (session.lastText && !session.emittedFinal) {
          session.emittedFinal = true;
          emitOwnerResult(session.owner, session.lastText, true);
        }
        session.ended = true;
        session.retired = true;
        clearWebRecHandlers(rec);
        if (_webSession === session) _webSession = null;
        _generation++;
        recordPrimedOutcome({
          generation: _generation,
          error: null,
          text: session.lastText || null,
          endedWithCapture: true,
          session,
          startedHotwordsKey: '',
        });
        setOwnerListening(session.owner, false);
        retireOwner(session.owner);
        stopWebLevelMeter();
        return;
      }
      // Browser auto-ends cleanly or on silence; resolve final fallback continuation & retire without re-entrancy.
      finalizeWebSessionOutcome(session, 'onend', false);
    };
    _webSession = session;
    syncTtsVoiceSuppression();
    if (!deferAudioPause) {
      pauseBackgroundAudio();
    }
    rec.start();
    // Do NOT mark _listening / invoke onListeningChange(true) here: in Web Speech API,
    // rec.start() only submits the request; browser permission rejection (not-allowed)
    // arrives asynchronously before onstart/onaudiostart ever fires.
    // Guard against silent iOS/WebKit stalls where neither onstart, onerror, nor onend ever fires.
    if (!session.captureStarted && !session.retired && !session.ended && generation === _generation) {
      session.startConfirmTimer = setTimeout(() => {
        session.startConfirmTimer = null;
        if (session.captureStarted || session.retired || session.ended || generation !== _generation) return;
        const currentOwner = session.owner;
        session.ended = true;
        session.retired = true;
        clearWebRecHandlers(rec);
        if (_webSession === session) _webSession = null;
        _generation++;
        stopWebLevelMeter();
        syncTtsVoiceSuppression();
        try {
          rec.abort?.();
        } catch {
          try { rec.stop?.(); } catch { /* already ended */ }
        }
        const timeoutErr = 'Speech recognition timed out';
        if (session.primed) {
          recordPrimedOutcome({
            generation: _generation,
            error: timeoutErr,
            text: null,
            endedWithCapture: false,
            session,
          });
          retireOwner(currentOwner);
          return;
        }
        if (isOwnerCurrent(currentOwner)) {
          reportOwnerError(currentOwner, timeoutErr);
          setOwnerListening(currentOwner, false);
          retireOwner(currentOwner);
        }
      }, WEB_START_CONFIRM_TIMEOUT_MS);
    }
    return true;
  } catch (err) {
    console.warn('[voice] web start failed:', err);
    const msg = err instanceof Error ? err.message : String(err ?? 'Failed to start web speech');
    const mapped = /permission|denied|not-allowed/i.test(msg) ? 'permission_denied' : msg;
    if (_webSession && _webSession.generation === generation) {
      clearWebStartConfirmTimer(_webSession);
      _webSession.retired = true;
      clearWebRecHandlers(_webSession.rec);
      _webSession = null;
    }
    if (primed) {
      recordPrimedOutcome({
        generation: ++_generation,
        error: mapped,
        text: null,
        endedWithCapture: false,
        scope,
      });
      setOwnerListening(owner, false);
      retireOwner(owner);
      return false;
    }
    reportOwnerError(owner, mapped);
    setOwnerListening(owner, false);
    retireOwner(owner);
    return false;
  }
}

/**
 * Synchronously start/unlock Web SpeechRecognition inside a direct browser user
 * gesture (`pointerdown` / `click`), so mobile WebKit/Safari preserves gesture
 * activation across async modal opens or hold timers. Caller adopts via
 * `startListening()` or aborts cleanly via `cancelWebGesturePrime()`.
 */
export function primeWebGesture(options?: {
  deferAudioPause?: boolean;
  projectKey?: VoiceHotwordProjectInput;
  interruptPendingStop?: boolean;
  latencyAttemptToken?: symbol;
}): boolean {
  if (isNative() || !isAvailable() || !getWebSpeechCtor()) return false;
  if (_webSession && _webSession.primed && !_webSession.retired && !_webSession.ended) {
    if (options?.deferAudioPause === false && _webSession.deferAudioPause) {
      _webSession.deferAudioPause = false;
      syncTtsVoiceSuppression();
      pauseBackgroundAudio();
    }
    return true;
  }
  forceAbortPreviousForFreshStart({ preservePrimed: true });
  const noop = () => {};
  const { compiledHotwords, context } = captureHotwordsSessionContext(options);
  const primedOwner = createCaptureOwner(noop, noop, noop, compiledHotwords, context.scope, options?.latencyAttemptToken);
  claimActiveOwner(primedOwner);
  return startWebListening(primedOwner, {
    primed: true,
    deferAudioPause: options?.deferAudioPause === true,
    scope: context.scope,
  });
}

/** Silently abort an un-adopted Web Speech gesture prime (e.g. short tap / scroll). */
export function cancelWebGesturePrime(): void {
  _primedOutcome = null;
  const session = _webSession;
  if (!session || !session.primed) return;
  clearWebStartConfirmTimer(session);
  session.retired = true;
  session.ended = true;
  const rec = session.rec;
  if (_webSession === session) _webSession = null;
  _generation++;
  clearWebRecHandlers(rec);
  stopWebLevelMeter();
  retireOwner(session.owner);
  try {
    rec?.abort?.();
  } catch {
    try { rec?.stop?.(); } catch { /* already ended */ }
  }
}

function isActivePlaybackToPreserveOnPrime(): boolean {
  // Native StreamingSpeech start() / startRawPcmCapture() unconditionally stop active TTS
  // (using mixWithOthers on AVAudioSession without interrupting HTMLAudio/HTMLVideo playback),
  // whereas JS-owned DOM media pause is already deferred by deferAudioPause: true until hold confirms.
  return getTtsState().status === 'speaking';
}

function primeNativeGesture(options?: {
  deferAudioPause?: boolean;
  projectKey?: VoiceHotwordProjectInput;
  latencyAttemptToken?: symbol;
}): boolean {
  if (!isNative() || !isAvailable()) return false;
  const existingPrimed =
    (_nativeSession && _nativeSession.primed && !_nativeSession.retired && !_nativeSession.aborted
      ? _nativeSession
      : null)
    ?? (_pendingStart && _pendingStart.session.primed && !_pendingStart.session.retired && !_pendingStart.session.aborted
      ? _pendingStart.session
      : null);
  if (existingPrimed) {
    if (options?.deferAudioPause === false && existingPrimed.deferAudioPause) {
      existingPrimed.deferAudioPause = false;
      syncTtsVoiceSuppression();
      pauseBackgroundAudio();
    }
    return true;
  }
  forceAbortPreviousForFreshStart({ preservePrimed: true });
  let primary: NativeSpeechRecognition;
  try {
    primary = getNativeSpeechRecognition();
  } catch {
    return false;
  }
  // Never invoke preemptive native recognizer bridges while background playback is active.
  if (options?.deferAudioPause && isActivePlaybackToPreserveOnPrime()) {
    return false;
  }
  // Never prompt for OS permissions synchronously on finger down; only prime when ready.
  const cached = getPrimeReadyPrewarmCache(primary);
  if (!cached) return false;

  _primedOutcome = null;
  const noop = () => {};
  const { compiledHotwords, context } = captureHotwordsSessionContext(options);
  const primedOwner = createCaptureOwner(noop, noop, noop, compiledHotwords, context.scope, options?.latencyAttemptToken);
  claimActiveOwner(primedOwner);
  const generation = ++_generation;
  const session: NativeSession = {
    generation,
    owner: primedOwner,
    primaryRecognition: cached.primary,
    recognition: cached.effective,
    isPcApp: isPcAppNativeSpeech(),
    isFallback: cached.effective !== cached.primary,
    text: null,
    final: false,
    aborted: false,
    retired: false,
    stopStarted: false,
    primed: true,
    deferAudioPause: options?.deferAudioPause === true,
    captureStarted: false,
    startInvoked: false,
    accountKey: context.scope.accountKey,
    scopeEpoch: context.scope.epoch,
    handles: [],
  };
  const startPromise = startListeningInternal(session);
  const entry = { promise: startPromise, generation, session };
  _pendingStart = entry;
  syncTtsVoiceSuppression();
  void startPromise.finally(() => {
    if (_pendingStart === entry) {
      _pendingStart = null;
    }
    syncTtsVoiceSuppression();
  });
  return true;
}

function cancelNativeGesturePrime(): void {
  _primedOutcome = null;
  const pendingEntry = _pendingStart;
  const session =
    (_nativeSession?.primed ? _nativeSession : null)
    ?? (pendingEntry?.session.primed ? pendingEntry.session : null);
  if (!session || !session.primed) return;
  const startPromise = pendingEntry?.session === session ? pendingEntry.promise : null;
  if (pendingEntry?.session === session) {
    _pendingStart = null;
  }
  // Only unbind synchronously without _pendingStop if the primed session never touched native
  // (no start/recovery-stop invoked and no native listener handles attached).
  if (!session.startInvoked && !session.nativeInvoked && !session.inFlightRecoveryStop && session.handles.length === 0) {
    session.aborted = true;
    session.retired = true;
    session.abortPendingStart?.();
    if (_nativeSession === session) {
      _nativeSession = null;
    }
    _generation++;
    setOwnerListening(session.owner, false);
    retireOwner(session.owner);
    syncTtsVoiceSuppression();
    return;
  }
  const shouldStopNative = shouldStopNativeSessionOnAbort(session, Boolean(session.startInvoked));
  void beginNativeSessionAbort(session, startPromise, shouldStopNative);
}

/**
 * Returns true whenever `pointerdown` can start zero-prompt speech/audio capture
 * immediately at t=0 (eliminating the hold-timer delay and preventing opening-syllable clipping):
 * - During active TTS/media playback: true only when a non-preemptive Web Audio route is already granted.
 * - Online primary remote voice provider: true when the active capture route mic permission is known granted.
 * - Native Capacitor (non-PC App): true when prewarm permission + availability cache is ready.
 * - Browser Web Speech API: true to preserve synchronous browser user-gesture activation.
 * Returns false when permission is uncached/unknown or expired so single taps never prompt OS dialogs.
 */
export function needsPointerDownGesturePrime(): boolean {
  if (!isAvailable()) return false;
  const preservePlayback = isActivePlaybackToPreserveOnPrime();
  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  if (hasOnlinePrimaryRemoteProvider()) {
    if (isVisible && hasExpiredRemoteMicPermissionCache()) {
      void probeRemoteMicPermission({ forceRefresh: true });
    }
    if (preservePlayback) {
      return hasGrantedWebAudioCapture();
    }
    return canPrimeRemoteMicWithoutPrompt();
  }
  if (isPcAppNativeSpeech()) return false;
  if (isNative()) {
    try {
      const primary = getNativeSpeechRecognition();
      const expired = isAuthorizedPrewarmCacheExpired(primary);
      const ready = getPrimeReadyPrewarmCache(primary) !== null;
      if (!ready && expired && isVisible && getRemoteVoiceState().primaryDeviceId === null) {
        void prewarm({ requestPermission: false, forceRefresh: true });
      }
      if (!ready) return false;
      if (preservePlayback) {
        // allow-confirmed-hold: local native has no lossless non-preemptive pre-roll route while TTS is speaking.
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  return isWebSpeechAvailable();
}

/**
 * Composer-specific variant of `needsPointerDownGesturePrime()` that fails closed for
 * browser Web Speech unless mic permission is already known granted without prompting
 * (via Permissions API or prior live capture), preventing quick/slow composer taps
 * from triggering an OS/browser microphone permission prompt before hold confirmation.
 * Explicit VoiceOverlay / mic-button interactions continue using `needsPointerDownGesturePrime()`.
 */
export function needsComposerHoldGesturePrime(): boolean {
  if (!isAvailable()) return false;
  if (hasOnlinePrimaryRemoteProvider() || isPcAppNativeSpeech() || isNative()) {
    return needsPointerDownGesturePrime();
  }
  if (!isWebSpeechAvailable()) return false;
  const isVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  if (isVisible && (!isWebMicPermissionKnownGranted() || hasExpiredRemoteMicPermissionCache())) {
    void probeRemoteMicPermission({ forceRefresh: hasExpiredRemoteMicPermissionCache() });
  }
  return isWebMicPermissionKnownGranted();
}

function isBlockingPlatformFallbackPrime(): boolean {
  if (
    !isCapacitorNative()
    || isPcAppNativeSpeech()
    || hasOnlinePrimaryRemoteProvider()
  ) {
    return false;
  }
  try {
    const primary = getNativeSpeechRecognition();
    const cached = getPrimeReadyPrewarmCache(primary);
    if (!cached) return true;
    const platformFallback = getPlatformFallbackSpeechRecognition();
    return (
      cached.effective === platformFallback
      || (
        !isStreamingSpeechAvailable()
        && typeof cached.effective.startWithoutPrompt !== 'function'
      )
    );
  } catch {
    return true;
  }
}

/**
 * Returns true when `pointerdown` on the composer can prime speech/audio capture at t=0
 * without running blocking main-thread AVAudioEngine setup/teardown on single keyboard taps.
 * Skips blocking `@capgo` `'system'` native prime (platform fallback recognizer / legacy
 * shell without `StreamingSpeech` `startWithoutPrompt()`), while keeping t=0 priming
 * enabled for `StreamingSpeech`, remote voice, and permission-known browser Web Speech.
 */
export function needsNonBlockingComposerPointerDownPrime(): boolean {
  if (!needsComposerHoldGesturePrime()) return false;
  return !isBlockingPlatformFallbackPrime();
}

/**
 * Returns true when `pointerdown` on the VoiceOverlay mic button should prime capture
 * without running blocking `@capgo` `'system'` main-thread AVAudioEngine setup/teardown.
 */
export function needsVoiceOverlayPointerDownGesturePrime(): boolean {
  if (!needsPointerDownGesturePrime()) return false;
  return !isBlockingPlatformFallbackPrime();
}

/**
 * Synchronously start/unlock speech/audio capture inside a direct `pointerdown` user
 * gesture (Web Speech API on browsers, cached-permission Capacitor bridge on native,
 * or cached-permission pre-roll PCM capture on remote voice) so hold-to-talk captures
 * the first syllable immediately with zero timer delay.
 * Caller adopts via `startListening()` or aborts silently via `cancelVoiceGesturePrime()`.
 */
export function primeVoiceGesture(options?: {
  deferAudioPause?: boolean;
  projectKey?: VoiceHotwordProjectInput;
  interruptPendingStop?: boolean;
}): boolean {
  if (!isAvailable()) return false;
  const attemptToken = claimLatencyAttemptTokenForPrime();
  const deferAudioPause = options?.deferAudioPause === true;
  const preservePlayback = deferAudioPause && isActivePlaybackToPreserveOnPrime();
  forceAbortPreviousForFreshStart({ preservePrimed: true });
  let started = false;
  if (hasOnlinePrimaryRemoteProvider()) {
    const canStartRemotePrimeNow = (preserving: boolean): boolean => {
      if (preserving) return hasGrantedWebAudioCapture();
      return canPrimeRemoteMicWithoutPrompt();
    };
    const buildRemotePrimeOpts = (preserving: boolean) => ({
      ...(preserving ? { captureMode: 'web_only' as const } : {}),
      ...(deferAudioPause ? { shouldPreservePlaybackOnPrime: isActivePlaybackToPreserveOnPrime } : {}),
      onValidAudioFrame: (info: {
        backend: 'remote_native_raw_pcm' | 'remote_web_audio';
        permissionPromptMs?: number;
        permissionPromptPending?: boolean;
      }) => {
        noteVoiceFirstValidAudioFrame(attemptToken, info.backend, {
          extraPromptMs: info.permissionPromptMs ?? 0,
          permissionPromptPending: info.permissionPromptPending,
          firstFrameSource: 'remote_pcm_frame',
          includesBridgeDispatch: info.backend === 'remote_native_raw_pcm',
        });
      },
      onPermissionPromptSettled: (info: {
        backend: 'remote_native_raw_pcm' | 'remote_web_audio';
        permissionPromptMs: number;
      }) => {
        settleRemoteVoicePermissionPrompt(attemptToken, info.permissionPromptMs);
      },
    });
    if (!canStartRemotePrimeNow(preservePlayback)) {
      return false;
    }
    cancelPendingDeferredRemotePrime();
    started = primeRemoteVoiceCapture(buildRemotePrimeOpts(preservePlayback));
  } else if (isPcAppNativeSpeech()) {
    return false;
  } else if (isNative()) {
    if (preservePlayback) {
      return false;
    }
    started = primeNativeGesture({ ...options, latencyAttemptToken: attemptToken });
  } else {
    started = primeWebGesture({ ...options, latencyAttemptToken: attemptToken });
  }
  if (started) {
    _primedLatencyAttemptToken = attemptToken;
  } else if (_primedLatencyAttemptToken === attemptToken) {
    _primedLatencyAttemptToken = null;
  }
  return started;
}

/** Silently abort an un-adopted Web, native, or remote gesture prime (e.g. short tap / scroll). */
export function cancelVoiceGesturePrime(): void {
  const hasAdoptedNonPrimedCapture = Boolean(
    _pendingRemoteStart
    || _activeRemoteSession
    || (_nativeSession && !_nativeSession.primed && !_nativeSession.retired && !_nativeSession.aborted)
    || (_pendingStart && !_pendingStart.session.primed && !_pendingStart.session.retired && !_pendingStart.session.aborted)
    || (_webSession && !_webSession.primed && !_webSession.retired && !_webSession.ended),
  );
  if (!hasAdoptedNonPrimedCapture) {
    cancelVoiceLatencyAttempt(_primedLatencyAttemptToken ?? _currentGestureLatencyToken ?? undefined);
  } else if (_primedLatencyAttemptToken) {
    cancelVoiceLatencyAttempt(_primedLatencyAttemptToken);
  }
  if (!_pendingRemoteStart) {
    cancelPendingDeferredRemotePrime();
    cancelRemoteVoiceCapturePrime();
  } else if (_pendingDeferredRemotePrime) {
    cancelPendingDeferredRemotePrime();
  }
  if (isNative()) {
    cancelNativeGesturePrime();
    return;
  }
  cancelWebGesturePrime();
}

export type { HapticFeedbackStyle } from '../voice-recognition-backend.js';
import type { HapticFeedbackStyle } from '../voice-recognition-backend.js';

/**
 * Trigger short tactile confirmation: native Capacitor `performHaptic({ style })` on
 * both iOS (Taptic Engine) and Android (HapticFeedback), falling back cleanly to
 * `navigator.vibrate` on web or when an older native shell lacks `performHaptic`. Never throws.
 */
export async function triggerHapticFeedback(
  durationMs = 20,
  style: HapticFeedbackStyle = 'medium',
): Promise<void> {
  if (isCapacitorNative()) {
    try {
      const hapticBridge = getNativeHapticFeedback();
      if (hapticBridge) {
        await hapticBridge.performHaptic({ style });
        return;
      }
      // Preserve custom recognizer haptics only on legacy shells lacking StreamingSpeech.
      if (!isStreamingSpeechAvailable()) {
        const recognition = getNativeSpeechRecognition();
        if (typeof recognition.performHaptic === 'function') {
          await recognition.performHaptic({ style });
          return;
        }
      }
    } catch {
      // Fall back to navigator.vibrate below.
    }
  }
  try {
    globalThis.navigator?.vibrate?.(durationMs);
  } catch {
    /* ignore */
  }
}

/** Silent cleanup delay in case a browser speech engine omits `onend` after `stop()`.
 * Never emits a timeout error and never cuts off active recording. */
export const WEB_FINAL_DRAIN_MS = 10_000;
/** Upper bound when aborting/cancelling a native recognizer so hung native start/stop calls cannot wedge future holds. */
export const NATIVE_ABORT_DRAIN_MS = 1_500;

export interface StopListeningOptions {
  abort?: boolean;
}

function shouldStopNativeSessionOnAbort(session: NativeSession | null, hasActiveCaptureOrStart = true): boolean {
  if (!session || session.abortSent) return false;
  if (session.isPcApp) {
    return (!session.primed || session.startInvoked || session.stopStarted)
      && (hasActiveCaptureOrStart || session.stopStarted);
  }
  return !session.stopStarted && !session.inFlightRecoveryStop && (!session.primed || session.startInvoked) && hasActiveCaptureOrStart;
}

function dispatchNativeAbortStop(session: NativeSession): Promise<void> {
  session.abortSent = true;
  const abortFn = session.isPcApp ? session.recognition.abort : undefined;
  const call = typeof abortFn === 'function' ? abortFn() : session.recognition.stop();
  return Promise.resolve(call).catch((err) => {
    console.warn('[voice] abort stop failed:', err);
  });
}

function trackPendingNativeStop(
  stopCall: Promise<void>,
  maxWaitMs = NATIVE_ABORT_DRAIN_MS,
  session: NativeSession | null = null,
): Promise<void> {
  const priorPendingStop = _pendingStop;
  const combined = priorPendingStop
    ? Promise.allSettled([priorPendingStop, stopCall]).then(() => {})
    : stopCall.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bounded = Promise.race([
    combined,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timer = null;
        resolve();
      }, maxWaitMs);
    }),
  ]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    clearPendingStopIfCurrent(bounded);
  });
  setPendingStop(bounded, Math.max(_pendingStopMaxWaitMs, maxWaitMs + 500), isPlatformFallbackSession(session));
  return bounded;
}

function getNativeStopDrainTimeoutMs(session: NativeSession | null): number {
  // PC App main process enforces its own exact stop timeout (2.2s system / 45s Qwen);
  // keep Web's PC bridge ceiling at 46s so stale/cross-session system status cannot cut off a 25s+ Qwen finalize,
  // while Capacitor mobile continues using NATIVE_STOP_DRAIN_MS (20s).
  return (session?.isPcApp ?? isPcAppNativeSpeech())
    ? PC_APP_FINALIZE_DRAIN_MS
    : NATIVE_STOP_DRAIN_MS;
}

/** Exported for SessionControls so fallback drain headroom matches the active local finalize backend. */
export function getPendingFallbackDrainBudgetMs(): number {
  return getNativeStopDrainTimeoutMs(_nativeSession);
}

function getPreservedOwnerText(owner: CaptureOwner | null): string {
  if (!owner) return '';
  const candidate = owner.hotwords
    ? (owner.lastTrustedRealText ?? owner.preFallbackText ?? owner.lastNonEmptyText)
    : (owner.lastNonEmptyText ?? owner.preFallbackText ?? owner.lastTrustedRealText);
  return candidate?.trim() ? candidate : '';
}

function emitPreservedOwnerTextFinalIfAvailable(owner: CaptureOwner | null): boolean {
  if (!owner || owner.retired || owner.finalResultEmitted || !isOwnerCurrent(owner)) return false;
  if (owner.scope && !isVoiceHotwordsScopeValid(owner.scope)) return false;
  const preserved = getPreservedOwnerText(owner);
  if (!preserved) return false;
  owner.finalResultEmitted = true;
  owner.onResult?.(preserved, true);
  return true;
}

/**
 * Unconditionally abort and detach any previous recording, pending stop drain,
 * pending start, or active remote/native/web session before starting fresh.
 * When `preservePrimed` is true, keeps an in-gesture `primed` capture so the
 * subsequent `startListening()` call on the same user gesture can adopt it.
 */
function forceAbortPreviousForFreshStart(options: { preservePrimed: boolean }): void {
  const preservePrimed = options.preservePrimed;
  _freshStartEpoch += 1;
  if (_pendingSelfRouteAbort) {
    _pendingSelfRouteAbort.abort();
    _pendingSelfRouteAbort = null;
  }
  _pendingLocalHandoff?.finish(true);
  cancelPendingDeferredRemotePrime();
  if (_pendingFinalizeAbort) {
    const abortFinalize = _pendingFinalizeAbort;
    _pendingFinalizeAbort = null;
    abortFinalize();
  }
  if (_pendingRemoteStopAbort) {
    const abortPendingStop = _pendingRemoteStopAbort;
    _pendingRemoteStopAbort = null;
    abortPendingStop();
  }
  _pendingRemoteStop = null;

  if (_pendingRemoteStart && !_pendingRemoteStart.aborted) {
    cancelPendingEagerRemoteStart(_pendingRemoteStart, true);
  }
  if (_activeRemoteSession) {
    const prevActive = _activeRemoteSession;
    _activeRemoteSession = null;
    _generation++;
    retireOwner(prevActive.owner);
    void Promise.resolve(prevActive.handle.stop(true)).catch(() => {});
  }

  const keptWebPrime = Boolean(preservePrimed && _webSession && _webSession.primed && !_webSession.retired && !_webSession.ended);
  if (_webSession && !keptWebPrime) {
    interruptPendingWebStopSync();
  } else {
    if (_pendingStop) {
      _pendingStop = null;
      _pendingStopIsPlatformFallback = false;
      _generation++;
    }
    if (_webDrainCancel) {
      const cancelDrain = _webDrainCancel;
      _webDrainCancel = null;
      cancelDrain();
    }
  }

  const pendingEntry = _pendingStart;
  const pendingSess = pendingEntry?.session ?? null;
  const nativeSess = _nativeSession;
  const keepPendingPrime = Boolean(preservePrimed && pendingSess && pendingSess.primed && !pendingSess.retired && !pendingSess.aborted);
  const keepNativePrime = Boolean(preservePrimed && nativeSess && nativeSess.primed && !nativeSess.retired && !nativeSess.aborted);

  if (pendingSess && !keepPendingPrime) {
    _pendingStart = null;
    void beginNativeSessionAbort(pendingSess, null, !pendingSess.stopStarted, { trackPendingStop: false }).catch(() => {});
  }
  if (nativeSess && nativeSess !== pendingSess && !keepNativePrime) {
    void beginNativeSessionAbort(nativeSess, null, !nativeSess.stopStarted, { trackPendingStop: false }).catch(() => {});
  }

  if (!preservePrimed) {
    _primedOutcome = null;
    cancelRemoteVoiceCapturePrime();
  }

  const hasKeptPrime = keptWebPrime || keepPendingPrime || keepNativePrime;
  if (_activeOwner) {
    const ownerKept =
      (keptWebPrime && _webSession?.owner === _activeOwner)
      || (keepPendingPrime && pendingSess?.owner === _activeOwner)
      || (keepNativePrime && nativeSess?.owner === _activeOwner);
    if (!ownerKept) {
      retireOwner(_activeOwner);
    }
  }
  if (!hasKeptPrime) {
    _listening = false;
  }
  syncTtsVoiceSuppression();
  // Detach AFTER synchronous aborts above (which may enqueue native raw-PCM stops)
  // so a fresh start immediately begins without blocking on prior hardware stop drains.
  clearPendingRemoteNativeMicRelease();
}

function beginNativeSessionAbort(
  session: NativeSession | null,
  startPromise: Promise<boolean> | null,
  shouldStopNative: boolean,
  options?: { trackPendingStop?: boolean },
): Promise<void> {
  const priorPendingStop = _pendingStop;
  const recoveryStop = session?.inFlightRecoveryStop ?? null;
  const hasInFlightRecoveryStop = Boolean(recoveryStop);
  const recoveryStopWait = recoveryStop ? recoveryStop.catch(() => {}) : Promise.resolve();
  const dispatchAbortStop = Boolean(shouldStopNative && session && !session.abortSent && !hasInFlightRecoveryStop);
  const abortBudgetMs = hasInFlightRecoveryStop
    ? Math.max(NATIVE_ABORT_DRAIN_MS, NATIVE_PREWARM_CALL_TIMEOUT_MS + 250)
    : NATIVE_ABORT_DRAIN_MS;
  const owner = session?.owner ?? _activeOwner;
  if (session) {
    session.aborted = true;
    session.retired = true;
    session.abortPendingStart?.();
    if (dispatchAbortStop || hasInFlightRecoveryStop) {
      session.stopStarted = true;
    }
    if (_nativeSession === session) {
      _nativeSession = null;
    }
  }
  _generation++;
  setOwnerListening(owner, false);
  retireOwner(owner);
  syncTtsVoiceSuppression();

  // Detach non-release listeners immediately in parallel so a hung prior stop/start/stop
  // cannot leave old native listeners attached across an abort timeout; keep listeningState
  // briefly on native-signal backends when awaiting abort audioReleased.
  const keepListeningForRelease = Boolean(
    session?.supportsNativeCaptureSignal
    && dispatchAbortStop
    && options?.trackPendingStop !== false,
  );
  const detachPromise = cleanupSessionListeners(
    session,
    keepListeningForRelease ? { keepListeningStateForRelease: true } : undefined,
  ).catch(() => {});
  const stopCallPromise = dispatchAbortStop && session
    ? dispatchNativeAbortStop(session)
    : Promise.resolve();
  const priorStopWait = priorPendingStop ? priorPendingStop.catch(() => {}) : Promise.resolve();
  const startWait = startPromise ? startPromise.catch(() => false) : Promise.resolve();
  const cleanupAndStop = Promise.all([
    detachPromise,
    stopCallPromise,
    recoveryStopWait,
    priorStopWait,
    startWait,
  ]).then(() => {});

  let abortTimer: ReturnType<typeof setTimeout> | null = null;
  const boundedAbort = (async () => {
    try {
      await Promise.race([
        cleanupAndStop,
        new Promise<void>((resolve) => {
          abortTimer = setTimeout(() => {
            abortTimer = null;
            console.warn('[voice] native abort drain timed out; releasing session');
            resolve();
          }, abortBudgetMs);
        }),
      ]);
    } finally {
      if (abortTimer !== null) {
        clearTimeout(abortTimer);
        abortTimer = null;
      }
      if (session && _nativeSession === session) _nativeSession = null;
      if (session?.supportsNativeCaptureSignal) {
        await cleanupSessionListeners(session);
        retireVoiceLatencyAttemptWithoutReleaseStamp(session?.owner.latencyAttemptToken);
      } else {
        markVoiceCaptureReleasedForToken(session?.owner.latencyAttemptToken);
      }
    }
  })();

  if (options?.trackPendingStop !== false) {
    setPendingStop(boundedAbort, abortBudgetMs + 500, isPlatformFallbackSession(session));
    void boundedAbort.finally(() => {
      clearPendingStopIfCurrent(boundedAbort);
    });
  }
  return boundedAbort;
}

function consumePrimedOutcome(
  onResult: (text: string, isFinal: boolean) => void,
  onListeningChange?: (listening: boolean) => void,
  onError?: (error: string) => void,
  isFallback = false,
  hotwords?: CompiledVoiceHotwords,
  expectedScope?: VoiceHotwordsScopeSnapshot,
  expectedHotwordsKey?: string,
): { handled: true; started: boolean } | { handled: false } {
  if (!_primedOutcome) return { handled: false };
  const outcome = _primedOutcome;
  _primedOutcome = null;
  if (
    expectedScope
    && (outcome.accountKey !== expectedScope.accountKey || outcome.scopeEpoch !== expectedScope.epoch)
  ) {
    return { handled: false };
  }
  if (outcome.error !== null) {
    if (outcome.recoverableSilentStop) {
      return { handled: false };
    }
    clearPrewarmCaches();
    _lastError = outcome.error;
    (onError ?? _onError)?.(outcome.error);
    return { handled: true, started: false };
  }
  if (outcome.endedWithCapture) {
    if (
      expectedHotwordsKey !== undefined
      && (outcome.startedHotwordsKey ?? '') !== expectedHotwordsKey
    ) {
      return { handled: false };
    }
    const owner = createCaptureOwner(onResult, onListeningChange, onError, hotwords, expectedScope);
    claimActiveOwner(owner);
    setActiveVoiceService(buildLocalActiveService({ isFallback }));
    setOwnerListening(owner, true);
    if (outcome.text) {
      emitOwnerResult(owner, outcome.text, true);
    }
    setOwnerListening(owner, false);
    retireOwner(owner);
    return { handled: true, started: true };
  }
  return { handled: false };
}

function stopWebListening(abort = false): Promise<void> {
  const session = _webSession;
  const owner = session?.owner ?? _activeOwner;
  clearWebStartConfirmTimer(session);
  if (_listening) {
    setOwnerListening(owner, false);
  }
  stopWebLevelMeter();
  if (abort) {
    _webDrainCancel?.();
    _webDrainCancel = null;
  }
  const rec = session?.rec ?? null;
  if (!session || !rec) {
    _generation++;
    retireOwner(owner);
    return Promise.resolve();
  }
  if (abort) {
    session.retired = true;
    clearWebRecHandlers(rec);
    if (_webSession === session) _webSession = null;
    _generation++;
    retireOwner(owner);
    syncTtsVoiceSuppression();
    try { rec.abort?.(); } catch {
      try { rec.stop?.(); } catch { /* already ended */ }
    }
    markVoiceCaptureReleasedForToken(owner?.latencyAttemptToken);
    return Promise.resolve();
  }
  // Do not restart listening or start the level meter if capture starts while draining,
  // but still mark captureStarted so onend does not falsely report permission_denied.
  const markDrainCaptureStarted = (): void => {
    session.captureStarted = true;
  };
  rec.onstart = markDrainCaptureStarted;
  rec.onaudiostart = markDrainCaptureStarted;
  return new Promise((resolve) => {
    let finished = false;
    const cancelDrain = () => finish('abort');
    const finish = (reason: 'onend' | 'timeout' | 'stop_error' | 'abort' = 'onend'): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (_webDrainCancel === cancelDrain) _webDrainCancel = null;
      markVoiceCaptureReleasedForToken(owner?.latencyAttemptToken);
      finalizeWebSessionOutcome(session, reason, abort);
      resolve();
    };
    _webDrainCancel = cancelDrain;
    const timer = setTimeout(() => {
      // Browser failed to fire onend after stop(); preserve interim/pre-fallback text and surface timeout if not finalized.
      console.warn('[voice] web final drain missing onend; releasing session');
      finish('timeout');
      try { rec.abort?.(); } catch { /* already ended */ }
    }, WEB_FINAL_DRAIN_MS);
    // Keep onresult and its generation alive until onend: stop() asks the
    // browser for the remaining final hypothesis, abort() would discard it.
    rec.onend = () => finish('onend');
    try { rec.stop(); } catch {
      finish('stop_error');
      try { rec.abort?.(); } catch { /* already ended */ }
    }
  });
}

function isLocalAvailable(): boolean {
  return isNative() || isWebSpeechAvailable();
}

function beginPendingRemoteStop(
  handle: ActiveRemoteVoiceSessionHandle,
  owner: CaptureOwner,
  generation: number,
  abort: boolean,
): Promise<void> {
  if (!abort) {
    owner.normalStopRequested = true;
  }
  let abortedStop = abort;
  let interruptStop!: () => void;
  const interrupted = new Promise<void>((resolve) => { interruptStop = resolve; });
  const waitForAbortMicRelease = (): Promise<void> => {
    if (!isPendingRemoteNativeMicRelease()) return Promise.resolve();
    return withTimeout(
      awaitPendingRemoteNativeMicRelease().catch(() => {}),
      NATIVE_ABORT_DRAIN_MS,
      'Remote voice abort timed out',
    ).catch(() => {});
  };
  const work = (async () => {
    if (handle.micReleased) {
      void handle.micReleased.then(() => {
        markVoiceCaptureReleasedForToken(owner.latencyAttemptToken);
      });
    }
    await handle.stop(abort);
    if (abort) {
      await waitForAbortMicRelease();
    }
    markVoiceCaptureReleasedForToken(owner.latencyAttemptToken);
    if (!abortedStop && owner.pendingPreReadyWait) await owner.pendingPreReadyWait;
    if (!abortedStop && owner.pendingFallback) await owner.pendingFallback.promise;
  })();
  _pendingRemoteStopAttemptToken = owner.latencyAttemptToken ?? null;
  let stopping!: Promise<void>;
  stopping = (abort
    ? withTimeout(work, NATIVE_ABORT_DRAIN_MS, 'Remote voice abort timed out').catch(() => {})
    : Promise.race([
        work,
        interrupted.then(() => waitForAbortMicRelease()),
      ]))
    .finally(() => {
      if (_generation === generation) {
        _generation++;
      }
      retireOwner(owner);
      if (_pendingRemoteStop === stopping) {
        _pendingRemoteStop = null;
        _pendingRemoteStopAbort = null;
        _pendingRemoteStopAttemptToken = null;
      }
    });
  _pendingRemoteStop = stopping;
  _pendingRemoteStopAbort = () => {
    if (abortedStop) return;
    abortedStop = true;
    owner.pendingFallback?.abort();
    if (_generation === generation) {
      _generation++;
    }
    retireOwner(owner);
    void Promise.resolve(handle.stop(true)).catch(() => {});
    interruptStop();
  };
  return stopping;
}

export interface StartListeningOptions {
  projectKey?: VoiceHotwordProjectInput;
  interruptPendingStop?: boolean;
  /** Atomically refuse to start if any voice session is starting, active, handing off, or draining. */
  rejectIfBusy?: boolean;
  /** Called synchronously when `rejectIfBusy` prevents interrupting an active session. */
  onBusy?: () => void;
  /** Optional per-session audio level callback; never overwrites global `onAudioLevel` listeners. */
  onLevel?: (level: number) => void;
  /** Optional per-session model loading callback; never overwrites global `onModelLoading` listeners. */
  onModelLoading?: (loading: boolean, variant?: string) => void;
}

export async function startListening(
  onResult: (text: string, isFinal: boolean) => void,
  onListeningChange?: (listening: boolean) => void,
  onError?: (error: string) => void,
  options?: StartListeningOptions,
): Promise<boolean> {
  if (options?.rejectIfBusy && hasActiveVoiceSession()) {
    options.onBusy?.();
    return false;
  }
  const { compiledHotwords, context: sessionCtx } = captureHotwordsSessionContext(options);
  const remotePrimary = getRemoteVoiceState().primaryDeviceId;
  if (!isAvailable() && !remotePrimary) {
    const msg = 'Speech recognition is not available';
    _lastError = msg;
    (onError ?? _onError)?.(msg);
    return false;
  }

  _lastError = null;
  const attemptToken = claimLatencyAttemptTokenForStart();
  const startIntent = ++_intentSeq;
  _latestStartIntent = startIntent;
  _scopedCallbacks = (options?.onLevel || options?.onModelLoading)
    ? {
        intent: startIntent,
        ...(options.onLevel ? { onLevel: options.onLevel } : {}),
        ...(options.onModelLoading ? { onModelLoading: options.onModelLoading } : {}),
      }
    : null;
  forceAbortPreviousForFreshStart({ preservePrimed: true });
  const startFreshEpoch = _freshStartEpoch;
  const entryPrimeToken = getActiveRemoteVoiceCapturePrimeOwnerToken();

  if (remotePrimary !== null) {
    const initialRemoteState = getRemoteVoiceState();
    const localDeviceId = getLocalPcAppRemoteDeviceId();
    const isSelfPrimary = Boolean(localDeviceId && remotePrimary === localDeviceId);
    if (isSelfPrimary) {
      cancelPendingDeferredRemotePrime();
      setActiveVoiceService(buildLocalActiveService());
      const selfRouteAbort = new AbortController();
      _pendingSelfRouteAbort = selfRouteAbort;
      let route: Awaited<ReturnType<typeof resolveRemoteVoiceRoute>>;
      try {
        route = await resolveRemoteVoiceRoute({ signal: selfRouteAbort.signal });
      } finally {
        if (_pendingSelfRouteAbort === selfRouteAbort) {
          _pendingSelfRouteAbort = null;
        }
      }
      if (isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)) {
        if (entryPrimeToken) {
          cancelRemoteVoiceCapturePrime(entryPrimeToken);
        }
        if (
          startIntent === _latestStartIntent
          && startFreshEpoch === _freshStartEpoch
          && !_activeOwner
          && !_listening
          && !_pendingStart
          && !_activeRemoteSession
        ) {
          setActiveVoiceService(null);
        }
        return false;
      }
      if (route.route === 'local_fallback') {
        const initialPcm = entryPrimeToken
          ? await drainRemoteVoiceCapturePrimePcm(entryPrimeToken)
          : new Int16Array(0);
        if (isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)) {
          if (
            startIntent === _latestStartIntent
            && startFreshEpoch === _freshStartEpoch
            && !_activeOwner
            && !_listening
            && !_pendingStart
            && !_activeRemoteSession
          ) {
            setActiveVoiceService(null);
          }
          return false;
        }
        setRemoteVoiceFallbackNotice(route.reason);
        if (!isLocalAvailable()) {
          cancelVoiceLatencyAttempt(attemptToken);
          if (_intentSeq === startIntent) setActiveVoiceService(null);
          const msg = route.reason;
          _lastError = msg;
          (onError ?? _onError)?.(msg);
          return false;
        }
        return startLocalListening(
          onResult,
          onListeningChange,
          onError,
          startIntent,
          true,
          false,
          initialPcm.length > 0 ? initialPcm : undefined,
          compiledHotwords,
          sessionCtx,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          startFreshEpoch,
          attemptToken,
        );
      }
      const initialPcm = entryPrimeToken
        ? await drainRemoteVoiceCapturePrimePcm(entryPrimeToken)
        : new Int16Array(0);
      if (isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)) {
        cancelVoiceLatencyAttempt(attemptToken);
        if (
          startIntent === _latestStartIntent
          && startFreshEpoch === _freshStartEpoch
          && !_activeOwner
          && !_listening
          && !_pendingStart
          && !_activeRemoteSession
        ) {
          setActiveVoiceService(null);
        }
        return false;
      }
      clearRemoteVoiceFallbackNotice();
      return startLocalListening(
        onResult,
        onListeningChange,
        onError,
        startIntent,
        false,
        false,
        initialPcm.length > 0 ? initialPcm : undefined,
        compiledHotwords,
        sessionCtx,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        startFreshEpoch,
        attemptToken,
      );
    }

    const cachedPrimary = initialRemoteState.providers.find((p) => p.deviceId === remotePrimary);
    if (cachedPrimary) {
      setActiveVoiceService(buildRemoteActiveService(cachedPrimary));
    }

    let resolveHandoff!: () => void;
    const handoffPromise = new Promise<void>((res) => {
      resolveHandoff = res;
    });
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((res) => {
      resolveDone = res;
    });
    const eager: EagerRemoteStartState = {
      intent: startIntent,
      scope: sessionCtx.scope,
      latencyAttemptToken: attemptToken,
      aborted: false,
      releasedToSend: false,
      captureStarted: false,
      listeningNotified: false,
      failedReason: null,
      failedPermission: false,
      onListeningChange,
      adoptedOwner: null,
      primeOwnerToken: Symbol('eager-remote-prime'),
      abortCtrl: new AbortController(),
      retryAbortCtrl: new AbortController(),
      handoffPromise,
      resolveHandoff,
      donePromise,
      resolveDone,
    };
    _pendingRemoteStart = eager;
    cancelPendingDeferredRemotePrime();
    pauseBackgroundAudio();

    // Start local PCM capture immediately with zero wait for WS drain or HTTP route refresh.
    if (!eager.releasedToSend) {
      primeRemoteVoiceCapture({
        allowPrompt: true,
        ownerToken: eager.primeOwnerToken,
        onCaptureStarted: () => {
          if (
            eager.aborted
            || eager.releasedToSend
            || isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)
          ) {
            return;
          }
          eager.captureStarted = true;
          _listening = true;
          syncTtsVoiceSuppression();
          if (!eager.listeningNotified) {
            eager.listeningNotified = true;
            eager.onListeningChange?.(true);
          }
        },
        onLevel: (lvl) => {
          if (eager.aborted || eager.releasedToSend || !_listening) return;
          const level = Number.isFinite(lvl) ? Math.max(0, lvl) : 0;
          eager.hasAudioLevel = true;
          if (eager.maxAudioLevel === undefined || level > eager.maxAudioLevel) {
            eager.maxAudioLevel = level;
          }
          if (eager.adoptedOwner) {
            recordOwnerAudioLevel(eager.adoptedOwner, level);
          }
          emitAudioLevel(lvl);
        },
        onValidAudioFrame: (info) => {
          noteVoiceFirstValidAudioFrame(attemptToken, info.backend, {
            extraPromptMs: info.permissionPromptMs ?? 0,
            permissionPromptPending: info.permissionPromptPending,
            firstFrameSource: 'remote_pcm_frame',
            includesBridgeDispatch: info.backend === 'remote_native_raw_pcm',
          });
        },
        onPermissionPromptSettled: (info) => {
          settleRemoteVoicePermissionPrompt(attemptToken, info.permissionPromptMs);
        },
        onError: (reason, isPermissionDenied) => {
          if (eager.aborted) return;
          eager.failedReason = reason;
          eager.failedPermission = Boolean(isPermissionDenied);
          const isHardwareFatal = /^native_raw_pcm_capture_failed:/i.test(reason);
          const isFatalPrimeError = Boolean(isPermissionDenied) || isHardwareFatal || !isLocalAvailable();
          if (isFatalPrimeError && eager.listeningNotified) {
            eager.listeningNotified = false;
            clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
            eager.onListeningChange?.(false);
          }
          if (eager.failedPermission || isHardwareFatal) {
            eager.wakeBusyDrainWait?.();
            eager.retryAbortCtrl.abort();
            eager.abortCtrl.abort();
          }
        },
      });
    }

    const shouldAbortEagerBeforeRoute = (): boolean =>
      eager.aborted
      || isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope, {
        allowNormalStopRelease: eager.releasedToSend,
      });
    const finalizeAbortedEagerBeforeRoute = (): false => {
      if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
      cancelVoiceLatencyAttempt(eager.latencyAttemptToken);
      cancelRemoteVoiceCapturePrime(eager.primeOwnerToken);
      if (eager.listeningNotified) {
        eager.listeningNotified = false;
        clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
        eager.onListeningChange?.(false);
      }
      if (
        startIntent === _latestStartIntent
        && startFreshEpoch === _freshStartEpoch
        && !_activeOwner
        && !_listening
        && !_pendingStart
        && !_activeRemoteSession
        && !_pendingRemoteStart
      ) {
        setActiveVoiceService(null);
      }
      eager.resolveHandoff();
      eager.resolveDone();
      return false;
    };

    const launchLocalFallbackHandoff = (params: {
      reason: string;
      hadNotified: boolean;
      isFallback?: boolean;
      bufferedPcm?: Int16Array;
      preFallbackText?: string;
      retireRemoteOwner?: CaptureOwner | null;
      remoteGeneration?: number;
      latencyAttemptToken?: symbol;
    }): Promise<boolean> | null => {
      if (isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)) {
        return null;
      }
      if (!isLocalAvailable()) {
        return null;
      }
      const isFallback = params.isFallback ?? true;
      const preFallbackText = params.preFallbackText ?? '';
      if (params.remoteGeneration !== undefined && _activeRemoteSession?.generation === params.remoteGeneration) {
        _activeRemoteSession = null;
      }
      if (isFallback && params.reason) {
        setRemoteVoiceFallbackNotice(params.reason);
      }
      _generation++;
      _listening = false;
      if (params.retireRemoteOwner) {
        retireOwner(params.retireRemoteOwner, false, params.hadNotified);
      }
      const bufferedPcm = params.bufferedPcm;
      const recoverablePcm = bufferedPcm && bufferedPcm.length > 0 && canFinalizeBufferedPcm()
        ? bufferedPcm
        : undefined;
      const startupCtrl = new AbortController();
      const prefixCtrl = new AbortController();
      let handedOffToLocalOwner = false;
      let finishCancellation!: (recovered: boolean) => void;
      const cancelled = new Promise<boolean>((resolve) => {
        finishCancellation = resolve;
      });
      const handoff: {
        promise: Promise<boolean>;
        hasRecoverableBufferedPcm: boolean;
        finish: (abortHandoff: boolean) => void;
      } = {
        promise: Promise.resolve(false),
        hasRecoverableBufferedPcm: Boolean(recoverablePcm),
        finish: (abortHandoff: boolean) => {
          if (_pendingLocalHandoff !== handoff) return;
          _pendingLocalHandoff = null;
          startupCtrl.abort();
          if (abortHandoff || !recoverablePcm) {
            prefixCtrl.abort();
            const preservedText = preFallbackText.trim();
            if (!abortHandoff && preservedText && isVoiceHotwordsScopeValid(sessionCtx.scope)) {
              onResult(preFallbackText, true);
            }
            finishCancellation(!abortHandoff && Boolean(preservedText));
            if (params.hadNotified && !_activeOwner) onListeningChange?.(false);
            return;
          }
          if (handedOffToLocalOwner) {
            return;
          }
          if (params.hadNotified && !_activeOwner) {
            onListeningChange?.(false);
          }
          if (!isVoiceHotwordsScopeValid(sessionCtx.scope) || !isLocalAvailable() || !canFinalizeBufferedPcm()) {
            finishCancellation(false);
            return;
          }
          const finalizeOwner = createCaptureOwner(
            onResult,
            onListeningChange,
            onError,
            compiledHotwords,
            sessionCtx.scope,
          );
          if (params.reason) {
            finalizeOwner.fallbackReason = params.reason;
          }
          if (preFallbackText) {
            finalizeOwner.preFallbackText = preFallbackText;
            finalizeOwner.lastNonEmptyText = preFallbackText;
            if (compiledHotwords) {
              finalizeOwner.lastTrustedRealText = preFallbackText;
            }
          }
          finalizeOwner.notifiedListening = false;
          claimActiveOwner(finalizeOwner);
          const finalizeCtrl = new AbortController();
          const abortFinalize = () => finalizeCtrl.abort();
          _pendingFinalizeAbort = abortFinalize;
          const finalizePromise = trackPendingFinalize(
            finalizeBufferedSpeechOnOwner(finalizeOwner, recoverablePcm, finalizeCtrl.signal)
              .finally(() => {
                if (_pendingFinalizeAbort === abortFinalize) {
                  _pendingFinalizeAbort = null;
                }
                const hasText = Boolean((finalizeOwner.lastNonEmptyText ?? finalizeOwner.lastTrustedRealText)?.trim());
                if (
                  !finalizeCtrl.signal.aborted
                  && isOwnerCurrent(finalizeOwner)
                  && finalizeOwner.preFallbackText
                  && !finalizeOwner.finalResultEmitted
                ) {
                  finalizeOwner.finalResultEmitted = true;
                  finalizeOwner.onResult?.(finalizeOwner.lastNonEmptyText ?? finalizeOwner.preFallbackText, true);
                }
                retireOwner(finalizeOwner);
                finishCancellation(!finalizeCtrl.signal.aborted && hasText);
              }),
          );
          finalizeOwner.pendingFallback = { promise: finalizePromise, abort: abortFinalize };
        },
      };
      _pendingLocalHandoff = handoff;
      const work = startLocalListening(
        onResult,
        onListeningChange,
        onError,
        startIntent,
        isFallback,
        params.hadNotified,
        bufferedPcm && bufferedPcm.length > 0 ? bufferedPcm : undefined,
        compiledHotwords,
        sessionCtx,
        false,
        preFallbackText,
        params.reason,
        startupCtrl.signal,
        {
          ...(recoverablePcm ? { prefixSignal: prefixCtrl.signal } : {}),
          onLocalOwnerAttached: () => {
            handedOffToLocalOwner = true;
            if (_pendingLocalHandoff === handoff) {
              _pendingLocalHandoff = null;
            }
          },
        },
        startFreshEpoch,
        params.latencyAttemptToken ?? attemptToken,
      );
      handoff.promise = Promise.race([work, cancelled]);
      void handoff.promise.catch((err: unknown) => {
        if (_pendingLocalHandoff !== handoff) return;
        (onError ?? _onError)?.(err instanceof Error ? err.message : String(err));
      }).finally(() => {
        if (_pendingLocalHandoff === handoff) _pendingLocalHandoff = null;
      });
      return handoff.promise;
    };

    let route = await resolveRemoteVoiceRoute({ signal: eager.abortCtrl.signal });
    if (
      route.route === 'local_fallback'
      && route.reason === REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY
      && !eager.releasedToSend
      && !shouldAbortEagerBeforeRoute()
    ) {
      for (const delayMs of [250, 300]) {
        if (eager.releasedToSend || shouldAbortEagerBeforeRoute()) {
          break;
        }
        await new Promise<void>((resolveWait) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (eager.wakeBusyDrainWait === finish) {
              eager.wakeBusyDrainWait = null;
            }
            resolveWait();
          };
          eager.wakeBusyDrainWait = finish;
          const timer = setTimeout(finish, delayMs);
        });
        if (eager.releasedToSend || shouldAbortEagerBeforeRoute()) {
          break;
        }
        await refreshRemoteVoiceProviders({ timeoutMs: 800, signal: eager.retryAbortCtrl.signal });
        if (eager.releasedToSend || shouldAbortEagerBeforeRoute()) {
          break;
        }
        route = await resolveRemoteVoiceRoute({ signal: eager.retryAbortCtrl.signal });
        if (route.route !== 'local_fallback' || route.reason !== REMOTE_VOICE_ERROR_CODES.PROVIDER_BUSY) {
          break;
        }
      }
    }

    if (shouldAbortEagerBeforeRoute()) {
      return finalizeAbortedEagerBeforeRoute();
    }

    let pcAppPermAutoPrompted = false;
    const canUsePcAppRemotePermissionBridge = (): boolean => (
      !isCapacitorNative()
      && Boolean(getPcAppBridge()?.voice)
    );
    const resolvePcAppPermissionOutcome = async (
      isStillValid: () => boolean,
    ): Promise<'fallback_local' | 'report_denied' | 'report_original' | 'aborted'> => {
      const voiceBridge = getPcAppBridge()?.voice;
      if (!voiceBridge || isCapacitorNative()) return 'report_original';
      if (typeof voiceBridge.getPermissions !== 'function') return 'report_original';
      let perms = await voiceBridge.getPermissions().catch(() => null);
      if (!isStillValid()) return 'aborted';
      if (!perms) return 'report_original';
      if (perms.mic === 'unknown') return 'report_original';
      if (perms.mic === 'denied' || perms.mic === 'restricted') {
        _pcAppDeniedTarget = 'mic';
        return 'report_denied';
      }
      if (perms.mic === 'not-determined') {
        if (pcAppPermAutoPrompted || typeof voiceBridge.requestPermissions !== 'function') {
          return 'report_original';
        }
        pcAppPermAutoPrompted = true;
        perms = await voiceBridge.requestPermissions().catch(() => null);
        if (!isStillValid()) return 'aborted';
        if (!perms) return 'report_original';
        if (perms.mic === 'unknown') return 'report_original';
        if (perms.mic === 'denied' || perms.mic === 'restricted') {
          _pcAppDeniedTarget = 'mic';
          return 'report_denied';
        }
        if (perms.mic !== 'granted') {
          return 'report_original';
        }
      }
      // perms.mic === 'granted': Web getUserMedia was likely blocked by shell/proxy Permissions-Policy.
      if (perms.speech === 'denied' || perms.speech === 'restricted') {
        _pcAppDeniedTarget = 'speech';
        return 'report_denied';
      }
      _pcAppDeniedTarget = null;
      if (isPcAppNativeSpeech() && isLocalAvailable() && isVoiceHotwordsScopeValid(sessionCtx.scope)) {
        return 'fallback_local';
      }
      return 'report_original';
    };

    const fatalPrimeBeforeRoute =
      eager.failedReason
      && (eager.failedPermission || /^native_raw_pcm_capture_failed:/i.test(eager.failedReason))
        ? eager.failedReason
        : null;
    if (fatalPrimeBeforeRoute) {
      if (isVoicePermissionErrorText(fatalPrimeBeforeRoute) && canUsePcAppRemotePermissionBridge()) {
        const isPrimePermRecoveryValid = (): boolean => (
          !eager.aborted
          && !eager.releasedToSend
          && !shouldAbortEagerBeforeRoute()
          && !isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)
          && isVoiceHotwordsScopeValid(sessionCtx.scope)
        );
        if (!isPrimePermRecoveryValid()) {
          return finalizeAbortedEagerBeforeRoute();
        }
        const outcome = await resolvePcAppPermissionOutcome(isPrimePermRecoveryValid);
        if (outcome === 'aborted' || !isPrimePermRecoveryValid()) {
          return finalizeAbortedEagerBeforeRoute();
        }
        if (outcome === 'fallback_local') {
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
          cancelRemoteVoiceCapturePrime(eager.primeOwnerToken);
          const handoffPromise = launchLocalFallbackHandoff({
            reason: 'web_mic_policy_blocked',
            hadNotified: Boolean(eager.listeningNotified),
            isFallback: true,
            latencyAttemptToken: eager.latencyAttemptToken,
          });
          eager.resolveHandoff();
          eager.resolveDone();
          return handoffPromise ?? false;
        }
        const finalPrimeErr = outcome === 'report_denied' ? 'permission_denied' : fatalPrimeBeforeRoute;
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        cancelVoiceLatencyAttempt(eager.latencyAttemptToken);
        cancelRemoteVoiceCapturePrime(eager.primeOwnerToken);
        if (eager.listeningNotified) {
          eager.listeningNotified = false;
          clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
          eager.onListeningChange?.(false);
        }
        if (
          startIntent === _latestStartIntent
          && startFreshEpoch === _freshStartEpoch
          && !_activeOwner
          && !_listening
          && !_pendingStart
          && !_activeRemoteSession
          && !_pendingRemoteStart
        ) {
          setActiveVoiceService(null);
        }
        _lastError = finalPrimeErr;
        (onError ?? _onError)?.(finalPrimeErr);
        eager.resolveHandoff();
        eager.resolveDone();
        return false;
      }
      if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
      cancelVoiceLatencyAttempt(eager.latencyAttemptToken);
      cancelRemoteVoiceCapturePrime(eager.primeOwnerToken);
      if (eager.listeningNotified) {
        eager.listeningNotified = false;
        clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
        eager.onListeningChange?.(false);
      }
      if (
        startIntent === _latestStartIntent
        && startFreshEpoch === _freshStartEpoch
        && !_activeOwner
        && !_listening
        && !_pendingStart
        && !_activeRemoteSession
        && !_pendingRemoteStart
      ) {
        setActiveVoiceService(null);
      }
      _lastError = fatalPrimeBeforeRoute;
      (onError ?? _onError)?.(fatalPrimeBeforeRoute);
      eager.resolveHandoff();
      eager.resolveDone();
      return false;
    }

    if (route.route === 'remote') {
      setActiveVoiceService(buildRemoteActiveService(route.provider));
      const owner = createCaptureOwner(onResult, onListeningChange, onError, compiledHotwords, sessionCtx.scope, attemptToken);
      let resolvePreReadyWait!: () => void;
      owner.pendingPreReadyWait = new Promise<void>((res) => {
        resolvePreReadyWait = res;
      });
      owner.resolvePreReadyWait = () => {
        resolvePreReadyWait();
      };
      if (eager.listeningNotified && !eager.releasedToSend) {
        owner.notifiedListening = true;
      }
      if (eager.hasAudioLevel) {
        owner.hasAudioLevel = true;
        owner.maxAudioLevel = eager.maxAudioLevel ?? 0;
      }
      eager.adoptedOwner = owner;
      claimActiveOwner(owner);
      const generation = ++_generation;
      const abortCtrl = new AbortController();
      _pendingRemoteAbort = abortCtrl;
      let captureStarted = false;

      const fatalPrimeBeforeSession =
        eager.failedReason
        && (eager.failedPermission || /^native_raw_pcm_capture_failed:/i.test(eager.failedReason))
          ? eager.failedReason
          : null;
      const buildRemoteStartPayload = () => {
        if (!isVoiceHotwordsScopeValid(sessionCtx.scope)) {
          return { valid: false };
        }
        const liveAllowShared = getShareHotwordsWithOthers();
        const resolvedTerms = resolveRemoteVoiceHotwordsForProvider(route.provider, compiledHotwords, liveAllowShared);
        return {
          valid: true,
          ...(resolvedTerms ? { hotwords: resolvedTerms } : {}),
          ...(liveAllowShared ? { allowSharedHotwords: true } : {}),
        };
      };
      const handoffRemoteOwnerToLocal = (
        reason: string,
        bufferedPcm?: Int16Array,
      ): boolean => {
        const preFallbackText = owner.lastNonEmptyText ?? owner.lastTrustedRealText ?? '';
        const hadNotified = Boolean(owner.notifiedListening);
        return launchLocalFallbackHandoff({
          reason,
          hadNotified,
          isFallback: true,
          bufferedPcm,
          preFallbackText,
          retireRemoteOwner: owner,
          remoteGeneration: generation,
          latencyAttemptToken: owner.latencyAttemptToken,
        }) !== null;
      };
      let pcAppPermHandled = false;
      let pcAppPermResolution: Promise<boolean> | null = null;
      const handlePcAppRemotePermissionError = (errCode: string, fromOnError: boolean): Promise<boolean> => {
        if (pcAppPermResolution) return pcAppPermResolution;
        pcAppPermHandled = true;
        const isStillValid = () => (
          !eager.aborted
          && !eager.releasedToSend
          && !owner.normalStopRequested
          && !owner.retired
          && isOwnerCurrent(owner)
          && !isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope)
          && isVoiceHotwordsScopeValid(sessionCtx.scope)
        );
        pcAppPermResolution = (async (): Promise<boolean> => {
          const dyingRemote = _activeRemoteSession?.generation === generation
            ? _activeRemoteSession.handle
            : null;
          if (dyingRemote) {
            _activeRemoteSession = null;
            void dyingRemote.stop(true);
          }
          if (!isStillValid()) {
            if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
            owner.resolvePreReadyWait?.();
            if (_activeRemoteSession?.generation === generation) {
              _activeRemoteSession = null;
              _generation++;
            }
            setOwnerListening(owner, false);
            if (!owner.retired && isOwnerCurrent(owner)) {
              retireOwner(owner, true, false);
            }
            eager.resolveHandoff();
            eager.resolveDone();
            return false;
          }
          const outcome = await resolvePcAppPermissionOutcome(isStillValid);
          if (outcome === 'aborted' || !isStillValid()) {
            if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
            owner.resolvePreReadyWait?.();
            if (_activeRemoteSession?.generation === generation) {
              _activeRemoteSession = null;
              _generation++;
            }
            setOwnerListening(owner, false);
            if (!owner.retired && isOwnerCurrent(owner)) {
              retireOwner(owner, true, false);
            }
            eager.resolveHandoff();
            eager.resolveDone();
            return false;
          }
          if (outcome === 'fallback_local') {
            if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
            owner.resolvePreReadyWait?.();
            const hadNotified = Boolean(eager.listeningNotified || owner.notifiedListening);
            const preFallbackText = owner.lastNonEmptyText ?? owner.lastTrustedRealText ?? '';
            const handoffPromise = launchLocalFallbackHandoff({
              reason: 'web_mic_policy_blocked',
              hadNotified,
              isFallback: true,
              preFallbackText,
              retireRemoteOwner: owner,
              remoteGeneration: generation,
              latencyAttemptToken: owner.latencyAttemptToken,
            });
            eager.resolveHandoff();
            eager.resolveDone();
            if (!handoffPromise) {
              _listening = false;
              retireOwner(owner, true, false);
              if (hadNotified) {
                clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
                onListeningChange?.(false);
              }
              return false;
            }
            return handoffPromise;
          }
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
          owner.resolvePreReadyWait?.();
          if (_activeRemoteSession?.generation === generation) {
            _activeRemoteSession = null;
          }
          _generation++;
          const finalErr = outcome === 'report_denied' ? 'permission_denied' : errCode;
          reportOwnerError(owner, finalErr);
          setOwnerListening(owner, false);
          retireOwner(owner);
          eager.resolveHandoff();
          eager.resolveDone();
          return false;
        })();
        if (fromOnError) {
          void pcAppPermResolution.catch(() => {});
        }
        return pcAppPermResolution;
      };
      const initialStartPayload = buildRemoteStartPayload();
      const res = fatalPrimeBeforeSession
        ? (cancelRemoteVoiceCapturePrime(eager.primeOwnerToken), { ok: false as const, cancelled: false, reason: fatalPrimeBeforeSession })
        : !initialStartPayload.valid
          ? (cancelRemoteVoiceCapturePrime(eager.primeOwnerToken), { ok: false as const, cancelled: true, reason: 'auth_scope_changed' })
          : await startRemoteVoiceSession({
          targetDeviceId: route.targetDeviceId,
          primeOwnerToken: eager.primeOwnerToken,
          locale: getVoiceLanguageMode() === 'auto' ? undefined : pickLocale(),
          ...(initialStartPayload.hotwords ? { hotwords: initialStartPayload.hotwords } : {}),
          ...(compiledHotwords ? { postProcessHotwords: compiledHotwords } : {}),
          ...(initialStartPayload.allowSharedHotwords ? { allowSharedHotwords: true } : {}),
          resolveStartPayload: buildRemoteStartPayload,
          signal: abortCtrl.signal,
          ...(route.provider.providerKind === 'http_asr' || route.provider.providerKind === 'pc_app'
            ? { stopDrainMs: REMOTE_VOICE_CLIENT_HTTP_ASR_STOP_DRAIN_MS }
            : {}),
          onSessionCreated: (handle) => {
            eager.activeHandle = handle;
            if (eager.aborted) {
              void handle.stop(true);
            } else if (eager.releasedToSend) {
              void handle.stopCapture?.();
            }
          },
          onValidAudioFrame: (info) => {
            noteVoiceFirstValidAudioFrame(attemptToken, info.backend, {
              extraPromptMs: info.permissionPromptMs ?? 0,
              permissionPromptPending: info.permissionPromptPending,
              firstFrameSource: 'remote_pcm_frame',
              includesBridgeDispatch: info.backend === 'remote_native_raw_pcm',
            });
          },
          onPermissionPromptSettled: (info) => {
            settleRemoteVoicePermissionPrompt(attemptToken, info.permissionPromptMs);
          },
          onCaptureStarted: (handle) => {
            if (_pendingRemoteAbort === abortCtrl) {
              _pendingRemoteAbort = null;
            }
            if (
              eager.aborted
              || isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope, {
                allowNormalStopRelease: eager.releasedToSend,
              })
              || abortCtrl.signal.aborted
              || !isOwnerCurrent(owner)
            ) {
              syncTtsVoiceSuppression();
              void handle.stop(true);
              return;
            }
            captureStarted = true;
            if (eager.releasedToSend) {
              const stopping = beginPendingRemoteStop(handle, owner, generation, false);
              if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
              eager.resolveHandoff();
              void stopping.finally(() => {
                eager.resolveDone();
              });
              return;
            }
            if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
            _activeRemoteSession = { handle, owner, generation, context: sessionCtx };
            setOwnerListening(owner, true);
            eager.resolveHandoff();
          },
          onResult: (text, isFinal) => {
            if (generation !== _generation || !isOwnerCurrent(owner)) return;
            emitOwnerResult(owner, text, isFinal);
          },
          onLevel: (lvl) => {
            if (generation === _generation && _listening) {
              recordOwnerAudioLevel(owner, lvl);
              emitAudioLevel(lvl);
            }
          },
          onEnd: () => {
            if (_activeRemoteSession?.generation === generation) {
              _activeRemoteSession = null;
              _generation++;
              if (!isOwnerCurrent(owner)) {
                _listening = false;
                syncTtsVoiceSuppression();
              }
              setOwnerListening(owner, false);
              retireOwner(owner);
            }
          },
          onError: (code) => {
            if (pcAppPermHandled) return;
            if (
              _activeRemoteSession?.generation === generation
              || (generation === _generation && isOwnerCurrent(owner))
            ) {
              if (isVoicePermissionErrorText(code) && canUsePcAppRemotePermissionBridge()) {
                void handlePcAppRemotePermissionError(code, true);
                return;
              }
              const isPermissionOrAuthErr = isVoicePermissionErrorText(code) || /auth_scope_changed/i.test(code);
              const isHardwareCaptureFatal = /^native_raw_pcm_capture_failed:/i.test(code);
              const canMidHoldHandoff = captureStarted
                && !owner.normalStopRequested
                && !owner.retired
                && isOwnerCurrent(owner)
                && !isPermissionOrAuthErr
                && !isHardwareCaptureFatal
                && isLocalAvailable()
                && isVoiceHotwordsScopeValid(sessionCtx.scope);
              if (canMidHoldHandoff) {
                const bufferedPcm = typeof _activeRemoteSession?.handle.consumeFallbackPcm === 'function'
                  ? _activeRemoteSession.handle.consumeFallbackPcm()
                  : undefined;
                handoffRemoteOwnerToLocal(code, bufferedPcm);
                return;
              }
              if (_activeRemoteSession?.generation === generation) {
                _activeRemoteSession = null;
              }
              _generation++;
              if (!owner.normalStopRequested || !emitPreservedOwnerTextFinalIfAvailable(owner)) {
                reportOwnerError(owner, code);
              }
              setOwnerListening(owner, false);
              retireOwner(owner);
            }
          },
          onFallback: (reason, info?: RemoteVoiceFallbackInfo) => {
            const isHardwareCaptureFatal = /^native_raw_pcm_capture_failed:/i.test(reason) && !info?.stoppedByCaller;
            if (
              !isVoiceHotwordsScopeValid(sessionCtx.scope)
              || isHardwareCaptureFatal
              || isVoicePermissionErrorText(reason)
              || /auth_scope_changed/i.test(reason)
            ) {
              return false;
            }
            const isActiveMidSession = _activeRemoteSession?.generation === generation && isOwnerCurrent(owner);
            const isPostStopFallback = Boolean(info?.stoppedByCaller) && isOwnerCurrent(owner);
            if (!isActiveMidSession && !isPostStopFallback) return false;
            const bufferedPcm = info?.bufferedPcm;
            if (info?.stoppedByCaller) {
              if (_activeRemoteSession?.generation === generation) {
                _activeRemoteSession = null;
              }
              owner.fallbackReason = reason;
              setRemoteVoiceFallbackNotice(reason);
              if (!isLocalAvailable() || !bufferedPcm || bufferedPcm.length === 0 || !canFinalizeBufferedPcm()) {
                return emitPreservedOwnerTextFinalIfAvailable(owner);
              }
              freezeOwnerPreFallbackBaseline(owner);
              const finalizeCtrl = new AbortController();
              const abortFinalize = () => finalizeCtrl.abort();
              const finalizePromise = trackPendingFinalize(
                finalizeBufferedSpeechOnOwner(owner, bufferedPcm, finalizeCtrl.signal)
                  .finally(() => {
                    if (owner.pendingFallback?.abort === abortFinalize) {
                      owner.pendingFallback = undefined;
                    }
                  }),
              );
              owner.pendingFallback = { promise: finalizePromise, abort: abortFinalize };
              return true;
            }
            return handoffRemoteOwnerToLocal(reason, bufferedPcm);
          },
        });

      if (_pendingRemoteAbort === abortCtrl) {
        _pendingRemoteAbort = null;
      }
      syncTtsVoiceSuppression();

      if (pcAppPermResolution) {
        if (res.ok) {
          void res.handle.stop(true);
        }
        return pcAppPermResolution;
      }

      if (
        (eager.releasedToSend || owner.normalStopRequested)
        && captureStarted
        && res.ok
        && !eager.aborted
        && isVoiceHotwordsScopeValid(sessionCtx.scope)
        && isOwnerCurrent(owner)
      ) {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        owner.resolvePreReadyWait?.();
        eager.resolveHandoff();
        return true;
      }

      const activeRemote = _activeRemoteSession as {
        handle: ActiveRemoteVoiceSessionHandle;
        owner: unknown;
        generation: number;
        context?: HotwordsSessionContext;
      } | null;

      if (
        res.cancelled
        || (!res.ok && res.reason === 'auth_scope_changed')
        || eager.aborted
        || isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope, {
          allowNormalStopRelease: captureStarted || eager.releasedToSend || owner.normalStopRequested,
        })
        || !isOwnerCurrent(owner)
      ) {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        owner.resolvePreReadyWait?.();
        if (res.ok) {
          void res.handle.stop(true);
        }
        if (activeRemote?.generation === generation) {
          _activeRemoteSession = null;
          _generation++;
        }
        setOwnerListening(owner, false);
        if (!_pendingRemoteStop) {
          retireOwner(owner);
        }
        eager.resolveHandoff();
        eager.resolveDone();
        return false;
      }

      if (res.ok) {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        owner.resolvePreReadyWait?.();
        clearRemoteVoiceFallbackNotice();
        if (
          activeRemote?.generation !== generation
          && !isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope, {
            allowNormalStopRelease: eager.releasedToSend || owner.normalStopRequested,
          })
        ) {
          _activeRemoteSession = { handle: res.handle, owner, generation, context: sessionCtx };
          setOwnerListening(owner, true);
        }
        eager.resolveHandoff();
        eager.resolveDone();
        return true;
      }

      if (activeRemote?.generation === generation) {
        _activeRemoteSession = null;
        _generation++;
      }
      if (isVoicePermissionErrorText(res.reason)) {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        owner.resolvePreReadyWait?.();
        const isReleased = Boolean(eager.releasedToSend || owner.normalStopRequested);
        if (!isReleased && canUsePcAppRemotePermissionBridge()) {
          return handlePcAppRemotePermissionError(res.reason || 'permission_denied', false);
        }
        const hadNotifiedListening = Boolean(eager.listeningNotified || owner.notifiedListening);
        const msg = res.reason || 'permission_denied';
        _listening = false;
        syncTtsVoiceSuppression();
        if (!eager.aborted) {
          reportOwnerError(owner, msg);
        }
        if (hadNotifiedListening) {
          setOwnerListening(owner, false);
        }
        if (!isReleased || (!captureStarted && !_pendingRemoteStop)) {
          retireOwner(owner, true, false);
        }
        eager.resolveHandoff();
        eager.resolveDone();
        return false;
      }
      if (eager.releasedToSend || owner.normalStopRequested) {
        _listening = false;
        syncTtsVoiceSuppression();
        const localAvail = isLocalAvailable();
        owner.fallbackReason = res.reason || 'provider_offline';
        setRemoteVoiceFallbackNotice(owner.fallbackReason);
        eager.resolveHandoff();
        if (!localAvail) {
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
          owner.resolvePreReadyWait?.();
          reportOwnerError(owner, res.reason || 'provider_offline');
          if (!captureStarted && !_pendingRemoteStop) {
            retireOwner(owner);
          }
          eager.resolveDone();
          return false;
        }
        if (res.bufferedPcm && res.bufferedPcm.length > 0 && canFinalizeBufferedPcm() && !eager.aborted) {
          const finalizeCtrl = new AbortController();
          const abortFinalize = () => finalizeCtrl.abort();
          _pendingFinalizeAbort = abortFinalize;
          const finalizePromise = trackPendingFinalize(
            finalizeBufferedSpeechOnOwner(owner, res.bufferedPcm, finalizeCtrl.signal)
              .finally(() => {
                if (_pendingFinalizeAbort === abortFinalize) {
                  _pendingFinalizeAbort = null;
                }
                if (owner.pendingFallback?.abort === abortFinalize) {
                  owner.pendingFallback = undefined;
                }
              }),
          );
          owner.pendingFallback = { promise: finalizePromise, abort: abortFinalize };
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
          eager.resolveHandoff();
          owner.resolvePreReadyWait?.();
          await finalizePromise;
        } else {
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
          owner.resolvePreReadyWait?.();
          if (!eager.aborted) {
            if (!emitPreservedOwnerTextFinalIfAvailable(owner)) {
              reportOwnerError(owner, res.reason || 'provider_offline');
            }
          }
        }
        if (!captureStarted && !_pendingRemoteStop) {
          retireOwner(owner);
        }
        eager.resolveDone();
        return false;
      }
      if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
      owner.resolvePreReadyWait?.();
      const hadNotifiedListening = Boolean(eager.listeningNotified || owner.notifiedListening);
      const localAvail = isLocalAvailable();
      const isHardwareCaptureFatal = /^native_raw_pcm_capture_failed:/i.test(res.reason ?? '');
      if (!isHardwareCaptureFatal) {
        setRemoteVoiceFallbackNotice(res.reason || 'provider_offline');
      }
      if (!localAvail || isHardwareCaptureFatal) {
        const msg = res.reason || 'provider_offline';
        _lastError = msg;
        (onError ?? _onError)?.(msg);
        if (hadNotifiedListening) {
          setOwnerListening(owner, false);
        }
        _listening = false;
        retireOwner(owner, true, false);
        eager.resolveHandoff();
        eager.resolveDone();
        return false;
      }
      const localHandoffPromise = launchLocalFallbackHandoff({
        reason: res.reason || 'provider_offline',
        hadNotified: hadNotifiedListening,
        isFallback: true,
        bufferedPcm: res.bufferedPcm,
        preFallbackText: owner.lastNonEmptyText ?? owner.lastTrustedRealText ?? '',
        retireRemoteOwner: owner,
        remoteGeneration: generation,
        latencyAttemptToken: owner.latencyAttemptToken,
      });
      eager.resolveHandoff();
      eager.resolveDone();
      if (!localHandoffPromise) {
        _listening = false;
        retireOwner(owner, true, false);
        if (hadNotifiedListening) {
          clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
          onListeningChange?.(false);
        }
        return false;
      }
      return localHandoffPromise;
    }

    const isRouteFallback = route.route === 'local_fallback';
    const routeFallbackReason = isRouteFallback ? route.reason : null;
    const initialPcm = await drainRemoteVoiceCapturePrimePcm(eager.primeOwnerToken);
    if (
      eager.aborted
      || isStartIntentSuperseded(startIntent, startFreshEpoch, sessionCtx.scope, {
        allowNormalStopRelease: eager.releasedToSend,
      })
    ) {
      if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
      if (eager.listeningNotified) {
        eager.listeningNotified = false;
        clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
        eager.onListeningChange?.(false);
      }
      syncTtsVoiceSuppression();
      if (
        startIntent === _latestStartIntent
        && startFreshEpoch === _freshStartEpoch
        && !_activeOwner
        && !_listening
        && !_pendingStart
        && !_activeRemoteSession
        && !_pendingRemoteStart
      ) {
        setActiveVoiceService(null);
      }
      eager.resolveHandoff();
      eager.resolveDone();
      return false;
    }
    clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
    if (isRouteFallback) {
      setRemoteVoiceFallbackNotice(routeFallbackReason!);
    } else {
      clearRemoteVoiceFallbackNotice();
    }
    if (eager.releasedToSend) {
      syncTtsVoiceSuppression();
      eager.resolveHandoff();
      if (!isLocalAvailable()) {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        setActiveVoiceService(null);
        if (routeFallbackReason) {
          const msg = routeFallbackReason;
          _lastError = msg;
          (onError ?? _onError)?.(msg);
        }
        eager.resolveDone();
        return false;
      }
      if (initialPcm.length > 0 && canFinalizeBufferedPcm() && !eager.aborted && isVoiceHotwordsScopeValid(sessionCtx.scope)) {
        const owner = createCaptureOwner(onResult, onListeningChange, onError, compiledHotwords, sessionCtx.scope);
        owner.notifiedListening = false;
        if (routeFallbackReason) {
          owner.fallbackReason = routeFallbackReason;
        }
        claimActiveOwner(owner);
        const finalizeCtrl = new AbortController();
        const abortFinalize = () => finalizeCtrl.abort();
        _pendingFinalizeAbort = abortFinalize;
        const finalizePromise = trackPendingFinalize(
          finalizeBufferedSpeechOnOwner(owner, initialPcm, finalizeCtrl.signal)
            .finally(() => {
              if (_pendingFinalizeAbort === abortFinalize) {
                _pendingFinalizeAbort = null;
              }
              retireOwner(owner);
            }),
        );
        try {
          await finalizePromise;
        } finally {
          if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        }
      } else {
        if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
        if (routeFallbackReason && !eager.aborted && isVoiceHotwordsScopeValid(sessionCtx.scope)) {
          const msg = routeFallbackReason;
          _lastError = msg;
          (onError ?? _onError)?.(msg);
        }
      }
      eager.resolveDone();
      return false;
    }
    if (_pendingRemoteStart === eager) _pendingRemoteStart = null;
    if (isRouteFallback && !isLocalAvailable()) {
      if (eager.listeningNotified) {
        eager.listeningNotified = false;
        eager.onListeningChange?.(false);
      }
      syncTtsVoiceSuppression();
      setActiveVoiceService(null);
      const msg = routeFallbackReason!;
      _lastError = msg;
      (onError ?? _onError)?.(msg);
      eager.resolveHandoff();
      eager.resolveDone();
      return false;
    }
    const hadNotified = eager.listeningNotified;
    const localHandoffPromise = launchLocalFallbackHandoff({
      reason: routeFallbackReason ?? '',
      hadNotified,
      isFallback: isRouteFallback,
      bufferedPcm: initialPcm.length > 0 ? initialPcm : undefined,
      latencyAttemptToken: attemptToken,
    });
    eager.resolveHandoff();
    eager.resolveDone();
    if (!localHandoffPromise) {
      if (hadNotified) {
        clearListeningIfNoNewerCapture(startIntent, startFreshEpoch);
        onListeningChange?.(false);
      }
      return false;
    }
    return localHandoffPromise;
  }

  cancelPendingDeferredRemotePrime();
  if (entryPrimeToken) {
    cancelRemoteVoiceCapturePrime(entryPrimeToken);
  }
  return startLocalListening(
    onResult,
    onListeningChange,
    onError,
    startIntent,
    false,
    false,
    undefined,
    compiledHotwords,
    sessionCtx,
    options?.interruptPendingStop === true,
    undefined,
    undefined,
    undefined,
    undefined,
    startFreshEpoch,
    attemptToken,
  );
}

function startSystemInitialPcmPrefixTranscription(
  owner: CaptureOwner,
  initialPcm: Int16Array,
  handoffSignal?: AbortSignal,
  options?: { engine?: 'builtin' | 'system'; fallbackToSystem?: boolean },
): void {
  const pcmBase64 = encodeInt16PcmToBase64(initialPcm);
  const locale = pickRecognitionLocale();
  const ownerHotwords = owner.hotwords?.asrTerms ?? owner.hotwords?.terms;
  const resolvedEngine: 'builtin' | 'system' =
    options?.engine ?? (getVoiceRecognitionEngine() === 'system' ? 'system' : 'builtin');
  if (!owner.initialPcmRecovered) {
    owner.unrecoveredInitialPcm = initialPcm;
  }
  const abortCtrl = new AbortController();
  const abort = () => abortCtrl.abort();
  const onHandoffAbort = () => abort();
  handoffSignal?.addEventListener('abort', onHandoffAbort, { once: true });

  const promise = (async () => {
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    const abortPromise = new Promise<{ aborted: true }>((res) => {
      if (abortCtrl.signal.aborted) {
        res({ aborted: true });
        return;
      }
      abortCtrl.signal.addEventListener('abort', () => res({ aborted: true }), { once: true });
    });
    try {
      const raced = await Promise.race([
        Promise.race([
          transcribeNativePcm({
            pcmBase64,
            ...(locale ? { language: locale } : {}),
            ...(resolvedEngine === 'builtin' && ownerHotwords && ownerHotwords.length > 0 ? { hotwords: ownerHotwords } : {}),
            engine: resolvedEngine,
            fallbackToSystem: options?.fallbackToSystem ?? true,
          }),
          new Promise<never>((_, reject) => {
            timeoutTimer = setTimeout(() => {
              timeoutTimer = null;
              reject(new Error('System initial PCM transcription timed out'));
            }, NATIVE_STOP_DRAIN_MS);
          }),
        ]),
        abortPromise,
      ]);
      if ('aborted' in raced || abortCtrl.signal.aborted || !isOwnerCurrent(owner)) return;
      if (!raced.ok) return;
      const prefixText = raced.text.trim();
      if (!prefixText) return;
      owner.preFallbackText = owner.preFallbackText
        ? mergeVoiceFallbackTranscript(owner.preFallbackText, prefixText)
        : prefixText;
      owner.initialPcmRecovered = true;
      owner.unrecoveredInitialPcm = undefined;
      const liveText = owner.lastTrustedLiveLocalText;
      if (liveText && liveText.trim().length > 0) {
        emitOwnerResult(owner, liveText, Boolean(owner.rawLocalIsFinal), { trackRawLocal: false });
      } else {
        const nextText = owner.preFallbackText;
        owner.localResultReceived = true;
        owner.lastNonEmptyText = nextText;
        if (owner.hotwords) {
          owner.lastTrustedRealText = nextText;
        }
        const shouldEmitFinal = Boolean(owner.rawLocalIsFinal);
        if (shouldEmitFinal) {
          owner.finalResultEmitted = true;
        }
        owner.onResult?.(nextText, shouldEmitFinal);
      }
    } catch {
      // Live recognition continues even if pre-roll PCM prefix recovery times out or fails.
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      handoffSignal?.removeEventListener('abort', onHandoffAbort);
      if (owner.pendingInitialPcm?.abort === abort) {
        owner.pendingInitialPcm = undefined;
      }
    }
  })();

  owner.pendingInitialPcm = { promise, abort };
}

async function retrySystemInitialPcmPrefixAfterLiveStop(
  owner: CaptureOwner,
  initialPcm: Int16Array,
): Promise<void> {
  if (!isOwnerCurrent(owner) || initialPcm.length === 0 || owner.initialPcmRecovered) {
    return;
  }
  const pcmBase64 = encodeInt16PcmToBase64(initialPcm);
  const locale = pickRecognitionLocale();
  try {
    const res = await withTimeout(
      transcribeNativePcm({
        pcmBase64,
        ...(locale ? { language: locale } : {}),
        engine: 'system',
        fallbackToSystem: false,
      }),
      NATIVE_STOP_DRAIN_MS,
      'System initial PCM post-stop retry timed out',
    );
    if (!isOwnerCurrent(owner) || !res.ok) return;
    const prefixText = res.text.trim();
    if (!prefixText) return;
    owner.preFallbackText = owner.preFallbackText
      ? mergeVoiceFallbackTranscript(owner.preFallbackText, prefixText)
      : prefixText;
    owner.initialPcmRecovered = true;
    owner.unrecoveredInitialPcm = undefined;
    const liveText = owner.lastTrustedLiveLocalText;
    if (liveText && liveText.trim().length > 0) {
      emitOwnerResult(owner, liveText, true, { trackRawLocal: false });
    } else {
      const nextText = owner.preFallbackText;
      owner.localResultReceived = true;
      owner.lastNonEmptyText = nextText;
      if (owner.hotwords) {
        owner.lastTrustedRealText = nextText;
      }
      owner.finalResultEmitted = true;
      owner.onResult?.(nextText, true);
    }
  } catch {
    // Keep any live transcript already delivered if the post-stop retry also fails.
  }
}

async function startLocalListening(
  onResult: (text: string, isFinal: boolean) => void,
  onListeningChange?: (listening: boolean) => void,
  onError?: (error: string) => void,
  startIntent = ++_intentSeq,
  isFallback = false,
  alreadyNotifiedListening = false,
  initialPcm?: Int16Array,
  hotwords?: CompiledVoiceHotwords,
  sessionCtx?: HotwordsSessionContext,
  _interruptPendingStop = false,
  preFallbackText = '',
  fallbackReason = '',
  handoffSignal?: AbortSignal,
  handoffRecovery?: {
    prefixSignal?: AbortSignal;
    onLocalOwnerAttached?: () => void;
  },
  freshEpoch = _freshStartEpoch,
  attemptToken = claimLatencyAttemptTokenForStart(),
): Promise<boolean> {
  if (handoffSignal?.aborted) return false;
  const effectiveScope = sessionCtx?.scope ?? getVoiceHotwordsScopeSnapshot();
  if (isStartIntentSuperseded(startIntent, freshEpoch, effectiveScope)) {
    if (alreadyNotifiedListening) {
      clearListeningIfNoNewerCapture(startIntent, freshEpoch);
      onListeningChange?.(false);
    }
    if (
      startIntent === _latestStartIntent
      && freshEpoch === _freshStartEpoch
      && !_activeOwner
      && !_listening
      && !_pendingStart
      && !_activeRemoteSession
    ) {
      setActiveVoiceService(null);
    }
    return false;
  }

  if (!isLocalAvailable()) {
    if (alreadyNotifiedListening) {
      clearListeningIfNoNewerCapture(startIntent, freshEpoch);
      onListeningChange?.(false);
    }
    const msg = 'Speech recognition is not available';
    _lastError = msg;
    (onError ?? _onError)?.(msg);
    return false;
  }

  if (!isNative()) {
    if (!handoffRecovery && (_pendingStop || (_webSession && !_webSession.primed))) {
      interruptPendingWebStopSync();
    }
    const primedOutcome = consumePrimedOutcome(
      onResult,
      onListeningChange,
      onError,
      isFallback,
      hotwords,
      effectiveScope,
      '',
    );
    if (primedOutcome.handled) {
      return primedOutcome.started;
    }
    if (
      _webSession
      && !_webSession.retired
      && !_webSession.ended
      && _webSession.generation === _generation
      && (_webSession.accountKey !== effectiveScope.accountKey || _webSession.scopeEpoch !== effectiveScope.epoch)
    ) {
      await stopWebListening(true);
      if (handoffSignal?.aborted) return false;
      if (isStartIntentSuperseded(startIntent, freshEpoch, effectiveScope)) {
        if (alreadyNotifiedListening) {
          clearListeningIfNoNewerCapture(startIntent, freshEpoch);
          onListeningChange?.(false);
        }
        return false;
      }
    }
    const owner = createCaptureOwner(onResult, onListeningChange, onError, hotwords, effectiveScope, attemptToken);
    if (preFallbackText) {
      owner.preFallbackText = preFallbackText;
    }
    if (fallbackReason) {
      owner.fallbackReason = fallbackReason;
    }
    if (alreadyNotifiedListening) {
      owner.notifiedListening = true;
    }
    claimActiveOwner(owner);
    handoffRecovery?.onLocalOwnerAttached?.();
    setActiveVoiceService(buildLocalActiveService({ isFallback }));
    if (_webSession && _webSession.primed && !_webSession.retired && !_webSession.ended && _webSession.generation === _generation) {
      const session = _webSession;
      session.primed = false;
      if (session.owner.latencyAttemptToken) {
        owner.latencyAttemptToken = session.owner.latencyAttemptToken;
      }
      session.owner = owner;
      syncTtsVoiceSuppression();
      if (session.deferAudioPause) {
        session.deferAudioPause = false;
        pauseBackgroundAudio();
      }
      if (_listening || session.captureStarted) {
        setOwnerListening(owner, true);
        void startWebLevelMeter(session.generation);
      }
      if (session.lastText) {
        emitOwnerResult(owner, session.lastText, session.emittedFinal);
      }
      return true;
    }
    _primedOutcome = null;
    return startWebListening(owner, { isFallback, scope: effectiveScope });
  }

  if (isPendingRemoteNativeMicRelease()) {
    try {
      await withTimeout(awaitPendingRemoteNativeMicRelease(), NATIVE_ABORT_DRAIN_MS, 'Previous remote voice mic release timed out');
    } catch {
      // Bound wait so stuck remote drain cannot block handoff recovery forever
    }
    if (handoffSignal?.aborted) return false;
    if (isStartIntentSuperseded(startIntent, freshEpoch, effectiveScope)) {
      if (alreadyNotifiedListening) {
        clearListeningIfNoNewerCapture(startIntent, freshEpoch);
        onListeningChange?.(false);
      }
      return false;
    }
  }

  const expectedNativeHotwordsKey = getExpectedNativeHotwordsKey(hotwords?.asrTerms ?? hotwords?.terms);
  const primedOutcome = consumePrimedOutcome(
    onResult,
    onListeningChange,
    onError,
    isFallback,
    hotwords,
    effectiveScope,
    expectedNativeHotwordsKey,
  );
  if (primedOutcome.handled) {
    return primedOutcome.started;
  }

  const preCheckAdoptable =
    (_pendingStart && _pendingStart.session.primed && _pendingStart.generation === _generation && !_pendingStart.session.retired && !_pendingStart.session.aborted
      ? _pendingStart.session
      : null)
    ?? (_nativeSession && _nativeSession.primed && !_nativeSession.retired && !_nativeSession.aborted && _nativeSession.generation === _generation
      ? _nativeSession
      : null);

  if (preCheckAdoptable) {
    const scopeMismatch = preCheckAdoptable.accountKey !== effectiveScope.accountKey
      || preCheckAdoptable.scopeEpoch !== effectiveScope.epoch;
    const requestedHotwordsKey = serializeHotwordsTerms(
      canAcceptHotwordsForRecognition(preCheckAdoptable.recognition) ? (hotwords?.asrTerms ?? hotwords?.terms) : undefined,
    );
    const hotwordsMismatch = preCheckAdoptable.startInvoked
      && preCheckAdoptable.startedHotwordsKey !== undefined
      && preCheckAdoptable.startedHotwordsKey !== requestedHotwordsKey;
    if (scopeMismatch || hotwordsMismatch) {
      // Mismatched native capture (e.g., primed before final project hotwords or auth scope resolved):
      // end the mismatched capture cleanly without tearing down prewarm/model caches, then restart below.
      const mismatchStartPromise = _pendingStart?.session === preCheckAdoptable ? _pendingStart.promise : null;
      if (_pendingStart?.session === preCheckAdoptable) {
        _pendingStart = null;
      }
      await beginNativeSessionAbort(
        preCheckAdoptable,
        mismatchStartPromise,
        !preCheckAdoptable.stopStarted,
      );
      if (handoffSignal?.aborted) return false;
      if (isStartIntentSuperseded(startIntent, freshEpoch, effectiveScope)) {
        if (alreadyNotifiedListening) {
          clearListeningIfNoNewerCapture(startIntent, freshEpoch);
          onListeningChange?.(false);
        }
        return false;
      }
    }
  }

  if (handoffSignal?.aborted || isStartIntentSuperseded(startIntent, freshEpoch, effectiveScope)) {
    if (alreadyNotifiedListening) {
      clearListeningIfNoNewerCapture(startIntent, freshEpoch);
      onListeningChange?.(false);
    }
    return false;
  }

  const owner = createCaptureOwner(onResult, onListeningChange, onError, hotwords, effectiveScope, attemptToken);
  if (preFallbackText) {
    owner.preFallbackText = preFallbackText;
  }
  if (fallbackReason) {
    owner.fallbackReason = fallbackReason;
  }
  if (alreadyNotifiedListening) {
    owner.notifiedListening = true;
  }
  claimActiveOwner(owner);

  const adoptable =
    (_pendingStart && _pendingStart.session.primed && _pendingStart.generation === _generation && !_pendingStart.session.retired && !_pendingStart.session.aborted
      ? _pendingStart.session
      : null)
    ?? (_nativeSession && _nativeSession.primed && !_nativeSession.retired && !_nativeSession.aborted && _nativeSession.generation === _generation
      ? _nativeSession
      : null);

  if (adoptable) {
    adoptable.primed = false;
    if (adoptable.owner.latencyAttemptToken) {
      owner.latencyAttemptToken = adoptable.owner.latencyAttemptToken;
    }
    adoptable.owner = owner;
    syncTtsVoiceSuppression();
    adoptable.isFallback = Boolean(adoptable.isFallback || isFallback);
    setActiveVoiceService(buildLocalActiveService({
      recognizer: adoptable.recognition,
      isFallback: adoptable.isFallback,
    }));
    if (isPcAppNativeSpeech()) {
      refreshPcAppSpeechModelForSession(owner, adoptable.generation, adoptable.isFallback);
    }
    if (adoptable.deferAudioPause && adoptable.startInvoked) {
      adoptable.deferAudioPause = false;
      pauseBackgroundAudio();
    }
    if (_listening || adoptable.captureStarted) {
      setOwnerListening(owner, true);
    }
    if (adoptable.text !== null) {
      emitOwnerResult(owner, adoptable.text, adoptable.final);
    }
    if (_pendingStart && _pendingStart.session === adoptable) {
      return _pendingStart.promise;
    }
    return true;
  }

  _primedOutcome = null;
  if (handoffSignal?.aborted) {
    retireOwner(owner);
    return false;
  }
  const recognition = isPcAppNativeSpeech()
    ? createPcAppSpeechRecognition(getPcAppBridge()!)
    : getNativeSpeechRecognition();
  setActiveVoiceService(buildLocalActiveService({ recognizer: recognition, isFallback }));
  const generation = ++_generation;
  const initialPcmBase64 = encodeInitialPcmForLocalStart(initialPcm);
  if (
    initialPcm
    && initialPcm.length > 0
    && !initialPcmBase64
    && !isPcAppNativeSpeech()
    && isCapacitorNative()
    && isNativeTranscribePcmSupported(getVoiceRecognitionEngine() === 'system' ? 'system' : 'builtin')
  ) {
    startSystemInitialPcmPrefixTranscription(owner, initialPcm, handoffRecovery?.prefixSignal ?? handoffSignal);
  } else if (initialPcm && initialPcm.length > 0) {
    owner.unstartedBufferedPcm = initialPcm;
  }
  handoffRecovery?.onLocalOwnerAttached?.();
  const session: NativeSession = {
    generation,
    owner,
    recognition,
    isPcApp: isPcAppNativeSpeech(),
    isFallback,
    ...(initialPcmBase64 ? { initialPcmBase64 } : {}),
    ...(initialPcm && initialPcm.length > 0 ? { fallbackPcm: initialPcm } : {}),
    text: null,
    final: false,
    aborted: false,
    retired: false,
    stopStarted: false,
    primed: false,
    deferAudioPause: false,
    captureStarted: false,
    startInvoked: false,
    accountKey: effectiveScope.accountKey,
    scopeEpoch: effectiveScope.epoch,
    ...(handoffRecovery?.prefixSignal ?? handoffSignal ? { prefixSignal: handoffRecovery?.prefixSignal ?? handoffSignal } : {}),
    handles: [],
  };
  const startPromise = startListeningInternal(session);
  const entry = { promise: startPromise, generation, session };
  _pendingStart = entry;
  syncTtsVoiceSuppression();
  try {
    return await startPromise;
  } finally {
    if (_pendingStart === entry) {
      _pendingStart = null;
    }
    syncTtsVoiceSuppression();
  }
}

export async function stopListening(options?: StopListeningOptions): Promise<void> {
  const pendingLocalHandoff = _pendingLocalHandoff;
  const abort = options?.abort === true;
  const activePendingRemote = _pendingRemoteStart && !_pendingRemoteStart.aborted ? _pendingRemoteStart : null;
  if (abort || pendingLocalHandoff || (!activePendingRemote && !_pendingFinalizePromise && !_pendingRemoteStop)) {
    _lastStopIntent = ++_intentSeq;
  }
  pendingLocalHandoff?.finish(abort);
  setModelLoadingState(false);
  cancelPendingDeferredRemotePrime();

  if (!abort && activePendingRemote) {
    cancelPendingEagerRemoteStart(activePendingRemote, false);
    const donePromise = activePendingRemote.donePromise;
    _listening = false;
    syncTtsVoiceSuppression();
    if (activePendingRemote.listeningNotified) {
      activePendingRemote.listeningNotified = false;
      activePendingRemote.onListeningChange?.(false);
    }
    if (activePendingRemote.adoptedOwner) {
      activePendingRemote.adoptedOwner.notifiedListening = false;
    }
    await Promise.all([
      finishRemoteVoiceCapturePrime(activePendingRemote.primeOwnerToken),
      activePendingRemote.activeHandle?.stopCapture?.() ?? Promise.resolve(),
    ]);
    markVoiceCaptureReleasedForToken(activePendingRemote.latencyAttemptToken);
    if (!_activeRemoteSession) {
      await donePromise;
      return;
    }
  } else if (!abort && _pendingFinalizePromise && !_activeRemoteSession) {
    await _pendingFinalizePromise;
    return;
  } else {
    _pendingFinalizeAbort?.();
    _pendingFinalizeAbort = null;
    if (activePendingRemote) {
      cancelPendingEagerRemoteStart(activePendingRemote, true);
    } else {
      cancelRemoteVoiceCapturePrime();
    }
  }
  if (!_activeRemoteSession && !_nativeSession && !_webSession && !_pendingStart && !_pendingRemoteAbort && !_pendingRemoteStart) {
    setActiveVoiceService(null);
  }

  if (_pendingRemoteAbort) {
    const releaseToken = activePendingRemote?.latencyAttemptToken ?? _activeOwner?.latencyAttemptToken;
    const ctrl = _pendingRemoteAbort;
    _pendingRemoteAbort = null;
    _generation++;
    ctrl.abort();
    setOwnerListening(_activeOwner, false);
    retireOwner(_activeOwner);
    await Promise.all([
      activePendingRemote?.activeHandle?.stop(true) ?? Promise.resolve(),
      awaitPendingRemoteNativeMicRelease().catch(() => {}),
    ]);
    markVoiceCaptureReleasedForToken(releaseToken);
    return;
  }
  if (_activeRemoteSession) {
    const active = _activeRemoteSession;
    _activeRemoteSession = null;
    setOwnerListening(active.owner, false);
    if (abort) {
      _generation++;
      retireOwner(active.owner);
    }
    const stopping = beginPendingRemoteStop(active.handle, active.owner, active.generation, abort);
    await stopping;
    return;
  }
  if (_pendingRemoteStop) {
    const releaseToken = _pendingRemoteStopAttemptToken ?? _activeOwner?.latencyAttemptToken;
    if (abort) {
      _pendingRemoteStopAbort?.();
    }
    await _pendingRemoteStop;
    await awaitPendingRemoteNativeMicRelease().catch(() => {});
    markVoiceCaptureReleasedForToken(releaseToken);
    return;
  }
  if (
    abort
    && activePendingRemote
    && !_pendingStart
    && !_nativeSession
    && !_webSession
    && !_pendingStop
  ) {
    await Promise.all([
      activePendingRemote.activeHandle?.stop(true) ?? Promise.resolve(),
      awaitPendingRemoteNativeMicRelease().catch(() => {}),
    ]);
    markVoiceCaptureReleasedForToken(activePendingRemote.latencyAttemptToken);
    return;
  }

  if (!isAvailable() && !abort) return;

  if (!isNative()) {
      if (abort) {
        const aborting = stopWebListening(true);
        _pendingStop = aborting;
        syncTtsVoiceSuppression();
        try { await aborting; }
        finally {
          if (_pendingStop === aborting) _pendingStop = null;
          syncTtsVoiceSuppression();
        }
        return;
      }
      if (_pendingStop) return _pendingStop;
      const stopping = stopWebListening(false);
      _pendingStop = stopping;
      syncTtsVoiceSuppression();
      try { await stopping; }
      finally {
        if (_pendingStop === stopping) _pendingStop = null;
        syncTtsVoiceSuppression();
      }
      return;
  }

  if (abort) {
    const pendingEntry = _pendingStart;
    const startPromise = pendingEntry?.promise ?? null;
    _pendingStart = null;
    const session = _nativeSession ?? pendingEntry?.session ?? null;
    if (!session && !startPromise && _pendingStop) {
      await _pendingStop;
      return;
    }
    const shouldStopNative = shouldStopNativeSessionOnAbort(
      session,
      Boolean(_listening || startPromise || _pendingStop || session?.startInvoked || session?.nativeInvoked),
    );
    await beginNativeSessionAbort(session, startPromise, shouldStopNative);
    return;
  }

  if (_pendingStop) {
    _generation++;
    _pendingStart = null;
    return _pendingStop;
  }
  const pendingEntry = _pendingStart;
  const startPromise = pendingEntry?.promise ?? null;
  _pendingStart = null;
  const session = _nativeSession ?? pendingEntry?.session ?? null;
  const owner = session?.owner ?? _activeOwner;
  const hadCaptureStarted = Boolean(session?.captureStarted || _listening);
  const shouldStopNative = _listening
    || !!startPromise
    || Boolean(session && (session.startInvoked || session.nativeInvoked) && !session.stopStarted && !session.retired);
  _generation++;
  setOwnerListening(owner, false);

  if (!shouldStopNative) {
    if (session) session.retired = true;
    await cleanupSessionListeners(session);
    if (_nativeSession === session) _nativeSession = null;
    await drainUnstartedOwnerBufferedPcmOnStop(owner, session, null);
    retireOwner(owner);
    return;
  }

  const hasInFlightRecovery = Boolean(session?.inFlightRecoveryStop);
  if (session) {
    session.stopStarted = true;
    if (!hadCaptureStarted) {
      session.retired = true;
      session.abortPendingStart?.();
    }
  }

  const drainTimeoutMs = getNativeStopDrainTimeoutMs(session);
  const unstartedWaitBudgetMs = hasInFlightRecovery
    ? Math.max(NATIVE_UNSTARTED_STOP_DRAIN_MS, NATIVE_PREWARM_CALL_TIMEOUT_MS + 250)
    : NATIVE_UNSTARTED_STOP_DRAIN_MS;

  let stopPromise!: Promise<void>;
  stopPromise = (async () => {
    let stopFailure: string | null = null;
    let liveStopConfirmedReleased = false;
    if (hadCaptureStarted) {
      try {
        if (session) {
          await withTimeout(
            session.recognition.stop(),
            drainTimeoutMs,
            'Speech recognition stop timed out',
          );
          liveStopConfirmedReleased = true;
        }
      } catch (err) {
        if (err instanceof VoiceTimeoutError) {
          console.warn('[voice] native stop timed out; releasing session');
          if (!stopFailure) {
            stopFailure = 'Speech recognition stop timed out';
          }
        } else {
          console.warn('[voice] stop failed:', err);
          const msg = err instanceof Error && err.message.trim() ? err.message.trim() : String(err ?? '');
          stopFailure = msg || 'Speech recognition stop failed';
        }
      }

      try {
        if (startPromise) {
          await withTimeout(
            startPromise,
            drainTimeoutMs,
            'Speech start settle during stop timed out',
          );
        }
      } catch { /* start failure / timeout already handled */ }
    } else {
      // Capture never started (!session.captureStarted): _generation++ and session.retired
      // already cancelled the pending start and there is no recorded audio to drain, so
      // bound cleanup strictly to NATIVE_UNSTARTED_STOP_DRAIN_MS instead of stalling 20s.
      const nativeCancelCalls: Array<Promise<unknown>> = [];
      if (session?.inFlightRecoveryStop) {
        nativeCancelCalls.push(session.inFlightRecoveryStop.catch(() => {}));
      } else if (session && session.startInvoked) {
        nativeCancelCalls.push(
          Promise.resolve(session.recognition.stop()).catch((err) => {
            console.warn('[voice] unstarted native stop failed:', err);
          }),
        );
      }
      if (startPromise) {
        nativeCancelCalls.push(startPromise.catch(() => false));
      }
      if (nativeCancelCalls.length > 0) {
        await withTimeout(
          Promise.allSettled(nativeCancelCalls),
          unstartedWaitBudgetMs,
          'Unstarted speech stop settle timed out',
        ).catch(() => {
          console.warn('[voice] unstarted stop settle timed out; releasing session');
        });
      }
    }

    const stillCurrentOwner = !!owner
      && isOwnerCurrent(owner)
      && (!session || (!session.aborted && (_nativeSession === null || _nativeSession === session || !hadCaptureStarted)));
    if (hadCaptureStarted) {
      if (stillCurrentOwner && owner?.pendingInitialPcm) {
        await owner.pendingInitialPcm.promise;
      } else if (stillCurrentOwner && owner?.pendingFallback) {
        await owner.pendingFallback.promise;
      }
      if (
        stillCurrentOwner
        && liveStopConfirmedReleased
        && isOwnerCurrent(owner)
        && !session?.aborted
        && !owner?.initialPcmRecovered
        && owner?.unrecoveredInitialPcm
        && owner.unrecoveredInitialPcm.length > 0
        && !session?.isPcApp
        && isCapacitorNative()
        && getVoiceRecognitionEngine() === 'system'
        && isNativeTranscribePcmSupported('system')
      ) {
        const retryPcm = owner.unrecoveredInitialPcm;
        owner.unrecoveredInitialPcm = undefined;
        await retrySystemInitialPcmPrefixAfterLiveStop(owner, retryPcm);
      }
      if (stillCurrentOwner && isOwnerCurrent(owner) && !session?.aborted) {
        if (owner?.initialPcmRecovered && !owner.finalResultEmitted && (owner.lastNonEmptyText || owner.preFallbackText)) {
          owner.finalResultEmitted = true;
          owner.onResult?.((owner.lastNonEmptyText ?? owner.preFallbackText)!, true);
        }
        reportMissingFallbackContinuationIfNeeded(owner, stopFailure);
      }
    } else if (stillCurrentOwner) {
      await drainUnstartedOwnerBufferedPcmOnStop(owner, session, stopFailure);
    }

    await cleanupSessionListeners(session);
    if (session) session.retired = true;
    if (_nativeSession === session) _nativeSession = null;
    if (hadCaptureStarted ? stillCurrentOwner : isOwnerCurrent(owner)) {
      retireOwner(owner);
    }
    syncTtsVoiceSuppression();
  })();

  setPendingStop(
    stopPromise,
    hadCaptureStarted || owner?.pendingInitialPcm || owner?.pendingFallback || getUnconsumedOwnerBufferedPcm(owner, session)
      ? drainTimeoutMs + NATIVE_UNSTARTED_STOP_DRAIN_MS + 1_000
      : unstartedWaitBudgetMs + 500,
    isPlatformFallbackSession(session),
  );
  try {
    await stopPromise;
  } finally {
    clearPendingStopIfCurrent(stopPromise);
    if (!_listening && !_activeOwner && !_pendingStart && !_activeRemoteSession) {
      clearScopedCallbacks();
    }
    const releaseToken = session?.owner.latencyAttemptToken ?? owner?.latencyAttemptToken;
    if (session?.supportsNativeCaptureSignal) {
      retireVoiceLatencyAttemptWithoutReleaseStamp(releaseToken);
    } else {
      markVoiceCaptureReleasedForToken(releaseToken);
    }
  }
}

/** Register a callback for real-time audio level (0..1). Call before startListening. */
export function onAudioLevel(cb: ((level: number) => void) | null): void {
  _onLevel = cb;
}

/** Register a callback for speech model loading/warming-up state before capture starts. */
export function onModelLoading(cb: ((loading: boolean, variant?: string) => void) | null): void {
  _onModelLoading = cb;
  if (!cb) {
    _modelLoadingActive = false;
  }
}

/** Register a callback for recognition / permission / startup errors. */
export function onRecognitionError(cb: ((error: string) => void) | null): void {
  _onError = cb;
}

const VOICE_PERMISSION_ERROR_RE = /permission_denied|not-allowed|notallowederror|permissiondeniederror|permission\s+denied/i;

/**
 * True when an error code or message from browser/Electron/native voice capture
 * represents a microphone or speech permission denial (e.g. `NotAllowedError: Permission denied`).
 */
export function isVoicePermissionErrorText(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return VOICE_PERMISSION_ERROR_RE.test(trimmed);
}

export function getLastError(): string | null {
  return _lastError;
}

export function isListening(): boolean {
  return _listening;
}

/**
 * True when any voice session owns the capture pipeline (starting, listening,
 * handing off between engines, primed for an active gesture, or draining final text).
 */
export function hasActiveVoiceSession(): boolean {
  const activeWeb = Boolean(_webSession && !_webSession.retired && !_webSession.ended);
  const activeNative = Boolean(_nativeSession && !_nativeSession.retired && !_nativeSession.aborted);
  return Boolean(
    _listening
    || _activeOwner
    || _pendingStart
    || _pendingStop
    || _pendingRemoteStart
    || _activeRemoteSession
    || _pendingRemoteStop
    || _pendingLocalHandoff
    || _pendingSelfRouteAbort
    || _pendingFinalizeAbort
    || _pendingFinalizePromise
    || activeWeb
    || _webDrainCancel
    || activeNative,
  );
}
