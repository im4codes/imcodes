import {
  ANDROID_FLAVORS,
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
import {
  isSafeHttpDownloadUrl,
  normalizeHttpOrigin,
  resolveDownloadOrigin,
} from './client-downloads.js';
import { getServerUrl } from './native.js';

export type AndroidApkUpdateState =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'permission_required'
  | 'up_to_date'
  | 'error'
  | 'unavailable';

export interface AndroidApkAppInfo {
  versionCode: number;
  versionName: string;
  flavor: AndroidFlavor;
  packageName: string;
  canRequestPackageInstalls: boolean;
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
  status: 'installer_launched' | 'permission_required';
}

export interface AndroidApkUpdaterPlugin {
  getAppInfo(): Promise<AndroidApkAppInfo>;
  downloadApk(options: {
    url: string;
    expectedSha256: string;
    expectedSizeBytes: number;
    version?: string;
  }): Promise<AndroidApkDownloadResult>;
  cancelDownload(): Promise<{ cancelled: boolean }>;
  installDownloadedApk(options: { filePath: string }): Promise<AndroidApkInstallResult>;
  addListener(
    eventName: 'apkDownloadProgress',
    listener: (data: AndroidApkDownloadProgress) => void,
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
}

type GlobalCapacitorBridge = {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
};

const MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const RESOLVE_URL_TIMEOUT_MS = 8_000;
const CHECK_THROTTLE_MS = 60 * 60 * 1000;
const SHA256_RE = /^[0-9a-f]{64}$/i;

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
};

let status: AndroidApkUpdateStatus = { ...INITIAL_STATUS };
let pluginOverrideForTests: AndroidApkUpdaterPlugin | null = null;
let cachedPlugin: AndroidApkUpdaterPlugin | null = null;
let lastCheckedAt = 0;
let checkInFlight: Promise<AndroidApkUpdateStatus> | null = null;
let generation = 0;
let downloadedSha256: string | null = null;
let activeDownloadingVersionKey: string | null = null;
let cancelledVersionKey: string | null = null;
const listeners = new Set<(next: AndroidApkUpdateStatus) => void>();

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
      addListener: (eventName, listener) => raw.addListener(eventName, listener),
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
  pluginOverrideForTests = null;
  cachedPlugin = null;
  lastCheckedAt = 0;
  checkInFlight = null;
  downloadedSha256 = null;
  activeDownloadingVersionKey = null;
  cancelledVersionKey = null;
  status = { ...INITIAL_STATUS };
  listeners.clear();
}

