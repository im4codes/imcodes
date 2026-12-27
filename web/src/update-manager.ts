/**
 * OTA update manager — checks for web bundle updates from the self-hosted server.
 *
 * Strategy ("download first, restart later"):
 * - On cold start: already-staged `next` bundles promote instantaneously from local disk;
 *   any newer remote manifest downloads + verifies in the background and stages via `next()`
 *   with a kill-only delay, dispatching `OTA_UPDATE_READY_EVENT` for optional user restart.
 * - On resume from background: download + stage only, emitting `OTA_UPDATE_READY_EVENT`
 *   (applied immediately if the user taps Restart, or automatically on next cold launch).
 *
 * Uses @capgo/capacitor-updater in manual mode so we can point at the
 * user's configured server URL (not a hardcoded Capgo endpoint).
 */

import { STREAMING_SPEECH_PLUGIN_NAME } from '@shared/voice-recognition.js';
import { normalizeEnterpriseEdition, type EnterpriseEdition } from '@shared/enterprise-contract.js';
import { OTA_UPDATE_READY_EVENT, type OtaUpdateReadyDetail } from './app-update';
import * as nativeMod from './native';
import { isNative, getServerUrl } from './native';
import { raceWithTimeout } from './util/async-timeout.js';

const OTA_IPC_TIMEOUT_MS = 2_500;
const OTA_MANIFEST_TIMEOUT_MS = 10_000;
const OTA_STARTUP_BUDGET_MS = 6_000;

let resumeListenerMounted = false;

function stepBudgetMs(deadlineAt?: number, stepMax = OTA_IPC_TIMEOUT_MS): number {
  if (!deadlineAt || deadlineAt <= 0) return stepMax;
  return Math.max(50, Math.min(stepMax, deadlineAt - Date.now()));
}

export { OTA_UPDATE_READY_EVENT, type OtaUpdateReadyDetail };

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
let pendingOtaUpdateReady: OtaUpdateReadyDetail | null = null;
const knownTargetEditionByOrigin = new Map<string, EnterpriseEdition>();
const failedRollbackCandidateKeys = new Set<string>();

function incompatibleCandidateKey(origin: string, bundleId: string): string {
  return `${origin}::${bundleId}`;
}

function clearFailedRollbackCandidatesForOriginEdition(
  origin: string,
  edition: EnterpriseEdition,
): void {
  const prefix = `${origin}::`;
  for (const key of failedRollbackCandidateKeys) {
    if (!key.startsWith(prefix)) continue;
    const bundleId = key.slice(prefix.length);
    const cachedMeta = bundleMetaMemoryCache.get(bundleId);
    if (cachedMeta && cachedMeta.edition === edition) {
      failedRollbackCandidateKeys.delete(key);
    }
  }
}

function isSameReadyIdentity(a: OtaUpdateReadyDetail | null, b: OtaUpdateReadyDetail | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.origin === b.origin
    && a.version === b.version
    && (a.buildTime ?? '') === (b.buildTime ?? '');
}

function setPendingOtaUpdateReady(detail: OtaUpdateReadyDetail | null): void {
  if (isSameReadyIdentity(pendingOtaUpdateReady, detail)) {
    return;
  }
  pendingOtaUpdateReady = detail;
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<OtaUpdateReadyDetail | null>(OTA_UPDATE_READY_EVENT, { detail }));
  }
}

export function getPendingOtaUpdateReady(): OtaUpdateReadyDetail | null {
  return pendingOtaUpdateReady;
}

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

type OwnerReadStatus =
  | { status: 'valid'; owner: ActiveOtaOwner }
  | { status: 'missing' }
  | { status: 'unknown' };

