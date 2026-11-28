/**
 * OTA update manager — checks for web bundle updates from the self-hosted server.
 *
 * Strategy:
 * - On cold start: check + download + apply immediately (user sees splash briefly)
 * - On resume from background: download only, apply on next cold start
 *   (avoids jarring reload mid-use)
 *
 * Uses @capgo/capacitor-updater in manual mode so we can point at the
 * user's configured server URL (not a hardcoded Capgo endpoint).
 */

import { STREAMING_SPEECH_PLUGIN_NAME } from '@shared/voice-recognition.js';
import { normalizeEnterpriseEdition, type EnterpriseEdition } from '@shared/enterprise-contract.js';
import { isNative, getServerUrl } from './native';

interface UpdateManifest {
  version: number;
  sha256: string;
  url: string;       // relative path, e.g. "/api/updates/bundle.zip"
  buildTime?: string; // ISO 8601
  edition?: EnterpriseEdition | string;
}

interface LocalAppBuildInfo {
  buildId?: string;
  buildTime?: string;
  builtAt?: string;
  edition?: EnterpriseEdition | string;
}

const PREFS_OTA_VERSION_KEY_PREFIX = 'deck_ota_version';
const BUILTIN_BUILD_STORAGE_KEY = 'deck_builtin_build_info';
const OTA_RESET_GUARD_PREFIX = 'deck_ota_reset_guard:';

export function normalizeServerOrigin(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (!trimmed) return '';
  try {
    return new URL(trimmed).origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase();
  }
}

export function resolveCompiledEnterpriseEdition(): EnterpriseEdition {
  const fromGlobal = (globalThis as { __IMCODES_EDITION__?: unknown }).__IMCODES_EDITION__;
  if (fromGlobal === 'enterprise' || fromGlobal === 'public') return fromGlobal;
  return typeof __IMCODES_EDITION__ !== 'undefined' && __IMCODES_EDITION__ === 'enterprise'
    ? 'enterprise'
    : 'public';
}

export function resolveLocalEdition(info?: LocalAppBuildInfo | null): EnterpriseEdition {
  const fromBuild = normalizeEnterpriseEdition(info?.edition);
  return fromBuild ?? resolveCompiledEnterpriseEdition();
}

export function otaVersionStorageKey(serverUrl: string, edition: EnterpriseEdition): string {
  return `${PREFS_OTA_VERSION_KEY_PREFIX}:${edition}:${normalizeServerOrigin(serverUrl)}`;
}

type OtaResetGuardState = 'none' | 'retry:1' | '1';

const memoryResetGuards = new Map<string, OtaResetGuardState>();
const rejectedBundleIds = new Set<string>();
let initialized = false;
let initInFlight: Promise<void> | null = null;
let isBuiltinActive = false;

function extractBuildTime(info: LocalAppBuildInfo | null | undefined): string {
  if (typeof info?.buildTime === 'string' && info.buildTime.trim()) {
    return info.buildTime.trim();
  }
  if (typeof info?.builtAt === 'string' && info.builtAt.trim()) {
    return info.builtAt.trim();
  }
  return '';
}

function parseBuildTimeMs(info: LocalAppBuildInfo | null | undefined): number {
  const raw = extractBuildTime(info);
  return raw ? Date.parse(raw) : Number.NaN;
}

