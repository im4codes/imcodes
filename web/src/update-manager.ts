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

type OtaVersionSource = 'ci' | 'fallback';

interface LocalAppBuildInfo {
  buildId?: string;
  buildTime?: string;
  builtAt?: string;
  edition?: EnterpriseEdition | string;
}

const PREFS_OTA_VERSION_KEY_PREFIX = 'deck_ota_version';
const PREFS_OTA_REJECTED_KEY_PREFIX = 'deck_ota_rejected_version';
const OTA_ACTIVE_OWNER_KEY = 'deck_ota_active_owner';
const OTA_NEXT_OWNER_KEY = 'deck_ota_next_owner';
const BUNDLE_META_KEY_PREFIX = 'deck_ota_bundle_meta:';
const BUILTIN_BUILD_STORAGE_KEY = 'deck_builtin_build_info';
const OTA_RESET_GUARD_PREFIX = 'deck_ota_reset_guard:';
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

interface OtaBundleProvenance {
  origin: string;
  edition: EnterpriseEdition;
  versionSource?: OtaVersionSource;
  version?: number;
  buildTime?: string;
}

interface ActiveOtaOwner {
  origin: string;
  edition: EnterpriseEdition;
  versionSource?: OtaVersionSource;
  version: number;
  bundleId: string;
}

const bundleMetaMemoryCache = new Map<string, OtaBundleProvenance>();
let activeOtaOwnerMemory: ActiveOtaOwner | null | undefined = undefined;
let nextOtaOwnerMemory: ActiveOtaOwner | null | undefined = undefined;
let updateCheckGeneration = 0;
let otaCommitChain: Promise<void> = Promise.resolve();

async function withOtaCommitLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = otaCommitChain;
  let release!: () => void;
  otaCommitChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseOptionalStrictEdition(
  obj: Record<string, unknown>,
): { status: 'missing' } | { status: 'valid'; edition: EnterpriseEdition } | { status: 'invalid' } {
  if (!Object.prototype.hasOwnProperty.call(obj, 'edition') || obj.edition === undefined) {
    return { status: 'missing' };
  }
  const normalized = typeof obj.edition === 'string' ? normalizeEnterpriseEdition(obj.edition) : null;
  if (!normalized) {
    return { status: 'invalid' };
  }
  return { status: 'valid', edition: normalized };
}

function parseOptionalStrictVersionSource(
  obj: Record<string, unknown>,
): { status: 'missing' } | { status: 'valid'; versionSource: OtaVersionSource } | { status: 'invalid' } {
  if (!Object.prototype.hasOwnProperty.call(obj, 'versionSource') || obj.versionSource === undefined) {
    return { status: 'missing' };
  }
  if (obj.versionSource === 'ci' || obj.versionSource === 'fallback') {
    return { status: 'valid', versionSource: obj.versionSource };
  }
  return { status: 'invalid' };
}

function normalizeManifestSha256(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  return SHA256_HEX_RE.test(normalized) ? normalized : null;
}

export function otaBundleMetaStorageKey(bundleId: string): string {
  return `${BUNDLE_META_KEY_PREFIX}${bundleId}`;
}

export function otaRejectedVersionStorageKey(
  serverUrl: string,
  edition: EnterpriseEdition,
  versionSource: OtaVersionSource = 'ci',
): string {
  const scopePrefix = versionSource === 'fallback'
    ? `${PREFS_OTA_REJECTED_KEY_PREFIX}:fallback`
    : PREFS_OTA_REJECTED_KEY_PREFIX;
  return `${scopePrefix}:${edition}:${normalizeServerOrigin(serverUrl)}`;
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
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) return null;
    const origin = typeof parsed.origin === 'string' ? normalizeServerOrigin(parsed.origin) : '';
    const edition = normalizeEnterpriseEdition(parsed.edition);
    const versionSourceParsed = parseOptionalStrictVersionSource(parsed);
    if (versionSourceParsed.status === 'invalid') return null;
    const bundleId = typeof parsed.bundleId === 'string' ? parsed.bundleId.trim() : '';
    const version = typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? parsed.version : 0;
    if (!origin || !edition || !bundleId) return null;
    return {
      origin,
      edition,
      versionSource: versionSourceParsed.status === 'valid' ? versionSourceParsed.versionSource : 'ci',
      version,
      bundleId,
    };
  } catch {
    return null;
  }
}