function isAndroidFlavor(value: unknown): value is AndroidFlavor {
  return value === ANDROID_FLAVORS.WITH_FCM || value === ANDROID_FLAVORS.WITHOUT_FCM;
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

function parseAndroidManifestPayload(raw: unknown): AndroidReleaseManifestResponse | null {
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

async function fetchManifestFromServer(baseOrigin: string): Promise<AndroidReleaseManifestResponse> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), MANIFEST_FETCH_TIMEOUT_MS) : null;
  try {
    const res = await fetch(`${baseOrigin}${ANDROID_RELEASE_MANIFEST_PATH}`, {
      method: 'GET',
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const payload = parseAndroidManifestPayload(await res.json());
    if (!payload) {
      throw new Error('invalid_android_manifest');
    }
    return payload;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function resolveApkDownloadUrl(baseOrigin: string, downloadPath: string): Promise<string> {
  const directEndpoint = new URL(downloadPath, baseOrigin);
  const fallbackUrl = directEndpoint.toString();
  const resolveEndpoint = new URL(downloadPath, baseOrigin);
  resolveEndpoint.searchParams.set(CLIENT_DOWNLOAD_RESOLVE_QUERY_PARAM, CLIENT_DOWNLOAD_RESOLVE_QUERY_VALUE);

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), RESOLVE_URL_TIMEOUT_MS) : null;
  try {
    const res = await fetch(resolveEndpoint.toString(), {
      method: 'GET',
      signal: controller?.signal,
      headers: { accept: 'application/json' },
    });
    const contentType = typeof res.headers?.get === 'function' ? (res.headers.get('content-type') ?? '') : '';
    if (!res.ok || (contentType && !contentType.toLowerCase().includes('json'))) {
      return fallbackUrl;
    }
    const payload = (await res.json()) as Partial<ClientDownloadResolveResponse> | null;
    if (
      payload?.ok === true &&
      payload.mode === CLIENT_DOWNLOAD_RESOLVE_MODES.REDIRECT &&
      typeof payload.url === 'string' &&
      isSafeHttpDownloadUrl(payload.url)
    ) {
      return payload.url;
    }
    return fallbackUrl;
  } catch {
    return fallbackUrl;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function checkForAndroidApkUpdates(options?: { force?: boolean }): Promise<AndroidApkUpdateStatus> {
  const force = options?.force === true;
  if (!isUpdaterPluginSupported()) {
    setStatus({ ...INITIAL_STATUS, state: 'unavailable' });
    return status;
  }

  if (checkInFlight) {
    return checkInFlight;
  }

  if (!force) {
    if (
      status.state === 'downloading' ||
      status.state === 'downloaded' ||
      status.state === 'permission_required'
    ) {
      return status;
    }
    if (lastCheckedAt > 0 && Date.now() - lastCheckedAt < CHECK_THROTTLE_MS) {
      return status;
    }
  }

  const runGen = generation;
  checkInFlight = (async (): Promise<AndroidApkUpdateStatus> => {
    const plugin = await getUpdaterPlugin();
    if (!plugin) {
      if (runGen === generation) {
        setStatus({ ...INITIAL_STATUS, state: 'unavailable' });
      }
      return status;
    }

    let appInfo: AndroidApkAppInfo;
    try {
      appInfo = await plugin.getAppInfo();
    } catch (err) {
      if (runGen === generation) {
        setStatus({
          ...status,
          state: 'error',
          error: extractErrorMessage(err),
        });
      }
      return status;
    }

    if (runGen !== generation) return status;
    if (!isAndroidFlavor(appInfo.flavor)) {
      setStatus({ ...INITIAL_STATUS, state: 'unavailable' });
      return status;
    }

    const baseStatus: AndroidApkUpdateStatus = {
      ...status,
      currentVersionCode: Number.isSafeInteger(appInfo.versionCode) ? appInfo.versionCode : null,
      currentVersionName: typeof appInfo.versionName === 'string' ? appInfo.versionName : null,
      flavor: appInfo.flavor,
      error: null,
    };
    setStatus({ ...baseStatus, state: 'checking' });

    let manifest: AndroidReleaseManifestResponse;
    let baseOrigin: string;
    try {
      const configuredServerUrl = await getServerUrl();
      baseOrigin = normalizeHttpOrigin(configuredServerUrl) ?? resolveDownloadOrigin();
      manifest = await fetchManifestFromServer(baseOrigin);
    } catch (err) {
      if (runGen === generation) {
        lastCheckedAt = Date.now();
        setStatus({
          ...baseStatus,
          state: 'error',
          error: extractErrorMessage(err),
        });
      }
      return status;
    }

    if (runGen !== generation) return status;
    lastCheckedAt = Date.now();

    // Strict flavor isolation: never cross-install withFcm onto withoutFcm or vice versa.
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
      setStatus({
        ...baseStatus,
        state: 'up_to_date',
        availableVersion: null,
        availableVersionCode: null,
        downloadedFilePath: null,
        progress: null,
        error: null,
      });
      return status;
    }

    const versionKey = `${manifest.versionCode ?? ''}:${manifest.version}:${variant.sha256}`;
    if (
      status.downloadedFilePath &&
      downloadedSha256 === variant.sha256 &&
      (status.state === 'downloaded' || status.state === 'permission_required')
    ) {
      return status;
    }

    if (!force && cancelledVersionKey === versionKey) {
      setStatus({
        ...baseStatus,
        state: 'available',
        availableVersion: manifest.version,
        availableVersionCode: manifest.versionCode ?? null,
        downloadedFilePath: null,
        progress: null,
        error: null,
      });
      return status;
    }

    if (force) {
      cancelledVersionKey = null;
    }

    activeDownloadingVersionKey = versionKey;
    setStatus({
      ...baseStatus,
      state: 'downloading',
      availableVersion: manifest.version,
      availableVersionCode: manifest.versionCode ?? null,
      downloadedFilePath: null,
      progress: { percent: 0, loadedBytes: 0, totalBytes: variant.sizeBytes },
      error: null,
    });

    let listenerHandle: { remove: () => Promise<void> } | null = null;
    try {
      listenerHandle = await plugin.addListener('apkDownloadProgress', (progress) => {
        if (runGen !== generation || status.state !== 'downloading') return;
        const totalBytes = progress.totalBytes > 0 ? progress.totalBytes : variant.sizeBytes;
        const loadedBytes = Math.max(0, progress.loadedBytes);
        const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));
        setStatus({
          ...status,
          progress: { percent, loadedBytes, totalBytes },
        });
      });

      const downloadUrl = await resolveApkDownloadUrl(baseOrigin, variant.downloadPath);
      if (runGen !== generation) return status;

      const downloaded = await plugin.downloadApk({
        url: downloadUrl,
        expectedSha256: variant.sha256,
        expectedSizeBytes: variant.sizeBytes,
        version: manifest.version,
      });

      if (runGen !== generation) return status;
      if (!downloaded?.filePath || downloaded.sha256.toLowerCase() !== variant.sha256.toLowerCase()) {
        throw new Error('sha256_mismatch');
      }

      downloadedSha256 = downloaded.sha256.toLowerCase();
      setStatus({
        ...baseStatus,
        state: 'downloaded',
        availableVersion: manifest.version,
        availableVersionCode: manifest.versionCode ?? null,
        downloadedFilePath: downloaded.filePath,
        progress: { percent: 100, loadedBytes: variant.sizeBytes, totalBytes: variant.sizeBytes },
        error: null,
      });
    } catch (err) {
      if (runGen !== generation) return status;
      const code = extractErrorCode(err);
      const msg = extractErrorMessage(err);
      if (code === 'cancelled' || msg.toLowerCase().includes('cancelled')) {
        cancelledVersionKey = versionKey;
        setStatus({
          ...baseStatus,
          state: 'available',
          availableVersion: manifest.version,
          availableVersionCode: manifest.versionCode ?? null,
          downloadedFilePath: null,
          progress: null,
          error: null,
        });
      } else {
        setStatus({
          ...baseStatus,
          state: 'error',
          availableVersion: manifest.version,
          availableVersionCode: manifest.versionCode ?? null,
          downloadedFilePath: null,
          progress: null,
          error: msg,
        });
      }
    } finally {
      if (listenerHandle) {
        await listenerHandle.remove().catch(() => {});
      }
    }

    return status;
  })().finally(() => {
    checkInFlight = null;
  });

  return checkInFlight;
}