function readStoredBuiltinBuildInfo(): LocalAppBuildInfo | null {
  const injected = (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ as LocalAppBuildInfo | undefined;
  if (injected && !Number.isNaN(parseBuildTimeMs(injected))) {
    return injected;
  }
  try {
    const raw = globalThis.localStorage?.getItem(BUILTIN_BUILD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalAppBuildInfo;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeStoredBuiltinBuildInfo(info: LocalAppBuildInfo): void {
  try {
    globalThis.localStorage?.setItem(BUILTIN_BUILD_STORAGE_KEY, JSON.stringify({
      buildId: info.buildId,
      buildTime: extractBuildTime(info),
    }));
  } catch {
    // Best-effort persistence
  }
}

function getResetGuardState(bundleId: string): OtaResetGuardState {
  const key = `${OTA_RESET_GUARD_PREFIX}${bundleId}`;
  const mem = memoryResetGuards.get(key);
  if (mem) return mem;
  try {
    const stored = globalThis.sessionStorage?.getItem(key);
    if (stored === '1' || stored === 'retry:1') {
      return stored;
    }
  } catch {
    // Ignore storage read errors
  }
  return 'none';
}

function setResetGuardState(bundleId: string, state: OtaResetGuardState): void {
  const key = `${OTA_RESET_GUARD_PREFIX}${bundleId}`;
  if (state === 'none') {
    memoryResetGuards.delete(key);
    try {
      globalThis.sessionStorage?.removeItem(key);
    } catch {
      // Ignore storage errors
    }
    return;
  }
  memoryResetGuards.set(key, state);
  try {
    globalThis.sessionStorage?.setItem(key, state);
  } catch {
    // Best-effort loop guard
  }
}

function clearAllResetGuards(): void {
  memoryResetGuards.clear();
  rejectedBundleIds.clear();
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) return;
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(OTA_RESET_GUARD_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage errors
  }
}

async function fetchLocalBuildInfo(): Promise<LocalAppBuildInfo | null> {
  try {
    const res = await fetch('/app-build.json', { cache: 'no-cache' });
    if (!res.ok) return null;
    return await res.json() as LocalAppBuildInfo;
  } catch {
    return null;
  }
}

async function reconcileActiveOtaBundle(CapacitorUpdater: any): Promise<boolean> {
  if (typeof CapacitorUpdater?.current !== 'function') return true;
  let current: { bundle?: { id?: string; version?: string }; native?: string } | null = null;
  try {
    current = await CapacitorUpdater.current();
  } catch {
    return true;
  }
  const activeId = typeof current?.bundle?.id === 'string' ? current.bundle.id.trim() : '';
  if (!activeId || activeId === 'builtin') {
    isBuiltinActive = activeId === 'builtin';
    if (isBuiltinActive) {
      clearAllResetGuards();
    }
    return true;
  }
  isBuiltinActive = false;

  const activeBuild = await fetchLocalBuildInfo();
  const activeMs = parseBuildTimeMs(activeBuild);
  const builtinMs = parseBuildTimeMs(readStoredBuiltinBuildInfo());
  const compiledEdition = resolveCompiledEnterpriseEdition();
  const activeEdition = normalizeEnterpriseEdition(activeBuild?.edition);
  const cap = (globalThis as any).Capacitor;
  const missingSpeechBridge = typeof cap?.isPluginAvailable === 'function'
    && !cap.isPluginAvailable(STREAMING_SPEECH_PLUGIN_NAME)
    && !cap.isPluginAvailable('SpeechRecognition');

  const editionMismatched = activeEdition !== null && activeEdition !== compiledEdition;
  const isIncompatible = rejectedBundleIds.has(activeId)
    || Number.isNaN(activeMs)
    || (!Number.isNaN(builtinMs) && activeMs <= builtinMs)
    || editionMismatched
    || missingSpeechBridge;

  if (!isIncompatible) {
    setResetGuardState(activeId, 'none');
    return true;
  }

  rejectedBundleIds.add(activeId);

  const rawVersion = typeof current?.bundle?.version === 'string' ? current.bundle.version.trim() : '';
  const parsedVersion = rawVersion ? parseInt(rawVersion, 10) : 0;
  if (parsedVersion > 0) {
    try {
      const serverUrl = await getServerUrl().catch(() => '');
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.set({
        key: otaVersionStorageKey(serverUrl || '', resolveLocalEdition(activeBuild)),
        value: String(parsedVersion),
      });
    } catch {
      // Best-effort version poison so the rejected bundle is not re-downloaded
    }
  }

  const guardState = getResetGuardState(activeId);
  if (guardState === '1') {
    // Already exhausted reset attempts for this incompatible bundle in this session.
    // Stay blocked (never call notifyAppReady on an incompatible bundle) without looping reset().
    return false;
  }

  // Allow at most one bounded retry if the initial reset() call rejected;
  // if reset() resolves, immediately lock the guard at '1' to prevent reload loops.
  const isRetryAttempt = guardState === 'retry:1';
  setResetGuardState(activeId, '1');

  try {
    await CapacitorUpdater.reset?.({ toLastSuccessful: false });
  } catch (err) {
    console.warn('[OTA] Failed to reset incompatible bundle:', err);
    if (!isRetryAttempt) {
      setResetGuardState(activeId, 'retry:1');
    }
  }
  try {
    await CapacitorUpdater.delete?.({ id: activeId });
  } catch {
    // Active bundle may only be deletable after reload onto builtin
  }
  return false;
}

/** Call once on app startup (native only). Sets up resume listener. */
export async function initUpdateManager(): Promise<void> {
  if (!isNative() || initialized) return;
  if (initInFlight) return initInFlight;

  initInFlight = (async () => {
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    const compatible = await reconcileActiveOtaBundle(CapacitorUpdater);
    if (!compatible) return;

    initialized = true;
    await CapacitorUpdater.notifyAppReady();

    // Cold start: check + apply immediately
    checkForUpdate(true).catch(() => {});

    // Resume: download only, apply on next cold start
    const { App } = await import('@capacitor/app');
    App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) checkForUpdate(false).catch(() => {});
    });
  })().finally(() => {
    initInFlight = null;
  });

  return initInFlight;
}