interface OwnerStorageSlot {
  key: string;
  label: string;
  getMemory: () => ActiveOtaOwner | null | undefined;
  setMemory: (val: ActiveOtaOwner | null) => void;
}

const ACTIVE_OWNER_SLOT: OwnerStorageSlot = {
  key: OTA_ACTIVE_OWNER_KEY,
  label: 'active',
  getMemory: () => activeOtaOwnerMemory,
  setMemory: (val) => {
    activeOtaOwnerMemory = val;
  },
};

const NEXT_OWNER_SLOT: OwnerStorageSlot = {
  key: OTA_NEXT_OWNER_KEY,
  label: 'next',
  getMemory: () => nextOtaOwnerMemory,
  setMemory: (val) => {
    nextOtaOwnerMemory = val;
  },
};

async function readOtaOwner(
  slot: OwnerStorageSlot,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
): Promise<ActiveOtaOwner | null> {
  try {
    const { value } = await Preferences.get({ key: slot.key });
    if (value === '') {
      slot.setMemory(null);
      return null;
    }
    if (typeof value === 'string') {
      const parsed = parseActiveOtaOwner(value);
      if (parsed) {
        slot.setMemory(parsed);
        return parsed;
      }
      return null;
    }
  } catch {
    // Fall back to in-memory owner only on storage failure
  }
  return slot.getMemory() ?? null;
}

async function writeOtaOwner(
  slot: OwnerStorageSlot,
  owner: ActiveOtaOwner,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<boolean> {
  try {
    await Preferences.set({
      key: slot.key,
      value: JSON.stringify(owner),
    });
    slot.setMemory(owner);
    return true;
  } catch (err) {
    console.warn(`[OTA] Failed to persist ${slot.label} OTA owner:`, err);
    return false;
  }
}

async function clearOtaOwner(
  slot: OwnerStorageSlot,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<void> {
  slot.setMemory(null);
  try {
    await Preferences.set({ key: slot.key, value: '' });
  } catch {
    // Best-effort clear
  }
}

async function clearOtaOwnerIfBundleMatches(
  slot: OwnerStorageSlot,
  expectedBundleId: string,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
): Promise<void> {
  if (!expectedBundleId) return;
  const currentOwner = await readOtaOwner(slot, Preferences);
  if (!currentOwner || currentOwner.bundleId !== expectedBundleId) {
    return;
  }
  await clearOtaOwner(slot, Preferences);
}

async function clearInstalledOtaVersion(
  origin: string,
  edition: EnterpriseEdition,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
  versionSource: OtaVersionSource = 'ci',
): Promise<void> {
  if (!origin) return;
  try {
    await Preferences.set({
      key: otaVersionStorageKey(origin, edition, versionSource),
      value: '',
    });
  } catch {
    // Best-effort clear
  }
}

function parseBundleProvenance(raw: string | null | undefined): OtaBundleProvenance | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) return null;
    const origin = typeof parsed.origin === 'string' ? normalizeServerOrigin(parsed.origin) : '';
    const edition = normalizeEnterpriseEdition(parsed.edition);
    const versionSourceParsed = parseOptionalStrictVersionSource(parsed);
    if (!origin || !edition || versionSourceParsed.status === 'invalid') return null;
    return {
      origin,
      edition,
      versionSource: versionSourceParsed.status === 'valid' ? versionSourceParsed.versionSource : 'ci',
      ...(typeof parsed.version === 'number' && Number.isFinite(parsed.version) ? { version: parsed.version } : {}),
      ...(typeof parsed.buildTime === 'string' ? { buildTime: parsed.buildTime } : {}),
    };
  } catch {
    return null;
  }
}

async function readBundleProvenanceStatus(
  bundleId: string,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
): Promise<{ status: 'missing' } | { status: 'corrupt' } | { status: 'valid'; meta: OtaBundleProvenance }> {
  if (!bundleId || bundleId === 'builtin') return { status: 'missing' };
  try {
    const { value } = await Preferences.get({ key: otaBundleMetaStorageKey(bundleId) });
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = parseBundleProvenance(value);
      if (parsed) {
        bundleMetaMemoryCache.set(bundleId, parsed);
        return { status: 'valid', meta: parsed };
      }
      return { status: 'corrupt' };
    }
  } catch {
    // Fall back to in-memory provenance for this session
  }
  const cached = bundleMetaMemoryCache.get(bundleId);
  return cached ? { status: 'valid', meta: cached } : { status: 'missing' };
}

