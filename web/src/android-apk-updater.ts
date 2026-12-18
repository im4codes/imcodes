import {
  ANDROID_FLAVORS,
  ANDROID_RELEASE_CHANNEL_HEADER,
  ANDROID_RELEASE_MANIFEST_PATH,
  CLIENT_DOWNLOAD_RESOLVE_MODES,
  CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM,
  CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE,
  isAndroidApkUpdateAvailable,
  type AndroidFlavor,
  type AndroidReleaseManifestResponse,
  type AndroidReleaseVariant,
  type ClientDownloadResolveResponse,
} from '@shared/client-downloads.js';
import { getBackgroundTransferKeepAliveCount } from './background-transfer-keepalive.js';
import {
  isSafeHttpDownloadUrl,
  normalizeHttpOrigin,
  resolveDownloadOrigin,
} from './client-downloads.js';
import { getActiveVoiceService } from './components/VoiceInput.js';
import { getServerUrl } from './native.js';

export type AndroidReleaseChannel = 'master' | 'dev';

const DIRECT_MANIFEST_BASE_URL = 'https://dl.im.codes';
const ANDROID_RELEASE_CHANNEL_KEY_PREFIX = 'imcodes:android-release-channel:';
const ANDROID_AUTO_UPDATE_STORAGE_KEY = 'imcodes:android-auto-update-enabled';
const ANDROID_CANCELLED_AUTO_DOWNLOAD_KEY = 'imcodes:android-apk-cancelled-version';

export type AndroidApkUpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'pending_user_action'
  | 'permission_required'
  | 'up_to_date'
  | 'error'
  | 'unavailable';

export interface AndroidApkRecoveredDownload {
  filePath: string;
  sha256: string;
  sizeBytes: number;
  version: string;
  versionCode: number;
  installState: string;
  sessionId?: number;
  pendingActionShown?: boolean;
  hasPendingConfirmationIntent?: boolean;
}

export interface AndroidApkAppInfo {
  versionCode: number;
  versionName: string;
  flavor: AndroidFlavor;
  packageName: string;
  canRequestPackageInstalls: boolean;
  isPlayStoreManaged?: boolean;
  installerPackageName?: string | null;
  sdkInt?: number;
  supportsUnpromptedUpdate?: boolean;
  isAutoDownloadNetworkEligible?: boolean;
  isMeteredConnection?: boolean;
  isAppInForeground?: boolean;
  recoveredDownload?: AndroidApkRecoveredDownload | null;
}

export interface AndroidApkDownloadProgress {
  percent: number;
  loadedBytes: number;
  totalBytes: number;
}

export interface AndroidApkDownloadResult {
  filePath: string;
  sha256: string;
  sizeBytes: number;
}

export interface AndroidApkInstallResult {
  status: 'installer_launched' | 'permission_required' | 'session_committed' | 'deferred_to_foreground';
  method?: 'package_installer' | 'action_view';
  launched?: boolean;
  sessionId?: number;
  requiresUserAction?: boolean;
}

export interface AndroidApkInstallStatusEvent {
  status:
    | 'pending_user_action'
    | 'succeeded'
    | 'cancelled'
    | 'failed'
    | 'fallback_action_view'
    | 'fallback_deferred';
  launched?: boolean;
  fallbackRecommended?: boolean;
  sessionId?: number;
  message?: string;
  filePath?: string;
}

export interface AndroidApkUpdaterPlugin {
  getAppInfo(): Promise<AndroidApkAppInfo>;
  downloadApk(options: {
    url: string;
    expectedSha256: string;
    expectedSizeBytes: number;
    version?: string;
    expectedServerOrigin?: string;
    automatic?: boolean;
  }): Promise<AndroidApkDownloadResult>;
  cancelDownload(): Promise<{ cancelled: boolean }>;
  installDownloadedApk(options: {
    filePath: string;
    preferFallback?: boolean;
    openSettingsOnMissing?: boolean;
  }): Promise<AndroidApkInstallResult>;
  confirmPendingUserAction?(options?: { filePath?: string }): Promise<{
    status: string;
    method?: 'package_installer' | 'action_view';
  }>;
  addListener(
    eventName: 'apkDownloadProgress',
    listener: (data: AndroidApkDownloadProgress) => void,
  ): Promise<{ remove: () => Promise<void> }>;
  addListener(
    eventName: 'apkInstallStatusChanged',
    listener: (data: AndroidApkInstallStatusEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>;
}

export interface AndroidApkUpdateStatus {
  state: AndroidApkUpdateState;
  currentVersionCode: number | null;
  currentVersionName: string | null;
  flavor: AndroidFlavor | null;
  availableVersion: string | null;
  availableVersionCode: number | null;
  downloadedFilePath: string | null;
  progress: AndroidApkDownloadProgress | null;
  error: string | null;
  autoUpdateEnabled: boolean;
  isMeteredConnection: boolean;
  installMethod: 'package_installer' | 'action_view' | null;
  autoInstallDeferredReason: 'busy' | 'metered' | 'manual_only' | 'foreground_required' | null;
  requiresUserConfirmation: boolean;
  requiredUpdate: boolean;
}

interface PendingAndroidRelease {
  baseOrigin: string;
  flavor: AndroidFlavor;
  version: string;
  versionCode: number | null;
  variant: AndroidReleaseVariant;
  versionKey: string;
  required: boolean;
}

type GlobalCapacitorBridge = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
};

type NetworkInfoLike = {
  type?: string;
  saveData?: boolean;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
};

// Server endpoint may spend up to 10s (R2_MANIFEST_FETCH_TIMEOUT_MS) waiting on
// upstream before emitting 503 with fallbackManifestUrl; give server discovery headroom.
const SERVER_MANIFEST_FETCH_TIMEOUT_MS = 15_000;
const DIRECT_MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const RESOLVE_URL_TIMEOUT_MS = 8_000;
const CHECK_THROTTLE_MS = 60 * 60 * 1000;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const EXPECTED_FLAVOR_DOWNLOAD_PATH: Readonly<Record<AndroidFlavor, string>> = {
  withFcm: '/api/downloads/latest/android-with-fcm',
  withoutFcm: '/api/downloads/latest/android-without-fcm',
};

const INITIAL_STATUS: AndroidApkUpdateStatus = {
  state: 'idle',
  currentVersionCode: null,
  currentVersionName: null,
  flavor: null,
  availableVersion: null,
  availableVersionCode: null,
  downloadedFilePath: null,
  progress: null,
  error: null,
  autoUpdateEnabled: true,
  isMeteredConnection: false,
  installMethod: null,
  autoInstallDeferredReason: null,
  requiresUserConfirmation: false,
  requiredUpdate: false,
};

let status: AndroidApkUpdateStatus = { ...INITIAL_STATUS, autoUpdateEnabled: readAutoUpdateEnabled() };
let pluginOverrideForTests: AndroidApkUpdaterPlugin | null = null;
let cachedPlugin: AndroidApkUpdaterPlugin | null = null;
let lastCheckedAt = 0;
let checkInFlight: Promise<AndroidApkUpdateStatus> | null = null;
let downloadInFlight: Promise<AndroidApkUpdateStatus> | null = null;
let installInFlight: Promise<'installer_launched' | 'session_committed' | 'permission_required' | 'deferred_to_foreground' | 'failed'> | null = null;
let confirmInFlight: Promise<boolean> | null = null;
let confirmInFlightKey: string | null = null;
let lastAutoConfirmAttemptToken: string | null = null;
let fallbackConsumeInFlight: Promise<boolean> | null = null;
let installStatusListenerHandle: { remove: () => Promise<void> } | null = null;
let installStatusListenerPlugin: AndroidApkUpdaterPlugin | null = null;
let generation = 0;
let installLifecycleSeq = 0;
let visibilityTransitionSeq = 0;
let installAttemptSeq = 0;
let activeInstallAttemptSeq = 0;
let activeAttemptPreferFallback = false;
let lastInstallEventAttemptSeq = 0;
let lastInstallEventStatus: AndroidApkInstallStatusEvent['status'] | null = null;
let lastInstallEventSessionId: number | null = null;
let queuedFallbackForAttempt: { attemptSeq: number; filePath: string; versionKey: string } | null = null;
let downloadRequestSeq = 0;
let activeDownloadRequestId = 0;
let activeDownloadIsAutomatic = false;
let activeDownloadVersionKey: string | null = null;
let activeInstallVersionKey: string | null = null;
let activeInstallSessionId: number | null = null;
let pendingUserActionNeedsPresentation = false;
let pendingFallbackToForeground = false;
let activeResolveAbortController: AbortController | null = null;
let downloadedSha256: string | null = null;
let pendingRelease: PendingAndroidRelease | null = null;
let requiredUpdateFlag = false;
let hostInBackground = false;
const autoDownloadAttemptedKeys = new Set<string>();
const autoInstallAttemptedKeys = new Set<string>();
const permissionPromptedKeys = new Set<string>();
const confirmedPendingActionKeys = new Set<string>();
const listeners = new Set<(next: AndroidApkUpdateStatus) => void>();

function readCancelledAutoDownloadKey(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(ANDROID_CANCELLED_AUTO_DOWNLOAD_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writeCancelledAutoDownloadKey(versionKey: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (!versionKey) {
      localStorage.removeItem(ANDROID_CANCELLED_AUTO_DOWNLOAD_KEY);
    } else {
      localStorage.setItem(ANDROID_CANCELLED_AUTO_DOWNLOAD_KEY, versionKey);
    }
  } catch {
    // Ignore storage access errors.
  }
}

function readAutoUpdateEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(ANDROID_AUTO_UPDATE_STORAGE_KEY);
    if (raw === '0' || raw === 'false') return false;
    return true;
  } catch {
    return true;
  }
}

export function isAndroidAutoUpdateEnabled(): boolean {
  return readAutoUpdateEnabled();
}

export function setAndroidAutoUpdateEnabled(enabled: boolean): AndroidApkUpdateStatus {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(ANDROID_AUTO_UPDATE_STORAGE_KEY, enabled ? '1' : '0');
    }
  } catch {
    // Ignore storage failures.
  }
  setStatus({
    ...status,
    autoUpdateEnabled: enabled,
    ...(enabled ? {} : { autoInstallDeferredReason: status.downloadedFilePath ? 'manual_only' : null }),
  });
  if (
    enabled &&
    status.state === 'available' &&
    !status.isMeteredConnection &&
    pendingRelease &&
    readCancelledAutoDownloadKey() !== pendingRelease.versionKey
  ) {
    autoDownloadAttemptedKeys.delete(pendingRelease.versionKey);
    void checkForAndroidApkUpdates({ force: true });
  }
  return status;
}

export function setAndroidApkRequiredUpdate(required: boolean): void {
  requiredUpdateFlag = required;
  if (status.requiredUpdate !== required) {
    setStatus({ ...status, requiredUpdate: required });
  }
}

export function isCapacitorAndroid(): boolean {
  try {
    const cap = (globalThis as { Capacitor?: GlobalCapacitorBridge }).Capacitor;
    return Boolean(
      cap &&
      typeof cap.isNativePlatform === 'function' &&
      cap.isNativePlatform() &&
      typeof cap.getPlatform === 'function' &&
      cap.getPlatform() === 'android',
    );
  } catch {
    return false;
  }
}