async function readOtaOwnerStatus(
  slot: OwnerStorageSlot,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<OwnerReadStatus> {
  try {
    const res = await raceWithTimeout<{ value: string | null } | typeof OTA_IPC_TIMED_OUT>(
      Preferences.get({ key: slot.key }),
      timeoutMs,
      () => OTA_IPC_TIMED_OUT,
    );
    if (res === OTA_IPC_TIMED_OUT) {
      const mem = slot.getMemory();
      return mem ? { status: 'valid', owner: mem } : { status: 'unknown' };
    }
    const { value } = res;
    if (value === '') {
      slot.setMemory(null);
      return { status: 'missing' };
    }
    if (typeof value === 'string') {
      const parsed = parseActiveOtaOwner(value);
      if (parsed) {
        slot.setMemory(parsed);
        return { status: 'valid', owner: parsed };
      }
      return { status: 'missing' };
    }
    return { status: 'missing' };
  } catch {
    const mem = slot.getMemory();
    return mem ? { status: 'valid', owner: mem } : { status: 'unknown' };
  }
}

async function readOtaOwner(
  slot: OwnerStorageSlot,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<ActiveOtaOwner | null> {
  const res = await readOtaOwnerStatus(slot, Preferences, timeoutMs);
  return res.status === 'valid' ? res.owner : null;
}

async function writeOtaOwner(
  slot: OwnerStorageSlot,
  owner: ActiveOtaOwner,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<boolean> {
  try {
    const ok = await raceWithTimeout(
      Preferences.set({
        key: slot.key,
        value: JSON.stringify(owner),
      }).then(() => true),
      timeoutMs,
      () => false,
    );
    if (!ok) {
      console.warn(`[OTA] Timed out persisting ${slot.label} OTA owner`);
      return false;
    }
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
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<void> {
  slot.setMemory(null);
  try {
    await raceWithTimeout(
      Preferences.set({ key: slot.key, value: '' }).then(() => undefined),
      timeoutMs,
      () => undefined,
    );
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
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<void> {
  if (!expectedBundleId) return;
  const currentOwner = await readOtaOwner(slot, Preferences, timeoutMs);
  if (!currentOwner || currentOwner.bundleId !== expectedBundleId) {
    return;
  }
  await clearOtaOwner(slot, Preferences, timeoutMs);
}

async function clearInstalledOtaVersion(
  origin: string,
  edition: EnterpriseEdition,
  Preferences: { set: (opts: { key: string; value: string }) => Promise<void> },
  versionSource: OtaVersionSource = 'ci',
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<void> {
  if (!origin) return;
  try {
    await raceWithTimeout(
      Preferences.set({
        key: otaVersionStorageKey(origin, edition, versionSource),
        value: '',
      }).then(() => undefined),
      timeoutMs,
      () => undefined,
    );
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
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<{ status: 'missing' } | { status: 'corrupt' } | { status: 'unknown' } | { status: 'valid'; meta: OtaBundleProvenance }> {
  if (!bundleId || bundleId === 'builtin') return { status: 'missing' };
  try {
    const res = await raceWithTimeout<{ value: string | null } | typeof OTA_IPC_TIMED_OUT>(
      Preferences.get({ key: otaBundleMetaStorageKey(bundleId) }),
      timeoutMs,
      () => OTA_IPC_TIMED_OUT,
    );
    if (res === OTA_IPC_TIMED_OUT) {
      const cached = bundleMetaMemoryCache.get(bundleId);
      return cached ? { status: 'valid', meta: cached } : { status: 'unknown' };
    }
    const { value } = res;
    if (typeof value === 'string' && value.trim().length > 0) {
      const parsed = parseBundleProvenance(value);
      if (parsed) {
        bundleMetaMemoryCache.set(bundleId, parsed);
        return { status: 'valid', meta: parsed };
      }
      return { status: 'corrupt' };
    }
    return { status: 'missing' };
  } catch {
    const cached = bundleMetaMemoryCache.get(bundleId);
    return cached ? { status: 'valid', meta: cached } : { status: 'unknown' };
  }
}

async function readOtaPrefValueStatus(
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
  key: string,
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<{ status: 'ok'; value: string | null } | { status: 'unknown' }> {
  try {
    const res = await raceWithTimeout<{ value: string | null } | typeof OTA_IPC_TIMED_OUT>(
      Preferences.get({ key }),
      timeoutMs,
      () => OTA_IPC_TIMED_OUT,
    );
    if (res === OTA_IPC_TIMED_OUT) return { status: 'unknown' };
    return { status: 'ok', value: res?.value ?? null };
  } catch {
    return { status: 'unknown' };
  }
}

async function readBundleProvenance(
  bundleId: string,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<OtaBundleProvenance | null> {
  const res = await readBundleProvenanceStatus(bundleId, Preferences, timeoutMs);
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
const failedRollbackBundleIds = new Set<string>();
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

type CurrentOriginStatus =
  | { status: 'known'; origin: string }
  | { status: 'unset' }
  | { status: 'unavailable' };

const OTA_ORIGIN_TIMEOUT_SENTINEL = Symbol('ota_origin_timeout');

async function readCurrentServerOriginStatus(timeoutMs = OTA_IPC_TIMEOUT_MS): Promise<CurrentOriginStatus> {
  let withStatusFn: typeof nativeMod.getServerUrlWithStatus | undefined;
  try {
    if (typeof nativeMod.getServerUrlWithStatus === 'function') {
      withStatusFn = nativeMod.getServerUrlWithStatus;
    }
  } catch {
    withStatusFn = undefined;
  }
  if (withStatusFn) {
    const res = await withStatusFn(timeoutMs);
    if (res.status === 'unavailable') return { status: 'unavailable' };
    const origin = normalizeServerOrigin(res.url ?? '');
    return origin ? { status: 'known', origin } : { status: 'unset' };
  }
  try {
    const urlRes = await raceWithTimeout<string | null | typeof OTA_ORIGIN_TIMEOUT_SENTINEL>(
      nativeMod.getServerUrl(),
      timeoutMs,
      () => OTA_ORIGIN_TIMEOUT_SENTINEL,
    );
    if (urlRes === OTA_ORIGIN_TIMEOUT_SENTINEL) return { status: 'unavailable' };
    const origin = normalizeServerOrigin(urlRes ?? '');
    return origin ? { status: 'known', origin } : { status: 'unset' };
  } catch {
    return { status: 'unavailable' };
  }
}

type LocalBuildReadResult =
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'unknown' }
  | { status: 'valid'; info: LocalAppBuildInfo; raw: Record<string, unknown> };

async function readLocalBuildInfoResult(timeoutMs = OTA_IPC_TIMEOUT_MS): Promise<LocalBuildReadResult> {
  let aborted = false;
  let rejectAbort: ((reason?: unknown) => void) | null = null;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const timer = setTimeout(() => {
    aborted = true;
    rejectAbort?.(new Error('local_build_timeout'));
  }, Math.max(50, timeoutMs));
  let res: Response | null = null;
  let cloned: Response | null = null;
  try {
    const fetchPromise = fetch('/app-build.json', { cache: 'no-cache' });
    fetchPromise.catch(() => {});
    res = await Promise.race([fetchPromise, abortPromise]);
    if (aborted) return { status: 'unknown' };
    if (!res.ok) return { status: 'missing' };
    const jsonSource = typeof res.clone === 'function' ? res.clone() : res;
    if (jsonSource !== res) cloned = jsonSource;
    const jsonPromise = jsonSource.json() as Promise<unknown>;
    jsonPromise.catch(() => {});
    const parsed = await Promise.race([jsonPromise, abortPromise]);
    if (aborted) return { status: 'unknown' };
    if (!isPlainObject(parsed)) return { status: 'corrupt' };
    if (parseOptionalStrictEdition(parsed).status === 'invalid') {
      return { status: 'corrupt' };
    }
    return { status: 'valid', info: parsed as LocalAppBuildInfo, raw: parsed };
  } catch {
    if (aborted) {
      void cloned?.body?.cancel?.().catch(() => {});
      void res?.body?.cancel?.().catch(() => {});
      return { status: 'unknown' };
    }
    return { status: 'missing' };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLocalBuildInfo(): Promise<LocalAppBuildInfo | null> {
  const res = await readLocalBuildInfoResult();
  return res.status === 'valid' ? res.info : null;
}

async function persistOtaPoison(
  poison: {
    origin: string;
    edition: EnterpriseEdition;
    versionSource?: OtaVersionSource;
    version: number;
  },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<void> {
  if (poison.version <= 0) return;
  const versionSource = poison.versionSource ?? 'ci';
  try {
    const { Preferences } = await import('@capacitor/preferences');
    await raceWithTimeout(
      Preferences.set({
        key: otaRejectedVersionStorageKey(poison.origin, poison.edition, versionSource),
        value: JSON.stringify({ rejectedVersion: poison.version }),
      }).then(() => undefined),
      timeoutMs,
      () => undefined,
    );
    await raceWithTimeout(
      Preferences.set({
        key: otaVersionStorageKey(poison.origin, poison.edition, versionSource),
        value: String(poison.version),
      }).then(() => undefined),
      timeoutMs,
      () => undefined,
    );
  } catch {
    // Best-effort version poison so the rejected bundle is not re-downloaded from its origin
  }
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
    deadlineAt?: number;
  } = {},
): Promise<boolean> {
  if (options.poison) {
    await persistOtaPoison(options.poison, stepBudgetMs(options.deadlineAt));
  }

  const guardState = getResetGuardState(activeId);
  if (guardState === '1') {
    // Already exhausted reset attempts for this bundle in this session.
    return false;
  }

  // Allow at most one bounded retry if the initial reset() call rejected;
  // if reset() resolves, immediately lock the guard at '1' to prevent reload loops.
  const isRetryAttempt = guardState === 'retry:1';
  setResetGuardState(activeId, '1');

  let resetSucceeded = true;
  setPendingOtaUpdateReady(null);
  try {
    const resetRes = await raceWithTimeout<unknown>(
      Promise.resolve(CapacitorUpdater.reset?.({ toLastSuccessful: false })),
      stepBudgetMs(options.deadlineAt),
      () => OTA_IPC_TIMED_OUT,
    );
    if (resetRes === OTA_IPC_TIMED_OUT) {
      resetSucceeded = false;
      if (!isRetryAttempt) {
        setResetGuardState(activeId, 'retry:1');
      }
    }
  } catch (err) {
    resetSucceeded = false;
    console.warn('[OTA] Failed to reset incompatible bundle:', err);
    if (!isRetryAttempt) {
      setResetGuardState(activeId, 'retry:1');
    }
  }
  if (options.deleteBundle) {
    try {
      await raceWithTimeout(
        Promise.resolve(CapacitorUpdater.delete?.({ id: activeId })).then(() => undefined),
        stepBudgetMs(options.deadlineAt),
        () => undefined,
      );
    } catch {
      // Active bundle may only be deletable after reload onto builtin
    }
  }
  return resetSucceeded;
}

type NativeNextState =
  | { status: 'known'; bundleId: string }
  | { status: 'unknown' };

const OTA_IPC_TIMED_OUT = Symbol('ota_ipc_timed_out');

async function readNativeNextState(CapacitorUpdater: any, timeoutMs = OTA_IPC_TIMEOUT_MS): Promise<NativeNextState> {
  if (typeof CapacitorUpdater?.getNextBundle !== 'function') {
    return { status: 'unknown' };
  }
  try {
    const next = await raceWithTimeout<any>(
      CapacitorUpdater.getNextBundle(),
      timeoutMs,
      () => OTA_IPC_TIMED_OUT,
    );
    if (next === OTA_IPC_TIMED_OUT) {
      return { status: 'unknown' };
    }
    if (next === null || next === undefined) {
      return { status: 'known', bundleId: '' };
    }
    const id = typeof next?.id === 'string'
      ? next.id.trim()
      : (typeof next?.bundle?.id === 'string' ? next.bundle.id.trim() : '');
    return { status: 'known', bundleId: id };
  } catch {
    return { status: 'unknown' };
  }
}

function hasPendingNativeOtaBundle(bundleId: string): boolean {
  return Boolean(bundleId && bundleId !== 'builtin');
}

async function armKillDelayBestEffort(CapacitorUpdater: any, timeoutMs = OTA_IPC_TIMEOUT_MS): Promise<void> {
  try {
    await raceWithTimeout(
      Promise.resolve(CapacitorUpdater.setMultiDelay?.({ delayConditions: [{ kind: 'kill' }] })).then(() => undefined),
      timeoutMs,
      () => undefined,
    );
  } catch {
    // Keep kill delay guard active so background transitions cannot activate pending bundle
  }
}

async function cancelNativePendingNext(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  fallbackNextId: string,
  expectedNextBundleId: string,
  nextOwner: ActiveOtaOwner | null,
  options: {
    deleteBundle?: boolean;
    deleteSkipId?: string;
    clearDelayAfterCancel?: boolean;
    deadlineAt?: number;
  } = {},
): Promise<boolean> {
  const { deadlineAt } = options;
  const hasGetNextBundle = typeof CapacitorUpdater?.getNextBundle === 'function';
  const initialState = await readNativeNextState(CapacitorUpdater, stepBudgetMs(deadlineAt));
  const targetBundleToDelete = (initialState.status === 'known' ? initialState.bundleId : '') || expectedNextBundleId;
  let clearedInNative = initialState.status === 'known'
    ? (!hasPendingNativeOtaBundle(initialState.bundleId) || initialState.bundleId === fallbackNextId)
    : (!hasGetNextBundle && !hasPendingNativeOtaBundle(expectedNextBundleId));

  if (!clearedInNative && typeof CapacitorUpdater?.next === 'function') {
    try {
      const nextRes = await raceWithTimeout<unknown>(
        Promise.resolve(CapacitorUpdater.next({ id: fallbackNextId })),
        stepBudgetMs(deadlineAt),
        () => OTA_IPC_TIMED_OUT,
      );
      if (nextRes === OTA_IPC_TIMED_OUT) {
        clearedInNative = false;
      } else if (hasGetNextBundle) {
        const confirmState = await readNativeNextState(CapacitorUpdater, stepBudgetMs(deadlineAt));
        clearedInNative = confirmState.status === 'known'
          && (!hasPendingNativeOtaBundle(confirmState.bundleId) || confirmState.bundleId === fallbackNextId);
      } else {
        clearedInNative = true;
      }
    } catch {
      clearedInNative = false;
    }
  }

  if (!clearedInNative) {
    setPendingOtaUpdateReady(null);
    await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    return false;
  }

  if (options.clearDelayAfterCancel !== false) {
    try {
      await raceWithTimeout(
        Promise.resolve(CapacitorUpdater.cancelDelay?.()).then(() => undefined),
        Math.min(OTA_IPC_TIMEOUT_MS, stepBudgetMs(deadlineAt)),
        () => undefined,
      );
    } catch {
      // Best-effort clear
    }
  }

  if (nextOwner && (nextOwner.bundleId === targetBundleToDelete || !targetBundleToDelete || nextOwner.bundleId !== fallbackNextId)) {
    await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences, stepBudgetMs(deadlineAt));
  }
  setPendingOtaUpdateReady(null);

  if (
    options.deleteBundle !== false
    && targetBundleToDelete
    && targetBundleToDelete !== 'builtin'
    && targetBundleToDelete !== fallbackNextId
    && targetBundleToDelete !== options.deleteSkipId
  ) {
    bundleMetaMemoryCache.delete(targetBundleToDelete);
    try {
      await raceWithTimeout(
        Promise.resolve(CapacitorUpdater.delete?.({ id: targetBundleToDelete })).then(() => undefined),
        stepBudgetMs(deadlineAt),
        () => undefined,
      );
    } catch {
      // Best-effort cleanup of cancelled bundle zip
    }
  }

  return true;
}

interface ResolvedActiveAttribution {
  provenanceStatus: 'missing' | 'corrupt' | 'unknown' | 'valid';
  effectiveMeta: OtaBundleProvenance | null;
}

async function resolveActiveBundleAttribution(
  activeId: string,
  Preferences: { get: (opts: { key: string }) => Promise<{ value: string | null }> },
  timeoutMs = OTA_IPC_TIMEOUT_MS,
): Promise<ResolvedActiveAttribution> {
  if (!activeId || activeId === 'builtin') {
    return { provenanceStatus: 'missing', effectiveMeta: null };
  }
  const provenance = await readBundleProvenanceStatus(activeId, Preferences, timeoutMs);
  if (provenance.status === 'corrupt') {
    return { provenanceStatus: 'corrupt', effectiveMeta: null };
  }
  if (provenance.status === 'valid') {
    return { provenanceStatus: 'valid', effectiveMeta: provenance.meta };
  }
  const activeOwnerStatus = await readOtaOwnerStatus(ACTIVE_OWNER_SLOT, Preferences, timeoutMs);
  if (activeOwnerStatus.status === 'valid' && activeOwnerStatus.owner.bundleId === activeId) {
    const activeOwner = activeOwnerStatus.owner;
    return {
      provenanceStatus: provenance.status === 'unknown' ? 'unknown' : 'missing',
      effectiveMeta: {
        origin: activeOwner.origin,
        edition: activeOwner.edition,
        versionSource: activeOwner.versionSource ?? 'ci',
        ...(activeOwner.version > 0 ? { version: activeOwner.version } : {}),
      },
    };
  }
  if (provenance.status === 'unknown' || activeOwnerStatus.status === 'unknown') {
    return { provenanceStatus: 'unknown', effectiveMeta: null };
  }
  return { provenanceStatus: 'missing', effectiveMeta: null };
}

type PendingNextValidationResult =
  | { status: 'origin_mismatch'; origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }
  | { status: 'invalid_rejected' }
  | { status: 'degraded_unknown' }
  | {
      status: 'invalid_corrupt';
      poison: { origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource; version: number } | null;
    }
  | { status: 'invalid_stale' }
  | { status: 'valid'; meta: OtaBundleProvenance; version: number; versionSource: OtaVersionSource };

async function evaluatePendingNextBundle(
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
  },
  params: {
    isBuiltin: boolean;
    activeMeta: OtaBundleProvenance | null;
    activeBuild: LocalAppBuildInfo | null;
    activeMs: number;
    builtinMs: number;
    builtinEdition: EnterpriseEdition;
    currentOrigin: string;
    currentOriginStatus?: CurrentOriginStatus;
    candidateId: string;
    nextOwner: ActiveOtaOwner | null;
    deadlineAt?: number;
  },
): Promise<PendingNextValidationResult> {
  const {
    isBuiltin,
    activeMeta,
    activeBuild,
    activeMs,
    builtinMs,
    builtinEdition,
    currentOrigin,
    currentOriginStatus,
    candidateId,
    nextOwner,
    deadlineAt,
  } = params;
  const resolvedOriginStatus: CurrentOriginStatus = currentOriginStatus ?? (
    currentOrigin ? { status: 'known', origin: currentOrigin } : { status: 'unset' }
  );
  const resolvedOrigin = resolvedOriginStatus.status === 'known' ? resolvedOriginStatus.origin : '';

  if (failedRollbackBundleIds.has(candidateId)) {
    return { status: 'invalid_rejected' };
  }

  const nextProvenanceStatus = await readBundleProvenanceStatus(
    candidateId,
    Preferences,
    stepBudgetMs(deadlineAt),
  );
  const nextMeta = nextProvenanceStatus.status === 'valid' ? nextProvenanceStatus.meta : null;
  const ownerOriginMismatch = Boolean(
    nextOwner && nextOwner.bundleId === candidateId && resolvedOrigin && nextOwner.origin !== resolvedOrigin,
  );
  const metaOriginMismatch = Boolean(nextMeta?.origin && resolvedOrigin && nextMeta.origin !== resolvedOrigin);

  if (metaOriginMismatch || ownerOriginMismatch) {
    return {
      status: 'origin_mismatch',
      origin: nextMeta?.origin ?? nextOwner!.origin,
      edition: nextMeta?.edition ?? nextOwner!.edition,
      versionSource: nextMeta?.versionSource ?? nextOwner?.versionSource ?? 'ci',
    };
  }

  if (nextProvenanceStatus.status === 'unknown') {
    if (rejectedBundleIds.has(candidateId)) {
      return { status: 'invalid_rejected' };
    }
    return { status: 'degraded_unknown' };
  }

  const nextVersion = typeof nextMeta?.version === 'number' && Number.isFinite(nextMeta.version) && nextMeta.version > 0
    ? nextMeta.version
    : 0;
  if (nextProvenanceStatus.status === 'corrupt' || !nextMeta || nextVersion <= 0 || rejectedBundleIds.has(candidateId)) {
    return {
      status: 'invalid_corrupt',
      poison: nextMeta?.origin && nextVersion > 0
        ? {
            origin: nextMeta.origin,
            edition: nextMeta.edition,
            versionSource: nextMeta.versionSource ?? 'ci',
            version: nextVersion,
          }
        : null,
    };
  }

  if (resolvedOriginStatus.status === 'unavailable') {
    return { status: 'degraded_unknown' };
  }

  const nextVersionSource = nextMeta.versionSource ?? 'ci';
  const rejectedRes = await readOtaPrefValueStatus(
    Preferences,
    otaRejectedVersionStorageKey(nextMeta.origin, nextMeta.edition, nextVersionSource),
    stepBudgetMs(deadlineAt),
  );
  if (rejectedRes.status === 'unknown') {
    return { status: 'degraded_unknown' };
  }
  const rejectedVersion = parseRejectedOtaVersion(rejectedRes.value);

  const nextBuildMs = nextMeta.buildTime ? Date.parse(nextMeta.buildTime) : Number.NaN;
  const activeEdition = resolveLocalEdition(activeBuild);
  const activeMatchesCurrentServer = Boolean(
    !isBuiltin
    && activeMeta !== null
    && activeMeta.origin === resolvedOrigin
    && activeMeta.edition === nextMeta.edition,
  );
  let baselineMs = Number.NaN;
  if (activeMatchesCurrentServer && nextMeta.edition === activeEdition && !Number.isNaN(activeMs)) {
    baselineMs = activeMs;
  }
  if (nextMeta.edition === builtinEdition && !Number.isNaN(builtinMs)) {
    baselineMs = Number.isNaN(baselineMs) ? builtinMs : Math.max(baselineMs, builtinMs);
  }

  const activeMetaVersion = typeof activeMeta?.version === 'number' && Number.isFinite(activeMeta.version)
    ? activeMeta.version
    : 0;
  const hasCorruptBuildTime = nextMeta.buildTime !== undefined && Number.isNaN(nextBuildMs);
  const olderByBuildTime = !Number.isNaN(baselineMs) && !Number.isNaN(nextBuildMs) && nextBuildMs <= baselineMs;
  const olderSameSequence = !isBuiltin
    && activeMeta !== null
    && activeMeta.origin === nextMeta.origin
    && activeMeta.edition === nextMeta.edition
    && (activeMeta.versionSource ?? 'ci') === nextVersionSource
    && nextVersion <= activeMetaVersion;

  if (!resolvedOrigin || nextVersion <= rejectedVersion || hasCorruptBuildTime || olderByBuildTime || olderSameSequence) {
    return { status: 'invalid_stale' };
  }

  return { status: 'valid', meta: nextMeta, version: nextVersion, versionSource: nextVersionSource };
}

async function syncPendingOtaReadyStateInsideLock(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  params: {
    expectedOrigin: string;
    expectedGeneration: number;
    expectedEdition?: EnterpriseEdition;
  },
): Promise<void> {
  const {
    expectedOrigin,
    expectedGeneration,
    expectedEdition,
    deadlineAt,
  } = params as typeof params & { deadlineAt?: number };
  if (!expectedOrigin || !(await isCurrentSelectionAndGeneration(expectedOrigin, expectedGeneration, deadlineAt))) {
    return;
  }

  const activeId = await readCurrentBundleId(CapacitorUpdater, stepBudgetMs(deadlineAt));
  const nextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences, stepBudgetMs(deadlineAt));
  const nativeNextState = await readNativeNextState(CapacitorUpdater, stepBudgetMs(deadlineAt));

  if (!(await isCurrentSelectionAndGeneration(expectedOrigin, expectedGeneration, deadlineAt))) {
    return;
  }

  const candidateId = nativeNextState.status === 'known'
    ? (hasPendingNativeOtaBundle(nativeNextState.bundleId) && nativeNextState.bundleId !== activeId ? nativeNextState.bundleId : '')
    : (nextOwner && hasPendingNativeOtaBundle(nextOwner.bundleId) && nextOwner.bundleId !== activeId ? nextOwner.bundleId : '');

  if (!candidateId) {
    setPendingOtaUpdateReady(null);
    return;
  }

  const isBuiltin = !activeId || activeId === 'builtin';
  const { effectiveMeta: activeMeta } = !isBuiltin
    ? await resolveActiveBundleAttribution(activeId, Preferences, stepBudgetMs(deadlineAt))
    : { effectiveMeta: null };
  const localBuildResult = await readLocalBuildInfoResult(stepBudgetMs(deadlineAt));
  const activeBuild = localBuildResult.status === 'valid' ? localBuildResult.info : null;
  const activeMs = parseBuildTimeMs(activeBuild);
  const storedBuiltin = readStoredBuiltinBuildInfo();
  const builtinMs = parseBuildTimeMs(storedBuiltin);
  const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';

  const evaluation = await evaluatePendingNextBundle(Preferences, {
    isBuiltin,
    activeMeta,
    activeBuild,
    activeMs,
    builtinMs,
    builtinEdition,
    currentOrigin: expectedOrigin,
    currentOriginStatus: { status: 'known', origin: expectedOrigin },
    candidateId,
    nextOwner,
    deadlineAt,
  });

  if (!(await isCurrentSelectionAndGeneration(expectedOrigin, expectedGeneration, deadlineAt))) {
    return;
  }

  const effectiveExpectedEdition = expectedEdition ?? knownTargetEditionByOrigin.get(expectedOrigin);
  const blockedByFailedRollback = failedRollbackCandidateKeys.has(
    incompatibleCandidateKey(expectedOrigin, candidateId),
  );
  if (
    evaluation.status === 'valid'
    && (!effectiveExpectedEdition || evaluation.meta.edition === effectiveExpectedEdition)
    && !blockedByFailedRollback
  ) {
    setPendingOtaUpdateReady({
      version: evaluation.version,
      ...(evaluation.meta.buildTime ? { buildTime: evaluation.meta.buildTime } : {}),
      origin: evaluation.meta.origin,
    });
  } else {
    setPendingOtaUpdateReady(null);
  }
}

let preLoginAutoApplyPredicate: (() => boolean) | null = null;

/**
 * Registers a synchronous predicate that reports whether the app is currently idle on a
 * pre-login surface and safe for immediate OTA apply via `CapacitorUpdater.set()`.
 * Returning `false` or leaving unset preserves default "download first, restart later" behavior.
 */
export function setPreLoginAutoApplyOtaPredicate(predicate: (() => boolean) | null): void {
  preLoginAutoApplyPredicate = predicate;
}

function canAutoApplyPreLoginOta(): boolean {
  if (!preLoginAutoApplyPredicate) return false;
  try {
    return preLoginAutoApplyPredicate() === true;
  } catch {
    return false;
  }
}

type PromotePendingOutcome = 'promoted' | 'deferred' | 'uncertain' | 'failed';

async function promotePendingBundleInsideLock(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  params: {
    candidateId: string;
    fallbackNextId: string;
    nextOwner: ActiveOtaOwner | null;
    nextMeta: OtaBundleProvenance;
    nextVersion: number;
    nextVersionSource: OtaVersionSource;
    expectedGeneration?: number;
    requirePreLoginAutoApply?: boolean;
    deadlineAt?: number;
  },
): Promise<PromotePendingOutcome> {
  const {
    candidateId,
    fallbackNextId,
    nextOwner,
    nextMeta,
    nextVersion,
    nextVersionSource,
    expectedGeneration,
    requirePreLoginAutoApply,
    deadlineAt,
  } = params;
  if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
    return 'deferred';
  }
  const latestOriginStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
  const generationMatchesBeforeOwner = expectedGeneration === undefined || expectedGeneration === updateCheckGeneration;
  if (latestOriginStatus.status === 'unavailable') {
    await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    return 'uncertain';
  }
  const latestOrigin = latestOriginStatus.status === 'known' ? latestOriginStatus.origin : '';
  if (!generationMatchesBeforeOwner || !latestOrigin || latestOrigin !== nextMeta.origin) {
    if (latestOrigin && latestOrigin !== nextMeta.origin) {
      await clearInstalledOtaVersion(nextMeta.origin, nextMeta.edition, Preferences, nextVersionSource, stepBudgetMs(deadlineAt));
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner, { deadlineAt });
    }
    return 'failed';
  }

  if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
    return 'deferred';
  }

  const previousActiveOwner = await readOtaOwner(ACTIVE_OWNER_SLOT, Preferences, stepBudgetMs(deadlineAt));
  if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
    return 'deferred';
  }
  const ownerSaved = await writeOtaOwner(
    ACTIVE_OWNER_SLOT,
    {
      origin: nextMeta.origin,
      edition: nextMeta.edition,
      versionSource: nextVersionSource,
      version: nextVersion,
      bundleId: candidateId,
    },
    Preferences,
    stepBudgetMs(deadlineAt),
  );
  if (!ownerSaved) {
    await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    return 'uncertain';
  }

  // Final origin + generation check immediately before CapacitorUpdater.set() (zero awaits after this check)
  const originBeforeSetStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
  const generationMatchesBeforeSet = expectedGeneration === undefined || expectedGeneration === updateCheckGeneration;
  if (originBeforeSetStatus.status === 'unavailable') {
    if (previousActiveOwner && previousActiveOwner.bundleId !== candidateId) {
      await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences, stepBudgetMs(deadlineAt));
    } else {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, candidateId, Preferences, stepBudgetMs(deadlineAt));
    }
    await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    return 'uncertain';
  }
  const originBeforeSet = originBeforeSetStatus.status === 'known' ? originBeforeSetStatus.origin : '';
  if (!generationMatchesBeforeSet || originBeforeSet !== nextMeta.origin) {
    if (previousActiveOwner && previousActiveOwner.bundleId !== candidateId) {
      await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences, stepBudgetMs(deadlineAt));
    } else {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, candidateId, Preferences, stepBudgetMs(deadlineAt));
    }
    if (originBeforeSet && originBeforeSet !== nextMeta.origin) {
      await clearInstalledOtaVersion(nextMeta.origin, nextMeta.edition, Preferences, nextVersionSource, stepBudgetMs(deadlineAt));
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner, { deadlineAt });
    }
    return 'failed';
  }

  if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
    if (previousActiveOwner && previousActiveOwner.bundleId !== candidateId) {
      await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences, stepBudgetMs(deadlineAt));
    } else {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, candidateId, Preferences, stepBudgetMs(deadlineAt));
    }
    return 'deferred';
  }

  try {
    setResetGuardState(candidateId, 'none');
    const setOutcome = await raceWithTimeout<unknown>(
      Promise.resolve(CapacitorUpdater.set({ id: candidateId })),
      stepBudgetMs(deadlineAt),
      () => OTA_IPC_TIMED_OUT,
    );
    if (setOutcome === OTA_IPC_TIMED_OUT) {
      console.warn('[OTA] Timed out waiting for CapacitorUpdater.set(); entering degraded recovery state');
      if (previousActiveOwner && previousActiveOwner.bundleId !== candidateId) {
        await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences, stepBudgetMs(deadlineAt));
      } else {
        await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, candidateId, Preferences, stepBudgetMs(deadlineAt));
      }
      await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
      return 'uncertain';
    }
    return 'promoted';
  } catch (err) {
    console.warn('[OTA] Failed to promote queued OTA bundle:', err);
    if (previousActiveOwner && previousActiveOwner.bundleId !== candidateId) {
      await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences, stepBudgetMs(deadlineAt));
    } else {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, candidateId, Preferences, stepBudgetMs(deadlineAt));
    }
    rejectedBundleIds.add(candidateId);
    await persistOtaPoison(
      {
        origin: nextMeta.origin,
        edition: nextMeta.edition,
        versionSource: nextVersionSource,
        version: nextVersion,
      },
      stepBudgetMs(deadlineAt),
    );
    await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner, { deadlineAt });
    return 'failed';
  }
}

