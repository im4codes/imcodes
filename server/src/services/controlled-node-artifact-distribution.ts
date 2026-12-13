import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import type { EnvConfig } from '../env.js';
import logger from '../util/logger.js';
import { presignR2Artifact, r2CredentialsFromEnv } from './r2-relay.js';
import {
  PC_APP_MANIFEST_FILENAMES,
  resolvePcAppR2Prefix,
  type AndroidReleaseManifestResponse,
  type PcAppDownloadPlatform,
} from '../../../shared/client-downloads.js';
import type { ControlledNodeAbiProfile } from '../../../shared/controlled-node-abi.js';
import {
  CONTROLLED_NODE_ARTIFACT_ASSETS,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME,
  CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
  controlledNodeReleaseArtifactEntryKey,
  type ControlledNodeReleaseArtifactEntry,
  type ControlledNodeReleaseArtifactsManifest,
} from '../../../shared/controlled-node-artifacts.js';

const SHA256_RE = /^[0-9a-f]{64}$/;
const GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_TAG_RE = /^[A-Za-z0-9._-]{1,128}$/;
const SAFE_PREFIX_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const SAFE_FLAT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const DEFAULT_GITHUB_BASE_URL = 'https://github.com';
export const DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL = 'https://dl.im.codes';

export type ControlledNodeDistributionTier = 'r2' | 'github' | 'docker';
export type ArtifactReleaseChannel = 'master' | 'dev';

export function resolveArtifactChannel(version?: string): ArtifactReleaseChannel {
  return version?.includes('-dev.') ? 'dev' : 'master';
}

export interface ResolvedExternalArtifactDistribution {
  tier: 'r2' | 'github';
  url: string;
  entry: ControlledNodeReleaseArtifactEntry;
}

export interface VerifyExternalArtifactIdentity {
  asset: string;
  os?: string;
  arch?: string;
  abiProfile?: ControlledNodeAbiProfile;
  sha256: string;
  sizeBytes: number;
  version?: string;
  authenticodeSignerSha256?: string;
}

const R2_MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const R2_MANIFEST_CACHE_HIT_TTL_MS = 60_000;
const R2_MANIFEST_CACHE_ERROR_TTL_MS = 15_000;
const R2_MANIFEST_CACHE_MAX_ENTRIES = 64;

export const ANDROID_RELEASE_MANIFEST_FILENAME = 'latest.json';

interface CachedManifest {
  fileKey: string;
  manifest: ControlledNodeReleaseArtifactsManifest | null;
}

interface R2JsonFetchResult<T> {
  status: 'ok' | 'not_found' | 'error';
  data: T | null;
}

interface CachedR2JsonEntry {
  expiresAt: number;
  result: R2JsonFetchResult<unknown>;
}

const manifestCache = new Map<string, CachedManifest>();
const r2JsonCache = new Map<string, CachedR2JsonEntry>();
const r2JsonInFlight = new Map<string, Promise<R2JsonFetchResult<unknown>>>();
let r2ManifestFetchImpl: typeof fetch | null = null;

function parseHttpsBaseUrl(raw?: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeR2Prefix(raw?: string): string {
  const trimmed = raw?.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  if (!SAFE_PREFIX_RE.test(trimmed) || trimmed.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error('invalid_r2_prefix');
  }
  return `${trimmed}/`;
}

function isValidEntry(value: unknown): value is ControlledNodeReleaseArtifactEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.asset !== 'string' || !entry.asset) return false;
  if (typeof entry.assetFilename !== 'string' || !SAFE_FLAT_FILENAME_RE.test(entry.assetFilename)) return false;
  if (typeof entry.relativePath !== 'string' || !entry.relativePath) return false;
  if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) return false;
  if (typeof entry.sizeBytes !== 'number' || !Number.isSafeInteger(entry.sizeBytes) || entry.sizeBytes <= 0) return false;
  if (entry.version !== undefined && typeof entry.version !== 'string') return false;
  if (entry.authenticodeSignerSha256 !== undefined
    && (typeof entry.authenticodeSignerSha256 !== 'string' || !SHA256_RE.test(entry.authenticodeSignerSha256))) {
    return false;
  }
  return true;
}

