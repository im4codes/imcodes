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
const PREFS_OTA_REJECTED_KEY_PREFIX = 'deck_ota_rejected_version';
const OTA_ACTIVE_OWNER_KEY = 'deck_ota_active_owner';
const BUNDLE_META_KEY_PREFIX = 'deck_ota_bundle_meta:';
const BUILTIN_BUILD_STORAGE_KEY = 'deck_builtin_build_info';
const OTA_RESET_GUARD_PREFIX = 'deck_ota_reset_guard:';

interface OtaBundleProvenance {
  origin: string;
  edition: EnterpriseEdition;
  version?: number;
  buildTime?: string;
}

interface ActiveOtaOwner {
  origin: string;
  edition: EnterpriseEdition;
  version: number;
  bundleId: string;
}

const bundleMetaMemoryCache = new Map<string, OtaBundleProvenance>();
let activeOtaOwnerMemory: ActiveOtaOwner | null | undefined = undefined;
let updateCheckGeneration = 0;

export function otaBundleMetaStorageKey(bundleId: string): string {
  return `${BUNDLE_META_KEY_PREFIX}${bundleId}`;
}

export function otaRejectedVersionStorageKey(serverUrl: string, edition: EnterpriseEdition): string {
  return `${PREFS_OTA_REJECTED_KEY_PREFIX}:${edition}:${normalizeServerOrigin(serverUrl)}`;
}

function parseVersionNumber(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function parseRejectedOtaVersion(raw: string | null | undefined): number {
  if (!raw || typeof raw !== 'string') return 0;
  try {
    const parsed = JSON.parse(raw) as { rejectedVersion?: unknown };
    if (parsed && typeof parsed === 'object' && typeof parsed.rejectedVersion === 'number' && Number.isFinite(parsed.rejectedVersion) && parsed.rejectedVersion > 0) {
      return parsed.rejectedVersion;
    }
  } catch {
    // Ignore non-JSON values from legacy or stubbed defaults
  }
  return 0;
}

function parseActiveOtaOwner(raw: string | null | undefined): ActiveOtaOwner | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveOtaOwner>;
    if (!parsed || typeof parsed !== 'object') return null;
    const origin = typeof parsed.origin === 'string' ? normalizeServerOrigin(parsed.origin) : '';
    const edition = normalizeEnterpriseEdition(parsed.edition);
    const bundleId = typeof parsed.bundleId === 'string' ? parsed.bundleId.trim() : '';
    const version = typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? parsed.version : 0;
    if (!origin || !edition || !bundleId) return null;
    return { origin, edition, version, bundleId };
  } catch {
    return null;
  }
}

async function readActiveOtaOwner(
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
): Promise<ActiveOtaOwner | null> {
  try {
    const { value } = await Preferences.get({ key: OTA_ACTIVE_OWNER_KEY });
    if (value === '') {
      activeOtaOwnerMemory = null;
      return null;
    }
    const parsed = parseActiveOtaOwner(value);
    if (parsed) {
      activeOtaOwnerMemory = parsed;
      return parsed;
    }
  } catch {
    // Fall back to in-memory active owner
  }
  return activeOtaOwnerMemory ?? null;
}