async function checkForUpdate(applyNow: boolean): Promise<void> {
  const serverUrl = await getServerUrl();
  if (!serverUrl) return;

  const normalizedServerOrigin = normalizeServerOrigin(serverUrl);
  if (!normalizedServerOrigin) return;

  const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
  const { Preferences } = await import('@capacitor/preferences');

  // Fetch manifest
  let manifest: UpdateManifest;
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/updates/manifest.json`, {
      cache: 'no-cache',
    });
    if (!res.ok) return;
    manifest = await res.json() as UpdateManifest;
  } catch {
    return; // offline or server unreachable — silent
  }

  const compiledEdition = resolveCompiledEnterpriseEdition();
  const hasExplicitRemoteEdition = typeof manifest.edition === 'string' && manifest.edition.trim().length > 0;
  const remoteEdition: EnterpriseEdition | null = hasExplicitRemoteEdition
    ? normalizeEnterpriseEdition(manifest.edition?.trim())
    : 'public';
  if (remoteEdition !== compiledEdition) {
    console.warn(`[OTA] Skipping mismatched edition manifest (local=${compiledEdition}, remote=${String(manifest.edition ?? 'public')})`);
    return;
  }

  // Compare against stored version scoped to (normalizedServerOrigin, edition)
  const prefsVersionKey = otaVersionStorageKey(normalizedServerOrigin, compiledEdition);
  const { value: storedStr } = await Preferences.get({ key: prefsVersionKey });
  const storedVersion = storedStr ? parseInt(storedStr, 10) : 0;
  if (manifest.version <= storedVersion) return;

  const localBuild = await fetchLocalBuildInfo();
  const localEdition = resolveLocalEdition(localBuild);
  if (remoteEdition !== localEdition) {
    console.warn(`[OTA] Skipping mismatched edition manifest (local=${localEdition}, remote=${String(manifest.edition ?? 'public')})`);
    return;
  }

  // Compare against local bundled /app-build.json buildTime so an older server OTA
  // snapshot never overwrites a newer native build.
  const localMs = parseBuildTimeMs(localBuild);
  if (isBuiltinActive && localBuild && !Number.isNaN(localMs)) {
    const storedBuiltinMs = parseBuildTimeMs(readStoredBuiltinBuildInfo());
    if (Number.isNaN(storedBuiltinMs) || localMs > storedBuiltinMs) {
      writeStoredBuiltinBuildInfo(localBuild);
    }
  }
  const builtinMs = parseBuildTimeMs(readStoredBuiltinBuildInfo());
  const baselineMs = !Number.isNaN(localMs) && !Number.isNaN(builtinMs)
    ? Math.max(localMs, builtinMs)
    : (!Number.isNaN(localMs) ? localMs : builtinMs);

  if (!Number.isNaN(baselineMs)) {
    const remoteMs = typeof manifest.buildTime === 'string' && manifest.buildTime.trim()
      ? Date.parse(manifest.buildTime.trim())
      : Number.NaN;
    if (Number.isNaN(remoteMs) || remoteMs <= baselineMs) {
      return;
    }
  }

  // Build absolute download URL
  const bundleUrl = manifest.url.startsWith('http')
    ? manifest.url
    : `${serverUrl.replace(/\/+$/, '')}${manifest.url}`;

  // Download
  try {
    const bundle = await CapacitorUpdater.download({
      url: bundleUrl,
      version: String(manifest.version),
    });

    // Record version so we don't re-download
    await Preferences.set({
      key: prefsVersionKey,
      value: String(manifest.version),
    });

    if (applyNow) {
      // Cold start: apply immediately (triggers WebView reload)
      await CapacitorUpdater.set({ id: bundle.id });
      console.log(`[OTA] v${manifest.version} applied`);
    } else {
      // Resume: just set as next — applies on next cold start
      await CapacitorUpdater.set({ id: bundle.id });
      console.log(`[OTA] v${manifest.version} downloaded, will apply on next launch`);
    }
  } catch (err) {
    console.warn('[OTA] Download failed:', err);
  }
}