function parseReleaseArtifactsManifestObject(
  parsed: unknown,
): ControlledNodeReleaseArtifactsManifest | null {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION
    || !record.artifacts || typeof record.artifacts !== 'object' || Array.isArray(record.artifacts)) {
    return null;
  }
  const cleanArtifacts: Record<string, ControlledNodeReleaseArtifactEntry> = {};
  for (const [k, v] of Object.entries(record.artifacts as Record<string, unknown>)) {
    if (isValidEntry(v)) cleanArtifacts[k] = v;
  }
  return {
    schemaVersion: CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_SCHEMA_VERSION,
    ...(typeof record.version === 'string' && record.version.trim() ? { version: record.version.trim() } : {}),
    generatedAt: typeof record.generatedAt === 'string' ? record.generatedAt : '',
    artifacts: cleanArtifacts,
  };
}

export async function loadReleaseArtifactsManifest(
  dir: string,
): Promise<ControlledNodeReleaseArtifactsManifest | null> {
  const path = join(dir, CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME);
  let handle = null;
  try {
    const pathStat = await lstat(path);
    if (!pathStat.isFile() || pathStat.isSymbolicLink() || pathStat.size <= 0 || pathStat.size > MAX_MANIFEST_BYTES) {
      manifestCache.delete(dir);
      return null;
    }
    const fileKey = `${pathStat.dev ?? ''}:${pathStat.ino ?? ''}:${pathStat.size}:${pathStat.mtimeMs}:${pathStat.ctimeMs}`;
    const cached = manifestCache.get(dir);
    if (cached && cached.fileKey === fileKey) {
      return cached.manifest;
    }

    const noFollow = typeof (await import('node:fs')).constants.O_NOFOLLOW === 'number'
      ? (await import('node:fs')).constants.O_NOFOLLOW
      : 0;
    handle = await open(path, (await import('node:fs')).constants.O_RDONLY | noFollow);
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size !== pathStat.size || fdStat.mtimeMs !== pathStat.mtimeMs) {
      return null;
    }
    const parsed = JSON.parse(await handle.readFile('utf8')) as unknown;
    const manifest = parseReleaseArtifactsManifestObject(parsed);
    if (!manifest) {
      manifestCache.set(dir, { fileKey, manifest: null });
      return null;
    }
    manifestCache.set(dir, { fileKey, manifest });
    return manifest;
  } catch {
    manifestCache.delete(dir);
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function invalidateReleaseArtifactsManifestCache(dir?: string): void {
  if (dir) manifestCache.delete(dir);
  else manifestCache.clear();
}

export function invalidateR2ReleaseManifestCache(): void {
  r2JsonCache.clear();
  r2JsonInFlight.clear();
}

export function setR2ManifestFetchForTests(fetchImpl: typeof fetch | null): void {
  r2ManifestFetchImpl = fetchImpl;
  invalidateR2ReleaseManifestCache();
}

function findVerifiedManifestEntry(
  manifest: ControlledNodeReleaseArtifactsManifest,
  identity: VerifyExternalArtifactIdentity,
): ControlledNodeReleaseArtifactEntry | null {
  const keys = [controlledNodeReleaseArtifactEntryKey(identity)];
  if (identity.asset === CONTROLLED_NODE_ARTIFACT_ASSETS.DESKTOP_RELEASE_MANIFEST && (identity.os || identity.arch)) {
    keys.push(controlledNodeReleaseArtifactEntryKey({ asset: identity.asset }));
  }
  for (const key of keys) {
    const entry = manifest.artifacts[key];
    if (!entry) continue;
    if (entry.sha256 !== identity.sha256.toLowerCase()) continue;
    if (entry.sizeBytes !== identity.sizeBytes) continue;
    if (identity.version && entry.version && entry.version !== identity.version) continue;
    if (identity.authenticodeSignerSha256
      && entry.authenticodeSignerSha256
      && entry.authenticodeSignerSha256 !== identity.authenticodeSignerSha256.toLowerCase()) {
      continue;
    }
    return entry;
  }
  return null;
}

export function extractArtifactDistributionEnv(
  ctxEnv: Partial<EnvConfig> = {},
): Partial<EnvConfig> {
  return {
    USE_R2_RELAY: ctxEnv.USE_R2_RELAY ?? process.env.USE_R2_RELAY,
    R2_ACCOUNT_ID: ctxEnv.R2_ACCOUNT_ID ?? process.env.R2_ACCOUNT_ID,
    R2_BUCKET: ctxEnv.R2_BUCKET ?? process.env.R2_BUCKET,
    R2_ACCESS_KEY_ID: ctxEnv.R2_ACCESS_KEY_ID ?? process.env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: ctxEnv.R2_SECRET_ACCESS_KEY ?? process.env.R2_SECRET_ACCESS_KEY,
    USE_R2_ARTIFACT: ctxEnv.USE_R2_ARTIFACT ?? process.env.USE_R2_ARTIFACT,
    CONTROLLED_NODE_ARTIFACT_R2_BASE_URL:
      ctxEnv.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL ?? process.env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
    CONTROLLED_NODE_ARTIFACT_R2_PREFIX:
      ctxEnv.CONTROLLED_NODE_ARTIFACT_R2_PREFIX ?? process.env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX,
    CONTROLLED_NODE_ARTIFACT_GITHUB_REPO:
      ctxEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO ?? process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO,
    CONTROLLED_NODE_ARTIFACT_GITHUB_TAG:
      ctxEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG ?? process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG,
    CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL:
      ctxEnv.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL ?? process.env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL,
    IMCODES_WINDOWS_TRANSITION_MIN_VERSION:
      ctxEnv.IMCODES_WINDOWS_TRANSITION_MIN_VERSION ?? process.env.IMCODES_WINDOWS_TRANSITION_MIN_VERSION,
    IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR:
      ctxEnv.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR ?? process.env.IMCODES_WINDOWS_TRANSITION_ARTIFACT_DIR,
    IMCODES_WINDOWS_TRANSITION_R2_PREFIX:
      ctxEnv.IMCODES_WINDOWS_TRANSITION_R2_PREFIX ?? process.env.IMCODES_WINDOWS_TRANSITION_R2_PREFIX,
    IMCODES_WINDOWS_TRANSITION_GITHUB_TAG:
      ctxEnv.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG ?? process.env.IMCODES_WINDOWS_TRANSITION_GITHUB_TAG,
  };
}

export function resolveR2ObjectUrl(
  env: Partial<EnvConfig>,
  relativeKey: string,
): string | null {
  if (env.USE_R2_ARTIFACT === 'false') return null;
  const cleanKey = relativeKey.trim().replace(/^\/+/u, '');
  if (!cleanKey || cleanKey.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    return null;
  }
  let prefix = '';
  try {
    prefix = normalizeR2Prefix(env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX);
  } catch {
    return null;
  }
  const key = `${prefix}${cleanKey}`;
  const encodedPath = key.split('/').map((seg) => encodeURIComponent(seg)).join('/');
  const explicitBase = env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL;
  if (explicitBase !== undefined) {
    if (explicitBase.trim() !== '') {
      const publicBase = parseHttpsBaseUrl(explicitBase);
      if (!publicBase) return null;
      return `${publicBase}/${encodedPath}`;
    }
    if (env.USE_R2_ARTIFACT === 'true') {
      const creds = r2CredentialsFromEnv(env);
      if (!creds) return null;
      try {
        return presignR2Artifact(creds, key, 300);
      } catch {
        return null;
      }
    }
    return null;
  }
  if (env.USE_R2_ARTIFACT === 'true') {
    const creds = r2CredentialsFromEnv(env);
    if (creds) {
      try {
        return presignR2Artifact(creds, key, 300);
      } catch {
        return null;
      }
    }
  }
  return `${DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL}/${encodedPath}`;
}

export function resolvePublicR2ObjectUrl(
  env: Partial<EnvConfig>,
  relativeKey: string,
): string | null {
  const url = resolveR2ObjectUrl(env, relativeKey);
  return url && !url.includes('?') ? url : null;
}

export function controlledNodeArtifactConnectOrigins(env: Partial<EnvConfig>): string[] {
  const origins = new Set([
    DEFAULT_CONTROLLED_NODE_ARTIFACT_R2_BASE_URL,
    DEFAULT_GITHUB_BASE_URL,
    'https://release-assets.githubusercontent.com',
    'https://objects.githubusercontent.com',
  ]);
  for (const url of [env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL, env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL]) {
    const base = parseHttpsBaseUrl(url);
    if (base) origins.add(new URL(base).origin);
  }
  const r2 = r2CredentialsFromEnv(env);
  if (r2) origins.add(`https://${r2.accountId}.r2.cloudflarestorage.com`);
  return [...origins];
}

function resolveR2Url(
  env: Partial<EnvConfig>,
  manifest: ControlledNodeReleaseArtifactsManifest,
  entry: ControlledNodeReleaseArtifactEntry,
): string | null {
  const channel = resolveArtifactChannel(manifest.version ?? entry.version);
  const url = resolveR2ObjectUrl(env, `${channel}/${entry.assetFilename}`);
  if (!url) return null;
  // Append a content-addressed query parameter on public CDN URLs to bust
  // Cloudflare's default 4h edge cache across mutable channel paths, while
  // never mutating SigV4 presigned URLs that already carry query signatures.
  return url.includes('?') ? url : `${url}?v=${entry.sha256.slice(0, 16)}`;
}

function resolveGitHubUrl(
  env: Partial<EnvConfig>,
  manifest: ControlledNodeReleaseArtifactsManifest,
  entry: ControlledNodeReleaseArtifactEntry,
): string | null {
  const repo = env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO?.trim();
  if (!repo || !GITHUB_REPO_RE.test(repo)) return null;
  const rawBase = env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL?.trim();
  const baseUrl = rawBase ? parseHttpsBaseUrl(rawBase) : DEFAULT_GITHUB_BASE_URL;
  if (!baseUrl) return null;

  const explicitTag = env.CONTROLLED_NODE_ARTIFACT_GITHUB_TAG?.trim();
  const inferredVersion = manifest.version ?? entry.version;
  const tag = explicitTag || (inferredVersion ? `controlled-node-v${inferredVersion}` : '');
  if (!tag || !SAFE_TAG_RE.test(tag)) return null;

  return `${baseUrl}/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(entry.assetFilename)}`;
}

function r2ManifestCacheKey(
  namespace: string,
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
): string {
  return [
    namespace,
    channel,
    env.USE_R2_ARTIFACT ?? '',
    env.CONTROLLED_NODE_ARTIFACT_R2_BASE_URL?.trim().replace(/\/+$/, '') ?? '',
    env.CONTROLLED_NODE_ARTIFACT_R2_PREFIX?.trim().replace(/^\/+|\/+$/g, '') ?? '',
    env.R2_ACCOUNT_ID ?? '',
    env.R2_BUCKET ?? '',
  ].join('|');
}

function setCachedR2Json(
  cacheKey: string,
  result: R2JsonFetchResult<unknown>,
  ttlMs: number,
): void {
  if (r2JsonCache.has(cacheKey)) {
    r2JsonCache.delete(cacheKey);
  } else if (r2JsonCache.size >= R2_MANIFEST_CACHE_MAX_ENTRIES) {
    const oldestKey = r2JsonCache.keys().next().value;
    if (oldestKey !== undefined) r2JsonCache.delete(oldestKey);
  }
  r2JsonCache.set(cacheKey, { expiresAt: Date.now() + ttlMs, result });
}

async function fetchCachedR2Text<T>(
  namespace: string,
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
  relativeKey: string,
  accept: string,
  parseRaw: (rawText: string) => T | null,
  waitTimeoutMs?: number,
): Promise<R2JsonFetchResult<T> | null> {
  const manifestUrl = resolveR2ObjectUrl(env, relativeKey);
  if (!manifestUrl) return null;

  const cacheKey = r2ManifestCacheKey(namespace, env, channel);
  const now = Date.now();
  const cached = r2JsonCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.result as R2JsonFetchResult<T>;
  }

  let promise = r2JsonInFlight.get(cacheKey) as Promise<R2JsonFetchResult<T>> | undefined;
  if (!promise) {
    const fetchImpl = r2ManifestFetchImpl ?? globalThis.fetch;
    promise = (async (): Promise<R2JsonFetchResult<T>> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => {
        controller.abort();
      }, R2_MANIFEST_FETCH_TIMEOUT_MS);
      const miss = (reason: string, httpStatus?: number): R2JsonFetchResult<T> => {
        if (
          httpStatus !== 404
          && reason !== 'invalid_manifest'
          && reason !== 'invalid_size'
          && cached?.result.status === 'ok'
        ) {
          logger.warn({ namespace, channel, reason, httpStatus }, 'R2 release manifest refresh failed; serving stale cached manifest');
          setCachedR2Json(cacheKey, cached.result, R2_MANIFEST_CACHE_ERROR_TTL_MS);
          return cached.result as R2JsonFetchResult<T>;
        }
        logger.warn({ namespace, channel, reason, httpStatus }, 'R2 release manifest unavailable');
        const result: R2JsonFetchResult<T> = { status: httpStatus === 404 ? 'not_found' : 'error', data: null };
        setCachedR2Json(cacheKey, result, R2_MANIFEST_CACHE_ERROR_TTL_MS);
        return result;
      };
      try {
        const response = await fetchImpl(manifestUrl, {
          method: 'GET',
          signal: controller.signal,
          headers: { accept },
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return miss('http', response.status);
        }
        const contentLengthHeader = response.headers.get('content-length');
        const declaredSize = contentLengthHeader && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
        if (declaredSize !== null && (!Number.isSafeInteger(declaredSize) || declaredSize <= 0 || declaredSize > MAX_MANIFEST_BYTES)) {
          await response.body?.cancel().catch(() => {});
          return miss('invalid_size');
        }
        const rawText = await response.text();
        const actualBytes = Buffer.byteLength(rawText, 'utf8');
        if (actualBytes <= 0 || actualBytes > MAX_MANIFEST_BYTES) return miss('invalid_size');
        const parsed = parseRaw(rawText);
        if (!parsed) return miss('invalid_manifest');
        const hit: R2JsonFetchResult<T> = { status: 'ok', data: parsed };
        setCachedR2Json(cacheKey, hit, R2_MANIFEST_CACHE_HIT_TTL_MS);
        return hit;
      } catch {
        return miss(controller.signal.aborted ? 'timeout' : 'fetch_or_parse_failed');
      } finally {
        clearTimeout(timeoutId);
        r2JsonInFlight.delete(cacheKey);
      }
    })();

    r2JsonInFlight.set(cacheKey, promise);
  }

  if (waitTimeoutMs !== undefined && waitTimeoutMs < R2_MANIFEST_FETCH_TIMEOUT_MS) {
    let raceTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<R2JsonFetchResult<T>>((resolve) => {
          raceTimer = setTimeout(() => resolve({ status: 'error', data: null }), waitTimeoutMs);
        }),
      ]);
    } finally {
      if (raceTimer !== null) clearTimeout(raceTimer);
    }
  }

  return await promise;
}