function isUpdaterPluginSupported(): boolean {
  if (!isCapacitorAndroid()) return false;
  if (pluginOverrideForTests) return true;
  try {
    const cap = (globalThis as { Capacitor?: GlobalCapacitorBridge }).Capacitor;
    if (cap && typeof cap.isPluginAvailable === 'function') {
      return cap.isPluginAvailable('AndroidApkUpdater');
    }
    return true;
  } catch {
    return false;
  }
}

async function getUpdaterPlugin(): Promise<AndroidApkUpdaterPlugin | null> {
  if (!isUpdaterPluginSupported()) return null;
  if (pluginOverrideForTests) return pluginOverrideForTests;
  if (cachedPlugin) return cachedPlugin;
  try {
    const { registerPlugin } = await import('@capacitor/core');
    const raw = registerPlugin<AndroidApkUpdaterPlugin>('AndroidApkUpdater');
    // Wrap Capacitor's Proxy so async callers do not probe `.then()` as a native method.
    cachedPlugin = {
      getAppInfo: () => raw.getAppInfo(),
      downloadApk: (options) => raw.downloadApk(options),
      cancelDownload: () => raw.cancelDownload(),
      installDownloadedApk: (options) => raw.installDownloadedApk(options),
      ...(typeof raw.confirmPendingUserAction === 'function'
        ? { confirmPendingUserAction: (options) => raw.confirmPendingUserAction!(options) }
        : {}),
      addListener: ((eventName: 'apkDownloadProgress' | 'apkInstallStatusChanged', listener: never) =>
        raw.addListener(eventName as never, listener)) as AndroidApkUpdaterPlugin['addListener'],
    };
    return cachedPlugin;
  } catch {
    return null;
  }
}

function setStatus(next: AndroidApkUpdateStatus): void {
  status = next;
  for (const listener of listeners) {
    try {
      listener(status);
    } catch {
      // Ignore subscriber errors.
    }
  }
}

export function getAndroidApkUpdateStatus(): AndroidApkUpdateStatus {
  return status;
}

export function subscribeAndroidApkUpdateStatus(
  listener: (next: AndroidApkUpdateStatus) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setAndroidApkUpdaterPluginForTests(plugin: AndroidApkUpdaterPlugin | null): void {
  pluginOverrideForTests = plugin;
}

export function resetAndroidApkUpdaterForTests(): void {
  generation += 1;
  installLifecycleSeq += 1;
  visibilityTransitionSeq += 1;
  installAttemptSeq += 1;
  activeInstallAttemptSeq = 0;
  activeAttemptPreferFallback = false;
  lastInstallEventAttemptSeq = 0;
  lastInstallEventStatus = null;
  lastInstallEventSessionId = null;
  queuedFallbackForAttempt = null;
  downloadRequestSeq += 1;
  activeDownloadRequestId = 0;
  if (activeResolveAbortController) {
    activeResolveAbortController.abort();
    activeResolveAbortController = null;
  }
  if (installStatusListenerHandle) {
    void installStatusListenerHandle.remove().catch(() => {});
    installStatusListenerHandle = null;
  }
  installStatusListenerPlugin = null;
  pluginOverrideForTests = null;
  cachedPlugin = null;
  lastCheckedAt = 0;
  checkInFlight = null;
  downloadInFlight = null;
  installInFlight = null;
  confirmInFlight = null;
  confirmInFlightKey = null;
  lastAutoConfirmAttemptToken = null;
  fallbackConsumeInFlight = null;
  activeDownloadIsAutomatic = false;
  activeDownloadVersionKey = null;
  activeInstallVersionKey = null;
  activeInstallSessionId = null;
  pendingUserActionNeedsPresentation = false;
  pendingFallbackToForeground = false;
  downloadedSha256 = null;
  pendingRelease = null;
  requiredUpdateFlag = false;
  hostInBackground = false;
  autoDownloadAttemptedKeys.clear();
  autoInstallAttemptedKeys.clear();
  permissionPromptedKeys.clear();
  confirmedPendingActionKeys.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (
          key &&
          (key.startsWith(ANDROID_RELEASE_CHANNEL_KEY_PREFIX) ||
            key === ANDROID_AUTO_UPDATE_STORAGE_KEY ||
            key === ANDROID_CANCELLED_AUTO_DOWNLOAD_KEY)
        ) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage access errors in non-DOM tests.
  }
  status = { ...INITIAL_STATUS, autoUpdateEnabled: true };
  listeners.clear();
}

function getNavigatorConnection(): NetworkInfoLike | null {
  try {
    const nav = (globalThis as { navigator?: { connection?: NetworkInfoLike } }).navigator;
    return nav?.connection ?? null;
  } catch {
    return null;
  }
}

export function isAndroidConnectionMetered(appInfo?: AndroidApkAppInfo | null): boolean {
  const conn = getNavigatorConnection();
  if (conn?.saveData === true) {
    return true;
  }
  const connType = typeof conn?.type === 'string' ? conn.type.trim().toLowerCase() : '';
  if (connType === 'cellular') {
    return true;
  }
  if (typeof appInfo?.isAutoDownloadNetworkEligible === 'boolean') {
    return !appInfo.isAutoDownloadNetworkEligible;
  }
  if (typeof appInfo?.isMeteredConnection === 'boolean') {
    return appInfo.isMeteredConnection;
  }
  if (connType === 'wifi' || connType === 'ethernet') {
    return false;
  }
  // Fail closed when neither native NetworkCapabilities nor navigator.connection confirms unmetered non-cellular.
  return true;
}

/**
 * Evaluates whether automatic APK installation would disrupt an active user operation.
 * - Never interrupts active voice recording/recognition or active background file transfers.
 * - Defers in visible foreground while typing/editing, streaming a reply, or viewing an open
 *   non-required session until the app transitions to background or idle next launch.
 */
export function isAndroidApkAutoInstallBlockedByForeground(): {
  blocked: boolean;
  reason: 'voice' | 'transfer' | 'session_input' | null;
} {
  try {
    if (getActiveVoiceService() !== null) {
      return { blocked: true, reason: 'voice' };
    }
  } catch {
    // Ignore in environments without voice state.
  }
  try {
    if (getBackgroundTransferKeepAliveCount() > 0) {
      return { blocked: true, reason: 'transfer' };
    }
  } catch {
    // Ignore in environments without keep-alive counter.
  }

  const isEffectiveRequired = requiredUpdateFlag || status.requiredUpdate || pendingRelease?.required === true;
  if (isEffectiveRequired) {
    return { blocked: false, reason: null };
  }

  if (hostInBackground) {
    return { blocked: false, reason: null };
  }

  if (typeof document !== 'undefined') {
    if (document.visibilityState === 'hidden') {
      return { blocked: false, reason: null };
    }
    const active = document.activeElement as HTMLElement | null;
    if (active) {
      const tag = active.tagName?.toUpperCase();
      if (
        tag === 'TEXTAREA' ||
        tag === 'INPUT' ||
        active.isContentEditable ||
        (typeof active.closest === 'function' && Boolean(active.closest('.xterm')))
      ) {
        return { blocked: true, reason: 'session_input' };
      }
    }
    if (
      typeof document.querySelector === 'function' &&
      document.querySelector('.shortcut-btn-stop.is-running, .shortcut-btn-stop-pending, [data-streaming="true"], .is-streaming')
    ) {
      return { blocked: true, reason: 'session_input' };
    }
  }

  return { blocked: false, reason: null };
}

function isAndroidFlavor(value: unknown): value is AndroidFlavor {
  return value === ANDROID_FLAVORS.WITH_FCM || value === ANDROID_FLAVORS.WITHOUT_FCM;
}

export function isExpectedFlavorDownloadPath(
  downloadPath: string,
  flavor: AndroidFlavor,
  baseOrigin: string,
): boolean {
  try {
    const parsed = new URL(downloadPath, baseOrigin);
    if (parsed.origin !== new URL(baseOrigin).origin) return false;
    if (parsed.pathname !== EXPECTED_FLAVOR_DOWNLOAD_PATH[flavor]) return false;
    for (const [key, val] of parsed.searchParams.entries()) {
      if (key !== 'channel') return false;
      if (val !== 'master' && val !== 'dev') return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isSafeFlavorResolvedUrl(url: string, flavor: AndroidFlavor): boolean {
  if (!isSafeHttpDownloadUrl(url)) return false;
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.toLowerCase();
    if (pathname.startsWith('/api/downloads/')) {
      if (pathname !== EXPECTED_FLAVOR_DOWNLOAD_PATH[flavor]) {
        return false;
      }
      for (const [key, val] of parsed.searchParams.entries()) {
        if (key !== 'channel') return false;
        if (val !== 'master' && val !== 'dev') return false;
      }
    }
  } catch {
    return false;
  }
  const lower = url.toLowerCase();
  if (flavor === ANDROID_FLAVORS.WITH_FCM) {
    return !lower.includes('android-without-fcm') && !lower.includes('imcodes-without-fcm');
  }
  return !lower.includes('android-with-fcm') && !lower.includes('imcodes-with-fcm');
}

const TRUSTED_CDN_APK_PATH_RE = /^\/(?:master|dev)\/android\/imcodes-(?:with-fcm|without-fcm)-[^/]+\.apk$/i;
const TRUSTED_SAME_ORIGIN_RELEASE_PATH_RE = /^\/releases\/(?:master|dev)\/android\/imcodes-(?:with-fcm|without-fcm)-[^/]+\.apk$/i;

function getEffectivePort(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

export function isTrustedApkDownloadOrigin(
  rawUrl: string,
  baseOrigin: string,
  flavor?: AndroidFlavor,
): boolean {
  if (!isSafeHttpDownloadUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    if (flavor && !isSafeFlavorResolvedUrl(rawUrl, flavor)) return false;
    const host = parsed.hostname.toLowerCase();
    const port = getEffectivePort(parsed);
    const pathname = parsed.pathname;

    if (host === 'dl.im.codes') {
      return (
        parsed.protocol === 'https:' &&
        port === '443' &&
        TRUSTED_CDN_APK_PATH_RE.test(pathname)
      );
    }

    const base = new URL(baseOrigin);
    if (
      parsed.protocol === base.protocol &&
      host === base.hostname.toLowerCase() &&
      port === getEffectivePort(base)
    ) {
      const lowerPath = pathname.toLowerCase();
      if (
        lowerPath === EXPECTED_FLAVOR_DOWNLOAD_PATH.withFcm ||
        lowerPath === EXPECTED_FLAVOR_DOWNLOAD_PATH.withoutFcm
      ) {
        if (flavor && lowerPath !== EXPECTED_FLAVOR_DOWNLOAD_PATH[flavor]) {
          return false;
        }
        for (const [key, val] of parsed.searchParams.entries()) {
          if (key !== 'channel') return false;
          if (val !== 'master' && val !== 'dev') return false;
        }
        return true;
      }
      return TRUSTED_SAME_ORIGIN_RELEASE_PATH_RE.test(pathname);
    }
    return false;
  } catch {
    return false;
  }
}

function parseManifestVariant(value: unknown): AndroidReleaseVariant | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sha256 !== 'string' || !SHA256_RE.test(obj.sha256)) return null;
  if (typeof obj.sizeBytes !== 'number' || !Number.isSafeInteger(obj.sizeBytes) || obj.sizeBytes <= 0) return null;
  if (typeof obj.downloadPath !== 'string' || !obj.downloadPath.startsWith('/api/downloads/')) return null;
  return {
    sha256: obj.sha256.toLowerCase(),
    sizeBytes: obj.sizeBytes,
    downloadPath: obj.downloadPath,
  };
}

type ParsedManifestWithOptionalRequired = AndroidReleaseManifestResponse & { required?: boolean };

function parseAndroidManifestPayload(raw: unknown): ParsedManifestWithOptionalRequired | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.version !== 'string' || !obj.version.trim()) return null;
  if (typeof obj.tag !== 'string' || !obj.tag.trim()) return null;
  if (typeof obj.updatedAt !== 'string' || !obj.updatedAt.trim()) return null;
  let versionCode: number | undefined;
  if (obj.versionCode !== undefined) {
    if (typeof obj.versionCode !== 'number' || !Number.isSafeInteger(obj.versionCode) || obj.versionCode <= 0) {
      return null;
    }
    versionCode = obj.versionCode;
  }
  if (!obj.variants || typeof obj.variants !== 'object') return null;
  const variants = obj.variants as Record<string, unknown>;
  const withFcm = parseManifestVariant(variants.withFcm);
  const withoutFcm = parseManifestVariant(variants.withoutFcm);
  if (!withFcm || !withoutFcm) return null;
  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    ...(versionCode !== undefined ? { versionCode } : {}),
    ...(obj.required === true ? { required: true } : {}),
    tag: obj.tag.trim(),
    updatedAt: obj.updatedAt.trim(),
    variants: { withFcm, withoutFcm },
  };
}

function extractErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return '';
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    const msg = (err as { message: string }).message.trim();
    if (msg) return msg;
  }
  if (typeof err === 'string' && err.trim()) return err.trim();
  return 'unknown';
}

function parseR2VariantMeta(value: unknown): { sha256: string; sizeBytes: number } | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sha256 !== 'string' || !SHA256_RE.test(obj.sha256)) return null;
  if (typeof obj.sizeBytes !== 'number' || !Number.isSafeInteger(obj.sizeBytes) || obj.sizeBytes <= 0) return null;
  return {
    sha256: obj.sha256.toLowerCase(),
    sizeBytes: obj.sizeBytes,
  };
}

function parseR2AndroidManifestPayload(
  raw: unknown,
  channel?: 'master' | 'dev',
): ParsedManifestWithOptionalRequired | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  if (typeof obj.version !== 'string' || !obj.version.trim() || obj.version.length > 128) return null;
  if (typeof obj.tag !== 'string' || !obj.tag.trim() || obj.tag.length > 128) return null;
  if (typeof obj.updatedAt !== 'string' || !obj.updatedAt.trim() || obj.updatedAt.length > 128) return null;
  let versionCode: number | undefined;
  if (obj.versionCode !== undefined) {
    if (typeof obj.versionCode !== 'number' || !Number.isSafeInteger(obj.versionCode) || obj.versionCode <= 0) {
      return null;
    }
    versionCode = obj.versionCode;
  }
  if (!obj.files || typeof obj.files !== 'object') return null;
  const files = obj.files as Record<string, unknown>;
  const withFcm = parseR2VariantMeta(files.withFcm);
  const withoutFcm = parseR2VariantMeta(files.withoutFcm);
  if (!withFcm || !withoutFcm) return null;
  const suffix = channel ? `?channel=${channel}` : '';
  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    ...(versionCode !== undefined ? { versionCode } : {}),
    ...(obj.required === true ? { required: true } : {}),
    tag: obj.tag.trim(),
    updatedAt: obj.updatedAt.trim(),
    variants: {
      withFcm: {
        sha256: withFcm.sha256,
        sizeBytes: withFcm.sizeBytes,
        downloadPath: `${EXPECTED_FLAVOR_DOWNLOAD_PATH.withFcm}${suffix}`,
      },
      withoutFcm: {
        sha256: withoutFcm.sha256,
        sizeBytes: withoutFcm.sizeBytes,
        downloadPath: `${EXPECTED_FLAVOR_DOWNLOAD_PATH.withoutFcm}${suffix}`,
      },
    },
  };
}

function isSafeFallbackManifestUrl(rawUrl: string, baseOrigin: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (!host) return false;
    if (host === 'dl.im.codes' || host.endsWith('.r2.cloudflarestorage.com') || host.endsWith('.r2.dev')) {
      return true;
    }
    try {
      const serverHost = new URL(baseOrigin).hostname.toLowerCase();
      return Boolean(serverHost) && host === serverHost;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

function normalizeReleaseChannel(value: unknown): AndroidReleaseChannel | undefined {
  return value === 'master' || value === 'dev' ? value : undefined;
}

function readCachedReleaseChannel(baseOrigin: string): AndroidReleaseChannel | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    return normalizeReleaseChannel(
      localStorage.getItem(`${ANDROID_RELEASE_CHANNEL_KEY_PREFIX}${encodeURIComponent(baseOrigin)}`),
    );
  } catch {
    return undefined;
  }
}

function saveCachedReleaseChannel(baseOrigin: string, channel: AndroidReleaseChannel): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(`${ANDROID_RELEASE_CHANNEL_KEY_PREFIX}${encodeURIComponent(baseOrigin)}`, channel);
  } catch {
    // Ignore quota/storage errors.
  }
}

function inferDevChannelFromVersionOrTag(value: unknown): AndroidReleaseChannel | undefined {
  if (typeof value !== 'string') return undefined;
  return /(?:^|-)dev(?:[.-]|$)/i.test(value.trim()) ? 'dev' : undefined;
}

function detectChannelFromServerManifest(
  res: Response,
  manifest: AndroidReleaseManifestResponse,
): AndroidReleaseChannel | undefined {
  const headerChannel = typeof res.headers?.get === 'function'
    ? normalizeReleaseChannel(res.headers.get(ANDROID_RELEASE_CHANNEL_HEADER)?.trim())
    : undefined;
  if (headerChannel) return headerChannel;
  try {
    const parsedPath = new URL(manifest.variants.withFcm.downloadPath, 'https://localhost');
    const queryChannel = normalizeReleaseChannel(parsedPath.searchParams.get('channel'));
    if (queryChannel) return queryChannel;
  } catch {
    // ignore malformed path
  }
  return inferDevChannelFromVersionOrTag(manifest.tag) ?? inferDevChannelFromVersionOrTag(manifest.version);
}

