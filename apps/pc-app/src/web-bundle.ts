import { createHash } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { normalizeServerOrigin } from './servers.js';
import type { PcAppIpcInvokeEventLike, PcAppIpcMainLike } from './voice-ipc.js';

export const PC_APP_WEB_BUNDLE_CHANNELS = Object.freeze({
  getStatus: 'imcodes:pc-web-bundle:get-status',
  check: 'imcodes:pc-web-bundle:check',
  applyAndReload: 'imcodes:pc-web-bundle:apply-and-reload',
  event: 'imcodes:pc-web-bundle:event',
} as const);

export const MAX_WEB_BUNDLE_ZIP_BYTES = 128 * 1024 * 1024;
export const MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
export const MAX_WEB_BUNDLE_ENTRIES = 5000;
export const DEFAULT_WEB_BUNDLE_CHECK_COOLDOWN_MS = 15_000;
const MANIFEST_FETCH_TIMEOUT_MS = 10_000;
const BUNDLE_FETCH_TIMEOUT_MS = 60_000;
const CSP_HEAD_TIMEOUT_MS = 5_000;

/**
 * Fallback CSP when HEAD / fails or omits Content-Security-Policy.
 * Matches shared/app-content-security-policy.ts APP_CSP_DIRECTIVES without breaking pc-app's rootDir.
 */
export const DEFAULT_PC_APP_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' wss: ws: https://api.github.com https://dl.im.codes blob:; worker-src 'self' blob:; img-src 'self' data: blob: https:; media-src 'self' blob:; font-src 'self'; frame-ancestors 'none'";

/**
 * Fallback Permissions-Policy for locally served Web Bundle HTML.
 * Matches shared/app-content-security-policy.ts APP_PERMISSIONS_POLICY without breaking pc-app's rootDir.
 */
export const DEFAULT_PC_APP_PERMISSIONS_POLICY =
  'camera=(self), microphone=(self), geolocation=()';

export type PcAppWebBundleState =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'downloaded'
  | 'up_to_date'
  | 'unavailable'
  | 'error';

export interface PcAppWebBundleStatus {
  state: PcAppWebBundleState;
  origin: string | null;
  version: number | null;
  activeVersion: number | null;
  pendingVersion: number | null;
  buildTime: string | null;
  error: string | null;
}

export interface StagedWebBundle {
  version: number;
  versionSource: string;
  edition: string;
  sha256: string;
  buildTime?: string;
  dirName: string;
  cspHeader?: string;
}

export interface WebBundleOriginStateFile {
  origin: string;
  active: StagedWebBundle | null;
  pending: StagedWebBundle | null;
}

export interface ResolvedWebBundleAsset {
  filePath: string;
  contentType: string;
  isHtml: boolean;
  isImmutable: boolean;
  cspHeader?: string;
}

export interface PcAppWebBundleControllerDeps {
  userDataDir: string;
  fetchImpl?: typeof fetch;
  cooldownMs?: number;
  now?: () => number;
  sendToRenderer?: (channel: string, payload: PcAppWebBundleStatus) => void;
  getCurrentOrigin?: () => string | null;
  onApplyAndReload?: (origin: string, options?: { bypassActiveIfNoPending?: boolean }) => Promise<boolean> | boolean;
}

export interface PcAppWebBundleController {
  getStatus(origin?: string | null): PcAppWebBundleStatus;
  hasActiveBundle(origin: string): boolean;
  checkAndStageOrigin(origin: string, options?: { force?: boolean }): Promise<PcAppWebBundleStatus>;
  promotePendingForOrigin(origin: string): boolean;
  invalidateActiveForOrigin(origin: string): void;
  resolveBundleAsset(origin: string, pathname: string): ResolvedWebBundleAsset | null;
  registerIpc(
    ipcMain: PcAppIpcMainLike,
    isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean,
  ): void;
  unregisterIpc(ipcMain: PcAppIpcMainLike): void;
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
};

const WINDOWS_RESERVED_BASENAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