async function fetchCachedR2Json<T>(
  namespace: string,
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
  relativeKey: string,
  parse: (value: unknown) => T | null,
  waitTimeoutMs?: number,
): Promise<R2JsonFetchResult<T> | null> {
  return await fetchCachedR2Text(
    namespace,
    env,
    channel,
    relativeKey,
    'application/json',
    (rawText) => {
      try {
        return parse(JSON.parse(rawText) as unknown);
      } catch {
        return null;
      }
    },
    waitTimeoutMs,
  );
}

async function fetchLiveR2VersionResult(
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
  timeoutMs?: number,
): Promise<R2JsonFetchResult<string> | null> {
  return await fetchCachedR2Json(
    'controlled-node',
    env,
    channel,
    `${channel}/${CONTROLLED_NODE_RELEASE_ARTIFACTS_MANIFEST_FILENAME}`,
    (value) => {
      if (!value || typeof value !== 'object' || !('version' in value) || typeof value.version !== 'string') {
        return null;
      }
      return value.version.trim() || null;
    },
    timeoutMs,
  );
}

interface ParsedAndroidVariantMeta {
  sha256: string;
  sizeBytes: number;
}

function parseAndroidVariantMeta(value: unknown): ParsedAndroidVariantMeta | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(obj.sha256)) return null;
  if (typeof obj.sizeBytes !== 'number' || !Number.isSafeInteger(obj.sizeBytes) || obj.sizeBytes <= 0) return null;
  return {
    sha256: obj.sha256.toLowerCase(),
    sizeBytes: obj.sizeBytes,
  };
}