export async function cancelAndroidApkDownload(): Promise<void> {
  if (activeDownloadingVersionKey) {
    cancelledVersionKey = activeDownloadingVersionKey;
  } else if (status.availableVersion) {
    cancelledVersionKey = `${status.availableVersionCode ?? ''}:${status.availableVersion}`;
  }
  const plugin = await getUpdaterPlugin();
  if (!plugin) return;
  try {
    await plugin.cancelDownload();
  } finally {
    if (status.state === 'downloading') {
      setStatus({
        ...status,
        state: 'available',
        progress: null,
        error: null,
      });
    }
  }
}

export async function installDownloadedAndroidApk(): Promise<'installer_launched' | 'permission_required' | 'failed'> {
  const filePath = status.downloadedFilePath;
  if (!filePath) return 'failed';
  const plugin = await getUpdaterPlugin();
  if (!plugin) return 'failed';
  try {
    const res = await plugin.installDownloadedApk({ filePath });
    if (res.status === 'permission_required') {
      setStatus({ ...status, state: 'permission_required', error: null });
      return 'permission_required';
    }
    setStatus({ ...status, state: 'downloaded', error: null });
    return 'installer_launched';
  } catch (err) {
    setStatus({
      ...status,
      state: 'error',
      error: extractErrorMessage(err),
    });
    return 'failed';
  }
}

export async function handleAndroidApkForegroundResume(): Promise<void> {
  if (!isUpdaterPluginSupported()) return;
  if (status.state === 'permission_required' && status.downloadedFilePath) {
    const plugin = await getUpdaterPlugin();
    if (!plugin) return;
    try {
      const info = await plugin.getAppInfo();
      if (info.canRequestPackageInstalls) {
        await installDownloadedAndroidApk();
        return;
      }
    } catch {
      // Keep waiting in permission_required state.
    }
    return;
  }
  await checkForAndroidApkUpdates();
}

export function startAndroidApkUpdateMonitoring(): () => void {
  if (!isUpdaterPluginSupported()) {
    return () => {};
  }

  let disposed = false;
  let appListenerHandle: { remove: () => Promise<void> } | null = null;

  void checkForAndroidApkUpdates();

  void import('@capacitor/app')
    .then(async ({ App }) => {
      if (disposed) return;
      const handle = await App.addListener('appStateChange', ({ isActive }) => {
        if (!disposed && isActive) {
          void handleAndroidApkForegroundResume();
        }
      });
      if (disposed) {
        await handle.remove().catch(() => {});
      } else {
        appListenerHandle = handle;
      }
    })
    .catch(() => {});

  return () => {
    disposed = true;
    if (appListenerHandle) {
      void appListenerHandle.remove().catch(() => {});
      appListenerHandle = null;
    }
  };
}