async function reconcilePendingNextBundleOnColdStart(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  params: {
    activeId: string;
    isBuiltin: boolean;
    activeMeta: OtaBundleProvenance | null;
    activeBuild: LocalAppBuildInfo | null;
    activeMs: number;
    storedBuiltin: LocalAppBuildInfo | null;
    builtinMs: number;
    builtinEdition: EnterpriseEdition;
    currentOrigin: string;
    currentOriginStatus?: CurrentOriginStatus;
    nativeNextId: string;
    nextOwner: ActiveOtaOwner | null;
    deadlineAt?: number;
  },
): Promise<ReconcileActiveOutcome> {
  const {
    activeId,
    isBuiltin,
    activeMeta,
    activeBuild,
    activeMs,
    builtinMs,
    builtinEdition,
    currentOrigin,
    currentOriginStatus,
    nativeNextId,
    nextOwner,
    deadlineAt,
  } = params;
  const fallbackNextId = isBuiltin ? 'builtin' : activeId;

  if (!hasPendingNativeOtaBundle(nativeNextId)) {
    if (nextOwner) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences, stepBudgetMs(deadlineAt));
    }
    return 'compatible';
  }

  if (nativeNextId === activeId) {
    // Already promoted to activeId; clear stale nextOwner tracking and delay conditions.
    if (nextOwner) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences, stepBudgetMs(deadlineAt));
    }
    try {
      await raceWithTimeout(Promise.resolve(CapacitorUpdater.cancelDelay?.()), stepBudgetMs(deadlineAt), () => undefined);
    } catch {
      // Best-effort clear
    }
    return 'compatible';
  }

  const evaluation = await evaluatePendingNextBundle(Preferences, {
    isBuiltin,
    activeMeta,
    activeBuild,
    activeMs,
    builtinMs,
    builtinEdition,
    currentOrigin,
    currentOriginStatus,
    candidateId: nativeNextId,
    nextOwner,
    deadlineAt,
  });

  if (evaluation.status === 'degraded_unknown') {
    await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    return 'degraded';
  }

  if (evaluation.status === 'origin_mismatch') {
    await clearInstalledOtaVersion(evaluation.origin, evaluation.edition, Preferences, evaluation.versionSource, stepBudgetMs(deadlineAt));
    await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, nativeNextId, nextOwner, { deadlineAt });
    return 'compatible';
  }

  if (evaluation.status === 'invalid_rejected') {
    rejectedBundleIds.add(nativeNextId);
    await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, nativeNextId, nextOwner, { deadlineAt });
    return 'compatible';
  }

  if (evaluation.status === 'invalid_corrupt') {
    rejectedBundleIds.add(nativeNextId);
    if (evaluation.poison) {
      await persistOtaPoison(evaluation.poison, stepBudgetMs(deadlineAt));
    }
    await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, nativeNextId, nextOwner, { deadlineAt });
    return 'compatible';
  }

  if (evaluation.status === 'invalid_stale') {
    await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, nativeNextId, nextOwner, { deadlineAt });
    return 'compatible';
  }

  // Valid queued bundle for currentOrigin: apply immediately via set() inside commit lock on this cold start.
  // Any non-promoted exit must leave the native queue either canceled or re-guarded under { kind: 'kill' }.
  const reconcileGeneration = updateCheckGeneration;
  let promoteResult: PromotePendingOutcome = 'failed';
  let remainingUncertain = false;
  try {
    promoteResult = await withOtaCommitLock(() => promotePendingBundleInsideLock(CapacitorUpdater, Preferences, {
      candidateId: nativeNextId,
      fallbackNextId,
      nextOwner,
      nextMeta: evaluation.meta,
      nextVersion: evaluation.version,
      nextVersionSource: evaluation.versionSource,
      expectedGeneration: reconcileGeneration,
      deadlineAt,
    }));
  } finally {
    if (promoteResult !== 'promoted') {
      const remaining = await readNativeNextState(CapacitorUpdater, stepBudgetMs(deadlineAt));
      if (
        remaining.status === 'unknown'
        || (hasPendingNativeOtaBundle(remaining.bundleId) && remaining.bundleId !== activeId)
      ) {
        remainingUncertain = true;
        await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
        if (reconcileGeneration === updateCheckGeneration && currentOrigin) {
          await withOtaCommitLock(() => syncPendingOtaReadyStateInsideLock(CapacitorUpdater, Preferences, {
            expectedOrigin: currentOrigin,
            expectedGeneration: reconcileGeneration,
            deadlineAt,
          } as Parameters<typeof syncPendingOtaReadyStateInsideLock>[2]));
        }
      }
    }
  }

  // When set() succeeds, native reloads WKWebView into nativeNextId; skip continuing startup on old JS context.
  if (promoteResult === 'promoted') return 'incompatible';
  if (promoteResult === 'uncertain' || remainingUncertain) return 'degraded';
  return 'compatible';
}