function parseAndroidReleaseManifestObject(raw: unknown): Omit<AndroidReleaseManifestResponse, 'variants'> & {
  files: { withFcm: ParsedAndroidVariantMeta; withoutFcm: ParsedAndroidVariantMeta };
} | null {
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
  const withFcm = parseAndroidVariantMeta(files.withFcm);
  const withoutFcm = parseAndroidVariantMeta(files.withoutFcm);
  if (!withFcm || !withoutFcm) return null;
  return {
    schemaVersion: 1,
    version: obj.version.trim(),
    ...(versionCode !== undefined ? { versionCode } : {}),
    tag: obj.tag.trim(),
    updatedAt: obj.updatedAt.trim(),
    files: { withFcm, withoutFcm },
  };
}

export async function fetchAndroidReleaseManifest(
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
  explicitChannelQuery?: ArtifactReleaseChannel,
): Promise<{ status: 'ok'; manifest: AndroidReleaseManifestResponse } | { status: 'not_found' | 'unavailable' }> {
  const result = await fetchCachedR2Json(
    'android',
    env,
    channel,
    `${channel}/android/${ANDROID_RELEASE_MANIFEST_FILENAME}`,
    parseAndroidReleaseManifestObject,
  );
  if (!result) return { status: 'unavailable' };
  if (result.status === 'not_found') return { status: 'not_found' };
  if (result.status !== 'ok' || !result.data) return { status: 'unavailable' };

  const suffix = explicitChannelQuery ? `?channel=${explicitChannelQuery}` : '';
  return {
    status: 'ok',
    manifest: {
      schemaVersion: 1,
      version: result.data.version,
      ...(result.data.versionCode !== undefined ? { versionCode: result.data.versionCode } : {}),
      tag: result.data.tag,
      updatedAt: result.data.updatedAt,
      variants: {
        withFcm: {
          sha256: result.data.files.withFcm.sha256,
          sizeBytes: result.data.files.withFcm.sizeBytes,
          downloadPath: `/api/downloads/latest/android-with-fcm${suffix}`,
        },
        withoutFcm: {
          sha256: result.data.files.withoutFcm.sha256,
          sizeBytes: result.data.files.withoutFcm.sizeBytes,
          downloadPath: `/api/downloads/latest/android-without-fcm${suffix}`,
        },
      },
    },
  };
}