function originStorageHash(origin: string): string {
  return createHash('sha256').update(origin).digest('hex').slice(0, 24);
}

function isSafeDirName(dirName: unknown): dirName is string {
  return (
    typeof dirName === 'string'
    && dirName.length > 0
    && dirName !== '.'
    && dirName !== '..'
    && !dirName.includes('/')
    && !dirName.includes('\\')
    && !dirName.includes('\0')
  );
}

function isServerOwnedRoute(pathname: string): boolean {
  return (
    pathname === '/api'
    || pathname.startsWith('/api/')
    || pathname === '/webhook'
    || pathname.startsWith('/webhook/')
    || pathname === '/auth'
    || pathname.startsWith('/auth/')
    || pathname === '/open'
    || pathname.startsWith('/open/')
    || pathname === '/doc-share'
    || pathname.startsWith('/doc-share/')
    || pathname === '/remote-desktop/access'
    || pathname.startsWith('/remote-desktop/access/')
  );
}

function isValidStagedBundle(raw: unknown, originDir: string): raw is StagedWebBundle {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.version !== 'number' || !Number.isFinite(candidate.version) || candidate.version <= 0) {
    return false;
  }
  if (typeof candidate.versionSource !== 'string' || !candidate.versionSource.trim()) return false;
  if (typeof candidate.edition !== 'string' || !candidate.edition.trim()) return false;
  if (typeof candidate.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(candidate.sha256)) return false;
  if (!isSafeDirName(candidate.dirName)) return false;
  if (candidate.buildTime !== undefined && typeof candidate.buildTime !== 'string') return false;
  if (candidate.cspHeader !== undefined && typeof candidate.cspHeader !== 'string') return false;

  const indexPath = path.join(originDir, candidate.dirName, 'index.html');
  try {
    const ls = lstatSync(indexPath);
    return !ls.isSymbolicLink() && ls.isFile() && ls.size > 0;
  } catch {
    return false;
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    removeDirQuietly(tmpPath);
    throw err;
  }
}