async function fetchDirectFallbackManifest(
  fallbackUrl: string,
  channel: AndroidReleaseChannel | undefined,
): Promise<ParsedManifestWithOptionalRequired> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), DIRECT_MANIFEST_FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetch(fallbackUrl, {
      method: 'GET',
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const rawJson: unknown = await res.json();
    const payload = parseAndroidManifestPayload(rawJson) ?? parseR2AndroidManifestPayload(rawJson, channel);
    if (!payload) {
      throw new Error('invalid_android_manifest');
    }
    return payload;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function fetchManifestFromServer(
  baseOrigin: string,
  options?: { channel?: AndroidReleaseChannel; inferredChannel?: AndroidReleaseChannel },
): Promise<ParsedManifestWithOptionalRequired> {
  const knownChannel = options?.channel ?? readCachedReleaseChannel(baseOrigin) ?? options?.inferredChannel;
  let triedDirectUrl = '';
  if (knownChannel) {
    const directUrl = `${DIRECT_MANIFEST_BASE_URL}/${knownChannel}/android/latest.json`;
    if (isSafeFallbackManifestUrl(directUrl, baseOrigin)) {
      triedDirectUrl = directUrl;
      try {
        return await fetchDirectFallbackManifest(directUrl, knownChannel);
      } catch {
        // Direct CDN manifest unavailable or failed; fall back to the configured server endpoint.
      }
    }
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), SERVER_MANIFEST_FETCH_TIMEOUT_MS) : null;
  let fallbackUrl = '';
  let fallbackChannel: AndroidReleaseChannel | undefined;
  let serverStatus = 0;
  try {
    const manifestEndpoint = new URL(`${baseOrigin}${ANDROID_RELEASE_MANIFEST_PATH}`);
    if (options?.channel) {
      manifestEndpoint.searchParams.set('channel', options.channel);
    }
    const res = await fetch(manifestEndpoint.toString(), {
      method: 'GET',
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
    serverStatus = res.status;
    if (!res.ok) {
      if (res.status >= 500 && res.status < 600) {
        const headerChannel = typeof res.headers?.get === 'function'
          ? normalizeReleaseChannel(res.headers.get(ANDROID_RELEASE_CHANNEL_HEADER)?.trim())
          : undefined;
        fallbackChannel = headerChannel;
        try {
          const parsedBody: unknown = await res.json();
          if (parsedBody && typeof parsedBody === 'object') {
            const obj = parsedBody as Record<string, unknown>;
            if (typeof obj.fallbackManifestUrl === 'string') {
              fallbackUrl = obj.fallbackManifestUrl.trim();
            }
            const bodyChannel = normalizeReleaseChannel(obj.channel);
            if (bodyChannel) {
              fallbackChannel = bodyChannel;
            }
          }
        } catch {
          // Ignore non-JSON error payloads.
        }
        if (fallbackChannel && (!fallbackUrl || isSafeFallbackManifestUrl(fallbackUrl, baseOrigin))) {
          saveCachedReleaseChannel(baseOrigin, fallbackChannel);
        }
      }
    } else {
      const payload = parseAndroidManifestPayload(await res.json());
      if (!payload) {
        throw new Error('invalid_android_manifest');
      }
      const detectedChannel = detectChannelFromServerManifest(res, payload);
      if (detectedChannel) {
        saveCachedReleaseChannel(baseOrigin, detectedChannel);
      }
      return payload;
    }
  } finally {
    if (timer !== null) clearTimeout(timer);
  }

  if (
    serverStatus >= 500
    && serverStatus < 600
    && fallbackUrl
    && fallbackUrl !== triedDirectUrl
    && isSafeFallbackManifestUrl(fallbackUrl, baseOrigin)
  ) {
    try {
      return await fetchDirectFallbackManifest(fallbackUrl, fallbackChannel ?? knownChannel);
    } catch {
      // Fall through and surface the server 5xx error cleanly.
    }
  }
  throw new Error(`HTTP ${serverStatus}`);
}

async function resolveApkDownloadUrl(
  baseOrigin: string,
  downloadPath: string,
  flavor: AndroidFlavor,
  externalSignal: AbortSignal,
): Promise<string> {
  const directEndpoint = new URL(downloadPath, baseOrigin);
  const fallbackUrl = directEndpoint.toString();
  const resolveEndpoint = new URL(downloadPath, baseOrigin);
  resolveEndpoint.searchParams.set(CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM, CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE);

  const timeoutController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const onExternalAbort = () => timeoutController?.abort();
  if (externalSignal.aborted) {
    throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
  }
  externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  const timer = timeoutController ? setTimeout(() => timeoutController.abort(), RESOLVE_URL_TIMEOUT_MS) : null;

  try {
    const res = await fetch(resolveEndpoint.toString(), {
      method: 'GET',
      signal: timeoutController?.signal ?? externalSignal,
      headers: { accept: 'application/json' },
    });
    if (externalSignal.aborted) {
      throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    }
    const contentType = typeof res.headers?.get === 'function' ? (res.headers.get('content-type') ?? '') : '';
    if (!res.ok || (contentType && !contentType.toLowerCase().includes('json'))) {
      return fallbackUrl;
    }
    const payload = (await res.json()) as Partial<ClientDownloadResolveResponse> | null;
    if (externalSignal.aborted) {
      throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    }
    if (payload?.ok === true && payload.mode === CLIENT_DOWNLOAD_RESOLVE_MODES.REDIRECT && typeof payload.url === 'string') {
      if (!isSafeFlavorResolvedUrl(payload.url, flavor) || !isTrustedApkDownloadOrigin(payload.url, baseOrigin, flavor)) {
        throw Object.assign(new Error('flavor_mismatch'), { code: 'flavor_mismatch' });
      }
      return payload.url;
    }
    return fallbackUrl;
  } catch (err) {
    if (externalSignal.aborted) {
      throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
    }
    if (extractErrorCode(err) === 'flavor_mismatch') {
      throw err;
    }
    return fallbackUrl;
  } finally {
    externalSignal.removeEventListener('abort', onExternalAbort);
    if (timer !== null) clearTimeout(timer);
  }
}

async function ensureInstallStatusListener(plugin: AndroidApkUpdaterPlugin, runGen: number): Promise<void> {
  if (installStatusListenerHandle && installStatusListenerPlugin === plugin) {
    return;
  }
  if (installStatusListenerHandle) {
    await installStatusListenerHandle.remove().catch(() => {});
    installStatusListenerHandle = null;
    installStatusListenerPlugin = null;
  }
  try {
    const handle = await plugin.addListener('apkInstallStatusChanged', (event: AndroidApkInstallStatusEvent) => {
      if (runGen !== generation) return;
      handleNativeInstallStatusEvent(event);
    });
    if (runGen !== generation) {
      await handle.remove().catch(() => {});
      return;
    }
    installStatusListenerHandle = handle;
    installStatusListenerPlugin = plugin;
  } catch {
    // Older/minimal test mocks may only register apkDownloadProgress or return undefined.
  }
}

function currentVersionKey(): string {
  return (
    pendingRelease?.versionKey ??
    `${status.availableVersionCode ?? ''}:${status.availableVersion ?? ''}:${downloadedSha256 ?? ''}`
  );
}

function getPendingActionSessionKey(versionKey: string, sessionId: number | null): string {
  return `${versionKey}#${sessionId && sessionId > 0 ? sessionId : 'none'}`;
}

function handleNativeInstallStatusEvent(event: AndroidApkInstallStatusEvent): void {
  if (
    activeInstallSessionId !== null &&
    typeof event.sessionId === 'number' &&
    event.sessionId > 0 &&
    event.sessionId !== activeInstallSessionId
  ) {
    // Ignore stale callbacks from an earlier or superseded PackageInstaller session.
    return;
  }
  if (event.filePath && status.downloadedFilePath && event.filePath !== status.downloadedFilePath) {
    // Ignore callbacks targeting a different APK artifact than the current tracked update.
    return;
  }

  const filePath = event.filePath ?? status.downloadedFilePath;
  const versionKey = currentVersionKey();
  if (activeInstallVersionKey && activeInstallVersionKey !== versionKey) {
    return;
  }

  installLifecycleSeq += 1;
  if (activeInstallAttemptSeq > 0) {
    lastInstallEventAttemptSeq = activeInstallAttemptSeq;
    lastInstallEventStatus = event.status;
    lastInstallEventSessionId =
      typeof event.sessionId === 'number' && event.sessionId > 0 ? event.sessionId : null;
  }

  if (event.status === 'succeeded') {
    queuedFallbackForAttempt = null;
    downloadedSha256 = null;
    pendingRelease = null;
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingUserActionNeedsPresentation = false;
    pendingFallbackToForeground = false;
    setStatus({
      ...status,
      state: 'up_to_date',
      availableVersion: null,
      availableVersionCode: null,
      downloadedFilePath: null,
      progress: null,
      error: null,
      installMethod: 'package_installer',
      autoInstallDeferredReason: null,
      requiresUserConfirmation: false,
    });
    return;
  }
  if (event.status === 'pending_user_action') {
    queuedFallbackForAttempt = null;
    lastAutoConfirmAttemptToken = null;
    if (typeof event.sessionId === 'number' && event.sessionId > 0) {
      activeInstallSessionId = event.sessionId;
    }
    const sessionActionKey = getPendingActionSessionKey(versionKey, activeInstallSessionId);
    if (event.launched === true) {
      confirmedPendingActionKeys.add(sessionActionKey);
      pendingUserActionNeedsPresentation = false;
    } else {
      confirmedPendingActionKeys.delete(sessionActionKey);
      pendingUserActionNeedsPresentation = true;
    }
    setStatus({
      ...status,
      state: 'pending_user_action',
      downloadedFilePath: filePath ?? null,
      installMethod: 'package_installer',
      autoInstallDeferredReason: null,
      requiresUserConfirmation: true,
      error: null,
    });
    return;
  }
  if (event.status === 'cancelled') {
    queuedFallbackForAttempt = null;
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingUserActionNeedsPresentation = false;
    pendingFallbackToForeground = false;
    autoInstallAttemptedKeys.add(versionKey);
    // Keep verified cached APK and defer to explicit user Install Now so we never loop prompts.
    setStatus({
      ...status,
      state: 'downloaded',
      downloadedFilePath: filePath ?? null,
      installMethod: 'package_installer',
      autoInstallDeferredReason: 'manual_only',
      requiresUserConfirmation: true,
      error: null,
    });
    return;
  }
  if (event.status === 'fallback_action_view') {
    queuedFallbackForAttempt = null;
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingUserActionNeedsPresentation = false;
    pendingFallbackToForeground = false;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...status,
      state: 'downloaded',
      downloadedFilePath: filePath ?? null,
      installMethod: 'action_view',
      autoInstallDeferredReason: 'manual_only',
      requiresUserConfirmation: true,
      error: null,
    });
    return;
  }
  if (event.status === 'fallback_deferred' || (event.status === 'failed' && event.fallbackRecommended === true)) {
    activeInstallSessionId = null;
    pendingFallbackToForeground = true;
    pendingUserActionNeedsPresentation = false;
    setStatus({
      ...status,
      state: 'downloaded',
      downloadedFilePath: filePath ?? null,
      installMethod: 'action_view',
      autoInstallDeferredReason: 'foreground_required',
      requiresUserConfirmation: true,
      error: null,
    });
    if (installInFlight) {
      // Do not re-enter installDownloadedAndroidApk synchronously while installInFlight still holds the
      // PackageInstaller attempt lock; queue one unidirectional ACTION_VIEW fallback right after release.
      if (!activeAttemptPreferFallback && activeInstallAttemptSeq > 0 && filePath) {
        queuedFallbackForAttempt = {
          attemptSeq: activeInstallAttemptSeq,
          filePath,
          versionKey,
        };
      }
      return;
    }
    if (!hostInBackground && !isAndroidApkAutoInstallBlockedByForeground().blocked && filePath) {
      void consumeForegroundPendingWorkIfIdle();
    }
    return;
  }
  if (event.status === 'failed') {
    queuedFallbackForAttempt = null;
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingUserActionNeedsPresentation = false;
    pendingFallbackToForeground = false;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...status,
      state: 'error',
      downloadedFilePath: filePath ?? status.downloadedFilePath,
      installMethod: status.installMethod,
      autoInstallDeferredReason: 'manual_only',
      requiresUserConfirmation: true,
      error: event.message?.trim() || 'install_failed',
    });
  }
}

function applyRecoveredDownloadSnapshot(params: {
  baseStatus: AndroidApkUpdateStatus;
  appInfo: AndroidApkAppInfo;
  rec: AndroidApkRecoveredDownload;
  version: string;
  versionCode: number | null;
  totalBytes: number;
  versionKey: string;
  isRequired: boolean;
  runGen: number;
  preCheckVisibilitySeq: number;
  currentAutoEnabled: boolean;
}): AndroidApkUpdateStatus {
  const {
    baseStatus,
    appInfo,
    rec,
    version,
    versionCode,
    totalBytes,
    versionKey,
    isRequired,
    runGen,
    preCheckVisibilitySeq,
    currentAutoEnabled,
  } = params;

  downloadedSha256 = rec.sha256.toLowerCase();
  const recSessionId = typeof rec.sessionId === 'number' && rec.sessionId > 0 ? rec.sessionId : null;
  // Explicit visibility transitions occurring after getAppInfo() started supersede stale appInfo.isAppInForeground.
  const inBg = visibilityTransitionSeq > preCheckVisibilitySeq
    ? hostInBackground
    : (hostInBackground || appInfo.isAppInForeground === false);

  if (rec.installState === 'installing') {
    activeInstallSessionId = recSessionId;
    activeInstallVersionKey = versionKey;
    pendingFallbackToForeground = false;
    pendingUserActionNeedsPresentation = false;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...baseStatus,
      state: 'installing',
      availableVersion: version,
      availableVersionCode: versionCode,
      downloadedFilePath: rec.filePath,
      progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
      installMethod: 'package_installer',
      autoInstallDeferredReason: null,
      error: null,
      requiresUserConfirmation: false,
      requiredUpdate: isRequired,
    });
    return status;
  }

  if (rec.installState === 'cancelled') {
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingFallbackToForeground = false;
    pendingUserActionNeedsPresentation = false;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...baseStatus,
      state: 'downloaded',
      availableVersion: version,
      availableVersionCode: versionCode,
      downloadedFilePath: rec.filePath,
      progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
      installMethod: null,
      error: null,
      autoInstallDeferredReason: 'manual_only',
      requiresUserConfirmation: true,
      requiredUpdate: isRequired,
    });
    return status;
  }

  if (rec.installState === 'failed') {
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingFallbackToForeground = false;
    pendingUserActionNeedsPresentation = false;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...baseStatus,
      state: 'error',
      availableVersion: version,
      availableVersionCode: versionCode,
      downloadedFilePath: rec.filePath,
      progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
      installMethod: null,
      error: 'install_failed',
      autoInstallDeferredReason: 'manual_only',
      requiresUserConfirmation: true,
      requiredUpdate: isRequired,
    });
    return status;
  }

  if (rec.installState === 'fallback_deferred') {
    activeInstallSessionId = null;
    activeInstallVersionKey = null;
    pendingUserActionNeedsPresentation = false;
    pendingFallbackToForeground = true;
    setStatus({
      ...baseStatus,
      state: 'downloaded',
      availableVersion: version,
      availableVersionCode: versionCode,
      downloadedFilePath: rec.filePath,
      progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
      installMethod: 'action_view',
      autoInstallDeferredReason: 'foreground_required',
      error: null,
      requiresUserConfirmation: true,
      requiredUpdate: isRequired,
    });
    if (!inBg && currentAutoEnabled && !isAndroidApkAutoInstallBlockedByForeground().blocked) {
      queueMicrotask(() => {
        if (runGen === generation) {
          void consumeForegroundPendingWorkIfIdle();
        }
      });
    }
    return status;
  }

  if (rec.installState === 'pending_user_action') {
    activeInstallSessionId = recSessionId;
    activeInstallVersionKey = versionKey;
    pendingFallbackToForeground = false;
    const needsPresentation =
      typeof rec.pendingActionShown === 'boolean'
        ? !rec.pendingActionShown
        : rec.hasPendingConfirmationIntent === true;
    const sessionActionKey = getPendingActionSessionKey(versionKey, recSessionId);
    lastAutoConfirmAttemptToken = null;
    if (needsPresentation) {
      confirmedPendingActionKeys.delete(sessionActionKey);
    } else {
      confirmedPendingActionKeys.add(sessionActionKey);
    }
    pendingUserActionNeedsPresentation = needsPresentation;
    autoInstallAttemptedKeys.add(versionKey);
    setStatus({
      ...baseStatus,
      state: 'pending_user_action',
      availableVersion: version,
      availableVersionCode: versionCode,
      downloadedFilePath: rec.filePath,
      progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
      installMethod: 'package_installer',
      autoInstallDeferredReason: null,
      error: null,
      requiresUserConfirmation: true,
      requiredUpdate: isRequired,
    });
    if (needsPresentation && !inBg && !isAndroidApkAutoInstallBlockedByForeground().blocked) {
      queueMicrotask(() => {
        if (runGen === generation) {
          void consumeForegroundPendingWorkIfIdle();
        }
      });
    }
    return status;
  }

  const recState: AndroidApkUpdateState =
    rec.installState === 'permission_required' && !appInfo.canRequestPackageInstalls
      ? 'permission_required'
      : 'downloaded';
  activeInstallSessionId = null;
  activeInstallVersionKey = null;
  pendingFallbackToForeground = false;
  pendingUserActionNeedsPresentation = false;
  setStatus({
    ...baseStatus,
    state: recState,
    availableVersion: version,
    availableVersionCode: versionCode,
    downloadedFilePath: rec.filePath,
    progress: { percent: 100, loadedBytes: totalBytes, totalBytes },
    installMethod: null,
    autoInstallDeferredReason: null,
    error: null,
    requiresUserConfirmation: recState === 'permission_required',
    requiredUpdate: isRequired,
  });
  if (recState === 'downloaded' && currentAutoEnabled && !autoInstallAttemptedKeys.has(versionKey)) {
    queueMicrotask(() => {
      if (runGen === generation) {
        void installDownloadedAndroidApk({ automatic: true });
      }
    });
  }
  return status;
}