/**
 * Resolve optional external controlled-node artifact distribution in strict priority:
 * 1. Optional R2 (CDN or presigned GET) when the live and shipped release versions match.
 * 2. Optional GitHub Releases deterministic flat asset URL
 * 3. [] -> caller falls back to Tier 3 built-in Docker streaming
 */
export async function resolveControlledNodeExternalArtifactCandidates(
  dir: string,
  env: Partial<EnvConfig>,
  identity: VerifyExternalArtifactIdentity,
): Promise<ResolvedExternalArtifactDistribution[]> {
  const { candidates } = await resolveControlledNodeExternalArtifactCandidatesWithStatus(dir, env, identity);
  return candidates;
}

async function resolveControlledNodeExternalArtifactCandidatesWithStatus(
  dir: string,
  env: Partial<EnvConfig>,
  identity: VerifyExternalArtifactIdentity,
  options?: { r2TimeoutMs?: number },
): Promise<{
  candidates: ResolvedExternalArtifactDistribution[];
  r2Status: 'ok' | 'not_found' | 'error' | null;
}> {
  const manifest = await loadReleaseArtifactsManifest(dir);
  if (!manifest) return { candidates: [], r2Status: null };
  const entry = findVerifiedManifestEntry(manifest, identity);
  if (!entry) return { candidates: [], r2Status: null };

  const candidates: ResolvedExternalArtifactDistribution[] = [];
  const version = manifest.version ?? entry.version;
  const channel = resolveArtifactChannel(version);
  const r2Url = resolveR2Url(env, manifest, entry);
  let r2Status: 'ok' | 'not_found' | 'error' | null = null;
  if (r2Url && version) {
    const r2Result = await fetchLiveR2VersionResult(env, channel, options?.r2TimeoutMs);
    r2Status = r2Result?.status ?? null;
    if (r2Result?.status === 'ok' && r2Result.data === version) {
      candidates.push({ tier: 'r2', url: r2Url, entry });
    }
  }
  const githubUrl = resolveGitHubUrl(env, manifest, entry);
  if (githubUrl && githubUrl !== candidates[0]?.url) {
    candidates.push({ tier: 'github', url: githubUrl, entry });
  }
  return { candidates, r2Status };
}