function removeDirQuietly(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function canonicalCollisionKey(segments: string[]): string {
  return segments
    .map((seg) => seg.normalize('NFKC').replace(/[. ]+$/, '').toLowerCase())
    .join('/');
}

function normalizeZipEntryPath(rawName: string): { isDir: boolean; segments: string[]; collisionKey: string } {
  if (!rawName || rawName.includes('\0') || rawName.includes('\\')) {
    throw new Error(`Unsafe zip entry path: ${rawName}`);
  }
  if (/[\u0000-\u001f\u007f]/.test(rawName)) {
    throw new Error(`Control character rejected in zip entry path: ${rawName}`);
  }
  if (/^[a-zA-Z]:/.test(rawName) || rawName.startsWith('/')) {
    throw new Error(`Absolute zip entry path rejected: ${rawName}`);
  }
  let clean = rawName;
  while (clean.startsWith('./')) {
    clean = clean.slice(2);
  }
  if (clean === '' || clean === '.') {
    return { isDir: true, segments: [], collisionKey: '' };
  }
  const isDir = clean.endsWith('/');
  const trimmed = isDir ? clean.slice(0, -1) : clean;
  if (!trimmed) {
    return { isDir: true, segments: [], collisionKey: '' };
  }
  const rawSegments = trimmed.split('/');
  const segments: string[] = [];
  for (const rawSeg of rawSegments) {
    const seg = rawSeg.normalize('NFC');
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Unsafe zip path segment in entry: ${rawName}`);
    }
    // Reject cross-platform illegal NTFS characters, trailing dots/spaces, and Windows reserved device names
    if (/[:*?"<>|]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ')) {
      throw new Error(`Cross-platform unsafe zip path segment rejected: ${rawName}`);
    }
    const baseName = seg.split('.')[0]?.toLowerCase() ?? '';
    if (WINDOWS_RESERVED_BASENAMES.has(baseName)) {
      throw new Error(`Reserved platform filename rejected in zip entry: ${rawName}`);
    }
    segments.push(seg);
  }
  return { isDir, segments, collisionKey: canonicalCollisionKey(segments) };
}

/**
 * Pure-Node ZIP archive extractor with strict security limits against Zip-Slip,
 * symlinks, special device nodes, cross-platform path collisions, entry count floods, and zip bombs.
 */
export function extractZipSafely(zipBuffer: Buffer, targetDir: string): void {
  if (zipBuffer.length < 22) {
    throw new Error('Invalid zip archive: buffer too small');
  }
  const minEocd = Math.max(0, zipBuffer.length - 22 - 65535);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minEocd; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === zipBuffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid zip archive: EOCD record not found');
  }

  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = zipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0
    || cdStartDisk !== 0
    || entriesOnDisk !== totalEntries
    || totalEntries === 0xffff
    || cdSize === 0xffffffff
    || cdOffset === 0xffffffff
  ) {
    throw new Error('Unsupported zip format: multi-disk or Zip64 archive rejected');
  }
  if (totalEntries > MAX_WEB_BUNDLE_ENTRIES) {
    throw new Error(`Zip archive exceeds maximum entry limit (${MAX_WEB_BUNDLE_ENTRIES})`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Corrupt zip archive: central directory bounds exceed file');
  }

  const resolvedTargetDir = path.resolve(targetDir);
  mkdirSync(resolvedTargetDir, { recursive: true });

  const seenFilesKey = new Set<string>();
  const seenDirsKey = new Set<string>();
  let totalDeclaredUncompressed = 0;
  let totalActualUncompressed = 0;
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Corrupt zip archive: invalid central directory header');
    }
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    if ((flags & 0x01) !== 0) {
      throw new Error('Encrypted zip entries are not supported');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const entryEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdOffset + cdSize) {
      throw new Error('Corrupt zip archive: central directory entry truncated');
    }

    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor = entryEnd;

    const unixType = (externalAttr >>> 16) & 0o170000;
    if (unixType === 0o120000) {
      throw new Error(`Zip symlink entry rejected: ${rawName}`);
    }
    if (unixType !== 0 && unixType !== 0o100000 && unixType !== 0o040000) {
      throw new Error(`Unsupported zip entry file type rejected: ${rawName}`);
    }

    const parsedPath = normalizeZipEntryPath(rawName);
    if (parsedPath.segments.length === 0) {
      continue;
    }

    if (parsedPath.isDir) {
      if (uncompressedSize !== 0) {
        throw new Error(`Directory zip entry has non-zero size: ${rawName}`);
      }
      if (seenFilesKey.has(parsedPath.collisionKey)) {
        throw new Error(`Zip entry path collision between file and directory: ${rawName}`);
      }
      seenDirsKey.add(parsedPath.collisionKey);
      continue;
    }

    if (seenFilesKey.has(parsedPath.collisionKey) || seenDirsKey.has(parsedPath.collisionKey)) {
      throw new Error(`Duplicate or colliding zip entry rejected: ${rawName}`);
    }
    // Check parent segments cannot collide with previously written files
    for (let s = 1; s < parsedPath.segments.length; s += 1) {
      const prefixKey = canonicalCollisionKey(parsedPath.segments.slice(0, s));
      if (seenFilesKey.has(prefixKey)) {
        throw new Error(`Zip entry parent collides with file: ${rawName}`);
      }
      seenDirsKey.add(prefixKey);
    }
    seenFilesKey.add(parsedPath.collisionKey);

    if (method !== 0 && method !== 8) {
      throw new Error(`Unsupported zip compression method ${method} for ${rawName}`);
    }

    totalDeclaredUncompressed += uncompressedSize;
    if (
      uncompressedSize > MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES
      || totalDeclaredUncompressed > MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES
    ) {
      throw new Error('Zip archive exceeds maximum uncompressed size');
    }

    if (localHeaderOffset + 30 > cdOffset || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local file header for ${rawName}`);
    }
    const lhNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataStart < 0 || dataEnd > cdOffset || dataEnd < dataStart) {
      throw new Error(`Zip entry payload exceeds bounds for ${rawName}`);
    }

    const remainingBudget = MAX_WEB_BUNDLE_UNCOMPRESSED_BYTES - totalActualUncompressed;
    let fileBytes: Buffer;
    if (method === 0) {
      if (compressedSize !== uncompressedSize || compressedSize > remainingBudget) {
        throw new Error(`Invalid stored zip entry size for ${rawName}`);
      }
      fileBytes = zipBuffer.subarray(dataStart, dataEnd);
    } else {
      fileBytes = inflateRawSync(zipBuffer.subarray(dataStart, dataEnd), {
        maxOutputLength: remainingBudget,
      });
      if (fileBytes.length !== uncompressedSize) {
        throw new Error(`Deflate size mismatch for ${rawName}`);
      }
    }
    totalActualUncompressed += fileBytes.length;

    const destPath = path.resolve(resolvedTargetDir, ...parsedPath.segments);
    if (!destPath.startsWith(resolvedTargetDir + path.sep)) {
      throw new Error(`Resolved zip destination escaped target directory: ${rawName}`);
    }
    mkdirSync(path.dirname(destPath), { recursive: true });
    // Enforce exclusive file creation so filesystem-level canonicalization collisions fail extraction.
    writeFileSync(destPath, fileBytes, { flag: 'wx' });
  }

  const indexPath = path.join(resolvedTargetDir, 'index.html');
  let indexStat;
  try {
    indexStat = statSync(indexPath);
  } catch {
    throw new Error('Web bundle archive is missing index.html');
  }
  if (!indexStat.isFile() || indexStat.size <= 0) {
    throw new Error('Web bundle index.html is empty or not a regular file');
  }
}