/**
 * Checks whether a newer APK exists on the configured server and automatically downloads
 * and installs updates on unmetered networks when enabled (unless Play Store-managed or metered).
 */
export async function checkForAndroidApkUpdates(
  options?: { force?: boolean; channel?: AndroidReleaseChannel; autoDownload?: boolean; required?: boolean },
): Promise<AndroidApkUpdateStatus> {
  const force = options?.force === true;
  const allowAutoDownload = options?.autoDownload !== false;
  if (options?.required === true) {
    requiredUpdateFlag = true;
  }
  const explicitChannel = normalizeReleaseChannel(options?.channel);
  const autoEnabled = isAndroidAutoUpdateEnabled();

  if (!isUpdaterPluginSupported()) {
    setStatus({ ...INITIAL_STATUS, state: 'unavailable', autoUpdateEnabled: autoEnabled });
    return status;
  }

  if (checkInFlight) {
    return checkInFlight;
  }

  if (!force) {
    if (
      status.state === 'downloading' ||
      status.state === 'downloaded' ||
      status.state === 'installing' ||
      status.state === 'pending_user_action' ||
      status.state === 'permission_required'
    ) {
      return status;
    }
    if (lastCheckedAt > 0 && Date.now() - lastCheckedAt < CHECK_THROTTLE_MS) {
      return status;
    }
  }

  const runGen = generation;
  const preCheckLifecycleSeq = installLifecycleSeq;
  const preCheckVisibilitySeq = visibilityTransitionSeq;
  checkInFlight = (async (): Promise<AndroidApkUpdateStatus> => {
    const plugin = await getUpdaterPlugin();
    if (!plugin) {
      if (runGen === generation && installLifecycleSeq === preCheckLifecycleSeq) {
        setStatus({ ...INITIAL_STATUS, state: 'unavailable', autoUpdateEnabled: isAndroidAutoUpdateEnabled() });
      }
      return status;
    }

    await ensureInstallStatusListener(plugin, runGen);

    let appInfo: AndroidApkAppInfo;
    try {
      appInfo = await plugin.getAppInfo();
    } catch (err) {
      if (runGen === generation && installLifecycleSeq === preCheckLifecycleSeq) {
        setStatus({
          ...status,
          state: 'error',
          error: extractErrorMessage(err),
          autoUpdateEnabled: isAndroidAutoUpdateEnabled(),
        });
      }
      return status;
    }

    if (runGen !== generation || installLifecycleSeq !== preCheckLifecycleSeq) return status;
    if (appInfo.isPlayStoreManaged === true || !isAndroidFlavor(appInfo.flavor)) {
      pendingRelease = null;
      downloadedSha256 = null;
      setStatus({ ...INITIAL_STATUS, state: 'unavailable', autoUpdateEnabled: isAndroidAutoUpdateEnabled() });
      return status;
    }

    const metered = isAndroidConnectionMetered(appInfo);
    const buildLiveBaseStatus = (): AndroidApkUpdateStatus => ({
      ...status,
      currentVersionCode: Number.isSafeInteger(appInfo.versionCode) ? appInfo.versionCode : null,
      currentVersionName: typeof appInfo.versionName === 'string' ? appInfo.versionName : null,
      flavor: appInfo.flavor,
      error: null,
      autoUpdateEnabled: isAndroidAutoUpdateEnabled(),
      isMeteredConnection: metered,
      requiredUpdate: requiredUpdateFlag,
    });
    setStatus({ ...buildLiveBaseStatus(), state: 'checking' });

    let manifest: ParsedManifestWithOptionalRequired;
    let baseOrigin: string;
    try {
      const configuredServerUrl = await getServerUrl();
      baseOrigin = normalizeHttpOrigin(configuredServerUrl) ?? resolveDownloadOrigin();
      manifest = await fetchManifestFromServer(baseOrigin, {
        channel: explicitChannel,
        inferredChannel: inferDevChannelFromVersionOrTag(appInfo.versionName),
      });
    } catch (err) {
      if (runGen === generation && installLifecycleSeq === preCheckLifecycleSeq) {
        lastCheckedAt = Date.now();
        // Preserve already-verified downloaded APK and exact install state across offline manifest check errors.
        if (appInfo.recoveredDownload && appInfo.recoveredDownload.filePath) {
          const rec = appInfo.recoveredDownload;
          const versionKey = `${rec.versionCode ?? ''}:${rec.version ?? ''}:${rec.sha256.toLowerCase()}`;
          return applyRecoveredDownloadSnapshot({
            baseStatus: buildLiveBaseStatus(),
            appInfo,
            rec,
            version: rec.version,
            versionCode: Number.isSafeInteger(rec.versionCode) ? rec.versionCode : null,
            totalBytes: rec.sizeBytes,
            versionKey,
            isRequired: requiredUpdateFlag,
            runGen,
            preCheckVisibilitySeq,
            currentAutoEnabled: isAndroidAutoUpdateEnabled(),
          });
        }
        setStatus({
          ...buildLiveBaseStatus(),
          state: 'error',
          error: extractErrorMessage(err),
        });
      }
      return status;
    }

    if (runGen !== generation || installLifecycleSeq !== preCheckLifecycleSeq) return status;
    lastCheckedAt = Date.now();
    const baseStatus = buildLiveBaseStatus();
    const currentAutoEnabled = baseStatus.autoUpdateEnabled;

    // Strict flavor isolation: never cross-select withFcm onto withoutFcm or vice versa.
    const variant = appInfo.flavor === ANDROID_FLAVORS.WITH_FCM
      ? manifest.variants.withFcm
      : manifest.variants.withoutFcm;

    const updateAvailable = isAndroidApkUpdateAvailable({
      currentVersionCode: appInfo.versionCode,
      currentVersionName: appInfo.versionName,
      remoteVersionCode: manifest.versionCode,
      remoteVersionName: manifest.version,
    });

    if (!updateAvailable) {
      downloadedSha256 = null;
      pendingRelease = null;
      setStatus({
        ...baseStatus,
        state: 'up_to_date',
        availableVersion: null,
        availableVersionCode: null,
        downloadedFilePath: null,
        progress: null,
        error: null,
        installMethod: null,
        autoInstallDeferredReason: null,
        requiresUserConfirmation: false,
      });
      return status;
    }

    if (
      !isExpectedFlavorDownloadPath(variant.downloadPath, appInfo.flavor, baseOrigin) ||
      !isTrustedApkDownloadOrigin(new URL(variant.downloadPath, baseOrigin).toString(), baseOrigin)
    ) {
      pendingRelease = null;
      setStatus({
        ...baseStatus,
        state: 'error',
        availableVersion: manifest.version,
        availableVersionCode: manifest.versionCode ?? null,
        downloadedFilePath: null,
        progress: null,
        error: 'flavor_mismatch',
      });
      return status;
    }

    const versionKey = `${manifest.versionCode ?? ''}:${manifest.version}:${variant.sha256}`;
    const isRequired = requiredUpdateFlag || manifest.required === true;
    pendingRelease = {
      baseOrigin,
      flavor: appInfo.flavor,
      version: manifest.version,
      versionCode: manifest.versionCode ?? null,
      variant,
      versionKey,
      required: isRequired,
    };

    // Recover existing verified APK across process restart or kill before initiating another download.
    if (
      appInfo.recoveredDownload &&
      appInfo.recoveredDownload.filePath &&
      appInfo.recoveredDownload.sha256.toLowerCase() === variant.sha256.toLowerCase()
    ) {
      return applyRecoveredDownloadSnapshot({
        baseStatus,
        appInfo,
        rec: appInfo.recoveredDownload,
        version: manifest.version,
        versionCode: manifest.versionCode ?? null,
        totalBytes: variant.sizeBytes,
        versionKey,
        isRequired,
        runGen,
        preCheckVisibilitySeq,
        currentAutoEnabled,
      });
    }

    if (
      status.downloadedFilePath &&
      downloadedSha256 === variant.sha256 &&
      (status.state === 'downloaded' ||
        status.state === 'installing' ||
        status.state === 'permission_required' ||
        status.state === 'pending_user_action' ||
        (status.state === 'error' && status.autoInstallDeferredReason === 'manual_only'))
    ) {
      return status;
    }

    const cancelledKey = readCancelledAutoDownloadKey();
    const isCancelledVersion = cancelledKey === versionKey;
    if (cancelledKey && cancelledKey !== versionKey) {
      // Server published a newer versionKey -> clear older cancellation block cleanly.
      writeCancelledAutoDownloadKey(null);
    }

    const willAutoDownload =
      allowAutoDownload &&
      currentAutoEnabled &&
      !metered &&
      !autoDownloadAttemptedKeys.has(versionKey) &&
      !isCancelledVersion;

    setStatus({
      ...baseStatus,
      state: 'available',
      availableVersion: manifest.version,
      availableVersionCode: manifest.versionCode ?? null,
      downloadedFilePath: null,
      progress: null,
      error: null,
      autoInstallDeferredReason: isCancelledVersion || !currentAutoEnabled ? 'manual_only' : (metered ? 'metered' : null),
      requiredUpdate: isRequired,
    });

    if (willAutoDownload) {
      autoDownloadAttemptedKeys.add(versionKey);
      queueMicrotask(() => {
        if (
          runGen === generation &&
          status.state === 'available' &&
          readCancelledAutoDownloadKey() !== versionKey
        ) {
          void startAndroidApkDownload({ automatic: true });
        }
      });
    }

    return status;
  })().finally(() => {
    checkInFlight = null;
  });

  return checkInFlight;
}