export async function resolveControlledNodeExternalArtifact(
  dir: string,
  env: Partial<EnvConfig>,
  identity: VerifyExternalArtifactIdentity,
): Promise<ResolvedExternalArtifactDistribution | null> {
  const [first] = await resolveControlledNodeExternalArtifactCandidates(dir, env, identity);
  return first ?? null;
}

export async function resolveControlledNodeManifestEntryByKey(
  dir: string,
  env: Partial<EnvConfig>,
  lookup: { asset: string; os?: string; arch?: string; abiProfile?: ControlledNodeAbiProfile },
  options?: { r2TimeoutMs?: number },
): Promise<{
  entry: ControlledNodeReleaseArtifactEntry;
  external: ResolvedExternalArtifactDistribution | null;
  r2Status: 'ok' | 'not_found' | 'error' | null;
} | null> {
  const manifest = await loadReleaseArtifactsManifest(dir);
  if (!manifest) return null;
  const entry = manifest.artifacts[controlledNodeReleaseArtifactEntryKey(lookup)];
  if (!entry) return null;
  const { candidates, r2Status } = await resolveControlledNodeExternalArtifactCandidatesWithStatus(dir, env, {
    asset: entry.asset,
    os: entry.os,
    arch: entry.arch,
    abiProfile: entry.abiProfile,
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    version: entry.version,
    authenticodeSignerSha256: entry.authenticodeSignerSha256,
  }, options);
  return { entry, external: candidates[0] ?? null, r2Status };
}