interface ParsedManifest {
  version: number;
  versionSource: string;
  edition: string;
  sha256: string;
  bundleUrl: string;
  buildTime?: string;
}

function parseRemoteManifest(raw: unknown, origin: string): ParsedManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'number' && Number.isFinite(obj.version) ? obj.version : 0;
  if (version <= 0) return null;

  const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;

  const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : '';
  if (!rawUrl) return null;
  let resolvedUrl: URL;
  try {
    resolvedUrl = new URL(rawUrl, origin);
  } catch {
    return null;
  }
  // Strict anti-SSRF guard: bundle zip MUST be served from the exact same origin.
  if (resolvedUrl.origin !== origin || (resolvedUrl.protocol !== 'https:' && resolvedUrl.protocol !== 'http:')) {
    return null;
  }

  const rawEdition = obj.edition === undefined ? 'public' : obj.edition;
  if (rawEdition !== 'public' && rawEdition !== 'enterprise') return null;

  const rawVersionSource = obj.versionSource === undefined ? 'ci' : obj.versionSource;
  if (typeof rawVersionSource !== 'string' || !rawVersionSource.trim()) return null;

  const buildTime = typeof obj.buildTime === 'string' && obj.buildTime.trim() ? obj.buildTime.trim() : undefined;

  return {
    version,
    versionSource: rawVersionSource.trim(),
    edition: rawEdition,
    sha256,
    bundleUrl: resolvedUrl.toString(),
    ...(buildTime ? { buildTime } : {}),
  };
}

function isSameOrSupersededActive(active: StagedWebBundle, remote: ParsedManifest): boolean {
  if (active.sha256 === remote.sha256) return true;
  if (active.versionSource !== remote.versionSource || active.edition !== remote.edition) {
    return false;
  }
  if (active.version > remote.version) {
    if (!remote.buildTime || !active.buildTime) return true;
    const activeMs = Date.parse(active.buildTime);
    const remoteMs = Date.parse(remote.buildTime);
    if (!Number.isNaN(activeMs) && !Number.isNaN(remoteMs) && remoteMs <= activeMs) {
      return true;
    }
    return false;
  }
  if (active.version === remote.version && remote.buildTime && active.buildTime === remote.buildTime) {
    return true;
  }
  return false;
}