/**
 * Atomically switch to the already-downloaded & staged `next` OTA bundle when the user
 * chooses to restart immediately after `OTA_UPDATE_READY_EVENT`.
 */
export async function applyPendingOtaUpdate(options?: {
  requirePreLoginAutoApply?: boolean;
  expectedGeneration?: number;
}): Promise<boolean> {
  if (!isNative()) {
    setPendingOtaUpdateReady(null);
    return false;
  }

  const requirePreLoginAutoApply = options?.requirePreLoginAutoApply === true;
  if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
    return false;
  }

  const applyGeneration = options?.expectedGeneration ?? updateCheckGeneration;
  if (applyGeneration !== updateCheckGeneration) {
    return false;
  }

  return withOtaCommitLock(async () => {
    if (applyGeneration !== updateCheckGeneration) {
      return false;
    }
    if (requirePreLoginAutoApply && !canAutoApplyPreLoginOta()) {
      return false;
    }

    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    const { Preferences } = await import('@capacitor/preferences');
    if (typeof CapacitorUpdater?.set !== 'function') {
      setPendingOtaUpdateReady(null);
      return false;
    }

    const activeId = await readCurrentBundleId(CapacitorUpdater);
    const isBuiltin = !activeId || activeId === 'builtin';
    const fallbackNextId = isBuiltin ? 'builtin' : activeId;
    const nextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
    const nativeNextState = await readNativeNextState(CapacitorUpdater);

    if (applyGeneration !== updateCheckGeneration) {
      return false;
    }

    let candidateId = '';
    if (nativeNextState.status === 'known') {
      if (!hasPendingNativeOtaBundle(nativeNextState.bundleId) || nativeNextState.bundleId === activeId) {
        if (nextOwner) {
          await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences);
        }
        setPendingOtaUpdateReady(null);
        return false;
      }
      candidateId = nativeNextState.bundleId;
    } else {
      if (!nextOwner || !hasPendingNativeOtaBundle(nextOwner.bundleId) || nextOwner.bundleId === activeId) {
        setPendingOtaUpdateReady(null);
        return false;
      }
      candidateId = nextOwner.bundleId;
    }

    const { effectiveMeta: activeMeta } = !isBuiltin
      ? await resolveActiveBundleAttribution(activeId, Preferences)
      : { effectiveMeta: null };
    const localBuildResult = await readLocalBuildInfoResult();
    const activeBuild = localBuildResult.status === 'valid' ? localBuildResult.info : null;
    const activeMs = parseBuildTimeMs(activeBuild);
    const storedBuiltin = readStoredBuiltinBuildInfo();
    const builtinMs = parseBuildTimeMs(storedBuiltin);
    const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';
    const currentOriginStatus = await readCurrentServerOriginStatus();
    const currentOrigin = currentOriginStatus.status === 'known' ? currentOriginStatus.origin : '';

    if (applyGeneration !== updateCheckGeneration) {
      return false;
    }

    const evaluation = await evaluatePendingNextBundle(Preferences, {
      isBuiltin,
      activeMeta,
      activeBuild,
      activeMs,
      builtinMs,
      builtinEdition,
      currentOrigin,
      currentOriginStatus,
      candidateId,
      nextOwner,
    });

    if (applyGeneration !== updateCheckGeneration) {
      return false;
    }

    if (evaluation.status === 'origin_mismatch') {
      await clearInstalledOtaVersion(evaluation.origin, evaluation.edition, Preferences, evaluation.versionSource);
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner);
      setPendingOtaUpdateReady(null);
      return false;
    }

    if (evaluation.status === 'invalid_rejected') {
      rejectedBundleIds.add(candidateId);
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner);
      setPendingOtaUpdateReady(null);
      return false;
    }

    if (evaluation.status === 'invalid_corrupt') {
      rejectedBundleIds.add(candidateId);
      if (evaluation.poison) {
        await persistOtaPoison(evaluation.poison);
      }
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner);
      setPendingOtaUpdateReady(null);
      return false;
    }

    if (evaluation.status === 'invalid_stale') {
      await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner);
      setPendingOtaUpdateReady(null);
      return false;
    }

    if (evaluation.status === 'degraded_unknown') {
      await armKillDelayBestEffort(CapacitorUpdater);
      return false;
    }

    const knownTargetEdition = currentOrigin ? knownTargetEditionByOrigin.get(currentOrigin) : undefined;
    const editionMismatchWithKnownTarget = knownTargetEdition !== undefined
      && evaluation.meta.edition !== knownTargetEdition;
    const blockedByFailedRollback = Boolean(
      currentOrigin && failedRollbackCandidateKeys.has(incompatibleCandidateKey(currentOrigin, candidateId)),
    );
    if (editionMismatchWithKnownTarget || blockedByFailedRollback) {
      const cancelled = await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, candidateId, nextOwner);
      if (!cancelled && currentOrigin) {
        failedRollbackCandidateKeys.add(incompatibleCandidateKey(currentOrigin, candidateId));
      }
      setPendingOtaUpdateReady(null);
      return false;
    }

    const promoteOutcome = await promotePendingBundleInsideLock(CapacitorUpdater, Preferences, {
      candidateId,
      fallbackNextId,
      nextOwner,
      nextMeta: evaluation.meta,
      nextVersion: evaluation.version,
      nextVersionSource: evaluation.versionSource,
      expectedGeneration: applyGeneration,
      requirePreLoginAutoApply,
    });

    if (promoteOutcome !== 'promoted') {
      if (promoteOutcome === 'failed' && applyGeneration === updateCheckGeneration) {
        setPendingOtaUpdateReady(null);
      }
      return false;
    }

    setPendingOtaUpdateReady(null);

    await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, candidateId, Preferences);
    try {
      await raceWithTimeout(Promise.resolve(CapacitorUpdater.cancelDelay?.()), OTA_IPC_TIMEOUT_MS, () => undefined);
    } catch {
      // Best-effort clear of kill delay once set() has completed
    }
    try {
      const originAfterSetStatus = await readCurrentServerOriginStatus();
      const originAfterSet = originAfterSetStatus.status === 'known' ? originAfterSetStatus.origin : '';
      if (originAfterSet === evaluation.meta.origin) {
        await Preferences.set({
          key: otaVersionStorageKey(evaluation.meta.origin, evaluation.meta.edition, evaluation.versionSource),
          value: String(evaluation.version),
        });
      }
    } catch (confirmErr) {
      console.warn('[OTA] Failed to confirm installed OTA version after set():', confirmErr);
    }
    return true;
  });
}