export function resolveGitHubReleasesUrl(
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel = 'master',
): string {
  const rawRepo = env.CONTROLLED_NODE_ARTIFACT_GITHUB_REPO?.trim();
  const repo = rawRepo && GITHUB_REPO_RE.test(rawRepo) ? rawRepo : 'im4codes/imcodes';
  const rawBase = env.CONTROLLED_NODE_ARTIFACT_GITHUB_BASE_URL?.trim();
  const baseUrl = (rawBase ? parseHttpsBaseUrl(rawBase) : null) ?? DEFAULT_GITHUB_BASE_URL;
  return channel === 'dev' ? `${baseUrl}/${repo}/releases` : `${baseUrl}/${repo}/releases/latest`;
}

function stripYamlScalar(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const quote = trimmed[0];
  if (quote === '\'' || quote === '"') {
    const closeIdx = trimmed.indexOf(quote, 1);
    if (closeIdx === -1) return null;
    const trailing = trimmed.slice(closeIdx + 1).trim();
    if (trailing && !trailing.startsWith('#')) return null;
    return trimmed.slice(1, closeIdx).trim() || null;
  }
  const commentIdx = trimmed.search(/\s+#/u);
  const unquoted = (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
  return unquoted || null;
}

function parseSafeFlatFilename(rawScalar: string): string | null {
  const value = stripYamlScalar(rawScalar);
  if (!value || value.includes('..') || !SAFE_FLAT_FILENAME_RE.test(value)) {
    return null;
  }
  return value;
}

export function parsePcAppYamlManifestFilename(
  rawYaml: string,
  platform: PcAppDownloadPlatform,
): string | null {
  if (!rawYaml.trim()) return null;
  let pathCandidate: string | null = null;
  const fileUrlCandidates: string[] = [];
  let inFilesSection = false;

  for (const line of rawYaml.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (!/^\s/u.test(line)) {
      const pathMatch = /^path\s*:\s*(.*)$/u.exec(line);
      if (pathMatch) {
        const parsed = parseSafeFlatFilename(pathMatch[1] ?? '');
        if (!parsed) return null;
        pathCandidate = parsed;
        inFilesSection = false;
        continue;
      }
      if (/^files\s*:\s*(?:\[\s*\])?\s*(?:#.*)?$/u.test(line)) {
        inFilesSection = !line.includes('[]');
        continue;
      }
      inFilesSection = false;
      continue;
    }

    if (inFilesSection) {
      const urlMatch = /^\s+(?:-\s*)?url\s*:\s*(.+)$/u.exec(line);
      if (urlMatch) {
        const parsed = parseSafeFlatFilename(urlMatch[1] ?? '');
        if (!parsed) return null;
        fileUrlCandidates.push(parsed);
      }
    }
  }

  if (platform === 'win') {
    if (pathCandidate && pathCandidate.toLowerCase().endsWith('.exe')) return pathCandidate;
    return fileUrlCandidates.find((name) => name.toLowerCase().endsWith('.exe')) ?? null;
  }

  return (
    fileUrlCandidates.find((name) => name.toLowerCase().endsWith('.dmg'))
    ?? (pathCandidate && pathCandidate.toLowerCase().endsWith('.dmg') ? pathCandidate : null)
    ?? fileUrlCandidates.find((name) => name.toLowerCase().endsWith('.zip'))
    ?? (pathCandidate && pathCandidate.toLowerCase().endsWith('.zip') ? pathCandidate : null)
  );
}

export async function resolvePcAppDownloadUrl(
  env: Partial<EnvConfig>,
  channel: ArtifactReleaseChannel,
  platform: PcAppDownloadPlatform,
  options?: { r2TimeoutMs?: number },
): Promise<string | null> {
  const prefix = resolvePcAppR2Prefix(channel);
  const manifestKey = `${prefix}/${PC_APP_MANIFEST_FILENAMES[platform]}`;
  const result = await fetchCachedR2Text(
    `pc-app-${platform}`,
    env,
    channel,
    manifestKey,
    'application/yaml, text/yaml, text/plain, */*',
    (rawText) => parsePcAppYamlManifestFilename(rawText, platform),
    options?.r2TimeoutMs,
  );
  if (!result || result.status !== 'ok' || !result.data) {
    return null;
  }
  return resolveR2ObjectUrl(env, `${prefix}/${result.data}`);
}