async function writeActiveOtaOwner(
  owner: ActiveOtaOwner,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<void> {
  activeOtaOwnerMemory = owner;
  try {
    await Preferences.set({
      key: OTA_ACTIVE_OWNER_KEY,
      value: JSON.stringify(owner),
    });
  } catch {
    // Best-effort persistence
  }
}

async function clearActiveOtaOwner(
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<void> {
  activeOtaOwnerMemory = null;
  try {
    await Preferences.set({ key: OTA_ACTIVE_OWNER_KEY, value: '' });
  } catch {
    // Best-effort clear
  }
}

async function clearInstalledOtaVersion(
  origin: string,
  edition: EnterpriseEdition,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<void> {
  if (!origin) return;
  try {
    await Preferences.set({
      key: otaVersionStorageKey(origin, edition),
      value: '',
    });
  } catch {
    // Best-effort clear
  }
}

function parseBundleProvenance(raw: string | null | undefined): OtaBundleProvenance | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as Partial<OtaBundleProvenance>;
    if (!parsed || typeof parsed !== 'object') return null;
    const origin = typeof parsed.origin === 'string' ? normalizeServerOrigin(parsed.origin) : '';
    const edition = normalizeEnterpriseEdition(parsed.edition);
    if (!origin || !edition) return null;
    return {
      origin,
      edition,
      ...(typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? { version: parsed.version } : {}),
      ...(typeof parsed.buildTime === 'string' ? { buildTime: parsed.buildTime } : {}),
    };
  } catch {
    return null;
  }
}

async function readBundleProvenance(
  bundleId: string,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
): Promise<OtaBundleProvenance | null> {
  if (!bundleId || bundleId === 'builtin') return null;
  try {
    const { value } = await Preferences.get({ key: otaBundleMetaStorageKey(bundleId) });
    const parsed = parseBundleProvenance(value);
    if (parsed) {
      bundleMetaMemoryCache.set(bundleId, parsed);
      return parsed;
    }
  } catch {
    // Fall back to in-memory provenance for this session
  }
  return bundleMetaMemoryCache.get(bundleId) ?? null;
}

async function writeBundleProvenance(
  bundleId: string,
  provenance: OtaBundleProvenance,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<void> {
  if (!bundleId || bundleId === 'builtin') return;
  bundleMetaMemoryCache.set(bundleId, provenance);
  try {
    await Preferences.set({
      key: otaBundleMetaStorageKey(bundleId),
      value: JSON.stringify(provenance),
    });
  } catch {
    // Best-effort provenance persistence
  }
}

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
    const edition = normalizeEnterpriseEdition(info.edition);
    globalThis.localStorage?.setItem(BUILTIN_BUILD_STORAGE_KEY, JSON.stringify({
      buildId: info.buildId,
      buildTime: extractBuildTime(info),
      ...(edition ? { edition } : {}),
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

async function resetBundleToBuiltin(
  CapacitorUpdater: any,
  activeId: string,
  options: {
    deleteBundle?: boolean;
    poison?: { origin: string; edition: EnterpriseEdition; version: number } | null;
  } = {},
): Promise<void> {
  if (options.poison && options.poison.version > 0) {
    try {
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.set({
        key: otaRejectedVersionStorageKey(options.poison.origin, options.poison.edition),
        value: JSON.stringify({ rejectedVersion: options.poison.version }),
      });
      await Preferences.set({
        key: otaVersionStorageKey(options.poison.origin, options.poison.edition),
        value: String(options.poison.version),
      });
    } catch {
      // Best-effort version poison so the rejected bundle is not re-downloaded from its origin
    }
  }

  const guardState = getResetGuardState(activeId);
  if (guardState === '1') {
    // Already exhausted reset attempts for this bundle in this session.
    return;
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
  if (options.deleteBundle) {
    try {
      await CapacitorUpdater.delete?.({ id: activeId });
    } catch {
      // Active bundle may only be deletable after reload onto builtin
    }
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

  const { Preferences } = await import('@capacitor/preferences');
  const bundleMeta = await readBundleProvenance(activeId, Preferences);
  const activeBuild = await fetchLocalBuildInfo();
  const activeMs = parseBuildTimeMs(activeBuild);
  const storedBuiltin = readStoredBuiltinBuildInfo();
  const builtinMs = parseBuildTimeMs(storedBuiltin);
  const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';
  const compiledEdition = resolveCompiledEnterpriseEdition();
  const hasExplicitActiveBuildEdition = typeof activeBuild?.edition === 'string' && activeBuild.edition.trim().length > 0;
  const parsedActiveBuildEdition = hasExplicitActiveBuildEdition
    ? normalizeEnterpriseEdition(activeBuild?.edition?.trim())
    : null;
  const invalidActiveBuildEdition = hasExplicitActiveBuildEdition && parsedActiveBuildEdition === null;
  const activeEdition = parsedActiveBuildEdition ?? bundleMeta?.edition ?? compiledEdition;
  const currentOrigin = normalizeServerOrigin((await getServerUrl().catch(() => '')) || '');
  const originMismatched = Boolean(bundleMeta?.origin && currentOrigin && bundleMeta.origin !== currentOrigin);
  const cap = (globalThis as any).Capacitor;
  const missingSpeechBridge = typeof cap?.isPluginAvailable === 'function'
    && !cap.isPluginAvailable(STREAMING_SPEECH_PLUGIN_NAME)
    && !cap.isPluginAvailable('SpeechRecognition');

  // Detect corrupt/tampered bundles whose app-build.json or provenance contradicts the running bundle's compiled JS.
  const editionMismatched = invalidActiveBuildEdition
    || (parsedActiveBuildEdition !== null && parsedActiveBuildEdition !== compiledEdition)
    || (bundleMeta?.edition !== undefined && bundleMeta.edition !== compiledEdition);
  const sameEditionAsBuiltin = activeEdition === builtinEdition;
  const isIncompatible = rejectedBundleIds.has(activeId)
    || Number.isNaN(activeMs)
    || (sameEditionAsBuiltin && !Number.isNaN(builtinMs) && activeMs <= builtinMs)
    || editionMismatched
    || missingSpeechBridge;

  if (isIncompatible) {
    rejectedBundleIds.add(activeId);
    const rawVersion = typeof current?.bundle?.version === 'string' ? current.bundle.version.trim() : '';
    const parsedVersion = bundleMeta?.version ?? (rawVersion ? parseInt(rawVersion, 10) : 0);
    const activeOwner = await readActiveOtaOwner(Preferences);
    if (activeOwner && activeOwner.bundleId === activeId) {
      await clearActiveOtaOwner(Preferences);
    }
    await resetBundleToBuiltin(CapacitorUpdater, activeId, {
      deleteBundle: true,
      poison: bundleMeta?.origin && parsedVersion > 0
        ? {
            origin: bundleMeta.origin,
            edition: bundleMeta.edition ?? resolveLocalEdition(activeBuild),
            version: parsedVersion,
          }
        : null,
    });
    return false;
  }

  if (originMismatched && bundleMeta?.origin) {
    // Active OTA bundle belongs to a different server origin than the currently selected server:
    // clear its non-rejected installed-version cache BEFORE reset() (because native reset()
    // destroys the JS context immediately and may never resolve its Promise).
    await clearInstalledOtaVersion(bundleMeta.origin, bundleMeta.edition, Preferences);
    const activeOwner = await readActiveOtaOwner(Preferences);
    if (activeOwner && (activeOwner.bundleId === activeId || activeOwner.origin === bundleMeta.origin)) {
      await clearActiveOtaOwner(Preferences);
    }
    const latestOrigin = normalizeServerOrigin((await getServerUrl().catch(() => '')) || '');
    if (latestOrigin && latestOrigin !== bundleMeta.origin) {
      await resetBundleToBuiltin(CapacitorUpdater, activeId, { deleteBundle: false, poison: null });
    }
    return false;
  }

  // Active OTA bundle is compatible AND has verified matching provenance (origin, edition):
  // ONLY then confirm it as installed in Preferences (never attribute an unprovenanced bundle to currentOrigin).
  setResetGuardState(activeId, 'none');
  const confirmedVersion = bundleMeta?.version ?? 0;
  if (
    bundleMeta
    && currentOrigin
    && bundleMeta.origin === currentOrigin
    && bundleMeta.edition === compiledEdition
    && confirmedVersion > 0
  ) {
    try {
      await Preferences.set({
        key: otaVersionStorageKey(currentOrigin, bundleMeta.edition),
        value: String(confirmedVersion),
      });
      await writeActiveOtaOwner(
        {
          origin: currentOrigin,
          edition: bundleMeta.edition,
          version: confirmedVersion,
          bundleId: activeId,
        },
        Preferences,
      );
    } catch {
      // Best-effort confirmation
    }
  }
  return true;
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

async function isCurrentSelectionAndGeneration(
  expectedOrigin: string,
  expectedGeneration: number,
): Promise<boolean> {
  if (expectedGeneration !== updateCheckGeneration) return false;
  const currentOrigin = normalizeServerOrigin((await getServerUrl().catch(() => '')) || '');
  return expectedGeneration === updateCheckGeneration && currentOrigin === expectedOrigin;
}

async function readCurrentBundleId(CapacitorUpdater: any): Promise<string> {
  if (typeof CapacitorUpdater?.current !== 'function') return '';
  try {
    const current = await CapacitorUpdater.current();
    return typeof current?.bundle?.id === 'string' ? current.bundle.id.trim() : '';
  } catch {
    return '';
  }
}

async function clearPriorOriginBeforeTransition(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  targetOrigin: string,
  targetEdition: EnterpriseEdition,
  knownActiveId?: string,
): Promise<Array<{ origin: string; edition: EnterpriseEdition }>> {
  const toClear: Array<{ origin: string; edition: EnterpriseEdition }> = [];
  const activeId = knownActiveId !== undefined ? knownActiveId : await readCurrentBundleId(CapacitorUpdater);
  const isCurrentlyBuiltin = !activeId || activeId === 'builtin';
  if (!isCurrentlyBuiltin) {
    const activeMeta = await readBundleProvenance(activeId, Preferences);
    if (activeMeta && (activeMeta.origin !== targetOrigin || activeMeta.edition !== targetEdition)) {
      toClear.push({ origin: activeMeta.origin, edition: activeMeta.edition });
    }
  }
  const activeOwner = await readActiveOtaOwner(Preferences);
  if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
    if (!toClear.some((item) => item.origin === activeOwner.origin && item.edition === activeOwner.edition)) {
      toClear.push({ origin: activeOwner.origin, edition: activeOwner.edition });
    }
  }
  return toClear;
}

async function rollbackMismatchedOtaOnServerSwitch(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  targetOrigin: string,
  targetEdition: EnterpriseEdition,
  generation: number,
  knownActiveId?: string,
): Promise<void> {
  if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

  const activeId = knownActiveId !== undefined ? knownActiveId : await readCurrentBundleId(CapacitorUpdater);
  const isCurrentlyBuiltin = !activeId || activeId === 'builtin';
  let bundleToReset = '';
  const originsToClear: Array<{ origin: string; edition: EnterpriseEdition }> = [];

  if (!isCurrentlyBuiltin) {
    const activeMeta = await readBundleProvenance(activeId, Preferences);
    if (activeMeta && (activeMeta.origin !== targetOrigin || activeMeta.edition !== targetEdition)) {
      bundleToReset = activeId;
      originsToClear.push({ origin: activeMeta.origin, edition: activeMeta.edition });
    }
  }

  const activeOwner = await readActiveOtaOwner(Preferences);
  if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
    if (!bundleToReset) {
      bundleToReset = activeOwner.bundleId;
    }
    if (!originsToClear.some((item) => item.origin === activeOwner.origin && item.edition === activeOwner.edition)) {
      originsToClear.push({ origin: activeOwner.origin, edition: activeOwner.edition });
    }
  }

  if (!bundleToReset && originsToClear.length === 0) return;

  // Re-verify generation + current server AFTER async reads (current()/Preferences) BEFORE mutating state
  if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

  // Perform Preferences cleanup BEFORE reset() because native reset() reloads and may never resolve
  for (const item of originsToClear) {
    await clearInstalledOtaVersion(item.origin, item.edition, Preferences);
  }
  if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
    await clearActiveOtaOwner(Preferences);
  }

  // Final check immediately before CapacitorUpdater.reset() (zero awaits after this check)
  if (!bundleToReset || !(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

  await resetBundleToBuiltin(CapacitorUpdater, bundleToReset, { deleteBundle: false, poison: null });
}

async function checkForUpdate(applyNow: boolean): Promise<void> {
  const generation = ++updateCheckGeneration;
  const serverUrl = await getServerUrl();
  if (generation !== updateCheckGeneration || !serverUrl) return;

  const normalizedServerOrigin = normalizeServerOrigin(serverUrl);
  if (!normalizedServerOrigin) return;

  const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
  const { Preferences } = await import('@capacitor/preferences');
  const compiledEdition = resolveCompiledEnterpriseEdition();

  // Fetch manifest
  let manifest: UpdateManifest;
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/updates/manifest.json`, {
      cache: 'no-cache',
    });
    if (!res.ok) {
      await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
      return;
    }
    manifest = await res.json() as UpdateManifest;
  } catch {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
    return; // offline or server unreachable — silent
  }

  const hasExplicitRemoteEdition = typeof manifest.edition === 'string' && manifest.edition.trim().length > 0;
  const remoteEdition: EnterpriseEdition | null = hasExplicitRemoteEdition
    ? normalizeEnterpriseEdition(manifest.edition?.trim())
    : 'public';
  if (!remoteEdition) {
    console.warn(`[OTA] Skipping invalid edition manifest (remote=${String(manifest.edition ?? '')})`);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
    return;
  }

  if (typeof manifest.version !== 'number' || !Number.isFinite(manifest.version) || manifest.version <= 0) {
    console.warn(`[OTA] Skipping unversioned OTA manifest (version=${String(manifest.version ?? '')})`);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation);
    return;
  }

  // Read stored installed version scoped to (normalizedServerOrigin, remoteEdition),
  // applying it as a download-suppression gate only when the active bundle already matches that target.
  const prefsVersionKey = otaVersionStorageKey(normalizedServerOrigin, remoteEdition);
  const { value: storedStr } = await Preferences.get({ key: prefsVersionKey });
  const storedVersion = parseVersionNumber(storedStr);

  const activeId = await readCurrentBundleId(CapacitorUpdater);
  if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
    return;
  }
  const isCurrentlyBuiltin = !activeId || activeId === 'builtin';
  if (activeId) {
    isBuiltinActive = activeId === 'builtin';
  }
  const activeMeta = !isCurrentlyBuiltin ? await readBundleProvenance(activeId, Preferences) : null;
  if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
    return;
  }
  const activeMatchesCurrentServer = Boolean(
    (isCurrentlyBuiltin && compiledEdition === remoteEdition)
    || (activeMeta !== null && activeMeta.origin === normalizedServerOrigin && activeMeta.edition === remoteEdition),
  );
  const activeBelongsToOtherOrigin = !activeMatchesCurrentServer;

  if (activeMatchesCurrentServer && manifest.version <= storedVersion) {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    return;
  }

  const { value: rejectedStr } = await Preferences.get({
    key: otaRejectedVersionStorageKey(normalizedServerOrigin, remoteEdition),
  });
  const rejectedVersion = parseRejectedOtaVersion(rejectedStr);
  if (manifest.version <= rejectedVersion) {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    return;
  }

  const localBuild = await fetchLocalBuildInfo();
  const localEdition = resolveLocalEdition(localBuild);
  const localMs = parseBuildTimeMs(localBuild);
  if (isBuiltinActive && localBuild && !Number.isNaN(localMs)) {
    const storedBuiltinMs = parseBuildTimeMs(readStoredBuiltinBuildInfo());
    if (Number.isNaN(storedBuiltinMs) || localMs > storedBuiltinMs) {
      writeStoredBuiltinBuildInfo({ ...localBuild, edition: localEdition });
    }
  }

  const storedBuiltin = readStoredBuiltinBuildInfo();
  const builtinMs = parseBuildTimeMs(storedBuiltin);
  const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';

  // Enforce anti-downgrade timestamps per edition:
  // - Same origin + same edition compares against the active bundle (localMs) and matching builtin.
  // - Cross-edition / cross-origin transitions compare against builtinMs only when target === builtinEdition,
  //   so switching back from enterprise OTA to an older public server resets cleanly to the newer public builtin.
  let baselineMs = Number.NaN;
  if (!activeBelongsToOtherOrigin && remoteEdition === localEdition && !Number.isNaN(localMs)) {
    baselineMs = localMs;
  }
  if (remoteEdition === builtinEdition && !Number.isNaN(builtinMs)) {
    baselineMs = Number.isNaN(baselineMs) ? builtinMs : Math.max(baselineMs, builtinMs);
  }

  const remoteMs = typeof manifest.buildTime === 'string' && manifest.buildTime.trim()
    ? Date.parse(manifest.buildTime.trim())
    : Number.NaN;
  if (Number.isNaN(remoteMs) || (!Number.isNaN(baselineMs) && remoteMs <= baselineMs)) {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    return;
  }

  // Verify selected server hasn't changed while fetching manifest/build info
  if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
    return;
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

    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      try {
        await CapacitorUpdater.delete?.({ id: bundle.id });
      } catch {
        // Best-effort cleanup if user switched servers mid-download
      }
      return;
    }

    // Persist candidate bundle provenance before set(); native set() may immediately reload JS.
    await writeBundleProvenance(
      bundle.id,
      {
        origin: normalizedServerOrigin,
        edition: remoteEdition,
        version: manifest.version,
        buildTime: manifest.buildTime,
      },
      Preferences,
    );

    // Re-check origin + generation immediately after saving provenance (and before mutating active owner / old origin cache).
    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      bundleMetaMemoryCache.delete(bundle.id);
      try {
        await CapacitorUpdater.delete?.({ id: bundle.id });
      } catch {
        // Best-effort cleanup if user switched servers during provenance write
      }
      return;
    }

    // Read any prior differing origins before set() so their non-rejected installed cache is cleared BEFORE reload.
    const priorOrigins = await clearPriorOriginBeforeTransition(
      CapacitorUpdater,
      Preferences,
      normalizedServerOrigin,
      remoteEdition,
      activeId,
    );
    for (const item of priorOrigins) {
      await clearInstalledOtaVersion(item.origin, item.edition, Preferences);
    }
    await writeActiveOtaOwner(
      {
        origin: normalizedServerOrigin,
        edition: remoteEdition,
        version: manifest.version,
        bundleId: bundle.id,
      },
      Preferences,
    );

    // Final origin + generation check immediately before CapacitorUpdater.set() (zero awaits after this check!)
    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      bundleMetaMemoryCache.delete(bundle.id);
      await clearActiveOtaOwner(Preferences);
      try {
        await CapacitorUpdater.delete?.({ id: bundle.id });
      } catch {
        // Best-effort cleanup if user switched servers before set()
      }
      return;
    }

    setResetGuardState(bundle.id, 'none');
    await CapacitorUpdater.set({ id: bundle.id });

    // If set() resolved without destroying JS context (e.g. resume mode / non-reloading test):
    // confirm installed version ONLY if generation and selection are still intact.
    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      return;
    }
    await Preferences.set({
      key: prefsVersionKey,
      value: String(manifest.version),
    });

    if (applyNow) {
      console.log(`[OTA] v${manifest.version} applied`);
    } else {
      console.log(`[OTA] v${manifest.version} downloaded, will apply on next launch`);
    }
  } catch (err) {
    console.warn('[OTA] Download failed:', err);
  }
}