async function reconcileNativeFailedUpdateRollback(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  deadlineAt?: number,
): Promise<{ timedOut: boolean }> {
  if (typeof CapacitorUpdater?.getFailedUpdate !== 'function') return { timedOut: false };
  let failedRes: { bundle?: { id?: string; version?: string } } | null | typeof OTA_IPC_TIMED_OUT = null;
  try {
    failedRes = await raceWithTimeout<{ bundle?: { id?: string; version?: string } } | null | typeof OTA_IPC_TIMED_OUT>(
      CapacitorUpdater.getFailedUpdate(),
      stepBudgetMs(deadlineAt),
      () => OTA_IPC_TIMED_OUT,
    );
    if (failedRes === OTA_IPC_TIMED_OUT) {
      return { timedOut: true };
    }
  } catch {
    return { timedOut: false };
  }
  const failedId = typeof failedRes?.bundle?.id === 'string' ? failedRes.bundle.id.trim() : '';
  if (!failedId || failedId === 'builtin') return { timedOut: false };

  const budget = stepBudgetMs(deadlineAt);
  const provenanceStatus = await readBundleProvenanceStatus(failedId, Preferences, budget);
  const activeOwnerStatus = await readOtaOwnerStatus(ACTIVE_OWNER_SLOT, Preferences, budget);
  const nextOwnerStatus = await readOtaOwnerStatus(NEXT_OWNER_SLOT, Preferences, budget);
  if (
    provenanceStatus.status === 'unknown'
    || activeOwnerStatus.status === 'unknown'
    || nextOwnerStatus.status === 'unknown'
  ) {
    // Storage/plugin unavailable: avoid deleting or writing poison under incomplete evidence.
    return { timedOut: true };
  }
  const activeOwner = activeOwnerStatus.status === 'valid' ? activeOwnerStatus.owner : null;
  const nextOwner = nextOwnerStatus.status === 'valid' ? nextOwnerStatus.owner : null;

  if (activeOwner?.bundleId === failedId) {
    await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, failedId, Preferences);
  }
  if (nextOwner?.bundleId === failedId) {
    await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, failedId, Preferences);
  }
  failedRollbackBundleIds.add(failedId);
  rejectedBundleIds.add(failedId);
  setPendingOtaUpdateReady(null);

  // Never poison any origin unless verified provenance / matching owner slots
  // mutually agree on (origin, edition, versionSource) and positive version.
  if (provenanceStatus.status === 'corrupt') {
    return { timedOut: false };
  }

  interface FailedAttributionRecord {
    origin: string;
    edition: EnterpriseEdition;
    versionSource: OtaVersionSource;
    version: number;
  }

  const records: FailedAttributionRecord[] = [];
  if (provenanceStatus.status === 'valid') {
    const meta = provenanceStatus.meta;
    records.push({
      origin: meta.origin,
      edition: meta.edition,
      versionSource: meta.versionSource ?? 'ci',
      version: typeof meta.version === 'number' && Number.isFinite(meta.version) && meta.version > 0 ? meta.version : 0,
    });
  }
  if (activeOwner?.bundleId === failedId) {
    records.push({
      origin: activeOwner.origin,
      edition: activeOwner.edition,
      versionSource: activeOwner.versionSource ?? 'ci',
      version: typeof activeOwner.version === 'number' && Number.isFinite(activeOwner.version) && activeOwner.version > 0
        ? activeOwner.version
        : 0,
    });
  }
  if (nextOwner?.bundleId === failedId) {
    records.push({
      origin: nextOwner.origin,
      edition: nextOwner.edition,
      versionSource: nextOwner.versionSource ?? 'ci',
      version: typeof nextOwner.version === 'number' && Number.isFinite(nextOwner.version) && nextOwner.version > 0
        ? nextOwner.version
        : 0,
    });
  }
  if (records.length === 0) {
    return { timedOut: false };
  }

  const origins = new Set(records.map((r) => r.origin));
  const editions = new Set(records.map((r) => r.edition));
  const versionSources = new Set(records.map((r) => r.versionSource));
  if (origins.size !== 1 || editions.size !== 1 || versionSources.size !== 1) {
    return { timedOut: false };
  }

  const ownerOrigin = records[0].origin;
  const ownerEdition = records[0].edition;
  const ownerVersionSource = records[0].versionSource;
  if (!ownerOrigin || !ownerEdition) {
    return { timedOut: false };
  }

  const nativeVersion = parseVersionNumber(
    typeof failedRes?.bundle?.version === 'string' ? failedRes.bundle.version : undefined,
  );
  const recordVersions = new Set(records.map((r) => r.version).filter((v) => v > 0));
  if (recordVersions.size > 1) {
    return { timedOut: false };
  }
  const agreedRecordVersion = recordVersions.size === 1 ? [...recordVersions][0] : 0;
  if (agreedRecordVersion > 0 && nativeVersion > 0 && agreedRecordVersion !== nativeVersion) {
    return { timedOut: false };
  }

  const poisonVersion = agreedRecordVersion > 0 ? agreedRecordVersion : nativeVersion;
  failedRollbackCandidateKeys.add(incompatibleCandidateKey(ownerOrigin, failedId));
  if (poisonVersion > 0) {
    await persistOtaPoison({
      origin: ownerOrigin,
      edition: ownerEdition,
      versionSource: ownerVersionSource,
      version: poisonVersion,
    });
  }
  return { timedOut: false };
}

type ReconcileActiveOutcome = 'compatible' | 'incompatible' | 'degraded';