async function fetchSameOriginOnly(
  fetchFn: typeof fetch,
  url: string,
  expectedOrigin: string,
  init: RequestInit,
): Promise<Response> {
  const res = await fetchFn(url, {
    ...init,
    redirect: 'manual',
  });
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new Error(`Unexpected redirect response from ${url}`);
  }
  if (res.url) {
    let actualOrigin: string;
    try {
      actualOrigin = new URL(res.url).origin;
    } catch {
      throw new Error(`Invalid response URL from ${url}`);
    }
    if (actualOrigin !== expectedOrigin) {
      throw new Error(`Cross-origin response rejected: ${actualOrigin} !== ${expectedOrigin}`);
    }
  }
  return res;
}

async function readResponseWithSizeCap(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const parsedLen = Number(lenHeader);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new Error(`Web bundle archive exceeds max size (${maxBytes} bytes)`);
    }
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Web bundle archive exceeds max size (${maxBytes} bytes)`);
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`Web bundle archive exceeds max size (${maxBytes} bytes)`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks, total);
}

export function createPcAppWebBundleController(deps: PcAppWebBundleControllerDeps): PcAppWebBundleController {
  const bundlesRoot = path.join(deps.userDataDir, 'web-bundles');
  const fetchFn = deps.fetchImpl ?? globalThis.fetch;
  const cooldownMs = deps.cooldownMs ?? DEFAULT_WEB_BUNDLE_CHECK_COOLDOWN_MS;
  const nowFn = deps.now ?? (() => Date.now());

  const statusByOrigin = new Map<string, PcAppWebBundleStatus>();
  const inFlightByOrigin = new Map<string, Promise<PcAppWebBundleStatus>>();
  const lastCheckAtByOrigin = new Map<string, number>();

  const normalizeOriginOrNull = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    try {
      return normalizeServerOrigin(raw);
    } catch {
      return null;
    }
  };

  const originDirPath = (origin: string): string => path.join(bundlesRoot, originStorageHash(origin));
  const stateFilePath = (origin: string): string => path.join(originDirPath(origin), 'state.json');

  const loadState = (origin: string): WebBundleOriginStateFile => {
    const dir = originDirPath(origin);
    const file = stateFilePath(origin);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<WebBundleOriginStateFile>;
      if (!raw || typeof raw !== 'object' || raw.origin !== origin) {
        return { origin, active: null, pending: null };
      }
      const active = isValidStagedBundle(raw.active, dir) ? raw.active : null;
      const pending = isValidStagedBundle(raw.pending, dir) ? raw.pending : null;
      return { origin, active, pending };
    } catch {
      return { origin, active: null, pending: null };
    }
  };

  const saveState = (origin: string, state: WebBundleOriginStateFile): void => {
    writeJsonAtomic(stateFilePath(origin), state);
  };

  const buildStatusFromDisk = (
    origin: string,
    overrideState?: PcAppWebBundleState,
    error: string | null = null,
  ): PcAppWebBundleStatus => {
    const disk = loadState(origin);
    const inferredState: PcAppWebBundleState = overrideState
      ?? (disk.pending ? 'downloaded' : disk.active ? 'up_to_date' : 'idle');
    const targetBundle = disk.pending ?? disk.active;
    return {
      state: inferredState,
      origin,
      version: targetBundle?.version ?? null,
      activeVersion: disk.active?.version ?? null,
      pendingVersion: disk.pending?.version ?? null,
      buildTime: targetBundle?.buildTime ?? null,
      error,
    };
  };

  const emitStatus = (status: PcAppWebBundleStatus): PcAppWebBundleStatus => {
    if (status.origin) {
      statusByOrigin.set(status.origin, status);
    }
    const currentOrigin = normalizeOriginOrNull(deps.getCurrentOrigin?.());
    if (!deps.getCurrentOrigin || (status.origin && currentOrigin === status.origin)) {
      deps.sendToRenderer?.(PC_APP_WEB_BUNDLE_CHANNELS.event, status);
    }
    return status;
  };

  const getStatus = (rawOrigin?: string | null): PcAppWebBundleStatus => {
    const targetOrigin = normalizeOriginOrNull(rawOrigin ?? deps.getCurrentOrigin?.());
    if (!targetOrigin) {
      return {
        state: 'idle',
        origin: null,
        version: null,
        activeVersion: null,
        pendingVersion: null,
        buildTime: null,
        error: null,
      };
    }
    const cached = statusByOrigin.get(targetOrigin);
    if (cached) return cached;
    return buildStatusFromDisk(targetOrigin);
  };

  const hasActiveBundle = (rawOrigin: string): boolean => {
    const origin = normalizeOriginOrNull(rawOrigin);
    if (!origin) return false;
    return loadState(origin).active !== null;
  };

  const checkAndStageOrigin = async (
    rawOrigin: string,
    options?: { force?: boolean },
  ): Promise<PcAppWebBundleStatus> => {
    const origin = normalizeOriginOrNull(rawOrigin);
    if (!origin) {
      return {
        state: 'unavailable',
        origin: null,
        version: null,
        activeVersion: null,
        pendingVersion: null,
        buildTime: null,
        error: null,
      };
    }

    const existingFlight = inFlightByOrigin.get(origin);
    if (existingFlight) {
      return existingFlight;
    }

    const cached = statusByOrigin.get(origin);
    const now = nowFn();
    const lastChecked = lastCheckAtByOrigin.get(origin) ?? 0;
    if (!options?.force && cooldownMs > 0 && now - lastChecked < cooldownMs && cached) {
      if (cached.state === 'downloaded') {
        return emitStatus(cached);
      }
      return cached;
    }

    const task = (async (): Promise<PcAppWebBundleStatus> => {
      lastCheckAtByOrigin.set(origin, nowFn());
      emitStatus(buildStatusFromDisk(origin, 'checking'));

      let rawManifest: unknown;
      try {
        const res = await fetchSameOriginOnly(fetchFn, `${origin}/api/updates/manifest.json`, origin, {
          cache: 'no-cache',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
        });
        if (!res.ok) {
          return emitStatus(buildStatusFromDisk(origin, 'unavailable'));
        }
        rawManifest = await res.json();
      } catch {
        return emitStatus(buildStatusFromDisk(origin, 'unavailable'));
      }

      const remote = parseRemoteManifest(rawManifest, origin);
      if (!remote) {
        return emitStatus(buildStatusFromDisk(origin, 'unavailable'));
      }

      const originDir = originDirPath(origin);
      const ts = `${nowFn()}-${Math.random().toString(16).slice(2, 8)}`;
      const tempZipPath = path.join(originDir, `tmp-${remote.version}-${ts}.zip`);
      const stagingDirName = `staging-${remote.version}-${ts}`;
      const stagingDirPath = path.join(originDir, stagingDirName);

      try {
        const disk = loadState(origin);
        if (disk.active && isSameOrSupersededActive(disk.active, remote)) {
          if (disk.pending && disk.pending.sha256 === disk.active.sha256) {
            const oldPendingDir = disk.pending.dirName;
            saveState(origin, { origin, active: disk.active, pending: null });
            if (oldPendingDir !== disk.active.dirName) {
              removeDirQuietly(path.join(originDir, oldPendingDir));
            }
          }
          return emitStatus(buildStatusFromDisk(origin, 'up_to_date'));
        }

        if (disk.pending && disk.pending.sha256 === remote.sha256) {
          return emitStatus(buildStatusFromDisk(origin, 'downloaded'));
        }

        emitStatus(buildStatusFromDisk(origin, 'downloading'));

        mkdirSync(originDir, { recursive: true });
        const bundleRes = await fetchSameOriginOnly(fetchFn, remote.bundleUrl, origin, {
          cache: 'no-cache',
          signal: AbortSignal.timeout(BUNDLE_FETCH_TIMEOUT_MS),
        });
        if (!bundleRes.ok) {
          throw new Error(`Web bundle download failed (${bundleRes.status})`);
        }
        const zipBuf = await readResponseWithSizeCap(bundleRes, MAX_WEB_BUNDLE_ZIP_BYTES);
        writeFileSync(tempZipPath, zipBuf);

        const actualSha256 = createHash('sha256').update(zipBuf).digest('hex').toLowerCase();
        if (actualSha256 !== remote.sha256) {
          throw new Error('Web bundle SHA-256 verification failed');
        }

        extractZipSafely(zipBuf, stagingDirPath);
        removeDirQuietly(tempZipPath);

        let cspHeader = DEFAULT_PC_APP_CSP;
        try {
          const headRes = await fetchSameOriginOnly(fetchFn, `${origin}/`, origin, {
            method: 'HEAD',
            cache: 'no-cache',
            signal: AbortSignal.timeout(CSP_HEAD_TIMEOUT_MS),
          });
          const rawCsp = headRes.ok ? headRes.headers.get('content-security-policy')?.trim() : '';
          if (rawCsp) cspHeader = rawCsp;
        } catch {
          // Keep authoritative shared default CSP fallback when HEAD / is unavailable.
        }

        const latestDisk = loadState(origin);
        const prevPendingDirName = latestDisk.pending?.dirName;
        const nextPending: StagedWebBundle = {
          version: remote.version,
          versionSource: remote.versionSource,
          edition: remote.edition,
          sha256: remote.sha256,
          ...(remote.buildTime ? { buildTime: remote.buildTime } : {}),
          dirName: stagingDirName,
          cspHeader,
        };
        saveState(origin, {
          origin,
          active: latestDisk.active,
          pending: nextPending,
        });

        if (
          prevPendingDirName
          && prevPendingDirName !== stagingDirName
          && prevPendingDirName !== latestDisk.active?.dirName
        ) {
          removeDirQuietly(path.join(originDir, prevPendingDirName));
        }

        return emitStatus(buildStatusFromDisk(origin, 'downloaded'));
      } catch (err) {
        removeDirQuietly(tempZipPath);
        removeDirQuietly(stagingDirPath);
        const message = err instanceof Error ? err.message : String(err);
        return emitStatus(buildStatusFromDisk(origin, 'error', message));
      }
    })();

    inFlightByOrigin.set(origin, task);
    try {
      return await task;
    } finally {
      if (inFlightByOrigin.get(origin) === task) {
        inFlightByOrigin.delete(origin);
      }
    }
  };

  const promotePendingForOrigin = (rawOrigin: string): boolean => {
    const origin = normalizeOriginOrNull(rawOrigin);
    if (!origin) return false;
    const disk = loadState(origin);
    if (!disk.pending) return false;

    const prevActiveDirName = disk.active?.dirName;
    const nextActive = disk.pending;
    try {
      saveState(origin, {
        origin,
        active: nextActive,
        pending: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      emitStatus(buildStatusFromDisk(origin, 'error', message));
      return false;
    }

    if (prevActiveDirName && prevActiveDirName !== nextActive.dirName) {
      removeDirQuietly(path.join(originDirPath(origin), prevActiveDirName));
    }

    emitStatus(buildStatusFromDisk(origin, 'up_to_date'));
    return true;
  };

  const invalidateActiveForOrigin = (rawOrigin: string): void => {
    const origin = normalizeOriginOrNull(rawOrigin);
    if (!origin) return;
    const disk = loadState(origin);
    const prevActiveDirName = disk.active?.dirName;
    if (!prevActiveDirName) return;

    try {
      saveState(origin, {
        origin,
        active: null,
        pending: disk.pending,
      });
    } catch {
      return;
    }
    if (prevActiveDirName !== disk.pending?.dirName) {
      removeDirQuietly(path.join(originDirPath(origin), prevActiveDirName));
    }
    emitStatus(buildStatusFromDisk(origin, disk.pending ? 'downloaded' : 'idle'));
  };

  const resolveBundleAsset = (rawOrigin: string, pathname: string): ResolvedWebBundleAsset | null => {
    const origin = normalizeOriginOrNull(rawOrigin);
    if (!origin) return null;

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(pathname || '/');
    } catch {
      return null;
    }
    if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
      return null;
    }
    if (isServerOwnedRoute(decodedPath)) {
      return null;
    }

    const disk = loadState(origin);
    if (!disk.active) return null;

    const activeDir = path.resolve(originDirPath(origin), disk.active.dirName);
    const relPath = decodedPath === '/' || decodedPath === '' || decodedPath === '/index.html'
      ? 'index.html'
      : decodedPath.replace(/^\/+/, '');
    if (!relPath) return null;

    const resolved = path.resolve(activeDir, relPath);
    if (!resolved.startsWith(activeDir + path.sep)) {
      return null;
    }

    try {
      const ls = lstatSync(resolved);
      if (ls.isSymbolicLink() || !ls.isFile()) return null;
    } catch {
      return null;
    }

    const isHtml = relPath === 'index.html' || path.extname(resolved).toLowerCase() === '.html';
    const isImmutable = decodedPath.startsWith('/assets/');
    return {
      filePath: resolved,
      contentType: getMimeType(resolved),
      isHtml,
      isImmutable,
      ...(isHtml ? { cspHeader: disk.active.cspHeader || DEFAULT_PC_APP_CSP } : {}),
    };
  };

  const registerIpc = (
    ipcMain: PcAppIpcMainLike,
    isTrustedSender: (event: PcAppIpcInvokeEventLike) => boolean,
  ): void => {
    ipcMain.handle(PC_APP_WEB_BUNDLE_CHANNELS.getStatus, async (event) => {
      if (!isTrustedSender(event)) {
        return getStatus(null);
      }
      return getStatus(deps.getCurrentOrigin?.() ?? null);
    });

    ipcMain.handle(PC_APP_WEB_BUNDLE_CHANNELS.check, async (event, rawOptions) => {
      if (!isTrustedSender(event)) {
        return getStatus(null);
      }
      const origin = deps.getCurrentOrigin?.() ?? null;
      if (!origin) {
        return getStatus(null);
      }
      const force = Boolean(
        rawOptions && typeof rawOptions === 'object' && (rawOptions as { force?: unknown }).force === true,
      );
      return checkAndStageOrigin(origin, { force });
    });

    ipcMain.handle(PC_APP_WEB_BUNDLE_CHANNELS.applyAndReload, async (event, rawOptions) => {
      if (!isTrustedSender(event)) {
        return { ok: false };
      }
      const origin = deps.getCurrentOrigin?.() ?? null;
      if (!origin) {
        return { ok: false };
      }
      const options = rawOptions && typeof rawOptions === 'object'
        ? (rawOptions as { bypassActiveIfNoPending?: unknown })
        : undefined;
      const bypassActiveIfNoPending = options?.bypassActiveIfNoPending === true;
      const ok = (await deps.onApplyAndReload?.(origin, { bypassActiveIfNoPending })) ?? false;
      return { ok: Boolean(ok) };
    });
  };

  const unregisterIpc = (ipcMain: PcAppIpcMainLike): void => {
    ipcMain.removeHandler?.(PC_APP_WEB_BUNDLE_CHANNELS.getStatus);
    ipcMain.removeHandler?.(PC_APP_WEB_BUNDLE_CHANNELS.check);
    ipcMain.removeHandler?.(PC_APP_WEB_BUNDLE_CHANNELS.applyAndReload);
  };

  return {
    getStatus,
    hasActiveBundle,
    checkAndStageOrigin,
    promotePendingForOrigin,
    invalidateActiveForOrigin,
    resolveBundleAsset,
    registerIpc,
    unregisterIpc,
  };
}