/**
 * Starts downloading the available APK update and triggers automatic installation
 * once verified (respecting foreground activity guardrails).
 */
export async function startAndroidApkDownload(
  options?: { automatic?: boolean },
): Promise<AndroidApkUpdateStatus> {
  if (!isUpdaterPluginSupported()) {
    return status;
  }

  const isAutomatic = options?.automatic === true;
  if (downloadInFlight) {
    return downloadInFlight;
  }

  const runGen = generation;
  const runPromise = (async (): Promise<AndroidApkUpdateStatus> => {
    if (!pendingRelease) {
      const checked = await checkForAndroidApkUpdates({ force: true, autoDownload: false });
      if (runGen !== generation) return status;
      if (checked.state !== 'available' || !pendingRelease) {
        return checked;
      }
    }

    const release = pendingRelease;
    if (isAutomatic && readCancelledAutoDownloadKey() === release.versionKey) {
      setStatus({
        ...status,
        state: 'available',
        autoInstallDeferredReason: 'manual_only',
      });
      return status;
    }
    if (!isAutomatic) {
      // Explicit user manual download/retry clears cancellation suppression for this version.
      autoDownloadAttemptedKeys.delete(release.versionKey);
      if (readCancelledAutoDownloadKey() === release.versionKey) {
        writeCancelledAutoDownloadKey(null);
      }
    }

    const plugin = await getUpdaterPlugin();
    if (runGen !== generation) return status;
    if (!plugin) {
      setStatus({ ...INITIAL_STATUS, state: 'unavailable', autoUpdateEnabled: isAndroidAutoUpdateEnabled() });
      return status;
    }

    await ensureInstallStatusListener(plugin, runGen);
    if (runGen !== generation) return status;

    let appInfo: AndroidApkAppInfo | null = null;
    try {
      appInfo = await plugin.getAppInfo();
      if (runGen !== generation) return status;
      if (appInfo.isPlayStoreManaged === true) {
        setStatus({ ...INITIAL_STATUS, state: 'unavailable', autoUpdateEnabled: isAndroidAutoUpdateEnabled() });
        return status;
      }
    } catch {
      if (isAutomatic) {
        autoDownloadAttemptedKeys.delete(release.versionKey);
        setStatus({
          ...status,
          state: 'available',
          isMeteredConnection: true,
          autoUpdateEnabled: isAndroidAutoUpdateEnabled(),
          autoInstallDeferredReason: 'metered',
        });
        return status;
      }
    }

    const metered = isAndroidConnectionMetered(appInfo);
    if (isAutomatic && (metered || !isAndroidAutoUpdateEnabled())) {
      if (metered) {
        autoDownloadAttemptedKeys.delete(release.versionKey);
      }
      setStatus({
        ...status,
        state: 'available',
        isMeteredConnection: metered,
        autoUpdateEnabled: isAndroidAutoUpdateEnabled(),
        autoInstallDeferredReason: metered ? 'metered' : 'manual_only',
      });
      return status;
    }

    if (
      !isExpectedFlavorDownloadPath(release.variant.downloadPath, release.flavor, release.baseOrigin) ||
      !isTrustedApkDownloadOrigin(
        new URL(release.variant.downloadPath, release.baseOrigin).toString(),
        release.baseOrigin,
        release.flavor,
      )
    ) {
      setStatus({
        ...status,
        state: 'error',
        downloadedFilePath: null,
        progress: null,
        error: 'flavor_mismatch',
      });
      return status;
    }

    if (activeResolveAbortController) {
      activeResolveAbortController.abort();
      activeResolveAbortController = null;
    }

    const requestId = ++downloadRequestSeq;
    activeDownloadRequestId = requestId;
    activeDownloadIsAutomatic = isAutomatic;
    activeDownloadVersionKey = release.versionKey;
    const resolveController = typeof AbortController !== 'undefined'
      ? new AbortController()
      : ({
          signal: {
            aborted: false,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as AbortSignal,
          abort() {
            (this.signal as { aborted: boolean }).aborted = true;
          },
        } as AbortController);
    activeResolveAbortController = resolveController;

    const isStaleOrCancelled = (): boolean =>
      runGen !== generation || requestId !== activeDownloadRequestId || resolveController.signal.aborted;

    installLifecycleSeq += 1;
    setStatus({
      ...status,
      state: 'downloading',
      availableVersion: release.version,
      availableVersionCode: release.versionCode,
      downloadedFilePath: null,
      progress: { percent: 0, loadedBytes: 0, totalBytes: release.variant.sizeBytes },
      error: null,
      isMeteredConnection: metered,
      autoInstallDeferredReason: null,
    });

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    let downloadedOk = false;
    try {
      const downloadUrl = await resolveApkDownloadUrl(
        release.baseOrigin,
        release.variant.downloadPath,
        release.flavor,
        resolveController.signal,
      );
      if (isStaleOrCancelled()) {
        return status;
      }

      if (
        !isSafeFlavorResolvedUrl(downloadUrl, release.flavor) ||
        !isTrustedApkDownloadOrigin(downloadUrl, release.baseOrigin, release.flavor)
      ) {
        throw Object.assign(new Error('flavor_mismatch'), { code: 'flavor_mismatch' });
      }

      // Re-check network eligibility right before native download after async URL resolution.
      if (isAutomatic) {
        const freshAppInfo = await plugin.getAppInfo().catch(() => null);
        if (isStaleOrCancelled()) {
          return status;
        }
        if (isAndroidConnectionMetered(freshAppInfo ?? appInfo) || !isAndroidAutoUpdateEnabled()) {
          const reason = isAndroidConnectionMetered(freshAppInfo ?? appInfo) ? 'metered' : 'manual_only';
          if (reason === 'metered') {
            autoDownloadAttemptedKeys.delete(release.versionKey);
          }
          setStatus({
            ...status,
            state: 'available',
            availableVersion: release.version,
            availableVersionCode: release.versionCode,
            downloadedFilePath: null,
            progress: null,
            error: null,
            isMeteredConnection: reason === 'metered',
            autoInstallDeferredReason: reason,
          });
          return status;
        }
      }

      listenerHandle = await plugin.addListener('apkDownloadProgress', (progress) => {
        if (isStaleOrCancelled() || status.state !== 'downloading') return;
        const totalBytes = progress.totalBytes > 0 ? progress.totalBytes : release.variant.sizeBytes;
        const loadedBytes = Math.max(0, progress.loadedBytes);
        const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
        setStatus({
          ...status,
          progress: { percent, loadedBytes, totalBytes },
        });
      });

      if (isStaleOrCancelled()) {
        return status;
      }

      const downloaded = await plugin.downloadApk({
        url: downloadUrl,
        expectedSha256: release.variant.sha256,
        expectedSizeBytes: release.variant.sizeBytes,
        version: release.version,
        expectedServerOrigin: release.baseOrigin,
        automatic: isAutomatic,
      });

      if (isStaleOrCancelled()) {
        return status;
      }

      if (!downloaded?.filePath || downloaded.sha256.toLowerCase() !== release.variant.sha256.toLowerCase()) {
        throw new Error('sha256_mismatch');
      }

      downloadedSha256 = downloaded.sha256.toLowerCase();
      downloadedOk = true;
      installLifecycleSeq += 1;
      setStatus({
        ...status,
        state: 'downloaded',
        availableVersion: release.version,
        availableVersionCode: release.versionCode,
        downloadedFilePath: downloaded.filePath,
        progress: { percent: 100, loadedBytes: release.variant.sizeBytes, totalBytes: release.variant.sizeBytes },
        error: null,
        autoInstallDeferredReason: null,
      });
    } catch (err) {
      if (isStaleOrCancelled()) {
        return status;
      }
      activeDownloadRequestId = 0;
      const code = extractErrorCode(err);
      const msg = extractErrorMessage(err);
      if (code === 'metered_network' || msg.toLowerCase().includes('metered_network')) {
        autoDownloadAttemptedKeys.delete(release.versionKey);
        setStatus({
          ...status,
          state: 'available',
          availableVersion: release.version,
          availableVersionCode: release.versionCode,
          downloadedFilePath: null,
          progress: null,
          error: null,
          isMeteredConnection: true,
          autoInstallDeferredReason: 'metered',
        });
      } else if (code === 'cancelled' || msg.toLowerCase().includes('cancelled')) {
        if (status.state === 'downloading') {
          setStatus({
            ...status,
            state: 'available',
            availableVersion: release.version,
            availableVersionCode: release.versionCode,
            downloadedFilePath: null,
            progress: null,
            error: null,
            autoInstallDeferredReason: 'manual_only',
          });
        }
      } else {
        setStatus({
          ...status,
          state: 'error',
          availableVersion: release.version,
          availableVersionCode: release.versionCode,
          downloadedFilePath: null,
          progress: null,
          error: msg,
        });
      }
    } finally {
      if (activeDownloadRequestId === requestId) {
        activeDownloadRequestId = 0;
      }
      activeDownloadIsAutomatic = false;
      activeDownloadVersionKey = null;
      if (activeResolveAbortController === resolveController) {
        activeResolveAbortController = null;
      }
      if (listenerHandle) {
        await listenerHandle.remove().catch(() => {});
      }
    }

    // All post-download automatic installs honor foreground busy guardrails (even after manual Download click).
    if (downloadedOk && status.state === 'downloaded' && status.downloadedFilePath) {
      if (!isAutomatic || isAndroidAutoUpdateEnabled()) {
        await installDownloadedAndroidApk({ automatic: true });
      }
    }

    return status;
  })().finally(() => {
    if (downloadInFlight === runPromise) {
      downloadInFlight = null;
    }
  });

  downloadInFlight = runPromise;
  return runPromise;
}

export async function cancelAndroidApkDownload(): Promise<void> {
  const cancelGen = generation;
  const cancelledKey =
    activeDownloadVersionKey ??
    pendingRelease?.versionKey ??
    (status.availableVersionCode || status.availableVersion ? currentVersionKey() : null);
  if (cancelledKey) {
    autoDownloadAttemptedKeys.add(cancelledKey);
    writeCancelledAutoDownloadKey(cancelledKey);
  }
  installLifecycleSeq += 1;
  downloadRequestSeq += 1;
  activeDownloadRequestId = 0;
  activeDownloadIsAutomatic = false;
  activeDownloadVersionKey = null;
  downloadInFlight = null;
  if (activeResolveAbortController) {
    activeResolveAbortController.abort();
    activeResolveAbortController = null;
  }
  if (status.state === 'downloading') {
    setStatus({
      ...status,
      state: pendingRelease ? 'available' : 'idle',
      downloadedFilePath: null,
      progress: null,
      error: null,
      autoInstallDeferredReason: 'manual_only',
    });
  }
  const plugin = await getUpdaterPlugin();
  if (plugin) {
    try {
      await plugin.cancelDownload();
    } catch {
      // Best-effort cancellation of native transfer.
    }
  }
  if (cancelGen === generation && activeDownloadRequestId === 0 && status.state === 'downloading') {
    setStatus({
      ...status,
      state: pendingRelease ? 'available' : 'idle',
      downloadedFilePath: null,
      progress: null,
      error: null,
      autoInstallDeferredReason: 'manual_only',
    });
  }
}

export async function installDownloadedAndroidApk(
  options?: { automatic?: boolean; preferFallback?: boolean; openSettingsOnMissing?: boolean },
): Promise<'installer_launched' | 'session_committed' | 'permission_required' | 'deferred_to_foreground' | 'failed'> {
  const filePath = status.downloadedFilePath;
  if (!filePath) return 'failed';
  if (installInFlight) return installInFlight;

  const isAutomatic = options?.automatic === true;
  const preferFallback = options?.preferFallback === true;
  const versionKey = currentVersionKey();

  if (isAutomatic) {
    const fgCheck = isAndroidApkAutoInstallBlockedByForeground();
    if (fgCheck.blocked) {
      if (preferFallback || pendingFallbackToForeground || status.installMethod === 'action_view') {
        pendingFallbackToForeground = true;
        setStatus({
          ...status,
          state: 'downloaded',
          installMethod: 'action_view',
          autoInstallDeferredReason: 'foreground_required',
          requiresUserConfirmation: true,
          error: null,
        });
      } else {
        setStatus({
          ...status,
          state: 'downloaded',
          autoInstallDeferredReason: 'busy',
          error: null,
        });
      }
      return 'failed';
    }
    if (autoInstallAttemptedKeys.has(versionKey) && !preferFallback) {
      return 'failed';
    }
  }

  // Claim single-flight synchronously BEFORE any await so concurrent lifecycle handlers cannot race.
  const runGen = generation;
  const attemptSeq = ++installAttemptSeq;
  activeInstallAttemptSeq = attemptSeq;
  activeAttemptPreferFallback = preferFallback;
  lastInstallEventAttemptSeq = 0;
  lastInstallEventStatus = null;
  lastInstallEventSessionId = null;
  queuedFallbackForAttempt = null;
  activeInstallSessionId = null;
  confirmedPendingActionKeys.delete(getPendingActionSessionKey(versionKey, null));
  installLifecycleSeq += 1;
  autoInstallAttemptedKeys.add(versionKey);
  activeInstallVersionKey = versionKey;

  const runInstallPromise = (async (): Promise<
    'installer_launched' | 'session_committed' | 'permission_required' | 'deferred_to_foreground' | 'failed'
  > => {
    const consumeQueuedFallbackAfterAttempt = async (): Promise<
      'installer_launched' | 'session_committed' | 'permission_required' | 'deferred_to_foreground' | 'failed' | null
    > => {
      const queued = queuedFallbackForAttempt;
      if (!queued || queued.attemptSeq !== attemptSeq) {
        return null;
      }
      queuedFallbackForAttempt = null;
      if (
        runGen !== generation ||
        preferFallback ||
        status.downloadedFilePath !== queued.filePath ||
        status.state !== 'downloaded' ||
        status.autoInstallDeferredReason !== 'foreground_required'
      ) {
        return null;
      }
      if (!hostInBackground && (!isAutomatic || !isAndroidApkAutoInstallBlockedByForeground().blocked)) {
        if (installInFlight === runInstallPromise) {
          installInFlight = null;
        }
        pendingFallbackToForeground = false;
        return installDownloadedAndroidApk({ automatic: isAutomatic, preferFallback: true });
      }
      pendingFallbackToForeground = true;
      return 'deferred_to_foreground';
    };

    const plugin = await getUpdaterPlugin();
    if (!plugin || runGen !== generation) return 'failed';

    await ensureInstallStatusListener(plugin, runGen);
    if (runGen !== generation) return 'failed';

    const openSettingsOnMissing =
      options?.openSettingsOnMissing !== undefined
        ? options.openSettingsOnMissing
        : !isAutomatic;

    // On automatic checks, avoid looping Settings if unknown-apps permission was already prompted once.
    if (isAutomatic && permissionPromptedKeys.has(versionKey)) {
      try {
        const info = await plugin.getAppInfo();
        if (!info.canRequestPackageInstalls) {
          installLifecycleSeq += 1;
          setStatus({
            ...status,
            state: 'permission_required',
            requiresUserConfirmation: true,
            error: null,
          });
          return 'permission_required';
        }
      } catch {
        // Proceed cleanly to install call.
      }
    }

    try {
      const res = await plugin.installDownloadedApk({
        filePath,
        ...(preferFallback ? { preferFallback: true } : {}),
        openSettingsOnMissing,
      });
      if (runGen !== generation) return 'failed';

      const earlyEventArrived =
        lastInstallEventAttemptSeq === attemptSeq &&
        lastInstallEventStatus !== null &&
        (lastInstallEventSessionId === null ||
          typeof res.sessionId !== 'number' ||
          res.sessionId <= 0 ||
          lastInstallEventSessionId === res.sessionId);

      if (res.status === 'permission_required') {
        if (!earlyEventArrived) {
          installLifecycleSeq += 1;
          permissionPromptedKeys.add(versionKey);
          setStatus({
            ...status,
            state: 'permission_required',
            requiresUserConfirmation: true,
            error: null,
          });
        }
        return 'permission_required';
      }

      if (res.status === 'deferred_to_foreground') {
        if (!earlyEventArrived) {
          installLifecycleSeq += 1;
          pendingFallbackToForeground = true;
          setStatus({
            ...status,
            state: 'downloaded',
            installMethod: res.method ?? 'action_view',
            autoInstallDeferredReason: 'foreground_required',
            requiresUserConfirmation: true,
            error: null,
          });
        }
        return 'deferred_to_foreground';
      }

      if (res.status === 'session_committed') {
        if (earlyEventArrived) {
          const fallbackOutcome = await consumeQueuedFallbackAfterAttempt();
          if (fallbackOutcome !== null) {
            return fallbackOutcome;
          }
          // Callback (pending_user_action / succeeded / cancelled / failed / fallback_*) already
          // settled this attempt before session_committed resolved; never overwrite newer live state.
          if (
            lastInstallEventStatus === 'pending_user_action' &&
            typeof res.sessionId === 'number' &&
            res.sessionId > 0 &&
            activeInstallSessionId === null
          ) {
            activeInstallSessionId = res.sessionId;
          }
          return 'session_committed';
        }
        if (typeof res.sessionId === 'number' && res.sessionId > 0) {
          activeInstallSessionId = res.sessionId;
        }
        installLifecycleSeq += 1;
        pendingFallbackToForeground = false;
        pendingUserActionNeedsPresentation = false;
        setStatus({
          ...status,
          state: 'installing',
          installMethod: 'package_installer',
          autoInstallDeferredReason: null,
          requiresUserConfirmation: false,
          error: null,
        });
        return 'session_committed';
      }

      const fallbackOutcome = await consumeQueuedFallbackAfterAttempt();
      if (fallbackOutcome !== null) {
        return fallbackOutcome;
      }
      if (!earlyEventArrived) {
        installLifecycleSeq += 1;
        pendingFallbackToForeground = false;
        pendingUserActionNeedsPresentation = false;
        setStatus({
          ...status,
          state: 'downloaded',
          installMethod: res.method ?? 'action_view',
          autoInstallDeferredReason: 'manual_only',
          requiresUserConfirmation: res.requiresUserAction !== false,
          error: null,
        });
      }
      return 'installer_launched';
    } catch (err) {
      if (runGen !== generation) return 'failed';
      const fallbackOutcome = await consumeQueuedFallbackAfterAttempt();
      if (fallbackOutcome !== null) {
        return fallbackOutcome;
      }
      const earlyEventArrived =
        lastInstallEventAttemptSeq === attemptSeq && lastInstallEventStatus !== null;
      if (earlyEventArrived) {
        return 'failed';
      }
      installLifecycleSeq += 1;
      const code = extractErrorCode(err);
      const invalidArtifact =
        code === 'unverified_apk' ||
        code === 'file_not_found' ||
        code === 'sha256_mismatch' ||
        code === 'version_downgrade' ||
        code === 'signature_mismatch' ||
        code === 'flavor_mismatch';
      if (invalidArtifact) {
        downloadedSha256 = null;
        activeInstallSessionId = null;
      }
      setStatus({
        ...status,
        state: 'error',
        downloadedFilePath: invalidArtifact ? null : filePath,
        autoInstallDeferredReason: 'manual_only',
        error: extractErrorMessage(err),
      });
      return 'failed';
    }
  })().finally(() => {
    if (installInFlight === runInstallPromise) {
      installInFlight = null;
    }
  });

  installInFlight = runInstallPromise;
  return runInstallPromise;
}

async function executeConfirmPendingAction(options: { automatic: boolean }): Promise<boolean> {
  const automatic = options.automatic;
  const versionKey = currentVersionKey();
  const capturedSessionId = activeInstallSessionId;
  const sessionActionKey = getPendingActionSessionKey(versionKey, capturedSessionId);

  if (confirmInFlight && confirmInFlightKey === sessionActionKey) {
    return confirmInFlight;
  }

  if (automatic) {
    if (hostInBackground) return false;
    if (status.state !== 'pending_user_action' || !status.downloadedFilePath) return false;
    if (!pendingUserActionNeedsPresentation || confirmedPendingActionKeys.has(sessionActionKey)) {
      return false;
    }
    const attemptToken = `${sessionActionKey}@${visibilityTransitionSeq}`;
    if (lastAutoConfirmAttemptToken === attemptToken) {
      return false;
    }
    if (isAndroidApkAutoInstallBlockedByForeground().blocked) {
      return false;
    }
    lastAutoConfirmAttemptToken = attemptToken;
  }

  const runGen = generation;
  const capturedLifecycleSeq = installLifecycleSeq;
  const capturedFilePath = status.downloadedFilePath;
  confirmInFlightKey = sessionActionKey;

  const isSameOpenPendingConfirmation = (): boolean =>
    runGen === generation &&
    installLifecycleSeq === capturedLifecycleSeq &&
    status.state === 'pending_user_action' &&
    currentVersionKey() === versionKey &&
    status.downloadedFilePath === capturedFilePath &&
    activeInstallSessionId === capturedSessionId;

  const runConfirm = (async (): Promise<boolean> => {
    const plugin = await getUpdaterPlugin();
    if (!plugin || !isSameOpenPendingConfirmation()) return false;
    const filePath = capturedFilePath ?? undefined;

    if (typeof plugin.confirmPendingUserAction === 'function') {
      let confirmErrorCode = '';
      let confirmErrorMsg = '';
      let confirmThrew = false;
      try {
        const res = await plugin.confirmPendingUserAction(filePath ? { filePath } : undefined);
        if (!isSameOpenPendingConfirmation()) return false;
        if (res?.status === 'permission_required') {
          installLifecycleSeq += 1;
          autoInstallAttemptedKeys.add(versionKey);
          permissionPromptedKeys.add(versionKey);
          pendingUserActionNeedsPresentation = false;
          setStatus({
            ...status,
            state: 'permission_required',
            requiresUserConfirmation: true,
            error: null,
          });
          return false;
        }
        if (res?.status === 'confirmation_launched') {
          installLifecycleSeq += 1;
          autoInstallAttemptedKeys.add(versionKey);
          confirmedPendingActionKeys.add(sessionActionKey);
          pendingUserActionNeedsPresentation = false;
          setStatus({
            ...status,
            state: 'pending_user_action',
            installMethod: res.method ?? 'package_installer',
            requiresUserConfirmation: true,
            error: null,
          });
          return true;
        }
      } catch (err) {
        confirmThrew = true;
        confirmErrorCode = extractErrorCode(err).toLowerCase();
        confirmErrorMsg = extractErrorMessage(err).toLowerCase();
        if (!isSameOpenPendingConfirmation()) return false;
      }

      if (
        confirmThrew &&
        (confirmErrorCode === 'foreground_required' || confirmErrorMsg.includes('foreground_required'))
      ) {
        // Native declined before showing confirmation because host backgrounded or activity wasn't foreground.
        // Preserve unshown pending_user_action state for the next valid foreground resume instead of dropping it.
        confirmedPendingActionKeys.delete(sessionActionKey);
        pendingUserActionNeedsPresentation = true;
        return false;
      }
    }

    if (!isSameOpenPendingConfirmation()) return false;
    const blockedBusy = automatic && isAndroidApkAutoInstallBlockedByForeground().blocked;
    if (hostInBackground || blockedBusy) {
      // Confirmation action expired/unavailable and now needs foreground-only ACTION_VIEW fallback:
      // convert cleanly into foreground_required + pendingFallbackToForeground=true so background
      // transitions never run PackageInstaller and the next idle foreground runs preferFallback=true once.
      installLifecycleSeq += 1;
      autoInstallAttemptedKeys.add(versionKey);
      confirmedPendingActionKeys.add(sessionActionKey);
      pendingUserActionNeedsPresentation = false;
      pendingFallbackToForeground = true;
      setStatus({
        ...status,
        state: 'downloaded',
        installMethod: 'action_view',
        autoInstallDeferredReason: 'foreground_required',
        requiresUserConfirmation: true,
        error: null,
      });
      return false;
    }

    autoInstallAttemptedKeys.add(versionKey);
    confirmedPendingActionKeys.add(sessionActionKey);
    pendingUserActionNeedsPresentation = false;
    const outcome = await installDownloadedAndroidApk({ automatic, preferFallback: true });
    return outcome === 'installer_launched' || outcome === 'session_committed';
  })().finally(() => {
    if (confirmInFlight === runConfirm) {
      confirmInFlight = null;
      confirmInFlightKey = null;
    }
  });

  confirmInFlight = runConfirm;
  return runConfirm;
}

export async function confirmPendingAndroidApkInstall(): Promise<boolean> {
  return executeConfirmPendingAction({ automatic: false });
}

export async function handleAndroidApkBackgroundTransition(): Promise<void> {
  hostInBackground = true;
  visibilityTransitionSeq += 1;
  if (!isUpdaterPluginSupported()) return;
  if (status.state === 'downloaded' && status.downloadedFilePath && isAndroidAutoUpdateEnabled()) {
    const versionKey = currentVersionKey();
    if (status.autoInstallDeferredReason === 'busy') {
      autoInstallAttemptedKeys.delete(versionKey);
    }
    if (
      status.autoInstallDeferredReason === 'manual_only' ||
      status.autoInstallDeferredReason === 'foreground_required' ||
      pendingFallbackToForeground
    ) {
      return;
    }
    await installDownloadedAndroidApk({ automatic: true });
  }
}

async function consumeForegroundPendingWorkIfIdle(): Promise<boolean> {
  if (hostInBackground || !isUpdaterPluginSupported()) return false;

  if (status.state === 'pending_user_action' && status.downloadedFilePath) {
    return executeConfirmPendingAction({ automatic: true });
  }

  if (status.state === 'downloaded' && status.downloadedFilePath && isAndroidAutoUpdateEnabled()) {
    const versionKey = currentVersionKey();
    if (status.autoInstallDeferredReason === 'foreground_required' || pendingFallbackToForeground) {
      if (fallbackConsumeInFlight) {
        return fallbackConsumeInFlight;
      }
      if (!isAndroidApkAutoInstallBlockedByForeground().blocked) {
        pendingFallbackToForeground = false;
        autoInstallAttemptedKeys.delete(versionKey);
        const runFallback = installDownloadedAndroidApk({ automatic: true, preferFallback: true })
          .then((outcome) => outcome === 'installer_launched' || outcome === 'session_committed')
          .finally(() => {
            if (fallbackConsumeInFlight === runFallback) {
              fallbackConsumeInFlight = null;
            }
          });
        fallbackConsumeInFlight = runFallback;
        return runFallback;
      }
      return false;
    }
    if (status.autoInstallDeferredReason === 'busy') {
      if (!isAndroidApkAutoInstallBlockedByForeground().blocked) {
        autoInstallAttemptedKeys.delete(versionKey);
        const outcome = await installDownloadedAndroidApk({ automatic: true });
        return outcome === 'installer_launched' || outcome === 'session_committed';
      }
      return false;
    }
  }
  return false;
}

/**
 * Handles Capacitor foreground resume:
 * - Recovers pending PackageInstaller user confirmation once in foreground (avoiding Android 14+ BAL block).
 * - Recovers deferred ACTION_VIEW fallback once in foreground when safe (avoiding Android 14+ BAL block).
 * - If returning from install-permission Settings with permission now granted, transitions to downloaded
 *   and auto-triggers installation once (without looping if still ungranted).
 * - Otherwise performs a throttled update check / auto-download cycle, then re-consumes any recovered pending work.
 */
export async function handleAndroidApkForegroundResume(): Promise<void> {
  hostInBackground = false;
  visibilityTransitionSeq += 1;
  if (!isUpdaterPluginSupported()) return;

  if (await consumeForegroundPendingWorkIfIdle()) {
    return;
  }

  if (status.state === 'permission_required' && status.downloadedFilePath) {
    const plugin = await getUpdaterPlugin();
    if (!plugin) return;
    const prePermRunGen = generation;
    const prePermLifecycleSeq = installLifecycleSeq;
    const prePermFilePath = status.downloadedFilePath;
    try {
      const info = await plugin.getAppInfo();
      if (
        prePermRunGen !== generation ||
        prePermLifecycleSeq !== installLifecycleSeq ||
        status.state !== 'permission_required' ||
        status.downloadedFilePath !== prePermFilePath
      ) {
        return;
      }
      if (info.canRequestPackageInstalls) {
        installLifecycleSeq += 1;
        setStatus({ ...status, state: 'downloaded', requiresUserConfirmation: false, error: null });
        if (isAndroidAutoUpdateEnabled()) {
          const versionKey = currentVersionKey();
          autoInstallAttemptedKeys.delete(versionKey);
          await installDownloadedAndroidApk({ automatic: true });
        }
      }
    } catch {
      // Keep waiting in permission_required state without opening Settings again.
    }
    return;
  }

  await checkForAndroidApkUpdates();
  await consumeForegroundPendingWorkIfIdle();
}

export function startAndroidApkUpdateMonitoring(): () => void {
  if (!isUpdaterPluginSupported()) {
    return () => {};
  }

  let disposed = false;
  let appListenerHandle: { remove: () => Promise<void> } | null = null;
  const conn = getNavigatorConnection();
  const onConnectionChange = async () => {
    if (disposed) return;
    const plugin = await getUpdaterPlugin().catch(() => null);
    if (disposed) return;
    const appInfo = plugin ? await plugin.getAppInfo().catch(() => null) : null;
    if (disposed) return;

    const metered = isAndroidConnectionMetered(appInfo);
    if (metered && status.state === 'downloading' && activeDownloadIsAutomatic) {
      const versionKey = activeDownloadVersionKey ?? pendingRelease?.versionKey;
      if (versionKey) {
        autoDownloadAttemptedKeys.delete(versionKey);
      }
      activeDownloadRequestId = 0;
      activeDownloadIsAutomatic = false;
      activeDownloadVersionKey = null;
      downloadInFlight = null;
      if (activeResolveAbortController) {
        activeResolveAbortController.abort();
        activeResolveAbortController = null;
      }
      if (plugin) {
        void plugin.cancelDownload().catch(() => {});
      }
      setStatus({
        ...status,
        state: pendingRelease ? 'available' : 'idle',
        downloadedFilePath: null,
        progress: null,
        error: null,
        isMeteredConnection: true,
        autoInstallDeferredReason: 'metered',
      });
      return;
    }

    if (status.isMeteredConnection !== metered) {
      setStatus({ ...status, isMeteredConnection: metered });
    }
    if (
      !metered &&
      status.state === 'available' &&
      isAndroidAutoUpdateEnabled() &&
      pendingRelease &&
      readCancelledAutoDownloadKey() !== pendingRelease.versionKey
    ) {
      autoDownloadAttemptedKeys.delete(pendingRelease.versionKey);
      void checkForAndroidApkUpdates({ force: true });
    }
  };
  const onConnectionChangeSync = () => {
    void onConnectionChange();
  };
  conn?.addEventListener?.('change', onConnectionChangeSync);

  const onVisibilityChange = () => {
    if (disposed || typeof document === 'undefined') return;
    if (document.visibilityState === 'hidden') {
      void handleAndroidApkBackgroundTransition();
    } else if (document.visibilityState === 'visible') {
      void handleAndroidApkForegroundResume();
    }
  };
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  type CapacitorRuntimeWithApp = {
    registerPlugin?: unknown;
    Plugins?: {
      App?: {
        addListener?: (
          eventName: 'appStateChange',
          cb: (state: { isActive: boolean }) => void,
        ) => Promise<{ remove: () => Promise<void> }>;
      };
    };
  };

  void checkForAndroidApkUpdates();

  const runtimeCap = (globalThis as { Capacitor?: CapacitorRuntimeWithApp }).Capacitor;
  const injectedApp = runtimeCap?.Plugins?.App;
  const hasFullCapacitorRuntime = typeof runtimeCap?.registerPlugin === 'function';

  const attachAppListener = async () => {
    if (injectedApp && typeof injectedApp.addListener === 'function') {
      return injectedApp.addListener('appStateChange', ({ isActive }) => {
        if (disposed) return;
        if (isActive) {
          void handleAndroidApkForegroundResume();
        } else {
          void handleAndroidApkBackgroundTransition();
        }
      });
    }
    if (!hasFullCapacitorRuntime) {
      return null;
    }
    const { App } = await import('@capacitor/app');
    if (disposed) return null;
    return App.addListener('appStateChange', ({ isActive }) => {
      if (disposed) return;
      if (isActive) {
        void handleAndroidApkForegroundResume();
      } else {
        void handleAndroidApkBackgroundTransition();
      }
    });
  };

  void attachAppListener()
    .then(async (handle) => {
      if (!handle) return;
      if (disposed) {
        await handle.remove().catch(() => {});
      } else {
        appListenerHandle = handle;
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    conn?.removeEventListener?.('change', onConnectionChangeSync);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (appListenerHandle) {
      void appListenerHandle.remove().catch(() => {});
      appListenerHandle = null;
    }
  };
}