async function reconcileActiveOtaBundle(CapacitorUpdater: any, deadlineAt?: number): Promise<ReconcileActiveOutcome> {
  if (typeof CapacitorUpdater?.current !== 'function') return 'compatible';
  type CurrentBundleResult = { bundle?: { id?: string; version?: string }; native?: string };
  let current: CurrentBundleResult | null | typeof OTA_IPC_TIMED_OUT = null;
  try {
    current = await raceWithTimeout<CurrentBundleResult | null | typeof OTA_IPC_TIMED_OUT>(
      CapacitorUpdater.current() as Promise<CurrentBundleResult | null>,
      stepBudgetMs(deadlineAt),
      () => OTA_IPC_TIMED_OUT,
    );
    if (current === OTA_IPC_TIMED_OUT) return 'degraded';
    if (!current) return 'compatible';
  } catch {
    return 'compatible';
  }
  let preferencesMod: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  } | null = null;
  let degraded = false;
  try {
    preferencesMod = (await import('@capacitor/preferences')).Preferences;
    const failedOutcome = await reconcileNativeFailedUpdateRollback(CapacitorUpdater, preferencesMod, deadlineAt);
    if (failedOutcome.timedOut) degraded = true;
  } catch {
    // Best-effort failed rollback reconciliation
  }
  const activeId = typeof current?.bundle?.id === 'string' ? current.bundle.id.trim() : '';
  const nativeNextState = await readNativeNextState(CapacitorUpdater, stepBudgetMs(deadlineAt));
  if (nativeNextState.status === 'unknown') degraded = true;

  if (!activeId || activeId === 'builtin') {
    isBuiltinActive = activeId === 'builtin';
    if (isBuiltinActive) {
      clearAllResetGuards();
    }
    try {
      const Preferences = preferencesMod ?? (await import('@capacitor/preferences')).Preferences;
      const nextOwnerStatus = await readOtaOwnerStatus(NEXT_OWNER_SLOT, Preferences, stepBudgetMs(deadlineAt));
      if (nextOwnerStatus.status === 'unknown' || nativeNextState.status === 'unknown') {
        if (nextOwnerStatus.status === 'valid' || typeof CapacitorUpdater?.getNextBundle === 'function') {
          await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
        }
        return 'degraded';
      }
      const nextOwnerAtStart = nextOwnerStatus.status === 'valid' ? nextOwnerStatus.owner : null;
      if (!hasPendingNativeOtaBundle(nativeNextState.bundleId)) {
        if (nextOwnerAtStart) {
          await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwnerAtStart.bundleId, Preferences, stepBudgetMs(deadlineAt));
        }
        return degraded ? 'degraded' : 'compatible';
      }
      const localBuildResult = await readLocalBuildInfoResult(stepBudgetMs(deadlineAt));
      if (localBuildResult.status === 'unknown') degraded = true;
      const activeBuild = localBuildResult.status === 'valid' ? localBuildResult.info : null;
      const storedBuiltin = readStoredBuiltinBuildInfo();
      const builtinMs = parseBuildTimeMs(storedBuiltin);
      const builtinEdition = normalizeEnterpriseEdition(storedBuiltin?.edition) ?? 'public';
      const currentOriginStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
      if (currentOriginStatus.status === 'unavailable') degraded = true;
      const currentOrigin = currentOriginStatus.status === 'known' ? currentOriginStatus.origin : '';
      const nextOutcome = await reconcilePendingNextBundleOnColdStart(CapacitorUpdater, Preferences, {
        activeId: activeId || 'builtin',
        isBuiltin: true,
        activeMeta: null,
        activeBuild,
        activeMs: parseBuildTimeMs(activeBuild),
        storedBuiltin,
        builtinMs,
        builtinEdition,
        currentOrigin,
        currentOriginStatus,
        nativeNextId: nativeNextState.bundleId,
        nextOwner: nextOwnerAtStart,
        deadlineAt,
      });
      if (nextOutcome === 'incompatible') return 'incompatible';
      if (nextOutcome === 'degraded') degraded = true;
      return degraded ? 'degraded' : 'compatible';
    } catch {
      return degraded ? 'degraded' : 'compatible';
    }
  }
  isBuiltinActive = false;

  const Preferences = preferencesMod ?? (await import('@capacitor/preferences')).Preferences;
  const nextOwnerStatus = await readOtaOwnerStatus(NEXT_OWNER_SLOT, Preferences, stepBudgetMs(deadlineAt));
  if (nextOwnerStatus.status === 'unknown') degraded = true;
  const nextOwnerAtStart = nextOwnerStatus.status === 'valid' ? nextOwnerStatus.owner : null;
  const { provenanceStatus, effectiveMeta: effectiveActiveMeta } = await resolveActiveBundleAttribution(
    activeId,
    Preferences,
    stepBudgetMs(deadlineAt),
  );
  if (provenanceStatus === 'unknown') degraded = true;
  const localBuildResult = await readLocalBuildInfoResult(stepBudgetMs(deadlineAt));
  if (localBuildResult.status === 'unknown') degraded = true;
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
  const activeEdition = activeBuildEdition ?? effectiveActiveMeta?.edition ?? compiledEdition;
  const currentOriginStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
  if (currentOriginStatus.status === 'unavailable') degraded = true;
  const currentOrigin = currentOriginStatus.status === 'known' ? currentOriginStatus.origin : '';
  const originMismatched = Boolean(
    effectiveActiveMeta?.origin && currentOriginStatus.status === 'known' && effectiveActiveMeta.origin !== currentOrigin,
  );
  const cap = (globalThis as any).Capacitor;
  const missingSpeechBridge = typeof cap?.isPluginAvailable === 'function'
    && !cap.isPluginAvailable(STREAMING_SPEECH_PLUGIN_NAME)
    && !cap.isPluginAvailable('SpeechRecognition');

  // Detect corrupt/tampered bundles whose app-build.json or provenance is corrupt or contradicts compiled JS.
  const editionMismatched = localBuildResult.status === 'corrupt'
    || provenanceStatus === 'corrupt'
    || (activeBuildEdition !== null && activeBuildEdition !== compiledEdition)
    || (effectiveActiveMeta?.edition !== undefined && effectiveActiveMeta.edition !== compiledEdition);
  const sameEditionAsBuiltin = activeEdition === builtinEdition;
  const isFailedRollbackActive = failedRollbackBundleIds.has(activeId);
  const buildTimeStaleOrInvalid = localBuildResult.status !== 'unknown'
    && (Number.isNaN(activeMs) || (sameEditionAsBuiltin && !Number.isNaN(builtinMs) && activeMs <= builtinMs));
  const isIncompatible = isFailedRollbackActive
    || rejectedBundleIds.has(activeId)
    || buildTimeStaleOrInvalid
    || editionMismatched
    || missingSpeechBridge;

  if (isIncompatible) {
    rejectedBundleIds.add(activeId);
    const rawVersion = typeof current?.bundle?.version === 'string' ? current.bundle.version.trim() : '';
    const parsedVersion = effectiveActiveMeta?.version ?? (rawVersion ? parseInt(rawVersion, 10) : 0);
    await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeId, Preferences, stepBudgetMs(deadlineAt));
    const resetOk = await resetBundleToBuiltin(CapacitorUpdater, activeId, {
      deleteBundle: true,
      poison: !isFailedRollbackActive && effectiveActiveMeta?.origin && parsedVersion > 0
        ? {
            origin: effectiveActiveMeta.origin,
            edition: effectiveActiveMeta.edition ?? resolveLocalEdition(activeBuild),
            versionSource: effectiveActiveMeta.versionSource ?? 'ci',
            version: parsedVersion,
          }
        : null,
      deadlineAt,
    });
    const nativeNoNext = nativeNextState.status === 'known' && !hasPendingNativeOtaBundle(nativeNextState.bundleId);
    if (nextOwnerAtStart && (resetOk || nativeNoNext)) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwnerAtStart.bundleId, Preferences, stepBudgetMs(deadlineAt));
    } else if (!resetOk && !nativeNoNext) {
      await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    }
    return 'incompatible';
  }

  if (originMismatched && effectiveActiveMeta?.origin) {
    // Active OTA bundle belongs to a different server origin than the currently selected server:
    // clear its non-rejected installed-version cache BEFORE reset() (because native reset()
    // destroys the JS context immediately and may never resolve its Promise).
    await clearInstalledOtaVersion(
      effectiveActiveMeta.origin,
      effectiveActiveMeta.edition,
      Preferences,
      effectiveActiveMeta.versionSource ?? 'ci',
      stepBudgetMs(deadlineAt),
    );
    const activeOwner = await readOtaOwner(ACTIVE_OWNER_SLOT, Preferences, stepBudgetMs(deadlineAt));
    if (activeOwner && (activeOwner.bundleId === activeId || activeOwner.origin === effectiveActiveMeta.origin)) {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeOwner.bundleId, Preferences, stepBudgetMs(deadlineAt));
    }
    const latestOriginStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
    const latestOrigin = latestOriginStatus.status === 'known' ? latestOriginStatus.origin : '';
    if (latestOrigin && latestOrigin !== effectiveActiveMeta.origin) {
      if (nextOwnerAtStart && nextOwnerAtStart.origin !== latestOrigin) {
        await clearInstalledOtaVersion(
          nextOwnerAtStart.origin,
          nextOwnerAtStart.edition,
          Preferences,
          nextOwnerAtStart.versionSource ?? 'ci',
          stepBudgetMs(deadlineAt),
        );
      }
      const resetOk = await resetBundleToBuiltin(CapacitorUpdater, activeId, { deleteBundle: false, poison: null, deadlineAt });
      const nativeNoNext = nativeNextState.status === 'known' && !hasPendingNativeOtaBundle(nativeNextState.bundleId);
      if (nextOwnerAtStart && (resetOk || nativeNoNext)) {
        await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwnerAtStart.bundleId, Preferences, stepBudgetMs(deadlineAt));
      } else if (!resetOk && !nativeNoNext) {
        await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
      }
      return 'incompatible';
    }
    if (latestOriginStatus.status === 'unavailable') {
      await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
      return 'degraded';
    }
    return 'incompatible';
  }

  // Active OTA bundle passed compatibility/edition/origin checks.
  // Confirm it in Preferences ONLY when verified provenance or matching active owner exists
  // (legacy pre-provenance bundles with missing provenance and no matching owner remain unattributed).
  setResetGuardState(activeId, 'none');
  const confirmedVersion = effectiveActiveMeta?.version ?? 0;
  const confirmedVersionSource = effectiveActiveMeta?.versionSource ?? 'ci';
  if (
    effectiveActiveMeta
    && currentOrigin
    && effectiveActiveMeta.origin === currentOrigin
    && effectiveActiveMeta.edition === compiledEdition
    && confirmedVersion > 0
  ) {
    try {
      await raceWithTimeout(
        Preferences.set({
          key: otaVersionStorageKey(currentOrigin, effectiveActiveMeta.edition, confirmedVersionSource),
          value: String(confirmedVersion),
        }).then(() => undefined),
        stepBudgetMs(deadlineAt),
        () => undefined,
      );
      await writeOtaOwner(
        ACTIVE_OWNER_SLOT,
        {
          origin: currentOrigin,
          edition: effectiveActiveMeta.edition,
          versionSource: confirmedVersionSource,
          version: confirmedVersion,
          bundleId: activeId,
        },
        Preferences,
        stepBudgetMs(deadlineAt),
      );
    } catch {
      // Best-effort confirmation
    }
  }

  if (nativeNextState.status === 'unknown' || nextOwnerStatus.status === 'unknown') {
    if (nextOwnerAtStart || typeof CapacitorUpdater?.getNextBundle === 'function') {
      await armKillDelayBestEffort(CapacitorUpdater, stepBudgetMs(deadlineAt));
    }
    return 'degraded';
  }

  const nextOutcome = await reconcilePendingNextBundleOnColdStart(CapacitorUpdater, Preferences, {
    activeId,
    isBuiltin: false,
    activeMeta: effectiveActiveMeta,
    activeBuild,
    activeMs,
    storedBuiltin,
    builtinMs,
    builtinEdition,
    currentOrigin,
    currentOriginStatus,
    nativeNextId: nativeNextState.bundleId,
    nextOwner: nextOwnerAtStart,
    deadlineAt,
  });
  if (nextOutcome === 'incompatible') return 'incompatible';
  if (nextOutcome === 'degraded') degraded = true;
  return degraded ? 'degraded' : 'compatible';
}

/** Call once on app startup (native only). Sets up resume listener. */
export async function initUpdateManager(): Promise<void> {
  if (!isNative() || initialized) return;
  if (initInFlight) return initInFlight;

  initInFlight = (async () => {
    const startupDeadlineAt = Date.now() + OTA_STARTUP_BUDGET_MS;
    const { CapacitorUpdater } = await import('@capgo/capacitor-updater');
    const outcome = await reconcileActiveOtaBundle(CapacitorUpdater, startupDeadlineAt);
    if (outcome === 'incompatible') return;

    const notifyRes = await raceWithTimeout<unknown>(
      Promise.resolve(CapacitorUpdater.notifyAppReady?.()),
      Math.max(500, stepBudgetMs(startupDeadlineAt)),
      () => OTA_IPC_TIMED_OUT,
    );

    if (outcome === 'compatible' && notifyRes !== OTA_IPC_TIMED_OUT) {
      initialized = true;
      // Cold start: download + stage only (never mid-launch set()); ready event lets UI prompt user
      checkForUpdate(false).catch(() => {});
    }

    if (!resumeListenerMounted) {
      resumeListenerMounted = true;
      const { App } = await import('@capacitor/app');
      App.addListener('appStateChange', ({ isActive }) => {
        if (!isActive) return;
        if (!initialized) {
          void initUpdateManager();
          return;
        }
        checkForUpdate(false).catch(() => {});
      });
    }
  })().finally(() => {
    initInFlight = null;
  });

  return initInFlight;
}

/**
 * Trigger an OTA check on demand (e.g. after selecting or switching servers before login).
 * Initializes the update manager first if needed and supersedes older in-flight checks via
 * `updateCheckGeneration`.
 */
export async function checkForOtaUpdate(options?: { applyNow?: boolean }): Promise<void> {
  if (!isNative()) return;
  if (!initialized) {
    await initUpdateManager();
    if (!initialized) return;
  }
  await checkForUpdate(Boolean(options?.applyNow));
}

async function isCurrentSelectionAndGeneration(
  expectedOrigin: string,
  expectedGeneration: number,
  deadlineAt?: number,
): Promise<boolean> {
  if (expectedGeneration !== updateCheckGeneration) return false;
  const originStatus = await readCurrentServerOriginStatus(stepBudgetMs(deadlineAt));
  return expectedGeneration === updateCheckGeneration
    && originStatus.status === 'known'
    && originStatus.origin === expectedOrigin;
}