async function readBundleProvenance(
  bundleId: string,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
): Promise<OtaBundleProvenance | null> {
  const res = await readBundleProvenanceStatus(bundleId, Preferences);
  return res.status === 'valid' ? res.meta : null;
}

async function writeBundleProvenance(
  bundleId: string,
  provenance: OtaBundleProvenance,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
): Promise<boolean> {
  if (!bundleId || bundleId === 'builtin') return false;
  try {
    await Preferences.set({
      key: otaBundleMetaStorageKey(bundleId),
      value: JSON.stringify(provenance),
    });
    bundleMetaMemoryCache.set(bundleId, provenance);
    return true;
  } catch (err) {
    bundleMetaMemoryCache.delete(bundleId);
    console.warn('[OTA] Failed to persist bundle provenance:', err);
    return false;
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

export function otaVersionStorageKey(
  serverUrl: string,
  edition: EnterpriseEdition,
  versionSource: OtaVersionSource = 'ci',
): string {
  const scopePrefix = versionSource === 'fallback'
    ? `${PREFS_OTA_VERSION_KEY_PREFIX}:fallback`
    : PREFS_OTA_VERSION_KEY_PREFIX;
  return `${scopePrefix}:${edition}:${normalizeServerOrigin(serverUrl)}`;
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
  const injected = (globalThis as any).__IMCODES_NATIVE_BUILD_INFO__ as unknown;
  if (isPlainObject(injected) && parseOptionalStrictEdition(injected).status !== 'invalid' && !Number.isNaN(parseBuildTimeMs(injected as LocalAppBuildInfo))) {
    return injected as LocalAppBuildInfo;
  }
  try {
    const raw = globalThis.localStorage?.getItem(BUILTIN_BUILD_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed) || parseOptionalStrictEdition(parsed).status === 'invalid') {
      return null;
    }
    return parsed as LocalAppBuildInfo;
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

type LocalBuildReadResult =
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'valid'; info: LocalAppBuildInfo; raw: Record<string, unknown> };

async function readLocalBuildInfoResult(): Promise<LocalBuildReadResult> {
  try {
    const res = await fetch('/app-build.json', { cache: 'no-cache' });
    if (!res.ok) return { status: 'missing' };
    const parsed = await res.json() as unknown;
    if (!isPlainObject(parsed)) return { status: 'corrupt' };
    if (parseOptionalStrictEdition(parsed).status === 'invalid') {
      return { status: 'corrupt' };
    }
    return { status: 'valid', info: parsed as LocalAppBuildInfo, raw: parsed };
  } catch {
    return { status: 'missing' };
  }
}

async function fetchLocalBuildInfo(): Promise<LocalAppBuildInfo | null> {
  const res = await readLocalBuildInfoResult();
  return res.status === 'valid' ? res.info : null;
}

async function resetBundleToBuiltin(
  CapacitorUpdater: any,
  activeId: string,
  options: {
    deleteBundle?: boolean;
    poison?: {
      origin: string;
      edition: EnterpriseEdition;
      versionSource?: OtaVersionSource;
      version: number;
    } | null;
  } = {},
): Promise<void> {
  if (options.poison && options.poison.version > 0) {
    const versionSource = options.poison.versionSource ?? 'ci';
    try {
      const { Preferences } = await import('@capacitor/preferences');
      await Preferences.set({
        key: otaRejectedVersionStorageKey(options.poison.origin, options.poison.edition, versionSource),
        value: JSON.stringify({ rejectedVersion: options.poison.version }),
      });
      await Preferences.set({
        key: otaVersionStorageKey(options.poison.origin, options.poison.edition, versionSource),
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
    try {
      const { Preferences } = await import('@capacitor/preferences');
      await clearOtaOwner(NEXT_OWNER_SLOT, Preferences);
    } catch {
      nextOtaOwnerMemory = null;
    }
    return true;
  }
  isBuiltinActive = false;

  const { Preferences } = await import('@capacitor/preferences');
  const nextOwnerAtStart = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
  const provenanceStatus = await readBundleProvenanceStatus(activeId, Preferences);
  const bundleMeta = provenanceStatus.status === 'valid' ? provenanceStatus.meta : null;
  const localBuildResult = await readLocalBuildInfoResult();
  const activeBuild = localBuildResult.status === 'valid' ? localBuildResult.info : null;
  const activeMs = parseBuildTimeMs(activeBuild);
  const storedBuiltin = readStoredBuiltinBuildInfo();
  const builtinMs = parseBuildTimeMs(storedBuiltin);
  const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';
  const compiledEdition = resolveCompiledEnterpriseEdition();
  const parsedActiveBuildEdition = localBuildResult.status === 'valid'
    ? parseOptionalStrictEdition(localBuildResult.raw)
    : null;
  const activeBuildEdition = parsedActiveBuildEdition?.status === 'valid' ? parsedActiveBuildEdition.edition : null;
  const activeEdition = activeBuildEdition ?? bundleMeta?.edition ?? compiledEdition;
  const currentOrigin = normalizeServerOrigin((await getServerUrl().catch(() => '')) || '');
  const originMismatched = Boolean(bundleMeta?.origin && currentOrigin && bundleMeta.origin !== currentOrigin);
  const cap = (globalThis as any).Capacitor;
  const missingSpeechBridge = typeof cap?.isPluginAvailable === 'function'
    && !cap.isPluginAvailable(STREAMING_SPEECH_PLUGIN_NAME)
    && !cap.isPluginAvailable('SpeechRecognition');

  // Detect corrupt/tampered bundles whose app-build.json or provenance is corrupt or contradicts compiled JS.
  const editionMismatched = localBuildResult.status === 'corrupt'
    || provenanceStatus.status === 'corrupt'
    || (activeBuildEdition !== null && activeBuildEdition !== compiledEdition)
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
    await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeId, Preferences);
    if (nextOwnerAtStart) {
      await clearOtaOwner(NEXT_OWNER_SLOT, Preferences);
    }
    await resetBundleToBuiltin(CapacitorUpdater, activeId, {
      deleteBundle: true,
      poison: bundleMeta?.origin && parsedVersion > 0
        ? {
            origin: bundleMeta.origin,
            edition: bundleMeta.edition ?? resolveLocalEdition(activeBuild),
            versionSource: bundleMeta.versionSource ?? 'ci',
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
    await clearInstalledOtaVersion(bundleMeta.origin, bundleMeta.edition, Preferences, bundleMeta.versionSource ?? 'ci');
    const activeOwner = await readOtaOwner(ACTIVE_OWNER_SLOT, Preferences);
    if (activeOwner && (activeOwner.bundleId === activeId || activeOwner.origin === bundleMeta.origin)) {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeOwner.bundleId, Preferences);
    }
    if (nextOwnerAtStart && (nextOwnerAtStart.bundleId === activeId || nextOwnerAtStart.origin === bundleMeta.origin)) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwnerAtStart.bundleId, Preferences);
    }
    const latestOrigin = normalizeServerOrigin((await getServerUrl().catch(() => '')) || '');
    if (latestOrigin && latestOrigin !== bundleMeta.origin) {
      await resetBundleToBuiltin(CapacitorUpdater, activeId, { deleteBundle: false, poison: null });
    }
    return false;
  }

  // Clear any pending next-owner marker once cold start has booted into a reconciled active bundle.
  if (nextOwnerAtStart) {
    await clearOtaOwner(NEXT_OWNER_SLOT, Preferences);
  }

  // Active OTA bundle is compatible AND has verified matching provenance (origin, edition):
  // ONLY then confirm it as installed in Preferences (never attribute an unprovenanced bundle to currentOrigin).
  setResetGuardState(activeId, 'none');
  const confirmedVersion = bundleMeta?.version ?? 0;
  const confirmedVersionSource = bundleMeta?.versionSource ?? 'ci';
  if (
    bundleMeta
    && currentOrigin
    && bundleMeta.origin === currentOrigin
    && bundleMeta.edition === compiledEdition
    && confirmedVersion > 0
  ) {
    try {
      await Preferences.set({
        key: otaVersionStorageKey(currentOrigin, bundleMeta.edition, confirmedVersionSource),
        value: String(confirmedVersion),
      });
      await writeOtaOwner(
        ACTIVE_OWNER_SLOT,
        {
          origin: currentOrigin,
          edition: bundleMeta.edition,
          versionSource: confirmedVersionSource,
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

function pushUniqueOtaOrigin(
  list: Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }>,
  item: { origin: string; edition: EnterpriseEdition; versionSource?: OtaVersionSource },
): void {
  const versionSource = item.versionSource ?? 'ci';
  if (
    !list.some(
      (entry) =>
        entry.origin === item.origin
        && entry.edition === item.edition
        && entry.versionSource === versionSource,
    )
  ) {
    list.push({ origin: item.origin, edition: item.edition, versionSource });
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
  targetVersionSource: OtaVersionSource,
  knownActiveId?: string,
): Promise<Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }>> {
  const toClear: Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }> = [];
  const activeId = knownActiveId !== undefined ? knownActiveId : await readCurrentBundleId(CapacitorUpdater);
  const isCurrentlyBuiltin = !activeId || activeId === 'builtin';
  if (!isCurrentlyBuiltin) {
    const activeMeta = await readBundleProvenance(activeId, Preferences);
    const activeSource = activeMeta?.versionSource ?? 'ci';
    if (
      activeMeta
      && (activeMeta.origin !== targetOrigin || activeMeta.edition !== targetEdition || activeSource !== targetVersionSource)
    ) {
      pushUniqueOtaOrigin(toClear, { origin: activeMeta.origin, edition: activeMeta.edition, versionSource: activeSource });
    }
  }
  for (const slot of [ACTIVE_OWNER_SLOT, NEXT_OWNER_SLOT]) {
    const owner = await readOtaOwner(slot, Preferences);
    const ownerSource = owner?.versionSource ?? 'ci';
    if (
      owner
      && (owner.origin !== targetOrigin || owner.edition !== targetEdition || ownerSource !== targetVersionSource)
    ) {
      pushUniqueOtaOrigin(toClear, { origin: owner.origin, edition: owner.edition, versionSource: ownerSource });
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

  await withOtaCommitLock(async () => {
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    const activeId = knownActiveId !== undefined ? knownActiveId : await readCurrentBundleId(CapacitorUpdater);
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    const isCurrentlyBuiltin = !activeId || activeId === 'builtin';
    let bundleToReset = '';
    const originsToClear: Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }> = [];

    if (!isCurrentlyBuiltin) {
      const activeMeta = await readBundleProvenance(activeId, Preferences);
      if (activeMeta && (activeMeta.origin !== targetOrigin || activeMeta.edition !== targetEdition)) {
        bundleToReset = activeId;
        pushUniqueOtaOrigin(originsToClear, {
          origin: activeMeta.origin,
          edition: activeMeta.edition,
          versionSource: activeMeta.versionSource ?? 'ci',
        });
      }
    }

    const activeOwner = await readOtaOwner(ACTIVE_OWNER_SLOT, Preferences);
    if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
      if (!bundleToReset) {
        bundleToReset = activeOwner.bundleId;
      }
      pushUniqueOtaOrigin(originsToClear, {
        origin: activeOwner.origin,
        edition: activeOwner.edition,
        versionSource: activeOwner.versionSource ?? 'ci',
      });
    }

    const nextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
    let nextBundleToCancel = '';
    if (nextOwner && (nextOwner.origin !== targetOrigin || nextOwner.edition !== targetEdition)) {
      nextBundleToCancel = nextOwner.bundleId;
      pushUniqueOtaOrigin(originsToClear, {
        origin: nextOwner.origin,
        edition: nextOwner.edition,
        versionSource: nextOwner.versionSource ?? 'ci',
      });
    }

    if (!bundleToReset && !nextBundleToCancel && originsToClear.length === 0) return;
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    // Perform Preferences cleanup BEFORE reset() because native reset() reloads and may never resolve.
    for (const item of originsToClear) {
      if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
      await clearInstalledOtaVersion(item.origin, item.edition, Preferences, item.versionSource);
    }
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
    if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeOwner.bundleId, Preferences);
    }
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
    if (nextOwner && (nextOwner.origin !== targetOrigin || nextOwner.edition !== targetEdition)) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences);
    }

    if (nextBundleToCancel && !bundleToReset) {
      if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
      // Active bundle is already builtin or matches targetOrigin: cancel the queued next bundle
      // without calling reset(), so the live WebView does not reload mid-session.
      const fallbackNextId = isCurrentlyBuiltin ? 'builtin' : activeId;
      if (typeof CapacitorUpdater?.next === 'function') {
        try {
          await CapacitorUpdater.next({ id: fallbackNextId });
        } catch {
          // Best-effort clear of native NEXT_VERSION before deleting zip
        }
      }
      bundleMetaMemoryCache.delete(nextBundleToCancel);
      try {
        await CapacitorUpdater.delete?.({ id: nextBundleToCancel });
      } catch {
        // Best-effort cleanup of cancelled candidate bundle
      }
      return;
    }

    // Final check immediately before CapacitorUpdater.reset() (zero awaits after this check).
    if (!bundleToReset || !(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    await resetBundleToBuiltin(CapacitorUpdater, bundleToReset, { deleteBundle: false, poison: null });
  });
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
  let rawManifestJson: unknown;
  try {
    const res = await fetch(`${serverUrl.replace(/\/+$/, '')}/api/updates/manifest.json`, {
      cache: 'no-cache',
    });
    if (!res.ok) {
      await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
      return;
    }
    rawManifestJson = await res.json();
  } catch {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
    return; // offline or server unreachable — silent
  }

  if (!isPlainObject(rawManifestJson)) {
    console.warn('[OTA] Skipping non-object OTA manifest');
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
    return;
  }

  const parsedRemoteEdition = parseOptionalStrictEdition(rawManifestJson);
  if (parsedRemoteEdition.status === 'invalid') {
    console.warn(`[OTA] Skipping invalid edition manifest (remote=${String(rawManifestJson.edition)})`);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, compiledEdition, generation);
    return;
  }
  const remoteEdition: EnterpriseEdition = parsedRemoteEdition.status === 'valid'
    ? parsedRemoteEdition.edition
    : 'public';

  const parsedVersionSource = parseOptionalStrictVersionSource(rawManifestJson);
  if (parsedVersionSource.status === 'invalid') {
    console.warn(`[OTA] Skipping invalid versionSource manifest (versionSource=${String(rawManifestJson.versionSource)})`);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation);
    return;
  }
  const remoteVersionSource: OtaVersionSource = parsedVersionSource.status === 'valid'
    ? parsedVersionSource.versionSource
    : 'ci';

  const manifestVersion = typeof rawManifestJson.version === 'number' && Number.isFinite(rawManifestJson.version)
    ? rawManifestJson.version
    : 0;
  if (manifestVersion <= 0) {
    console.warn(`[OTA] Skipping unversioned OTA manifest (version=${String(rawManifestJson.version ?? '')})`);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation);
    return;
  }

  const manifestUrl = typeof rawManifestJson.url === 'string' ? rawManifestJson.url.trim() : '';
  const manifestSha256 = normalizeManifestSha256(rawManifestJson.sha256);
  if (!manifestUrl || !manifestSha256) {
    console.warn('[OTA] Skipping OTA manifest with missing/invalid url or sha256');
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation);
    return;
  }
  const manifestBuildTime = typeof rawManifestJson.buildTime === 'string' ? rawManifestJson.buildTime.trim() : undefined;

  // Read stored installed version scoped to (normalizedServerOrigin, remoteEdition, remoteVersionSource),
  // combined with verified active provenance version when the active bundle matches the same origin, edition, and sequence.
  const prefsVersionKey = otaVersionStorageKey(normalizedServerOrigin, remoteEdition, remoteVersionSource);
  let storedVersion = 0;
  try {
    const { value: storedStr } = await Preferences.get({ key: prefsVersionKey });
    storedVersion = parseVersionNumber(storedStr);
  } catch {
    storedVersion = 0;
  }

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
  const activeMatchesSameSequence = Boolean(
    (isCurrentlyBuiltin && compiledEdition === remoteEdition && remoteVersionSource === 'ci')
    || (
      activeMeta !== null
      && activeMeta.origin === normalizedServerOrigin
      && activeMeta.edition === remoteEdition
      && (activeMeta.versionSource ?? 'ci') === remoteVersionSource
    ),
  );

  const nextOwner = !applyNow ? await readOtaOwner(NEXT_OWNER_SLOT, Preferences) : null;
  if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
    return;
  }

  const verifiedActiveVersion = activeMatchesSameSequence
    && activeMeta !== null
    && typeof activeMeta.version === 'number'
    && Number.isFinite(activeMeta.version)
    && activeMeta.version > 0
    ? activeMeta.version
    : 0;
  const nextMatchesSameSequence = !applyNow && Boolean(
    nextOwner !== null
    && nextOwner.origin === normalizedServerOrigin
    && nextOwner.edition === remoteEdition
    && (nextOwner.versionSource ?? 'ci') === remoteVersionSource,
  );
  const verifiedNextVersion = nextMatchesSameSequence
    && nextOwner !== null
    && typeof nextOwner.version === 'number'
    && Number.isFinite(nextOwner.version)
    && nextOwner.version > 0
    ? nextOwner.version
    : 0;
  const effectiveInstalledVersion = Math.max(storedVersion, verifiedActiveVersion, verifiedNextVersion);

  if ((activeMatchesSameSequence || nextMatchesSameSequence) && manifestVersion <= effectiveInstalledVersion) {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    return;
  }

  const { value: rejectedStr } = await Preferences.get({
    key: otaRejectedVersionStorageKey(normalizedServerOrigin, remoteEdition, remoteVersionSource),
  });
  const rejectedVersion = parseRejectedOtaVersion(rejectedStr);
  if (manifestVersion <= rejectedVersion) {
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
  // - Same origin + same edition (across both same and cross versionSource) compares against active localMs and matching builtin.
  // - Cross-edition / cross-origin transitions compare against builtinMs only when target === builtinEdition,
  //   so switching back from enterprise OTA to an older public server resets cleanly to the newer public builtin.
  let baselineMs = Number.NaN;
  if (!activeBelongsToOtherOrigin && remoteEdition === localEdition && !Number.isNaN(localMs)) {
    baselineMs = localMs;
  }
  if (remoteEdition === builtinEdition && !Number.isNaN(builtinMs)) {
    baselineMs = Number.isNaN(baselineMs) ? builtinMs : Math.max(baselineMs, builtinMs);
  }

  const remoteMs = manifestBuildTime ? Date.parse(manifestBuildTime) : Number.NaN;
  if (Number.isNaN(remoteMs) || (!Number.isNaN(baselineMs) && remoteMs <= baselineMs)) {
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    return;
  }

  // Verify selected server hasn't changed while fetching manifest/build info
  if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
    return;
  }

  // Build absolute download URL
  const bundleUrl = manifestUrl.startsWith('http')
    ? manifestUrl
    : `${serverUrl.replace(/\/+$/, '')}${manifestUrl}`;

  // Download with SHA-256 verification
  try {
    const bundle = await CapacitorUpdater.download({
      url: bundleUrl,
      version: String(manifestVersion),
      checksum: manifestSha256,
    });

    const deleteCandidateBundle = async (): Promise<void> => {
      bundleMetaMemoryCache.delete(bundle.id);
      try {
        await CapacitorUpdater.delete?.({ id: bundle.id });
      } catch {
        // Best-effort cleanup for orphaned candidate bundle
      }
    };

    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      await deleteCandidateBundle();
      return;
    }

    // Persist candidate bundle provenance as a strict precondition before commit;
    // native set() may immediately reload JS into a fresh context that needs persisted provenance.
    const provenanceSaved = await writeBundleProvenance(
      bundle.id,
      {
        origin: normalizedServerOrigin,
        edition: remoteEdition,
        versionSource: remoteVersionSource,
        version: manifestVersion,
        buildTime: manifestBuildTime,
      },
      Preferences,
    );
    if (!provenanceSaved) {
      await deleteCandidateBundle();
      await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
      return;
    }

    // Re-check origin + generation immediately after saving provenance.
    if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
      await deleteCandidateBundle();
      return;
    }

    // Serialize Preferences mutations, active-owner updates, and CapacitorUpdater.set()
    // so concurrent server switches never clear or overwrite a newer check's owner.
    let rollbackAfterLock = false;
    await withOtaCommitLock(async () => {
      if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
        await deleteCandidateBundle();
        return;
      }

      const priorOrigins = await clearPriorOriginBeforeTransition(
        CapacitorUpdater,
        Preferences,
        normalizedServerOrigin,
        remoteEdition,
        remoteVersionSource,
        activeId,
      );
      if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
        await deleteCandidateBundle();
        return;
      }

      for (const item of priorOrigins) {
        await clearInstalledOtaVersion(item.origin, item.edition, Preferences, item.versionSource);
        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          await deleteCandidateBundle();
          return;
        }
      }

      const previousNextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
      const nextOwnerRecord: ActiveOtaOwner = {
        origin: normalizedServerOrigin,
        edition: remoteEdition,
        versionSource: remoteVersionSource,
        version: manifestVersion,
        bundleId: bundle.id,
      };
      const targetSlot = applyNow ? ACTIVE_OWNER_SLOT : NEXT_OWNER_SLOT;
      const ownerSaved = await writeOtaOwner(targetSlot, nextOwnerRecord, Preferences);
      if (!ownerSaved) {
        await deleteCandidateBundle();
        rollbackAfterLock = true;
        return;
      }

      const revertOwnerBeforeCommit = async (): Promise<void> => {
        if (applyNow) {
          await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, bundle.id, Preferences);
        } else if (previousNextOwner && previousNextOwner.bundleId !== bundle.id) {
          await writeOtaOwner(NEXT_OWNER_SLOT, previousNextOwner, Preferences);
        } else {
          await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, bundle.id, Preferences);
        }
      };

      // Final origin + generation check immediately before CapacitorUpdater.set() / next()
      if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
        await revertOwnerBeforeCommit();
        await deleteCandidateBundle();
        return;
      }

      if (applyNow) {
        try {
          setResetGuardState(bundle.id, 'none');
          await clearOtaOwner(NEXT_OWNER_SLOT, Preferences);
          await CapacitorUpdater.set({ id: bundle.id });
        } catch (applyErr) {
          await revertOwnerBeforeCommit();
          await deleteCandidateBundle();
          throw applyErr;
        }

        // CapacitorUpdater.set() has already applied the bundle. Confirm installed version as
        // best-effort; if this trailing write fails, preserve owner/provenance so startup
        // reconcileActiveOtaBundle() confirms it on next cold start without deleting the bundle.
        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          return;
        }
        try {
          await Preferences.set({
            key: prefsVersionKey,
            value: String(manifestVersion),
          });
        } catch (confirmErr) {
          console.warn('[OTA] Failed to confirm installed OTA version after set():', confirmErr);
        }
        if (previousNextOwner && previousNextOwner.bundleId && previousNextOwner.bundleId !== bundle.id) {
          bundleMetaMemoryCache.delete(previousNextOwner.bundleId);
          try {
            await CapacitorUpdater.delete?.({ id: previousNextOwner.bundleId });
          } catch {
            // Best-effort cleanup for superseded queued bundle
          }
        }
        console.log(`[OTA] v${manifestVersion} applied`);
      } else {
        try {
          if (typeof CapacitorUpdater?.next !== 'function') {
            throw new Error('CapacitorUpdater.next is unavailable');
          }
          setResetGuardState(bundle.id, 'none');
          await CapacitorUpdater.next({ id: bundle.id });
        } catch (queueErr) {
          await revertOwnerBeforeCommit();
          await deleteCandidateBundle();
          throw queueErr;
        }

        // Do not confirm prefsVersionKey yet: native has only queued next(), not booted it.
        // Startup reconcileActiveOtaBundle() confirms prefsVersionKey and activeOwner once booted.
        if (previousNextOwner && previousNextOwner.bundleId && previousNextOwner.bundleId !== bundle.id) {
          bundleMetaMemoryCache.delete(previousNextOwner.bundleId);
          try {
            await CapacitorUpdater.delete?.({ id: previousNextOwner.bundleId });
          } catch {
            // Best-effort cleanup for superseded queued bundle
          }
        }
        console.log(`[OTA] v${manifestVersion} downloaded, will apply on next launch`);
      }
    });
    if (rollbackAfterLock) {
      await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
    }
  } catch (err) {
    console.warn('[OTA] Download failed:', err);
    await rollbackMismatchedOtaOnServerSwitch(CapacitorUpdater, Preferences, normalizedServerOrigin, remoteEdition, generation, activeId);
  }
}