async function readCurrentBundleId(CapacitorUpdater: any, timeoutMs = OTA_IPC_TIMEOUT_MS): Promise<string> {
  if (typeof CapacitorUpdater?.current !== 'function') return '';
  try {
    const current = await raceWithTimeout<any>(
      Promise.resolve(CapacitorUpdater.current()),
      timeoutMs,
      () => null,
    );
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
  const nativeNextState = await readNativeNextState(CapacitorUpdater);
  if (
    nativeNextState.status === 'known'
    && hasPendingNativeOtaBundle(nativeNextState.bundleId)
    && nativeNextState.bundleId !== activeId
    && !failedRollbackBundleIds.has(nativeNextState.bundleId)
  ) {
    const nextMeta = await readBundleProvenance(nativeNextState.bundleId, Preferences);
    const nextSource = nextMeta?.versionSource ?? 'ci';
    if (
      nextMeta
      && (nextMeta.origin !== targetOrigin || nextMeta.edition !== targetEdition || nextSource !== targetVersionSource)
    ) {
      pushUniqueOtaOrigin(toClear, { origin: nextMeta.origin, edition: nextMeta.edition, versionSource: nextSource });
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
    const fallbackNextId = isCurrentlyBuiltin ? 'builtin' : activeId;
    let bundleToReset = '';
    const activeOriginsToClear: Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }> = [];
    const nextOriginsToClear: Array<{ origin: string; edition: EnterpriseEdition; versionSource: OtaVersionSource }> = [];

    if (!isCurrentlyBuiltin) {
      const activeMeta = await readBundleProvenance(activeId, Preferences);
      if (activeMeta && (activeMeta.origin !== targetOrigin || activeMeta.edition !== targetEdition)) {
        bundleToReset = activeId;
        pushUniqueOtaOrigin(activeOriginsToClear, {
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
      pushUniqueOtaOrigin(activeOriginsToClear, {
        origin: activeOwner.origin,
        edition: activeOwner.edition,
        versionSource: activeOwner.versionSource ?? 'ci',
      });
    }

    const nextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
    const nativeNextState = await readNativeNextState(CapacitorUpdater);
    const nativeNextId = nativeNextState.status === 'known' ? nativeNextState.bundleId : '';
    const nativeNextPending = nativeNextState.status === 'known' && hasPendingNativeOtaBundle(nativeNextId) && nativeNextId !== activeId;
    const nativeNextMeta = nativeNextPending ? await readBundleProvenance(nativeNextId, Preferences) : null;
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    let nextBundleToCancel = '';
    if (nativeNextPending && (!nativeNextMeta || nativeNextMeta.origin !== targetOrigin || nativeNextMeta.edition !== targetEdition || failedRollbackBundleIds.has(nativeNextId))) {
      nextBundleToCancel = nativeNextId;
      if (nativeNextMeta && !failedRollbackBundleIds.has(nativeNextId)) {
        pushUniqueOtaOrigin(nextOriginsToClear, {
          origin: nativeNextMeta.origin,
          edition: nativeNextMeta.edition,
          versionSource: nativeNextMeta.versionSource ?? 'ci',
        });
      }
    }
    if (nextOwner && (nextOwner.origin !== targetOrigin || nextOwner.edition !== targetEdition)) {
      if (!nextBundleToCancel) {
        nextBundleToCancel = nativeNextPending ? nativeNextId : nextOwner.bundleId;
      }
      pushUniqueOtaOrigin(nextOriginsToClear, {
        origin: nextOwner.origin,
        edition: nextOwner.edition,
        versionSource: nextOwner.versionSource ?? 'ci',
      });
    }

    if (!bundleToReset && !nextBundleToCancel && activeOriginsToClear.length === 0 && nextOriginsToClear.length === 0) {
      if (pendingOtaUpdateReady && pendingOtaUpdateReady.origin !== targetOrigin) {
        setPendingOtaUpdateReady(null);
      }
      return;
    }
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    // Runtime reload-safety guard: when a pre-login auto-apply predicate is registered,
    // never reload an active login or authenticated session via builtin reset().
    // Preserve active bundle ownership/version so compatibility rollback runs at a safe idle time
    // or cold start; cancelling a mismatched queued `next` bundle does NOT reload and remains safe.
    const isReloadAllowedNow = (): boolean => (
      preLoginAutoApplyPredicate === null || canAutoApplyPreLoginOta()
    );
    const deferActiveReset = Boolean(bundleToReset) && !isReloadAllowedNow();

    // Perform Preferences version-cache cleanup for queued `next` bundles first (never touches active owner).
    for (const item of nextOriginsToClear) {
      if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
      await clearInstalledOtaVersion(item.origin, item.edition, Preferences, item.versionSource);
    }
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;

    if (nextBundleToCancel && (!bundleToReset || deferActiveReset)) {
      if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
      // Active bundle is already compatible or reset is deferred for active session safety:
      // cancel only the queued next bundle without calling reset().
      const cancelled = await cancelNativePendingNext(
        CapacitorUpdater,
        Preferences,
        fallbackNextId,
        nextBundleToCancel,
        nextOwner,
      );
      if (!cancelled) {
        failedRollbackCandidateKeys.add(incompatibleCandidateKey(targetOrigin, nextBundleToCancel));
      }
      return;
    }

    if (deferActiveReset) {
      return;
    }

    // Re-check runtime reload safety before clearing active ownership/version cache.
    if (!isReloadAllowedNow()) {
      return;
    }

    for (const item of activeOriginsToClear) {
      if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
      if (!isReloadAllowedNow()) return;
      await clearInstalledOtaVersion(item.origin, item.edition, Preferences, item.versionSource);
    }
    if (!(await isCurrentSelectionAndGeneration(targetOrigin, generation))) return;
    if (!isReloadAllowedNow()) return;

    let clearedActiveOwner = false;
    if (activeOwner && (activeOwner.origin !== targetOrigin || activeOwner.edition !== targetEdition)) {
      await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, activeOwner.bundleId, Preferences);
      clearedActiveOwner = true;
    }

    // Final check immediately before CapacitorUpdater.reset() (zero awaits after this check).
    if (!bundleToReset || !(await isCurrentSelectionAndGeneration(targetOrigin, generation))) {
      if (clearedActiveOwner && activeOwner) {
        await writeOtaOwner(ACTIVE_OWNER_SLOT, activeOwner, Preferences);
      }
      return;
    }
    if (!isReloadAllowedNow()) {
      if (clearedActiveOwner && activeOwner) {
        await writeOtaOwner(ACTIVE_OWNER_SLOT, activeOwner, Preferences);
      }
      return;
    }

    const resetOk = await resetBundleToBuiltin(CapacitorUpdater, bundleToReset, { deleteBundle: false, poison: null });
    const nativeNoNext = nativeNextState.status === 'known' && !hasPendingNativeOtaBundle(nativeNextState.bundleId);
    if (nextOwner && (nextOwner.origin !== targetOrigin || nextOwner.edition !== targetEdition) && (resetOk || nativeNoNext)) {
      await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, nextOwner.bundleId, Preferences);
    } else if (!resetOk && !nativeNoNext) {
      if (nextBundleToCancel) {
        failedRollbackCandidateKeys.add(incompatibleCandidateKey(targetOrigin, nextBundleToCancel));
      }
      await armKillDelayBestEffort(CapacitorUpdater);
    }
  });
}

async function finalizeNonDownloadCheck(
  CapacitorUpdater: any,
  Preferences: {
    get: (opts: { key: string }) => Promise<{ value: string | null }>;
    set: (opts: { key: string; value: string }) => Promise<void>;
  },
  params: {
    applyNow: boolean;
    targetOrigin: string;
    targetEdition: EnterpriseEdition;
    expectedReadyEdition?: EnterpriseEdition;
    generation: number;
    knownActiveId?: string;
  },
): Promise<void> {
  const {
    applyNow,
    targetOrigin,
    targetEdition,
    expectedReadyEdition,
    generation,
    knownActiveId,
  } = params;
  await rollbackMismatchedOtaOnServerSwitch(
    CapacitorUpdater,
    Preferences,
    targetOrigin,
    targetEdition,
    generation,
    knownActiveId,
  );
  if (!applyNow && (await isCurrentSelectionAndGeneration(targetOrigin, generation))) {
    await withOtaCommitLock(() => syncPendingOtaReadyStateInsideLock(CapacitorUpdater, Preferences, {
      expectedOrigin: targetOrigin,
      expectedGeneration: generation,
      expectedEdition: expectedReadyEdition,
    }));
    if (
      canAutoApplyPreLoginOta()
      && pendingOtaUpdateReady
      && pendingOtaUpdateReady.origin === targetOrigin
      && (await isCurrentSelectionAndGeneration(targetOrigin, generation))
    ) {
      await applyPendingOtaUpdate({
        requirePreLoginAutoApply: true,
        expectedGeneration: generation,
      });
    }
  }
}

async function checkForUpdate(applyNow: boolean): Promise<void> {
  const generation = ++updateCheckGeneration;
  const [serverUrl, { CapacitorUpdater }, { Preferences }] = await Promise.all([
    getServerUrl(),
    import('@capgo/capacitor-updater'),
    import('@capacitor/preferences'),
  ]);
  if (generation !== updateCheckGeneration || !serverUrl) return;

  const normalizedServerOrigin = normalizeServerOrigin(serverUrl);
  if (!normalizedServerOrigin) return;
  const compiledEdition = resolveCompiledEnterpriseEdition();
  const fallbackTargetEdition = knownTargetEditionByOrigin.get(normalizedServerOrigin) ?? compiledEdition;
  const knownPreManifestEdition = knownTargetEditionByOrigin.get(normalizedServerOrigin);

  // Fetch manifest
  let rawManifestJson: unknown;
  try {
    const res = await raceWithTimeout(
      fetch(`${serverUrl.replace(/\/+$/, '')}/api/updates/manifest.json`, { cache: 'no-cache' }),
      OTA_MANIFEST_TIMEOUT_MS,
      () => { throw new Error('ota_manifest_timeout'); },
    );
    if (!res.ok) {
      await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
        applyNow,
        targetOrigin: normalizedServerOrigin,
        targetEdition: fallbackTargetEdition,
        expectedReadyEdition: knownPreManifestEdition,
        generation,
      });
      return;
    }
    rawManifestJson = await res.json();
  } catch {
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: fallbackTargetEdition,
      expectedReadyEdition: knownPreManifestEdition,
      generation,
    });
    return; // offline or server unreachable — silent
  }

  if (!isPlainObject(rawManifestJson)) {
    console.warn('[OTA] Skipping non-object OTA manifest');
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: fallbackTargetEdition,
      expectedReadyEdition: knownPreManifestEdition,
      generation,
    });
    return;
  }

  const parsedRemoteEdition = parseOptionalStrictEdition(rawManifestJson);
  if (parsedRemoteEdition.status === 'invalid') {
    console.warn(`[OTA] Skipping invalid edition manifest (remote=${String(rawManifestJson.edition)})`);
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: fallbackTargetEdition,
      expectedReadyEdition: knownPreManifestEdition,
      generation,
    });
    return;
  }
  const remoteEdition: EnterpriseEdition = parsedRemoteEdition.status === 'valid'
    ? parsedRemoteEdition.edition
    : 'public';
  if (await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation)) {
    knownTargetEditionByOrigin.set(normalizedServerOrigin, remoteEdition);
    clearFailedRollbackCandidatesForOriginEdition(normalizedServerOrigin, remoteEdition);
  }

  const parsedVersionSource = parseOptionalStrictVersionSource(rawManifestJson);
  if (parsedVersionSource.status === 'invalid') {
    console.warn(`[OTA] Skipping invalid versionSource manifest (versionSource=${String(rawManifestJson.versionSource)})`);
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
    });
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
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
    });
    return;
  }

  const manifestUrl = typeof rawManifestJson.url === 'string' ? rawManifestJson.url.trim() : '';
  const manifestSha256 = normalizeManifestSha256(rawManifestJson.sha256);
  if (!manifestUrl || !manifestSha256) {
    console.warn('[OTA] Skipping OTA manifest with missing/invalid url or sha256');
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
    });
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
  const { effectiveMeta: activeMeta } = !isCurrentlyBuiltin
    ? await resolveActiveBundleAttribution(activeId, Preferences)
    : { effectiveMeta: null };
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
  const nativeNextStatePreCheck = !applyNow ? await readNativeNextState(CapacitorUpdater) : null;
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
  const hasGetNextBundlePreCheck = typeof CapacitorUpdater?.getNextBundle === 'function';
  const nextMatchesNativeQueue = Boolean(
    nextOwner !== null
    && (
      !hasGetNextBundlePreCheck
      || (nativeNextStatePreCheck?.status === 'known' && nativeNextStatePreCheck.bundleId === nextOwner.bundleId)
    ),
  );
  const nextMatchesSameSequence = !applyNow && Boolean(
    nextOwner !== null
    && nextMatchesNativeQueue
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
    if (
      activeMatchesSameSequence
      && !isCurrentlyBuiltin
      && activeMeta !== null
      && verifiedActiveVersion > storedVersion
      && normalizedServerOrigin
    ) {
      try {
        await Preferences.set({
          key: prefsVersionKey,
          value: String(verifiedActiveVersion),
        });
      } catch {
        // Best-effort version confirmation heal when origin resolved after startup
      }
    }
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
      knownActiveId: activeId,
    });
    return;
  }

  const { value: rejectedStr } = await Preferences.get({
    key: otaRejectedVersionStorageKey(normalizedServerOrigin, remoteEdition, remoteVersionSource),
  });
  const rejectedVersion = parseRejectedOtaVersion(rejectedStr);
  if (manifestVersion <= rejectedVersion) {
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
      knownActiveId: activeId,
    });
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
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
      knownActiveId: activeId,
    });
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

    if (failedRollbackBundleIds.has(bundle.id) || rejectedBundleIds.has(bundle.id)) {
      await deleteCandidateBundle();
      await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
        applyNow,
        targetOrigin: normalizedServerOrigin,
        targetEdition: remoteEdition,
        expectedReadyEdition: remoteEdition,
        generation,
        knownActiveId: activeId,
      });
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
      await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
        applyNow,
        targetOrigin: normalizedServerOrigin,
        targetEdition: remoteEdition,
        expectedReadyEdition: remoteEdition,
        generation,
        knownActiveId: activeId,
      });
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

      const previousActiveOwner = await readOtaOwner(ACTIVE_OWNER_SLOT, Preferences);
      const previousNextOwner = await readOtaOwner(NEXT_OWNER_SLOT, Preferences);
      const hasGetNextBundle = typeof CapacitorUpdater?.getNextBundle === 'function';
      const nativeNextState = await readNativeNextState(CapacitorUpdater);
      const nativeNextId = nativeNextState.status === 'known' ? nativeNextState.bundleId : '';
      const hasNativePending = nativeNextState.status === 'known' && hasPendingNativeOtaBundle(nativeNextId) && nativeNextId !== activeId;
      const fallbackNextId = isCurrentlyBuiltin ? 'builtin' : activeId;

      if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
        await deleteCandidateBundle();
        return;
      }

      const candidateOwner: ActiveOtaOwner = {
        origin: normalizedServerOrigin,
        edition: remoteEdition,
        versionSource: remoteVersionSource,
        version: manifestVersion,
        bundleId: bundle.id,
      };

      let effectiveApplyNow = applyNow || canAutoApplyPreLoginOta();
      let movedNextToCandidate = false;
      let handledAsQueuedNext = false;

      if (effectiveApplyNow) {
        // Reconcile ANY native next pointer (pending OTA, 'builtin', activeId, or unknown state)
        // BEFORE writing activeOwner or performing the final origin/generation check, so ZERO
        // awaits remain between final check and set(), and set() never leaves a stale next pointer behind.
        const requiresNextAlignment = (nativeNextState.status === 'known' && nativeNextId !== '' && nativeNextId !== bundle.id)
          || (nativeNextState.status === 'unknown' && (hasGetNextBundle || Boolean(previousNextOwner)));
        if (requiresNextAlignment) {
          if (typeof CapacitorUpdater?.next !== 'function' || typeof CapacitorUpdater?.setMultiDelay !== 'function') {
            await deleteCandidateBundle();
            throw new Error('CapacitorUpdater.next or setMultiDelay is unavailable to align native next pointer');
          }
          try {
            await CapacitorUpdater.setMultiDelay({ delayConditions: [{ kind: 'kill' }] });
            await CapacitorUpdater.next({ id: bundle.id });
            movedNextToCandidate = true;
          } catch (clearNextErr) {
            await deleteCandidateBundle();
            throw clearNextErr;
          }
          if (previousNextOwner) {
            await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, previousNextOwner.bundleId, Preferences);
          }
          if (nativeNextId && nativeNextId !== 'builtin' && nativeNextId !== activeId) {
            bundleMetaMemoryCache.delete(nativeNextId);
            try {
              await CapacitorUpdater.delete?.({ id: nativeNextId });
            } catch {
              // Best-effort cleanup for superseded queued bundle
            }
          }
        } else if (nativeNextState.status === 'known' && !hasNativePending && previousNextOwner) {
          await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, previousNextOwner.bundleId, Preferences);
        }

        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          if (movedNextToCandidate) {
            await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, bundle.id, null, { deleteBundle: false });
          }
          await deleteCandidateBundle();
          return;
        }

        // Re-check pre-login auto-apply eligibility before committing ACTIVE_OWNER_SLOT;
        // if the user started interacting or logged in mid-download, fall back to next().
        if (!applyNow && !canAutoApplyPreLoginOta()) {
          effectiveApplyNow = false;
        }
      }

      if (effectiveApplyNow) {
        const ownerSaved = await writeOtaOwner(ACTIVE_OWNER_SLOT, candidateOwner, Preferences);
        if (!ownerSaved) {
          if (movedNextToCandidate) {
            await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, bundle.id, null, { deleteBundle: false });
          }
          await deleteCandidateBundle();
          rollbackAfterLock = true;
          return;
        }

        // Final origin + generation check immediately before CapacitorUpdater.set() (zero awaits after this check)
        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          if (previousActiveOwner && previousActiveOwner.bundleId !== bundle.id) {
            await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences);
          } else {
            await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, bundle.id, Preferences);
          }
          if (movedNextToCandidate) {
            await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, bundle.id, null, { deleteBundle: false });
          }
          await deleteCandidateBundle();
          return;
        }

        if (!applyNow && !canAutoApplyPreLoginOta()) {
          if (previousActiveOwner && previousActiveOwner.bundleId !== bundle.id) {
            await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences);
          } else {
            await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, bundle.id, Preferences);
          }
          effectiveApplyNow = false;
        } else {
          try {
            setResetGuardState(bundle.id, 'none');
            await CapacitorUpdater.set({ id: bundle.id });
          } catch (applyErr) {
            if (previousActiveOwner && previousActiveOwner.bundleId !== bundle.id) {
              await writeOtaOwner(ACTIVE_OWNER_SLOT, previousActiveOwner, Preferences);
            } else {
              await clearOtaOwnerIfBundleMatches(ACTIVE_OWNER_SLOT, bundle.id, Preferences);
            }
            if (movedNextToCandidate) {
              await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, bundle.id, null, { deleteBundle: false });
            }
            await deleteCandidateBundle();
            throw applyErr;
          }

          if (movedNextToCandidate) {
            try {
              await CapacitorUpdater.cancelDelay?.();
            } catch {
              // Best-effort clear of kill delay once set() has completed
            }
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
          console.log(`[OTA] v${manifestVersion} applied`);
        }
      }

      if (!effectiveApplyNow) {
        if (movedNextToCandidate) {
          // Kill delay and CapacitorUpdater.next({ id: bundle.id }) are already active from the
          // auto-apply alignment step; persist NEXT_OWNER_SLOT and surface the ready banner.
          const ownerSaved = await writeOtaOwner(NEXT_OWNER_SLOT, candidateOwner, Preferences);
          if (!ownerSaved) {
            await cancelNativePendingNext(CapacitorUpdater, Preferences, fallbackNextId, bundle.id, null, { deleteBundle: false });
            await deleteCandidateBundle();
            rollbackAfterLock = true;
            return;
          }
          setResetGuardState(bundle.id, 'none');
          failedRollbackCandidateKeys.delete(incompatibleCandidateKey(normalizedServerOrigin, bundle.id));
          console.log(`[OTA] v${manifestVersion} downloaded, will apply on next launch`);
          if (await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation)) {
            setPendingOtaUpdateReady({
              version: manifestVersion,
              ...(manifestBuildTime ? { buildTime: manifestBuildTime } : {}),
              origin: normalizedServerOrigin,
            });
          } else {
            rollbackAfterLock = true;
          }
          handledAsQueuedNext = true;
        }
      }

      if (!effectiveApplyNow && !handledAsQueuedNext) {
        if (typeof CapacitorUpdater?.next !== 'function' || typeof CapacitorUpdater?.setMultiDelay !== 'function') {
          await deleteCandidateBundle();
          throw new Error('CapacitorUpdater.next or setMultiDelay is unavailable');
        }

        const ownerSaved = await writeOtaOwner(NEXT_OWNER_SLOT, candidateOwner, Preferences);
        if (!ownerSaved) {
          await deleteCandidateBundle();
          rollbackAfterLock = true;
          return;
        }

        const revertNextOwner = async (): Promise<void> => {
          if (previousNextOwner && previousNextOwner.bundleId !== bundle.id) {
            await writeOtaOwner(NEXT_OWNER_SLOT, previousNextOwner, Preferences);
          } else {
            await clearOtaOwnerIfBundleMatches(NEXT_OWNER_SLOT, bundle.id, Preferences);
          }
        };

        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          await revertNextOwner();
          await deleteCandidateBundle();
          return;
        }

        const mayHaveExistingNativeQueue = (nativeNextState.status === 'unknown' && (hasGetNextBundle || Boolean(previousNextOwner)))
          || hasNativePending;

        // Arm kill-only delay BEFORE calling next() so native appMovedToBackground/installNext()
        // never reloads the live WebView on normal background/foreground switches.
        try {
          await CapacitorUpdater.setMultiDelay({ delayConditions: [{ kind: 'kill' }] });
        } catch (delayErr) {
          await revertNextOwner();
          await deleteCandidateBundle();
          throw delayErr;
        }

        // Re-check origin + generation immediately before CapacitorUpdater.next() (zero awaits before next())
        if (!(await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation))) {
          await revertNextOwner();
          if (!mayHaveExistingNativeQueue) {
            try {
              await CapacitorUpdater.cancelDelay?.();
            } catch {
              // Best-effort clear
            }
          }
          await deleteCandidateBundle();
          return;
        }

        try {
          setResetGuardState(bundle.id, 'none');
          await CapacitorUpdater.next({ id: bundle.id });
          failedRollbackCandidateKeys.delete(incompatibleCandidateKey(normalizedServerOrigin, bundle.id));
        } catch (queueErr) {
          await revertNextOwner();
          if (!mayHaveExistingNativeQueue) {
            try {
              await CapacitorUpdater.cancelDelay?.();
            } catch {
              // Best-effort clear
            }
          }
          await deleteCandidateBundle();
          throw queueErr;
        }

        // Do not confirm prefsVersionKey yet: native has only queued next(), not booted it.
        // Cold start reconcilePendingNextBundleOnColdStart() promotes next -> set(), and reloaded
        // reconcileActiveOtaBundle() confirms prefsVersionKey and activeOwner.
        const oldBundleToDelete = hasNativePending ? nativeNextId : previousNextOwner?.bundleId;
        if (oldBundleToDelete && oldBundleToDelete !== 'builtin' && oldBundleToDelete !== bundle.id && oldBundleToDelete !== activeId) {
          failedRollbackCandidateKeys.delete(incompatibleCandidateKey(normalizedServerOrigin, oldBundleToDelete));
          bundleMetaMemoryCache.delete(oldBundleToDelete);
          try {
            await CapacitorUpdater.delete?.({ id: oldBundleToDelete });
          } catch {
            // Best-effort cleanup for superseded queued bundle
          }
        }
        console.log(`[OTA] v${manifestVersion} downloaded, will apply on next launch`);
        if (await isCurrentSelectionAndGeneration(normalizedServerOrigin, generation)) {
          setPendingOtaUpdateReady({
            version: manifestVersion,
            ...(manifestBuildTime ? { buildTime: manifestBuildTime } : {}),
            origin: normalizedServerOrigin,
          });
        } else {
          rollbackAfterLock = true;
        }
      }
    });
    if (rollbackAfterLock) {
      await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
        applyNow,
        targetOrigin: normalizedServerOrigin,
        targetEdition: remoteEdition,
        expectedReadyEdition: remoteEdition,
        generation,
        knownActiveId: activeId,
      });
    }
  } catch (err) {
    console.warn('[OTA] Download failed:', err);
    await finalizeNonDownloadCheck(CapacitorUpdater, Preferences, {
      applyNow,
      targetOrigin: normalizedServerOrigin,
      targetEdition: remoteEdition,
      expectedReadyEdition: remoteEdition,
      generation,
      knownActiveId: activeId,
    });
  }
}
