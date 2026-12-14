import { sniffAttachmentFileMime } from '../../shared/attachment-mime-file.js';
import { FILE_RELAY_MODE, R2_RELAY_MSG, R2_RELAY_LIMITS, createR2Progress, type R2RelayDownloadRequest, type R2RelayProgressMessage } from '../../shared/r2-relay.js';
import type { SharedActorEnvelope } from '../../shared/tab-sharing.js';
import {
  WINDOWS_UPLOADS_PARTITION_NAME,
  ensureWindowsUserUploadRoot,
  verifyDirChainNoSymlinks,
  verifyWindowsPublishedFileAcl,
  verifyWindowsUploadRootPath,
} from '../node/windows-upload-root.js';
import { resolveImcodesHome } from '../util/windows-daemon-lock.js';
/**
 * Daemon-side file transfer handler.
 * Handles upload persistence, download resolution, and lifecycle cleanup.
 */
import { constants as fsConstants, createReadStream, createWriteStream, realpathSync, type Stats } from 'node:fs';
import { copyFile, link, mkdir, open, writeFile, readFile, readdir, stat, statfs, lstat, unlink, rm, realpath as fsRealpath, type FileHandle } from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import logger from '../util/logger.js';
import {
  FILE_TRANSFER_LIMITS,
  encodeFileTransferIdentityInteger,
  normalizeFileTransferIdentityInteger,
  fileTransferUploadTimeoutMs,
  fileTransferStorageId,
  FILE_TRANSFER_DIRECTORY_PATH,
  isFileTransferWellKnownDirectoryPath,
  FILE_TRANSFER_MSG,
  FILE_TRANSFER_DELETE_ERROR,
  FILE_TRANSFER_UPLOAD_ERROR_CODE,
  FILE_PATH_HANDLE_ERROR,
  FILE_TRANSFER_DIRECTORY_LIST_ERROR,
  MACOS_OPEN_FULL_DISK_ACCESS_ERROR,
  type AttachmentRef,
  type FileTransferIdentityInteger,
  type FileUploadRequest,
  type FileUploadFetchRequest,
  type FileUploadDone,
  type FileUploadError,
  type FileUploadProgress,
  type FileDownloadRequest,
  type FileDownloadStreamRequest,
  type FileDownloadDone,
  type FileDownloadStreamReady,
  type FileDownloadError,
  validateFilePathHandleRequest,
  type FilePathHandleErrorReason,
  type FileDirectoryEntry,
  type FileDirectoryListDone,
  type FileDirectoryListQuery,
  type FileDirectoryListError,
  type FileDeleteDone,
  type FileDeleteError,
  type MacosOpenFullDiskAccessDone,
  type MacosOpenFullDiskAccessError,
  validateFileDeleteRequest,
  validateFileDirectoryListRequest,
  FILE_TRANSFER_RELAY_HEADER,
  FILE_TRANSFER_HTTP_HEADER,
  formatFileTransferRangeRequest,
  parseFileTransferContentRange,
} from '../../shared/transport/file-transfer.js';
import {
  resolveWellKnownDirectoryDetailed,
  wellKnownDirectoryCandidates,
  isPermissionDeniedError,
  WELL_KNOWN_DIRECTORY,
  type WellKnownDirectoryKind,
} from './well-known-directories.js';
import {
  isParticipantSensitivePath,
  isParticipantSensitiveRealPath,
  isParticipantUploadDestinationSensitive,
  isSharedParticipantActor,
  isSharedRestrictedReadActor,
} from './participant-privacy-guard.js';
import {
  createDelegatedListingProvider,
  createDirectListingProvider,
  directoryListingErrorForAppAnswer,
  resolvePermittedRequestedPath,
  listDirectoryUnderPolicy,
  type DirectoryListing,
} from './directory-listing-policy.js';
import { MACOS_FS_DELEGATE_REASON } from '../../shared/macos-fs-delegate.js';
import { listDirectoryViaMacosApp, type MacosFsDelegateClientDeps } from '../node/macos-fs-delegate-client.js';
import { resolveMacosUserSession, launchMacosUserSessionCommand } from '../node/user-session-launcher.js';
import { DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX } from '../../shared/direct-file-transfer.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import { MACHINE_DIRECT_RESUME_FILE_PREFIX } from '../../shared/machine-direct-file-transfer.js';
import { sanitizeUploadFilename } from '../../shared/upload-filename.js';
import { isPreConnectNetworkError, withPreConnectRetry } from '../util/pre-connect-retry.js';
import { validateCanonicalRealPath } from './file-preview-path-policy.js';
import type { ValidatedRealPath } from './file-preview-path-policy.js';
export type { ValidatedRealPath } from './file-preview-path-policy.js';
import { withFsPathsMutationLock } from './fs-mutation-lock.js';

/** Sentinel path -> the directory it names. */
const WELL_KNOWN_DIRECTORY_BY_SENTINEL: Record<string, WellKnownDirectoryKind> = {
  [FILE_TRANSFER_DIRECTORY_PATH.HOME]: WELL_KNOWN_DIRECTORY.HOME,
  [FILE_TRANSFER_DIRECTORY_PATH.DESKTOP]: WELL_KNOWN_DIRECTORY.DESKTOP,
  [FILE_TRANSFER_DIRECTORY_PATH.DOWNLOADS]: WELL_KNOWN_DIRECTORY.DOWNLOADS,
  [FILE_TRANSFER_DIRECTORY_PATH.DOCUMENTS]: WELL_KNOWN_DIRECTORY.DOCUMENTS,
};

/** Minimal reusable sender boundary implemented by both ServerLink and the thin node runtime. */
export interface FileTransferSender {
  send(message: unknown): unknown;
}

const MAX_STAGED_TEMP_FILE_LEASE_MS = 10 * 60_000;

interface StagedTempFileLease {
  leaseId: string;
  paths: string[];
  owner: FileTransferSender;
  dev: number | bigint;
  ino: number | bigint;
  leaseMs: number;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

let stagedTempFileLeaseCounter = 0;
const stagedTempFileLeases = new Map<string, StagedTempFileLease>();
const stagedTempFileLeaseIdByPath = new Map<string, string>();
const activeStagedTempFileReclaims = new Map<string, { owner: FileTransferSender; promise: Promise<void> }>();

async function unlinkLeasedStagedTempFile(entry: StagedTempFileLease): Promise<void> {
  for (const candidate of entry.paths) {
    try {
      const st = await lstat(candidate);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (st.dev !== entry.dev || st.ino !== entry.ino) continue;
      await unlink(candidate).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      });
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      logger.warn({ path: candidate, err }, 'Failed to inspect staged temp file during cleanup');
    }
  }
}

function indexStagedTempFileLeasePaths(entry: StagedTempFileLease): void {
  for (const p of entry.paths) {
    stagedTempFileLeaseIdByPath.set(p, entry.leaseId);
  }
}

function unindexStagedTempFileLeasePaths(entry: StagedTempFileLease): void {
  for (const p of entry.paths) {
    if (stagedTempFileLeaseIdByPath.get(p) === entry.leaseId) {
      stagedTempFileLeaseIdByPath.delete(p);
    }
  }
}

function deleteStagedTempFileLeaseRecord(entry: StagedTempFileLease): void {
  clearTimeout(entry.timer);
  stagedTempFileLeases.delete(entry.leaseId);
  unindexStagedTempFileLeasePaths(entry);
}

function reclaimStagedTempFileLeaseById(leaseId: string): Promise<void> {
  const existingReclaim = activeStagedTempFileReclaims.get(leaseId);
  if (existingReclaim) return existingReclaim.promise;
  const entrySnapshot = stagedTempFileLeases.get(leaseId);
  if (!entrySnapshot) return Promise.resolve();

  const promise = (async () => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const current = stagedTempFileLeases.get(leaseId);
      if (!current) return;
      const snapshotPaths = [...current.paths];
      let relocated = false;
      await withFsPathsMutationLock(snapshotPaths, async () => {
        const active = stagedTempFileLeases.get(leaseId);
        if (!active) return;
        const pathsChanged = active.paths.length !== snapshotPaths.length
          || active.paths.some((p, idx) => p !== snapshotPaths[idx]);
        if (pathsChanged) {
          relocated = true;
          return;
        }
        deleteStagedTempFileLeaseRecord(active);
        await unlinkLeasedStagedTempFile(active);
      });
      if (!relocated) return;
    }
  })().finally(() => {
    const active = activeStagedTempFileReclaims.get(leaseId);
    if (active?.promise === promise) {
      activeStagedTempFileReclaims.delete(leaseId);
    }
  });

  activeStagedTempFileReclaims.set(leaseId, { owner: entrySnapshot.owner, promise });
  return promise;
}

export function registerStagedTempFileLease(params: {
  paths: readonly string[];
  owner: FileTransferSender;
  dev: number | bigint;
  ino: number | bigint;
  leaseMs: number;
  expiresAt?: number;
}): void {
  const normalizedPaths = [...new Set(params.paths.map((p) => path.resolve(p)))];
  if (normalizedPaths.length === 0) return;
  for (const p of normalizedPaths) {
    const prevId = stagedTempFileLeaseIdByPath.get(p);
    if (prevId) {
      const existing = stagedTempFileLeases.get(prevId);
      if (existing) deleteStagedTempFileLeaseRecord(existing);
    }
  }
  const clampedMs = Math.min(Math.max(1, Math.floor(params.leaseMs)), MAX_STAGED_TEMP_FILE_LEASE_MS);
  const now = Date.now();
  const expiresAt = typeof params.expiresAt === 'number' && Number.isFinite(params.expiresAt)
    ? params.expiresAt
    : now + clampedMs;
  const delayMs = Math.max(1, Math.min(expiresAt - now, MAX_STAGED_TEMP_FILE_LEASE_MS));
  const leaseId = `oo-lease-${++stagedTempFileLeaseCounter}`;
  const entry: StagedTempFileLease = {
    leaseId,
    paths: normalizedPaths,
    owner: params.owner,
    dev: params.dev,
    ino: params.ino,
    leaseMs: clampedMs,
    expiresAt,
    timer: undefined as unknown as ReturnType<typeof setTimeout>,
  };
  entry.timer = setTimeout(() => {
    const current = stagedTempFileLeases.get(leaseId);
    if (current !== entry) return;
    void reclaimStagedTempFileLeaseById(leaseId);
  }, delayMs);
  entry.timer.unref?.();
  stagedTempFileLeases.set(leaseId, entry);
  indexStagedTempFileLeasePaths(entry);
}

export interface ConsumedStagedTempFileLease {
  paths: string[];
  owner: FileTransferSender;
  dev: number | bigint;
  ino: number | bigint;
  leaseMs: number;
  expiresAt: number;
}

/**
 * Consume (cancel expiry & ownership) for a staged temp file lease when fs.rename / fs.delete claims it.
 * Returns metadata so callers can re-arm the lease with its original deadline if the rename/delete fails.
 */
export function consumeStagedTempFileLease(targetPath: string): ConsumedStagedTempFileLease | null {
  const normalized = path.resolve(targetPath);
  const leaseId = stagedTempFileLeaseIdByPath.get(normalized);
  if (!leaseId) return null;
  const entry = stagedTempFileLeases.get(leaseId);
  if (!entry) {
    stagedTempFileLeaseIdByPath.delete(normalized);
    return null;
  }
  deleteStagedTempFileLeaseRecord(entry);
  return {
    paths: entry.paths,
    owner: entry.owner,
    dev: entry.dev,
    ino: entry.ino,
    leaseMs: entry.leaseMs,
    expiresAt: entry.expiresAt,
  };
}

/**
 * Relocate registered staged temp-file leases whose paths live strictly under a renamed directory,
 * preserving the original owner, (dev, ino), and expiration deadline.
 */
export function relocateStagedTempFileLeasesUnderDirectory(
  moves: ReadonlyArray<{ oldPrefix: string; newPrefix: string }>,
): void {
  const normalizedMoves = moves
    .map((m) => ({
      oldPrefix: path.resolve(m.oldPrefix),
      newPrefix: path.resolve(m.newPrefix),
    }))
    .filter((m) => m.oldPrefix !== m.newPrefix);
  if (normalizedMoves.length === 0) return;

  for (const entry of stagedTempFileLeases.values()) {
    const relocatedPaths: string[] = [];
    let matched = false;
    for (const p of entry.paths) {
      let movedAnyForPath = false;
      for (const { oldPrefix, newPrefix } of normalizedMoves) {
        const rel = path.relative(oldPrefix, p);
        if (rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)) {
          relocatedPaths.push(path.resolve(newPrefix, rel));
          matched = true;
          movedAnyForPath = true;
        }
      }
      if (!movedAnyForPath) {
        relocatedPaths.push(p);
      }
    }
    if (!matched) continue;
    unindexStagedTempFileLeasePaths(entry);
    entry.paths = [...new Set(relocatedPaths)];
    indexStagedTempFileLeasePaths(entry);
  }
}

/** Consume all leases strictly inside a recursively deleted directory. */
export function consumeStagedTempFileLeasesUnderDirectory(dirPrefixes: readonly string[]): ConsumedStagedTempFileLease[] {
  const normalizedPrefixes = [...new Set(dirPrefixes.map((p) => path.resolve(p)))];
  if (normalizedPrefixes.length === 0) return [];
  const consumed: ConsumedStagedTempFileLease[] = [];
  for (const entry of [...stagedTempFileLeases.values()]) {
    const isUnder = entry.paths.some((p) => normalizedPrefixes.some((prefix) => {
      const rel = path.relative(prefix, p);
      return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
    }));
    if (!isUnder) continue;
    deleteStagedTempFileLeaseRecord(entry);
    consumed.push({
      paths: entry.paths,
      owner: entry.owner,
      dev: entry.dev,
      ino: entry.ino,
      leaseMs: entry.leaseMs,
      expiresAt: entry.expiresAt,
    });
  }
  return consumed;
}

/** Immediately revoke and unlink all unconsumed staged temp files owned by a retiring/closed ServerLink. */
export async function cleanupStagedTempFilesForLink(owner: FileTransferSender): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const entry of [...stagedTempFileLeases.values()]) {
    if (entry.owner === owner) {
      pending.push(reclaimStagedTempFileLeaseById(entry.leaseId));
    }
  }
  for (const reclaim of activeStagedTempFileReclaims.values()) {
    if (reclaim.owner === owner) {
      pending.push(reclaim.promise);
    }
  }
  await Promise.all(pending);
}

/** Test-only helper to clear active staged temp file timers between tests. */
export function __resetStagedTempFileLeasesForTests(): void {
  for (const entry of stagedTempFileLeases.values()) {
    clearTimeout(entry.timer);
  }
  stagedTempFileLeases.clear();
  stagedTempFileLeaseIdByPath.clear();
  activeStagedTempFileReclaims.clear();
}

const SERVICE_META_DIR_NAME = '.service-meta';
const UPLOAD_ROOTS_INDEX_FILE = '.upload-roots.json';
const ORPHAN_PARTIAL_RE = /\.[0-9a-f]{32}\.part$/u;

let activeUploadDirOverride: string | null = null;
const knownUploadRoots = new Set<string>();
let activeUploadDirResolver: (() => Promise<string | null>) | null = null;
let activeUploadRootVerifier: ((root: string) => Promise<boolean> | boolean) | null = null;

function defaultUploadDir(): string {
  return path.join(resolveImcodesHome(), 'uploads');
}

function serviceMetaDir(): string {
  return path.join(defaultUploadDir(), SERVICE_META_DIR_NAME);
}

function uploadRootsIndexPath(): string {
  return path.join(defaultUploadDir(), UPLOAD_ROOTS_INDEX_FILE);
}

function isPathStrictlyInsideRoot(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return Boolean(relative && relative !== '.' && !relative.startsWith('..') && !path.isAbsolute(relative));
}

function inferUploadRootFromResolved(resolved: string): string {
  const parent = path.dirname(path.resolve(resolved));
  return UPLOAD_ID_RE.test(path.basename(parent)) ? path.dirname(parent) : parent;
}

/** Upload directory — active Windows user upload root when SYSTEM-scoped, else `<IMCODES_HOME>/uploads`. */
function uploadDir(): string {
  return activeUploadDirOverride ?? defaultUploadDir();
}

function allKnownUploadDirs(): string[] {
  return [...new Set([
    path.resolve(defaultUploadDir()),
    ...(activeUploadDirOverride ? [path.resolve(activeUploadDirOverride)] : []),
    ...[...knownUploadRoots].map((root) => path.resolve(root)),
  ])];
}

async function verifyKnownUploadRoot(root: string): Promise<boolean> {
  const resolvedRoot = path.resolve(root);
  if (resolvedRoot === path.resolve(defaultUploadDir())) {
    return true;
  }
  if (activeUploadRootVerifier) {
    return Boolean(await activeUploadRootVerifier(resolvedRoot));
  }
  if (process.platform === 'win32' && !activeUploadDirResolver) {
    return verifyWindowsUploadRootPath(resolvedRoot);
  }
  return verifyDirChainNoSymlinks(resolvedRoot);
}

async function loadPersistedUploadRoots(): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(uploadRootsIndexPath(), 'utf8');
  } catch {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  const roots = (parsed as { roots?: unknown }).roots;
  if (!Array.isArray(roots)) return;
  for (const candidate of roots) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const resolved = path.resolve(candidate);
    if (await verifyKnownUploadRoot(resolved)) {
      knownUploadRoots.add(resolved);
    }
  }
}

async function persistKnownUploadRoots(): Promise<void> {
  await loadPersistedUploadRoots();
  const defaultRoot = path.resolve(defaultUploadDir());
  const nonDefault = [...new Set([...knownUploadRoots].map((r) => path.resolve(r)))]
    .filter((r) => r !== defaultRoot);
  if (nonDefault.length === 0) return;
  try {
    await mkdir(defaultRoot, { recursive: true });
    await writeFile(uploadRootsIndexPath(), JSON.stringify({ version: 1, roots: nonDefault }), {
      encoding: 'utf8',
      mode: 0o600,
    });
  } catch { /* best-effort index persistence; recovery still re-validates known roots */ }
}

async function registerVerifiedUploadRoot(root: string): Promise<void> {
  const resolved = path.resolve(root);
  if (resolved === path.resolve(defaultUploadDir())) {
    knownUploadRoots.add(resolved);
    return;
  }
  if (!(await verifyKnownUploadRoot(resolved))) {
    throw new Error(`untrusted_upload_root:${resolved}`);
  }
  const sizeBefore = knownUploadRoots.size;
  knownUploadRoots.add(resolved);
  if (knownUploadRoots.size > sizeBefore) {
    await persistKnownUploadRoots();
  }
}

async function findVerifiedMatchingUploadRoot(candidate: string): Promise<string | null> {
  const resolvedCandidate = path.resolve(candidate);
  for (const resolvedRoot of allKnownUploadDirs()) {
    if (!isPathStrictlyInsideRoot(resolvedRoot, resolvedCandidate)) continue;
    if (!(await verifyKnownUploadRoot(resolvedRoot))) return null;
    return resolvedRoot;
  }
  return null;
}

/** Test-only hook to exercise Windows upload root relocation without live SYSTEM/WTS privileges. */
export function __setWindowsUploadRootResolverForTests(resolver: (() => Promise<string | null>) | null): void {
  activeUploadDirResolver = resolver;
  activeUploadDirOverride = null;
  knownUploadRoots.clear();
  initialized = false;
  if (resolver === null) {
    activeUploadRootVerifier = null;
  }
}

/** Test-only hook to simulate post-registration Windows root / ancestor compromise checks. */
export function __setWindowsUploadRootVerifierForTests(verifier: ((root: string) => Promise<boolean> | boolean) | null): void {
  activeUploadRootVerifier = verifier;
}

// ── Attachment registry ─────────────────────────────────────────────────────

export interface TryCreateProjectFileHandleOptions {
  /**
   * Lenient canonicalization fallback paths are useful for best-effort
   * directory listings, but they are not canonical enough to mint handles.
   */
  usedFallback?: boolean;
}

type LocalDownloadErrorMessage = 'not_found' | 'expired' | 'download_failed';

/** Internal provenance captured only after an exact registered-upload read is authorized. */
export interface RegisteredUploadPreview {
  uploadId: string;
  realPath: string;
  sessionName?: string;
  device: FileTransferIdentityInteger;
  inode: FileTransferIdentityInteger;
  size: number;
  mtimeMs: number;
}

/**
 * Capture regular `lstat` metadata alongside lossless uint64 `device`/`inode`
 * identifiers (needed on Windows NTFS where 64-bit file IDs exceed `MAX_SAFE_INTEGER`).
 */
export async function lstatWithExactIds(filePath: string): Promise<{
  stat: Stats;
  device: FileTransferIdentityInteger;
  inode: FileTransferIdentityInteger;
}> {
  const [regular, big] = await Promise.all([lstat(filePath), lstat(filePath, { bigint: true })]);
  return {
    stat: regular,
    device: encodeFileTransferIdentityInteger(big.dev),
    inode: encodeFileTransferIdentityInteger(big.ino),
  };
}

/**
 * Capture regular `FileHandle.stat()` metadata alongside lossless uint64 `device`/`inode`
 * identifiers without losing sub-millisecond `mtimeMs` compatibility.
 */
export async function handleStatWithExactIds(handle: FileHandle): Promise<{
  stat: Stats;
  device: FileTransferIdentityInteger;
  inode: FileTransferIdentityInteger;
}> {
  const [regular, big] = await Promise.all([handle.stat(), handle.stat({ bigint: true })]);
  return {
    stat: regular,
    device: encodeFileTransferIdentityInteger(big.dev),
    inode: encodeFileTransferIdentityInteger(big.ino),
  };
}

export function isSafeRelativePathInsideUploadRoot(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  const rel = relative.replace(/\\/g, '/');
  return !!relative && relative !== '.' && !relative.startsWith('..') && !path.isAbsolute(relative)
    && !rel.split('/').includes('..') && !isParticipantSensitivePath(rel);
}

/** Canonical upload storage can be on a symlinked volume outside .imcodes. */
export async function isInsideCanonicalUploadRoot(realPath: string): Promise<boolean> {
  for (const root of allKnownUploadDirs()) {
    try {
      if (!(await verifyKnownUploadRoot(root))) continue;
      const relative = path.relative(await fsRealpath(root), realPath);
      if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
        return true;
      }
    } catch {
      // Skip non-existent candidate root.
    }
  }
  return false;
}

interface AttachmentEntry {
  id: string;
  daemonPath: string;
  source: 'upload' | 'local';
  originalName?: string;
  mime?: string;
  size?: number;
  createdAt: number;
  expiresAt: number;
  /** Stable browser upload identity used to deduplicate direct → relay fallback. */
  clientUploadId?: string;
  /** Authorized session name bound at upload time for single-tab share isolation. */
  sessionName?: string;
  /** An exact registered upload read, not a general local-file handle. */
  registeredUploadId?: string;
  /** Local-handle identity prevents path replacement between mint and read. */
  device?: FileTransferIdentityInteger;
  inode?: FileTransferIdentityInteger;
  mtimeMs?: number;
}

function normalizeAttachmentSessionName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

interface DownloadTarget {
  entry: AttachmentEntry;
  readPath: string;
  filename: string;
  mime?: string;
  size: number;
}

/**
 * A daemon-validated source for the direct-file data plane.  It deliberately
 * contains the resolved daemon path only after the existing attachment-handle
 * and file-preview checks have run; callers must never accept a browser path.
 */
export interface DirectFileDownloadSource {
  readPath: string;
  filename: string;
  mime?: string;
  size: number;
}

const attachmentRegistry = new Map<string, AttachmentEntry>();
const clientUploadClaims = new Map<string, {
  token: symbol;
  released: Promise<void>;
  release: () => void;
  lastProgressAt: number;
}>();

// A direct sender can disappear after claiming an id (for example when its
// worker crashes).  Relay retries must never wait forever for that claim to be
// released; callers get a terminal error and may reconcile/retry later.
export const CLIENT_UPLOAD_CLAIM_WAIT_TIMEOUT_MS = (() => {
  const override = Number.parseInt(process.env.IMC_CLAIM_WAIT_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(override) && override > 0 ? override : 60_000;
})();

/**
 * Serialize direct transfer and relay fallback attempts that share the same
 * browser-generated identity. This closes the ambiguous-completion window:
 * relay waits for the direct writer to either commit or release its claim.
 */
export function tryClaimClientUpload(clientUploadId: string): symbol | null {
  if (clientUploadClaims.has(clientUploadId)) return null;
  const token = Symbol(clientUploadId);
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  clientUploadClaims.set(clientUploadId, { token, released, release, lastProgressAt: Date.now() });
  return token;
}

/** Refresh liveness for a claim-holder that is still receiving bytes. */
export function touchClientUploadClaim(clientUploadId: string, token: symbol): void {
  const claim = clientUploadClaims.get(clientUploadId);
  if (claim?.token === token) claim.lastProgressAt = Date.now();
}

export function clientUploadClaimLastProgressAt(clientUploadId: string): number | null {
  return clientUploadClaims.get(clientUploadId)?.lastProgressAt ?? null;
}

export function waitForClientUploadClaim(clientUploadId: string): Promise<void> | null {
  return clientUploadClaims.get(clientUploadId)?.released ?? null;
}

export function releaseClientUploadClaim(clientUploadId: string, token: symbol): void {
  const claim = clientUploadClaims.get(clientUploadId);
  if (!claim || claim.token !== token) return;
  clientUploadClaims.delete(clientUploadId);
  claim.release();
}

function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

function toValidatedRealPath(realPath: string): ValidatedRealPath {
  const validated = validateCanonicalRealPath(realPath);
  if (!validated) throw new Error(FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH);
  return validated;
}

export async function validateProjectFilePath(filePath: string): Promise<ValidatedRealPath> {
  const realPath = await fsRealpath(path.resolve(filePath));
  return toValidatedRealPath(realPath);
}

function validateProjectFilePathSync(filePath: string): ValidatedRealPath {
  const realPath = realpathSync(path.resolve(filePath));
  return toValidatedRealPath(realPath);
}

function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function sanitizeLocalDownloadError(err: unknown): LocalDownloadErrorMessage {
  return isNotFoundError(err) ? 'not_found' : 'download_failed';
}

function sendDownloadError(
  serverLink: FileTransferSender,
  downloadId: string,
  attachmentId: string,
  entry: AttachmentEntry | undefined,
  err: unknown,
): void {
  const errMsg = err instanceof Error ? err.message : String(err);
  logger.error({ downloadId, attachmentId, err }, 'File download failed');
  const response: FileDownloadError = {
    type: 'file.download_error',
    downloadId,
    message: errMsg === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE
      ? FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE
      : entry?.source === 'local'
        ? sanitizeLocalDownloadError(err)
        : (errMsg.includes('ENOENT') ? 'not_found' : errMsg),
  };
  serverLink.send(response);
}

export async function resolveDirectFileDownloadSource(attachmentId: string): Promise<DirectFileDownloadSource> {
  const entry = attachmentRegistry.get(attachmentId);

  if (!entry) {
    throw new Error('not_found');
  }

  if (Date.now() > entry.expiresAt) {
    attachmentRegistry.delete(attachmentId);
    throw new Error('expired');
  }

  const resolved = path.resolve(entry.daemonPath);
  const uploadDirResolved = await findVerifiedMatchingUploadRoot(resolved);
  const isUpload = uploadDirResolved !== null;
  if (!isUpload && entry.source !== 'local') {
    throw new Error('not_found');
  }

  if (entry.source === 'local') {
    const { stat: current, device: currentDevice, inode: currentInode } = await lstatWithExactIds(entry.daemonPath);
    if (current.isSymbolicLink() || !current.isFile()) throw new Error('download_failed');
    if ((entry.device !== undefined && normalizeFileTransferIdentityInteger(currentDevice) !== normalizeFileTransferIdentityInteger(entry.device))
      || (entry.inode !== undefined && normalizeFileTransferIdentityInteger(currentInode) !== normalizeFileTransferIdentityInteger(entry.inode))
      // Overlay/container filesystems can immediately reuse an inode when a
      // path is unlinked and recreated. Preserve the minted size as an
      // additional identity component so that replacement still fails closed.
      || (entry.size !== undefined && current.size !== entry.size)
      || (entry.mtimeMs !== undefined && current.mtimeMs !== entry.mtimeMs)) {
      throw new Error('download_failed');
    }
  }
  const readPath = entry.source === 'local' ? await validateProjectFilePath(entry.daemonPath) : resolved;
  if (entry.registeredUploadId) {
    // Do not exempt a local handle merely because its current path is in uploads.
    // The original registration, canonical path and minted identity must still agree.
    const upload = attachmentRegistry.get(entry.registeredUploadId);
    const matchingUploadRoot = upload ? await findVerifiedMatchingUploadRoot(upload.daemonPath) : null;
    if (!upload || upload.source !== 'upload' || Date.now() > upload.expiresAt
      || upload.sessionName !== entry.sessionName
      || !matchingUploadRoot
      || !isSafeRelativePathInsideUploadRoot(matchingUploadRoot, upload.daemonPath)) {
      throw new Error('download_failed');
    }
    const [realRoot, realUploadPath, uploadSnap] = await Promise.all([
      fsRealpath(matchingUploadRoot),
      fsRealpath(upload.daemonPath),
      lstatWithExactIds(upload.daemonPath),
    ]);
    const uploadStat = uploadSnap.stat;
    if (readPath !== entry.daemonPath || realUploadPath !== readPath
      || !isSafeRelativePathInsideUploadRoot(realRoot, readPath)
      || !uploadStat.isFile() || uploadStat.isSymbolicLink()
      || entry.device === undefined || entry.inode === undefined
      || normalizeFileTransferIdentityInteger(uploadSnap.device) !== normalizeFileTransferIdentityInteger(entry.device)
      || normalizeFileTransferIdentityInteger(uploadSnap.inode) !== normalizeFileTransferIdentityInteger(entry.inode)
      || uploadStat.size !== entry.size || uploadStat.mtimeMs !== entry.mtimeMs) {
      throw new Error('download_failed');
    }
  }
  const fileStat = await stat(readPath);
  if (!fileStat.isFile()) throw new Error('download_failed');

  return {
    readPath,
    filename: entry.originalName || attachmentId,
    mime: entry.mime,
    size: fileStat.size,
  };
}

async function resolveDownloadTarget(
  attachmentId: string,
  serverLink: FileTransferSender,
  downloadId: string,
  sharedActor?: unknown,
): Promise<DownloadTarget | null> {
  const entry = attachmentRegistry.get(attachmentId);
  const restrictedRead = isSharedRestrictedReadActor(sharedActor);
  const actor = sharedActor as SharedActorEnvelope | undefined;
  const target = actor?.snapshot?.target;
  // Server-wide shares can read registered uploads across sessions. A tab
  // share must use the exact session binding carried by a preview handle.
  const wrongUploadSession = restrictedRead && entry?.registeredUploadId
    && target?.kind !== 'server' && actor?.origin !== 'shared-server'
    && (target?.kind !== 'main' || !entry.sessionName || target.sessionName !== entry.sessionName);
  if (wrongUploadSession || (
    restrictedRead
    && entry?.source === 'local'
    && !entry.registeredUploadId
    && await isParticipantSensitiveRealPath(entry.daemonPath)
  )) {
    serverLink.send({
      type: 'file.download_error',
      downloadId,
      message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
    } satisfies FileDownloadError);
    return null;
  }
  try {
    const source = await resolveDirectFileDownloadSource(attachmentId);
    if (
      restrictedRead
      && entry?.source === 'local'
      && !entry.registeredUploadId
      && (await isParticipantSensitiveRealPath(entry.daemonPath) || isParticipantSensitivePath(source.readPath)
        || await isInsideCanonicalUploadRoot(source.readPath))
    ) {
      serverLink.send({
        type: 'file.download_error',
        downloadId,
        message: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      } satisfies FileDownloadError);
      return null;
    }
    return { entry: entry!, ...source };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === 'not_found' || message === 'expired') {
      serverLink.send({
        type: 'file.download_error',
        downloadId,
        message,
      } satisfies FileDownloadError);
      return null;
    }
    sendDownloadError(serverLink, downloadId, attachmentId, entry, err);
    return null;
  }
}

export interface ResolveUploadPathOptions {
  uploadRoot?: string;
  servicePrivate?: boolean;
}

export function resolveUploadPath(
  filename: string,
  originalName?: string,
  rootOrOptions?: string | ResolveUploadPathOptions,
): string {
  return resolveUploadPathForName(filename, originalName, rootOrOptions);
}

const UPLOAD_ID_RE = /^[a-f0-9]{32}$/i;

export function resolveUploadPathForName(
  filename: string,
  originalName?: string,
  rootOrOptions?: string | ResolveUploadPathOptions,
): string {
  const baseRoot = typeof rootOrOptions === 'string' && rootOrOptions.trim()
    ? path.resolve(rootOrOptions)
    : (typeof rootOrOptions === 'object' && rootOrOptions?.servicePrivate)
      ? path.resolve(defaultUploadDir())
      : (typeof rootOrOptions === 'object' && rootOrOptions?.uploadRoot)
        ? path.resolve(rootOrOptions.uploadRoot)
        : path.resolve(uploadDir());
  const storageId = fileTransferStorageId(filename);
  const filePath = originalName !== undefined && UPLOAD_ID_RE.test(storageId)
    ? path.join(baseRoot, storageId, sanitizeUploadFilename(originalName))
    : path.join(baseRoot, filename);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(baseRoot + path.sep)) {
    throw new Error('path_traversal');
  }
  return resolved;
}

function uploadMetadataPath(resolved: string): string {
  const absResolved = path.resolve(resolved);
  const parent = path.dirname(absResolved);
  if (isPathStrictlyInsideRoot(defaultUploadDir(), absResolved)) {
    return UPLOAD_ID_RE.test(path.basename(parent))
      ? path.join(parent, '.meta.json')
      : `${absResolved}.meta.json`;
  }
  const key = UPLOAD_ID_RE.test(path.basename(parent))
    ? path.basename(parent)
    : path.basename(absResolved);
  return path.join(serviceMetaDir(), `${key}.meta.json`);
}

function validateDestinationFileName(originalName: string): string {
  const stem = originalName.replace(/[. ]+$/g, '').split('.')[0]?.toUpperCase() ?? '';
  if (!originalName || originalName === '.' || originalName === '..'
    || originalName !== path.basename(originalName)
    || Buffer.byteLength(originalName, 'utf8') > 255
    || /[\u0000-\u001f<>:"/\\|?*]/.test(originalName)
    || /[. ]$/.test(originalName)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(stem)) {
    throw new Error('invalid_destination_name');
  }
  return originalName;
}

async function commitUploadedFileToDirectory(
  stagedPath: string,
  destinationDirectory: string,
  originalName: string,
  onDestinationLinked?: (destination: string) => void,
): Promise<string> {
  const safeName = validateDestinationFileName(originalName);
  const requestedDirectory = path.resolve(destinationDirectory);
  const directoryStat = await lstat(requestedDirectory);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error('invalid_destination_directory');
  }
  const directory = await validateProjectFilePath(requestedDirectory);
  const destination = path.join(directory, safeName);
  if (path.dirname(destination) !== directory) throw new Error('invalid_destination_name');
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing) throw new Error('destination_exists');

  const siblingTemp = path.join(directory, `.${safeName}.imcodes-${randomHex(12)}.part`);
  try {
    await copyFile(stagedPath, siblingTemp, fsConstants.COPYFILE_EXCL);
    const handle = await open(siblingTemp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    // The sibling hard-link is the atomic, no-overwrite commit point. It keeps
    // a complete target invisible until every byte has been written and synced.
    await link(siblingTemp, destination);
    onDestinationLinked?.(destination);
    await unlink(siblingTemp);
    await unlink(stagedPath).catch(() => {});
    return destination;
  } catch (error) {
    await unlink(siblingTemp).catch(() => {});
    throw error;
  }
}

async function commitUploadedAttachmentEntry(params: {
  id: string;
  daemonPath: string;
  originalName: string;
  mime?: string;
  size: number;
  clientUploadId?: string;
  sessionName?: string;
}): Promise<AttachmentEntry> {
  const boundSessionName = normalizeAttachmentSessionName(params.sessionName);
  const metaPath = uploadMetadataPath(params.daemonPath);
  const metaPayload = JSON.stringify({
    originalName: params.originalName,
    mime: params.mime,
    clientUploadId: params.clientUploadId,
    ...(boundSessionName ? { sessionName: boundSessionName } : {}),
  });
  const writeMeta = async () => {
    if (isPathStrictlyInsideRoot(serviceMetaDir(), metaPath)) {
      await mkdir(serviceMetaDir(), { recursive: true });
      await writeFile(metaPath, metaPayload, { encoding: 'utf8', mode: 0o600 });
    } else {
      await writeFile(metaPath, metaPayload);
    }
  };
  if (boundSessionName) {
    // Session-bound uploads rely on the sidecar to survive daemon restarts;
    // fail closed if persistence fails instead of committing an unrecoverable binding.
    await writeMeta();
  } else {
    await writeMeta().catch(() => {});
  }
  const now = Date.now();
  const entry: AttachmentEntry = {
    id: params.id,
    daemonPath: params.daemonPath,
    source: 'upload',
    originalName: params.originalName,
    mime: params.mime,
    size: params.size,
    createdAt: now,
    expiresAt: now + FILE_TRANSFER_LIMITS.TEMP_TTL_MS,
    clientUploadId: params.clientUploadId,
    ...(boundSessionName ? { sessionName: boundSessionName } : {}),
  };
  attachmentRegistry.set(params.id, entry);
  return entry;
}

async function finalizeUploadedFile(params: {
  uploadId: string;
  filename: string;
  originalName?: string;
  mime?: string;
  resolved: string;
  size: number;
  serverLink: FileTransferSender;
  clientUploadId?: string;
  destinationDirectory?: string;
  stagingLeaseMs?: number;
  sessionName?: string;
}): Promise<void> {
  const {
    uploadId,
    filename,
    originalName,
    mime,
    resolved,
    size,
    serverLink,
    clientUploadId,
    destinationDirectory,
    stagingLeaseMs,
    sessionName,
  } = params;

  if (destinationDirectory) {
    const hasStagingLease =
      typeof stagingLeaseMs === 'number'
      && Number.isFinite(stagingLeaseMs)
      && stagingLeaseMs > 0;
    const publishToDirectory = async (): Promise<{
      destination: string;
      destinationStat: Stats;
      device: FileTransferIdentityInteger;
      inode: FileTransferIdentityInteger;
      realDestination: string;
    }> => {
      let committedPath: string | null = null;
      try {
        const destination = await commitUploadedFileToDirectory(
          resolved,
          destinationDirectory,
          originalName ?? '',
          hasStagingLease
            ? (linkedDest) => {
                committedPath = linkedDest;
              }
            : undefined,
        );
        committedPath = destination;
        const { stat: destinationStat, device, inode } = await lstatWithExactIds(destination);
        const realDestination = await fsRealpath(destination);
        if (hasStagingLease) {
          registerStagedTempFileLease({
            paths: [destination, realDestination],
            owner: serverLink,
            dev: destinationStat.dev,
            ino: destinationStat.ino,
            leaseMs: stagingLeaseMs,
          });
        }
        return { destination, destinationStat, device, inode, realDestination };
      } catch (err) {
        if (committedPath && hasStagingLease) {
          const linkedDest = committedPath;
          const st = await lstat(linkedDest).catch(() => null);
          if (st && !st.isSymbolicLink() && st.isFile()) {
            try {
              await unlink(linkedDest);
            } catch {
              const realCommitted = await fsRealpath(linkedDest).catch(() => linkedDest);
              registerStagedTempFileLease({
                paths: [linkedDest, realCommitted],
                owner: serverLink,
                dev: st.dev,
                ino: st.ino,
                leaseMs: stagingLeaseMs,
              });
            }
          }
        }
        throw err;
      }
    };

    let published: {
      destination: string;
      destinationStat: Stats;
      device: FileTransferIdentityInteger;
      inode: FileTransferIdentityInteger;
      realDestination: string;
    };
    if (hasStagingLease) {
      const requestedDir = path.resolve(destinationDirectory);
      const initialRealDir = await fsRealpath(requestedDir).catch(() => requestedDir);
      let lockPaths = [...new Set([requestedDir, initialRealDir])];
      for (let lockAttempt = 0; lockAttempt < 2; lockAttempt += 1) {
        let relockPaths: string[] | null = null;
        await withFsPathsMutationLock(lockPaths, async () => {
          const currentRealDir = await fsRealpath(requestedDir).catch(() => requestedDir);
          if (lockAttempt === 0 && !lockPaths.includes(currentRealDir)) {
            relockPaths = [...lockPaths, currentRealDir];
            return;
          }
          published = await publishToDirectory();
        });
        if (!relockPaths) break;
        lockPaths = relockPaths;
      }
    } else {
      published = await publishToDirectory();
    }

    const attachment = createProjectFileHandleFromValidatedPath(
      toValidatedRealPath(published!.realDestination),
      originalName ?? path.basename(published!.destination),
      mime,
      published!.destinationStat.size,
      { device: published!.device, inode: published!.inode },
      clientUploadId,
    );
    serverLink.send({ type: FILE_TRANSFER_MSG.UPLOAD_DONE, uploadId, attachment } satisfies FileUploadDone);
    logger.info({ uploadId, size }, 'File upload committed to selected directory');
    return;
  }

  if (path.resolve(inferUploadRootFromResolved(resolved)) !== path.resolve(defaultUploadDir())) {
    if (!(await verifyWindowsPublishedFileAcl(resolved))) {
      throw new Error('windows_upload_file_acl_insecure');
    }
  }

  const entry = await commitUploadedAttachmentEntry({
    id: filename,
    daemonPath: resolved,
    originalName: originalName || filename,
    mime,
    size,
    clientUploadId,
    sessionName,
  });
  const attachment = attachmentEntryToRef(entry);

  const response: FileUploadDone = {
    type: 'file.upload_done',
    uploadId,
    attachment,
  };
  serverLink.send(response);

  logger.info({ uploadId, filename, size }, 'File upload complete');
}

/**
 * Generate the stable daemon-owned attachment id. The original filename is
 * persisted as the basename inside this id directory after shared sanitization.
 */
export function createDirectUploadFilename(originalName: string): string {
  void originalName;
  return randomHex(16);
}

/** Return a committed upload for idempotent direct/relay retry handling. */
export function lookupAttachmentByClientUploadId(clientUploadId: string): AttachmentRef | undefined {
  for (const entry of attachmentRegistry.values()) {
    if (entry.clientUploadId !== clientUploadId) continue;
    return attachmentEntryToRef(entry);
  }
  return undefined;
}

async function acquireRelayUploadTurn(clientUploadId: string): Promise<
  { attachment: AttachmentRef; claim?: never } | { attachment?: never; claim: symbol }
> {
  while (true) {
    const attachment = lookupAttachmentByClientUploadId(clientUploadId);
    if (attachment) return { attachment };
    const claim = tryClaimClientUpload(clientUploadId);
    if (claim) {
      // The prior writer may have committed between the lookup and this claim.
      // Re-check while holding the claim so a relay never duplicates that file.
      const committed = lookupAttachmentByClientUploadId(clientUploadId);
      if (!committed) return { claim };
      releaseClientUploadClaim(clientUploadId, claim);
      return { attachment: committed };
    }
    const released = waitForClientUploadClaim(clientUploadId);
    if (released) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        released,
        new Promise<never>((_, reject) => {
          const check = () => {
            const lastProgressAt = clientUploadClaimLastProgressAt(clientUploadId);
            if (lastProgressAt === null || Date.now() - lastProgressAt >= CLIENT_UPLOAD_CLAIM_WAIT_TIMEOUT_MS) {
              reject(new Error('client_upload_claim_timeout'));
              return;
            }
            timeout = setTimeout(check, CLIENT_UPLOAD_CLAIM_WAIT_TIMEOUT_MS);
            timeout.unref?.();
          };
          timeout = setTimeout(check, CLIENT_UPLOAD_CLAIM_WAIT_TIMEOUT_MS);
          timeout.unref?.();
        }),
      ]).finally(() => { if (timeout) clearTimeout(timeout); });
    }
  }
}

function attachmentEntryToRef(entry: AttachmentEntry): AttachmentRef {
  return {
    id: entry.id,
    source: entry.source,
    serverId: '',
    daemonPath: entry.daemonPath,
    originalName: entry.originalName,
    mime: entry.mime,
    size: entry.size,
    createdAt: new Date(entry.createdAt).toISOString(),
    expiresAt: new Date(entry.expiresAt).toISOString(),
    downloadable: true,
  };
}

/** Commit a fully written direct-transfer temporary file into the attachment registry. */
export async function finalizeDirectUploadedFile(params: {
  clientUploadId: string;
  filename: string;
  originalName: string;
  mime?: string;
  resolved: string;
  size: number;
  destinationDirectory?: string;
  sessionName?: string;
}): Promise<AttachmentRef> {
  const defaultRoot = path.resolve(defaultUploadDir());
  if (params.destinationDirectory) {
    const resolvedStage = path.resolve(params.resolved);
    const nonDefaultRoots = allKnownUploadDirs().filter((r) => path.resolve(r) !== defaultRoot);
    const inUserUploadRoot = nonDefaultRoots.some((r) => isPathStrictlyInsideRoot(r, resolvedStage))
      || resolvedStage.toLowerCase().includes(`${path.sep}${WINDOWS_UPLOADS_PARTITION_NAME}${path.sep}`.toLowerCase());
    if (inUserUploadRoot) {
      throw new Error('untrusted_upload_staging_path');
    }
    const stagedStat = await lstat(params.resolved);
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      throw new Error('untrusted_upload_staging_path');
    }
    const destination = await commitUploadedFileToDirectory(
      params.resolved,
      params.destinationDirectory,
      params.originalName,
    );
    const { stat: destinationStat, device, inode } = await lstatWithExactIds(destination);
    return createProjectFileHandleFromValidatedPath(
      toValidatedRealPath(await fsRealpath(destination)),
      params.originalName,
      params.mime,
      destinationStat.size,
      { device, inode },
      params.clientUploadId,
    );
  }
  const inferredRoot = path.resolve(inferUploadRootFromResolved(params.resolved));
  if (inferredRoot !== defaultRoot) {
    await registerVerifiedUploadRoot(inferredRoot);
    const resolvedStat = await lstat(params.resolved);
    if (resolvedStat.isSymbolicLink() || !resolvedStat.isFile()) {
      throw new Error('untrusted_upload_staging_path');
    }
    if (!(await verifyWindowsPublishedFileAcl(params.resolved))) {
      throw new Error('windows_upload_file_acl_insecure');
    }
  } else {
    const resolvedStat = await lstat(params.resolved).catch(() => null);
    if (resolvedStat?.isSymbolicLink()) {
      throw new Error('untrusted_upload_staging_path');
    }
  }

  const entry = await commitUploadedAttachmentEntry({
    id: params.filename,
    daemonPath: params.resolved,
    originalName: params.originalName,
    mime: params.mime,
    size: params.size,
    clientUploadId: params.clientUploadId,
    sessionName: params.sessionName,
  });
  return attachmentEntryToRef(entry);
}

/** ENOSPC — the disk filled up mid-write. libuv surfaces it as error.code on
 *  both POSIX and Windows; the message text is a defensive fallback. */
function isNoSpaceError(err: unknown): boolean {
  if ((err as { code?: unknown } | null)?.code === 'ENOSPC') return true;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return msg.includes('enospc') || msg.includes('no space left');
}

function sendUploadError(serverLink: FileTransferSender, uploadId: string, filename: string | undefined, err: unknown): void {
  const errMsg = err instanceof Error ? err.message : String(err);
  const code = isNoSpaceError(err)
    ? FILE_TRANSFER_UPLOAD_ERROR_CODE.INSUFFICIENT_CAPACITY
    : errMsg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN
      ? FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN
      : undefined;
  logger.error({ uploadId, filename, err, code }, 'File upload failed');
  const response: FileUploadError = {
    type: 'file.upload_error',
    uploadId,
    message: errMsg,
    ...(code ? { code } : {}),
  };
  serverLink.send(response);
}

function sendUploadProgress(serverLink: FileTransferSender, uploadId: string, loaded: number, total: number): void {
  const response: FileUploadProgress = {
    type: 'file.upload_progress',
    uploadId,
    loaded: Math.max(0, Math.min(loaded, total)),
    total,
  };
  serverLink.send(response);
}

const RELAY_FETCH_MAX_ATTEMPTS = 5;
const RELAY_FETCH_STALL_TIMEOUT_MS = 60_000;
const RELAY_FETCH_MAX_BACKOFF_MS = 8_000;

async function fetchRelayUpload(
  downloadUrl: string,
  resolved: string,
  expectedSize: number,
  onProgress: (loaded: number, total: number) => void,
  onBytes: () => void,
): Promise<number> {
  let lastErr: unknown;
  let maxReported = 0;
  for (let attempt = 1; attempt <= RELAY_FETCH_MAX_ATTEMPTS; attempt += 1) {
    const attemptController = new AbortController();
    const overallTimer = setTimeout(() => attemptController.abort(new Error('relay_fetch_timeout')), fileTransferUploadTimeoutMs(expectedSize));
    overallTimer.unref?.();
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStallWatchdog = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        attemptController.abort(new Error('relay_fetch_stalled'));
      }, RELAY_FETCH_STALL_TIMEOUT_MS);
      stallTimer.unref?.();
    };
    try {
      // Reconcile against actual flushed on-disk bytes before deciding Range offset
      // so buffered-but-unflushed chunks from a broken stream never create gaps.
      let loaded = await stat(resolved).then((entry) => entry.size).catch(() => 0);
      if (loaded > expectedSize) {
        await unlink(resolved).catch(() => {});
        loaded = 0;
      }
      maxReported = Math.max(maxReported, loaded);
      const resumeFrom = loaded;
      armStallWatchdog();
      const response = await withPreConnectRetry(() => fetch(downloadUrl, {
        ...(resumeFrom > 0 ? { headers: { Range: formatFileTransferRangeRequest(resumeFrom) } } : {}),
        signal: attemptController.signal,
      }));
      if (response.status === 416 && loaded === expectedSize) return loaded;
      if (!response.ok) {
        const err = new Error(`relay_fetch_${response.status}`) as Error & { status?: number };
        err.status = response.status;
        throw err;
      }
      if (!response.body) {
        throw new Error('relay_fetch_empty_body');
      }
      let appendToExisting = false;
      if (loaded > 0) {
        const range = response.status === 206
          ? parseFileTransferContentRange(response.headers.get(FILE_TRANSFER_HTTP_HEADER.CONTENT_RANGE))
          : null;
        if (range) {
          if (range.start !== loaded || range.total !== expectedSize) throw new Error('relay_resume_mismatch');
          appendToExisting = true;
        } else {
          // Rolling compatibility with an older Server that ignored Range:
          // restart explicitly rather than appending a second whole file.
          loaded = 0;
          maxReported = 0;
        }
      }
      let lastPct = -1;
      let lastSentAt = 0;
      const reportProgress = (force = false) => {
        const total = Math.max(1, expectedSize);
        const reported = Math.max(maxReported, Math.min(expectedSize, loaded));
        maxReported = reported;
        const pct = Math.floor((reported / total) * 100);
        const now = Date.now();
        if (force || (pct !== lastPct && (now - lastSentAt >= 250 || pct >= 100))) {
          lastPct = pct;
          lastSentAt = now;
          onProgress(reported, expectedSize);
        }
      };
      reportProgress(true);
      armStallWatchdog();
      const progress = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          armStallWatchdog();
          loaded += chunk.length;
          onBytes();
          reportProgress();
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(response.body as never),
        progress,
        createWriteStream(resolved, appendToExisting ? { flags: 'a' } : undefined),
      );
      const fileStat = await stat(resolved);
      if (fileStat.size !== expectedSize) {
        throw new Error('size_mismatch');
      }
      loaded = fileStat.size;
      maxReported = fileStat.size;
      reportProgress(true);
      return fileStat.size;
    } catch (err) {
      lastErr = err;
      if (attemptController.signal.aborted && attemptController.signal.reason instanceof Error) {
        lastErr = attemptController.signal.reason;
      }
      const status = (err as { status?: number } | null)?.status;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        break;
      }
      if (isPreConnectNetworkError(lastErr)) break;
      if (attempt < RELAY_FETCH_MAX_ATTEMPTS) {
        const delayMs = Math.min(RELAY_FETCH_MAX_BACKOFF_MS, 500 * (2 ** (attempt - 1)));
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    } finally {
      clearTimeout(overallTimer);
      if (stallTimer) clearTimeout(stallTimer);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Init ────────────────────────────────────────────────────────────────────

let initialized = false;

/**
 * Make the upload directory exist. Nothing more.
 *
 * Separated from `initFileTransfer` so a caller that only needs somewhere to
 * write — the transfer worker, which owns no attachment state — does not also
 * build a second copy of the attachment registry in its own isolate. A
 * registry that is written in one isolate and read in another is the exact
 * split-brain the host-call boundary exists to prevent.
 */
export interface EnsureUploadDirectoryOptions {
  destinationDirectory?: string;
}

export async function ensureUploadDirectory(options?: EnsureUploadDirectoryOptions): Promise<string> {
  const defaultRoot = path.resolve(defaultUploadDir());
  knownUploadRoots.add(defaultRoot);
  if (typeof options?.destinationDirectory === 'string' && options.destinationDirectory.trim().length > 0) {
    await mkdir(defaultRoot, { recursive: true }).catch(() => {});
    return defaultRoot;
  }
  const resolveOverride = activeUploadDirResolver ?? (() => ensureWindowsUserUploadRoot());
  const windowsOverride = await resolveOverride();
  if (windowsOverride) {
    const resolvedOverride = path.resolve(windowsOverride);
    activeUploadDirOverride = resolvedOverride;
    const prevSize = knownUploadRoots.size;
    knownUploadRoots.add(resolvedOverride);
    await mkdir(resolvedOverride, { recursive: true }).catch(() => {});
    if (knownUploadRoots.size > prevSize && resolvedOverride !== defaultRoot) {
      await persistKnownUploadRoots();
    }
    return resolvedOverride;
  }
  activeUploadDirOverride = null;
  await mkdir(defaultRoot, { recursive: true }).catch(() => {});
  return defaultRoot;
}

export async function initFileTransfer(options?: EnsureUploadDirectoryOptions): Promise<void> {
  if (initialized) return;
  await ensureUploadDirectory(options);
  await loadPersistedUploadRoots();
  initialized = true;
  await cleanupExpiredUploads();
  await recoverRegistry();
}

/** Scan upload dirs and rebuild attachment registry for surviving files. */
async function recoverRegistry(): Promise<void> {
  await loadPersistedUploadRoots();
  const defaultRoot = path.resolve(defaultUploadDir());
  for (const root of allKnownUploadDirs()) {
  try {
    if (path.resolve(root) !== defaultRoot && !(await verifyKnownUploadRoot(root))) {
      continue;
    }
    const files = await readdir(root);
    const now = Date.now();
    for (const file of files) {
      if (file === SERVICE_META_DIR_NAME || file === UPLOAD_ROOTS_INDEX_FILE) continue;
      if (file.endsWith('.meta.json')) continue; // skip sidecar files
      if (file.endsWith('.resume.json') || ORPHAN_PARTIAL_RE.test(file)) continue;
      if (file.startsWith(MACHINE_DIRECT_RESUME_FILE_PREFIX)) continue;
      // A commit intent describes an upload mid-publish; it is bookkeeping, not
      // an uploaded file, and must never surface as a downloadable attachment.
      if (file.endsWith(DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX)) continue;
      if (attachmentRegistry.has(file)) continue;
      try {
        const filePath = path.join(root, file);
        const fileStat = await lstat(filePath);
        if (fileStat.isSymbolicLink()) continue;
        if (fileStat.isDirectory() && UPLOAD_ID_RE.test(file)) {
          const children = (await readdir(filePath)).filter((name) => name !== '.meta.json');
          const child = children[0];
          if (!child) continue;
          const childPath = path.join(filePath, child);
          const childStat = await lstat(childPath);
          if (childStat.isSymbolicLink() || !childStat.isFile()) continue;
          let origName = child;
          let mime: string | undefined;
          let clientUploadId: string | undefined;
          let sessionName: string | undefined;
          try {
            const meta = JSON.parse(await readFile(uploadMetadataPath(childPath), 'utf8')) as { originalName?: string; mime?: string; clientUploadId?: string; sessionName?: string };
            if (meta.originalName) origName = meta.originalName;
            if (meta.mime) mime = meta.mime;
            if (typeof meta.clientUploadId === 'string') clientUploadId = meta.clientUploadId;
            sessionName = normalizeAttachmentSessionName(meta.sessionName);
          } catch { /* no sidecar or invalid */ }
          if (now - childStat.mtimeMs > FILE_TRANSFER_LIMITS.TEMP_TTL_MS) continue;
          attachmentRegistry.set(file, {
            id: file,
            daemonPath: path.resolve(childPath),
            source: 'upload',
            originalName: origName,
            mime,
            size: childStat.size,
            createdAt: childStat.mtimeMs,
            expiresAt: childStat.mtimeMs + FILE_TRANSFER_LIMITS.TEMP_TTL_MS,
            clientUploadId,
            ...(sessionName ? { sessionName } : {}),
          });
          continue;
        }
        if (!fileStat.isFile()) continue;
        const age = now - fileStat.mtimeMs;
        if (age > FILE_TRANSFER_LIMITS.TEMP_TTL_MS) continue;

        // Try to read metadata sidecar (from protected service metadata dir when outside defaultUploadDir)
        let origName: string = file;
        let mime: string | undefined;
        let clientUploadId: string | undefined;
        let sessionName: string | undefined;
        try {
          const metaRaw = await readFile(uploadMetadataPath(filePath), 'utf-8');
          const meta = JSON.parse(metaRaw) as { originalName?: string; mime?: string; clientUploadId?: string; sessionName?: string };
          if (meta.originalName) origName = meta.originalName;
          if (meta.mime) mime = meta.mime;
          if (typeof meta.clientUploadId === 'string') clientUploadId = meta.clientUploadId;
          sessionName = normalizeAttachmentSessionName(meta.sessionName);
        } catch { /* no sidecar or invalid */ }

        attachmentRegistry.set(file, {
          id: file,
          daemonPath: path.resolve(filePath),
          source: 'upload',
          originalName: origName,
          mime,
          size: fileStat.size,
          createdAt: fileStat.mtimeMs,
          expiresAt: fileStat.mtimeMs + FILE_TRANSFER_LIMITS.TEMP_TTL_MS,
          clientUploadId,
          ...(sessionName ? { sessionName } : {}),
        });
      } catch { /* skip unreadable files */ }
    }
    if (attachmentRegistry.size > 0) {
      logger.info({ count: attachmentRegistry.size }, 'Recovered upload attachment registry');
    }
  } catch { /* upload dir may not exist */ }
  }
}

// ── Upload ──────────────────────────────────────────────────────────────────

export async function handleFileUpload(cmd: Record<string, unknown>, serverLink: FileTransferSender): Promise<void> {
  const msg = cmd as unknown as FileUploadRequest;
  const { uploadId, filename, originalName, sanitizedName, mime, content } = msg;
  let uploadClaim: symbol | null = null;

  try {
    if (
      isSharedParticipantActor(cmd.sharedActor)
      && await isParticipantUploadDestinationSensitive({
        destinationDirectory: msg.destinationDirectory,
        originalName,
        sanitizedName,
      })
    ) {
      throw new Error(FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
    }
    const transferOptions = msg.destinationDirectory ? { destinationDirectory: msg.destinationDirectory } : undefined;
    await initFileTransfer(transferOptions);
    const transferRoot = await ensureUploadDirectory(transferOptions);

    // Opportunistic cleanup before writing
    await cleanupExpiredUploads();

    if (msg.clientUploadId) {
      const turn = await acquireRelayUploadTurn(msg.clientUploadId);
      if (turn.attachment) {
        serverLink.send({ type: 'file.upload_done', uploadId, attachment: turn.attachment } satisfies FileUploadDone);
        return;
      }
      uploadClaim = turn.claim;
    }

    const resolved = resolveUploadPathForName(filename, sanitizedName || originalName, transferRoot);
    const storageId = fileTransferStorageId(filename);
    await mkdir(path.dirname(resolved), { recursive: true });

    const buffer = Buffer.from(content, 'base64');
    if (buffer.length > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
      throw new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE);
    }
    if (typeof msg.size === 'number' && buffer.length !== msg.size) {
      throw new Error('size_mismatch');
    }
    await writeFile(resolved, buffer);

    await finalizeUploadedFile({
      uploadId,
      filename: storageId,
      originalName,
      mime,
      resolved,
      size: buffer.length,
      serverLink,
      clientUploadId: msg.clientUploadId,
      destinationDirectory: msg.destinationDirectory,
      stagingLeaseMs: msg.stagingLeaseMs,
      sessionName: msg.sessionName,
    });
  } catch (err) {
    sendUploadError(serverLink, uploadId, filename, err);
  } finally {
    if (msg.clientUploadId && uploadClaim) releaseClientUploadClaim(msg.clientUploadId, uploadClaim);
  }
}

export async function handleFileUploadFetch(cmd: Record<string, unknown>, serverLink: FileTransferSender): Promise<void> {
  const msg = cmd as unknown as FileUploadFetchRequest;
  const { uploadId, filename, originalName, sanitizedName, mime, downloadUrl } = msg;
  let uploadClaim: symbol | null = null;

  try {
    if (
      isSharedParticipantActor(cmd.sharedActor)
      && await isParticipantUploadDestinationSensitive({
        destinationDirectory: msg.destinationDirectory,
        originalName,
        sanitizedName,
      })
    ) {
      throw new Error(FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
    }
    const transferOptions = msg.destinationDirectory ? { destinationDirectory: msg.destinationDirectory } : undefined;
    await initFileTransfer(transferOptions);
    const transferRoot = await ensureUploadDirectory(transferOptions);
    await cleanupExpiredUploads();

    if (msg.clientUploadId) {
      const turn = await acquireRelayUploadTurn(msg.clientUploadId);
      if (turn.attachment) {
        serverLink.send({ type: 'file.upload_done', uploadId, attachment: turn.attachment } satisfies FileUploadDone);
        return;
      }
      uploadClaim = turn.claim;
    }

    const resolved = resolveUploadPathForName(filename, sanitizedName || originalName, transferRoot);
    const storageId = fileTransferStorageId(filename);
    await mkdir(path.dirname(resolved), { recursive: true });
    if (typeof msg.size !== 'number' || msg.size < 0 || msg.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
      throw new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE);
    }
    if (!downloadUrl || typeof downloadUrl !== 'string') {
      throw new Error('missing_download_url');
    }

    const size = await fetchRelayUpload(
      downloadUrl,
      resolved,
      msg.size,
      (loaded, total) => sendUploadProgress(serverLink, uploadId, loaded, total),
      () => {
        // Byte activity can be healthy without moving the reported percentage.
        if (msg.clientUploadId && uploadClaim) touchClientUploadClaim(msg.clientUploadId, uploadClaim);
      },
    );
    await finalizeUploadedFile({
      uploadId,
      filename: storageId,
      originalName,
      mime: msg.relayMode === FILE_RELAY_MODE.R2 ? await sniffAttachmentFileMime(resolved) : mime,
      resolved,
      size,
      serverLink,
      clientUploadId: msg.clientUploadId,
      destinationDirectory: msg.destinationDirectory,
      stagingLeaseMs: msg.stagingLeaseMs,
      sessionName: msg.sessionName,
    });
  } catch (err) {
    sendUploadError(serverLink, uploadId, filename, err);
  } finally {
    if (msg.clientUploadId && uploadClaim) releaseClientUploadClaim(msg.clientUploadId, uploadClaim);
  }
}

async function deleteUploadedAttachment(entry: AttachmentEntry): Promise<void> {
  if (entry.source !== 'upload') throw new Error(FILE_TRANSFER_DELETE_ERROR.FORBIDDEN);
  const resolved = path.resolve(entry.daemonPath);
  const matchingRoot = await findVerifiedMatchingUploadRoot(resolved);
  if (!matchingRoot) throw new Error(FILE_TRANSFER_DELETE_ERROR.FORBIDDEN);
  const parent = path.dirname(resolved);
  const targetStat = await lstat(resolved).catch((error) => {
    if (isNotFoundError(error)) return null;
    throw error;
  });
  if (targetStat?.isSymbolicLink()) throw new Error(FILE_TRANSFER_DELETE_ERROR.FORBIDDEN);
  const parentStat = await lstat(parent).catch((error) => {
    if (isNotFoundError(error)) return null;
    throw error;
  });
  if (parentStat?.isSymbolicLink()) throw new Error(FILE_TRANSFER_DELETE_ERROR.FORBIDDEN);
  if (parentStat) {
    const [realRoot, realParent] = await Promise.all([
      fsRealpath(matchingRoot),
      fsRealpath(parent),
    ]);
    const rel = path.relative(realRoot, realParent);
    if (rel && (rel === '..' || rel.startsWith('..') || path.isAbsolute(rel))) {
      throw new Error(FILE_TRANSFER_DELETE_ERROR.FORBIDDEN);
    }
  }
  try {
    await unlink(resolved);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
  await unlink(uploadMetadataPath(resolved)).catch((error) => {
    if (!isNotFoundError(error)) logger.warn({ attachmentId: entry.id, error }, 'Failed to remove upload metadata');
  });
  if (path.basename(parent) === entry.id && UPLOAD_ID_RE.test(entry.id)) {
    await rm(parent, { recursive: true, force: true }).catch((error) => {
      if (!isNotFoundError(error)) logger.warn({ attachmentId: entry.id, error }, 'Failed to remove upload directory');
    });
  }
  attachmentRegistry.delete(entry.id);
}

export async function handleFileDelete(cmd: Record<string, unknown>, serverLink: FileTransferSender): Promise<void> {
  const parsed = validateFileDeleteRequest(cmd);
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
  if (!parsed.ok) {
    if (requestId) serverLink.send({
      type: FILE_TRANSFER_MSG.DELETE_ERROR,
      requestId,
      error: FILE_TRANSFER_DELETE_ERROR.DELETE_FAILED,
    } satisfies FileDeleteError);
    return;
  }
  try {
    await initFileTransfer();
    const entry = attachmentRegistry.get(parsed.value.attachmentId);
    // Deletion is idempotent: an expired/already-removed upload is already in
    // the state requested by the user.
    if (entry) await deleteUploadedAttachment(entry);
    serverLink.send({ type: FILE_TRANSFER_MSG.DELETE_DONE, requestId: parsed.value.requestId } satisfies FileDeleteDone);
  } catch (error) {
    const reason = error instanceof Error && error.message === FILE_TRANSFER_DELETE_ERROR.FORBIDDEN
      ? FILE_TRANSFER_DELETE_ERROR.FORBIDDEN
      : FILE_TRANSFER_DELETE_ERROR.DELETE_FAILED;
    logger.error({ requestId: parsed.value.requestId, attachmentId: parsed.value.attachmentId, error }, 'Failed to delete uploaded attachment');
    serverLink.send({ type: FILE_TRANSFER_MSG.DELETE_ERROR, requestId: parsed.value.requestId, error: reason } satisfies FileDeleteError);
  }
}

// ── Download ────────────────────────────────────────────────────────────────

/**
 * Read a download target fully and send it back INLINE as base64 over the daemon
 * WS (`file.download_done`). Shared by the legacy `file.download` path and the
 * small-file fast path of `handleFileDownloadStream` — for small files a single
 * inline round-trip is far faster than the relay's PUT + readiness handshake
 * (repo rule: never copy code).
 */
async function sendInlineDownload(serverLink: FileTransferSender, downloadId: string, target: DownloadTarget): Promise<void> {
  const buffer = await readFile(target.readPath);
  const response: FileDownloadDone = {
    type: 'file.download_done',
    downloadId,
    content: buffer.toString('base64'),
    mime: target.mime,
    filename: target.filename,
    size: buffer.length,
  };
  serverLink.send(response);
}

export async function handleFileDownload(cmd: Record<string, unknown>, serverLink: FileTransferSender): Promise<void> {
  const msg = cmd as unknown as FileDownloadRequest;
  const { downloadId, attachmentId } = msg;
  let target: DownloadTarget | null = null;

  try {
    target = await resolveDownloadTarget(attachmentId, serverLink, downloadId, cmd.sharedActor);
    if (!target) return;
    await sendInlineDownload(serverLink, downloadId, target);
  } catch (err) {
    sendDownloadError(serverLink, downloadId, attachmentId, target?.entry, err);
  }
}

export async function handleFileDownloadStream(cmd: Record<string, unknown>, serverLink: FileTransferSender): Promise<void> {
  const msg = cmd as unknown as FileDownloadStreamRequest | R2RelayDownloadRequest;
  const { downloadId, attachmentId, uploadUrl } = msg;
  let target: DownloadTarget | null = null;

  try {
    if (!uploadUrl || typeof uploadUrl !== 'string') {
      throw new Error('missing_upload_url');
    }
    // Resume point for an interrupted HTTP download. The full-daemon path hands
    // us the raw command, so it is validated here rather than trusted.
    const offset = msg.offset === undefined ? 0 : msg.offset;
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('invalid_offset');
    }
    target = await resolveDownloadTarget(attachmentId, serverLink, downloadId, cmd.sharedActor);
    if (!target) return;
    const rawMaxBytes = (msg as { maxBytes?: unknown }).maxBytes;
    const maxBytes = typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
      ? Math.trunc(rawMaxBytes)
      : null;
    if (maxBytes !== null && target.size > maxBytes) {
      throw new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE);
    }
    if (offset > target.size) {
      throw new Error('range_not_satisfiable');
    }

    const r2Relay = cmd.type === R2_RELAY_MSG.DOWNLOAD;
    if (r2Relay && offset !== 0) throw new Error('invalid_offset');
    // Small files: skip the relay and reply inline in a single round-trip. The
    // relay's PUT + readiness handshake is pure latency for these (and times out
    // entirely if the relay is unhealthy), so only genuinely large files stream.
    // The server returns the inline bytes immediately on receiving this (and
    // slices them itself for a resumed request).
    if (!r2Relay && typeof target.size === 'number' && target.size >= 0
        && target.size <= FILE_TRANSFER_LIMITS.DOWNLOAD_INLINE_MAX_BYTES) {
      await sendInlineDownload(serverLink, downloadId, target);
      return;
    }

    const ready: FileDownloadStreamReady = {
      type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY,
      downloadId,
      mime: target.mime,
      filename: target.filename,
      size: target.size,
      ...(offset > 0 ? { offset } : {}),
    };
    if (!r2Relay) serverLink.send(ready);
    const progress = createR2Progress(target.size);
    let loaded = 0; let lastPublished = 0;
    const emitProgress = () => serverLink.send({ type: R2_RELAY_MSG.PROGRESS, downloadId, ...progress(loaded) } satisfies R2RelayProgressMessage);
    if (r2Relay) emitProgress();
    const readPath = target.readPath;
    const source = r2Relay || maxBytes !== null ? Readable.from((async function* () {
      for await (const chunk of createReadStream(readPath, offset > 0 ? { start: offset } : undefined)) {
        loaded += (chunk as Buffer).byteLength;
        if (maxBytes !== null && loaded > maxBytes) {
          throw new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE);
        }
        if (r2Relay && Date.now() - lastPublished >= R2_RELAY_LIMITS.PROGRESS_INTERVAL_MS) {
          lastPublished = Date.now(); emitProgress();
        }
        yield chunk;
      }
    })()) : createReadStream(readPath, offset > 0 ? { start: offset } : undefined);

    const headers: Record<string, string> = {
      'content-type': target.mime || 'application/octet-stream',
      'content-length': String(target.size - offset),
      [FILE_TRANSFER_RELAY_HEADER.FILENAME]: encodeURIComponent(target.filename),
      ...(offset > 0 ? { [FILE_TRANSFER_RELAY_HEADER.OFFSET]: String(offset) } : {}),
    };
    try {
      const response = await fetch(uploadUrl, {
        method: 'PUT',
        headers,
        body: source as never,
        duplex: 'half',
        signal: AbortSignal.timeout(r2Relay ? fileTransferUploadTimeoutMs(target.size) : FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS),
      } as RequestInit & { duplex: 'half' });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`relay_upload_${response.status}`);
      }
      await response.body?.cancel();
      if (r2Relay) {
        emitProgress();
        serverLink.send({ ...ready, type: R2_RELAY_MSG.DONE });
      }
    } finally { source.destroy(); }
  } catch (err) {
    sendDownloadError(serverLink, downloadId, attachmentId, target?.entry, err);
  }
}

// ── Project file download handles ───────────────────────────────────────────

/**
 * Look up an attachment by its daemon path. Returns the entry or undefined.
 */
export function lookupAttachment(daemonPath: string): AttachmentEntry | undefined {
  const resolved = path.resolve(daemonPath);
  for (const entry of attachmentRegistry.values()) {
    if (entry.daemonPath === resolved) return entry;
  }
  return undefined;
}

/**
 * Look up an attachment by ID. Returns the entry or undefined.
 */
export function lookupAttachmentById(id: string): AttachmentEntry | undefined {
  return attachmentRegistry.get(id);
}

/**
 * Register a controlled, short-lived path handle for an already validated
 * project file. The handle binds the path's filesystem identity; replacement or
 * symbolic-link substitution invalidates it before any bytes are read.
 */
export function createProjectFileHandleFromValidatedPath(
  validatedRealPath: ValidatedRealPath,
  originalName: string,
  mime?: string,
  size?: number,
  identity?: { device: FileTransferIdentityInteger; inode: FileTransferIdentityInteger; mtimeMs?: number },
  clientUploadId?: string,
  registeredUploadPreview?: RegisteredUploadPreview,
): AttachmentRef {
  const daemonPath = String(validatedRealPath);
  const validated = validateCanonicalRealPath(daemonPath);
  if (!validated) throw new Error(FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH);
  if (registeredUploadPreview) {
    if (registeredUploadPreview.realPath !== daemonPath || registeredUploadPreview.size !== size) {
      throw new Error(FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH);
    }
    identity = registeredUploadPreview;
  }

  const id = randomHex(16);
  const now = Date.now();

  attachmentRegistry.set(id, {
    id,
    daemonPath,
    source: 'local',
    originalName,
    mime,
    size,
    createdAt: now,
    expiresAt: now + FILE_TRANSFER_LIMITS.HANDLE_TTL_MS,
    ...(identity ? {
      device: identity.device,
      inode: identity.inode,
      ...(identity.mtimeMs !== undefined ? { mtimeMs: identity.mtimeMs } : {}),
    } : {}),
    ...(clientUploadId ? { clientUploadId } : {}),
    ...(registeredUploadPreview ? {
      registeredUploadId: registeredUploadPreview.uploadId,
      sessionName: registeredUploadPreview.sessionName,
    } : {}),
  });

  return {
    id,
    source: 'local',
    serverId: '',
    daemonPath,
    originalName,
    mime,
    size,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + FILE_TRANSFER_LIMITS.HANDLE_TTL_MS).toISOString(),
    downloadable: true,
  };
}

/**
 * Compatibility wrapper for existing callers. It now performs strict canonical
 * validation before registering the local path handle.
 */
export function createProjectFileHandle(
  filePath: string,
  originalName: string,
  mime?: string,
  size?: number,
): AttachmentRef {
  return createProjectFileHandleFromValidatedPath(
    validateProjectFilePathSync(filePath),
    originalName,
    mime,
    size,
  );
}

/**
 * Tolerant helper for best-effort callers such as fs.ls includeMetadata. It
 * preserves listing success when a file cannot safely receive a downloadId.
 */
export async function tryCreateProjectFileHandle(
  filePath: string,
  originalName: string,
  mime?: string,
  size?: number,
  options: TryCreateProjectFileHandleOptions = {},
): Promise<AttachmentRef | null> {
  if (options.usedFallback) return null;

  try {
    const validated = await validateProjectFilePath(filePath);
    return createProjectFileHandleFromValidatedPath(validated, originalName, mime, size);
  } catch {
    logger.debug({ event: 'try_create_project_file_handle_skipped' }, 'Skipped unsafe local project file download handle');
    return null;
  }
}

function stablePathHandleError(err: unknown): FilePathHandleErrorReason {
  const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
  if (code === 'ENOENT' || code === 'ENOTDIR') return FILE_PATH_HANDLE_ERROR.NOT_FOUND;
  const message = err instanceof Error ? err.message : '';
  if (message === FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH) return FILE_PATH_HANDLE_ERROR.FORBIDDEN_PATH;
  if (message === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE) return FILE_PATH_HANDLE_ERROR.FILE_TOO_LARGE;
  if (message === 'not_regular_file' || message === 'symbolic_link') return FILE_PATH_HANDLE_ERROR.NOT_REGULAR_FILE;
  return FILE_PATH_HANDLE_ERROR.HANDLE_FAILED;
}

function sendDirectoryListError(sender: FileTransferSender, requestId: string, error: string): void {
  sender.send({
    type: FILE_TRANSFER_MSG.DIRECTORY_LIST_ERROR,
    requestId,
    error,
  } satisfies FileDirectoryListError);
}

/** Bounded controlled-node browser used by the integrated remote desktop file manager. */
/**
 * Free and total bytes for the volume a path sits on, or nothing.
 *
 * Reported only for volume ROOTS. Running this per entry would be one syscall
 * per row for a number identical across all of them, and a 512-entry listing
 * is on the critical path of a click.
 *
 * `statfs` is unavailable on older runtimes and can fail on a drive that is
 * present but not ready (an empty card reader, a disconnected network drive),
 * so a failure degrades to "no capacity shown" rather than dropping the drive
 * from the listing entirely.
 */
async function volumeCapacity(target: string): Promise<{ totalBytes?: number; freeBytes?: number }> {
  try {
    const info = await statfs(target);
    const total = Number(info.blocks) * Number(info.bsize);
    const free = Number(info.bavail) * Number(info.bsize);
    if (!Number.isFinite(total) || !Number.isFinite(free) || total <= 0) return {};
    return { totalBytes: total, freeBytes: Math.max(0, Math.min(free, total)) };
  } catch {
    return {};
  }
}

/** Test seam for the macOS app delegation (see listDirectoryViaMacosAppOrThrow). */
let macosFsDelegateDepsForTests: MacosFsDelegateClientDeps | undefined;
export function setMacosFsDelegateDepsForTests(deps: MacosFsDelegateClientDeps | undefined): void { macosFsDelegateDepsForTests = deps; }

/**
 * The node was refused a directory for permission. Ask the aiDesk.to app to read it and return the listing, judged by the same policy
 * as the node's own reads. Otherwise THROW what the node would have thrown without delegation: the original permission error (the
 * caller turns that into the long-standing Full Disk Access error for a well-known folder), a not-found/not-a-directory answer, or the
 * app-specific Full Disk Access error when the app answered and macOS refused the app itself.
 *
 * `sentinelKind` is set when the node could not even stat the well-known folder, so which of its candidate paths exists is unknown:
 * the app is asked for each in turn.
 */
async function listDirectoryViaMacosAppOrThrow(
  requestedPath: string,
  sentinelKind: WellKnownDirectoryKind | undefined,
  originalError: unknown,
  query?: FileDirectoryListQuery,
): Promise<DirectoryListing> {
  const candidates = sentinelKind ? await wellKnownDirectoryCandidates(sentinelKind).catch(() => []) : [requestedPath];
  for (const candidate of candidates) {
    // The policy applied to the path as written (made absolute), before the app is asked to read it.
    const absolute = await resolvePermittedRequestedPath(candidate);
    if (absolute === null) continue;
    const outcome = await listDirectoryViaMacosApp(absolute, macosFsDelegateDepsForTests, { withMetadata: query !== undefined });
    if (outcome.kind === 'ok') {
      return await listDirectoryUnderPolicy(candidate, createDelegatedListingProvider(outcome), {}, query);
    }
    if (outcome.kind === 'app_denied') {
      throw new Error(FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED_APP);
    }
    if (outcome.kind === 'unavailable') break; // no usable app: the node's own behaviour stands
    // refused: not_found / not_directory. For a sentinel try the next candidate; for a typed path that is the answer.
    if (!sentinelKind) {
      throw directoryListingErrorForAppAnswer(outcome.reason === MACOS_FS_DELEGATE_REASON.NOT_DIRECTORY ? 'not_directory' : 'not_found');
    }
  }
  throw originalError;
}

export async function handleFileDirectoryList(cmd: Record<string, unknown>, sender: FileTransferSender): Promise<void> {
  const parsed = validateFileDirectoryListRequest(cmd);
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
  if (!parsed.ok) {
    if (requestId) sendDirectoryListError(sender, requestId, 'invalid_path');
    return;
  }

  try {
    if (process.platform === 'win32' && parsed.value.path === FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES) {
      const entries = (await Promise.all(
        Array.from({ length: 26 }, (_, index) => `${String.fromCharCode(65 + index)}:\\`)
          .map(async (drive): Promise<FileDirectoryEntry | null> => {
            try {
              await readdir(drive);
              return { name: drive, path: drive, isDir: true, hidden: false, ...(await volumeCapacity(drive)) };
            } catch {
              return null;
            }
          }),
      )).filter((entry): entry is FileDirectoryEntry => entry !== null);
      sender.send({
        type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
        requestId: parsed.value.requestId,
        path: parsed.value.path,
        resolvedPath: FILE_TRANSFER_DIRECTORY_PATH.WINDOWS_DRIVES_ROOT,
        entries,
      } satisfies FileDirectoryListDone);
      return;
    }

    // A well-known sentinel becomes a concrete path HERE, before the gate --
    // never instead of it. `resolveCanonical` and the sensitive-path denylist
    // still decide whether the resolved directory may be listed, so a shortcut
    // can only ever reach somewhere the user could already have typed.
    let requestedPath = parsed.value.path;
    let sentinelKind: WellKnownDirectoryKind | undefined;
    let sentinelDenied = false;
    if (isFileTransferWellKnownDirectoryPath(parsed.value.path)) {
      sentinelKind = WELL_KNOWN_DIRECTORY_BY_SENTINEL[parsed.value.path];
      const resolved = await resolveWellKnownDirectoryDetailed(sentinelKind);
      // Access to the well-known folder itself was denied (the macOS Full
      // Disk Access signature): report that distinctly rather than silently
      // listing the fallback home directory mislabeled as the folder the
      // user actually asked for -- the bug this whole branch exists to fix.
      if (resolved.permissionDenied) sentinelDenied = true;
      else requestedPath = resolved.path;
    }

    // The node's own reads first, exactly as before. On macOS a refusal for permission (the node's bare executable lacks Full Disk
    // Access) is retried through the signed aiDesk.to app, whose identity the user can see and grant; the SAME policy decision judges
    // what the app returns (directory-listing-policy.ts).
    let listing: DirectoryListing | undefined;
    let permissionError: unknown = sentinelDenied ? new Error(FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED) : undefined;
    if (!sentinelDenied) {
      try {
        listing = await listDirectoryUnderPolicy(requestedPath, createDirectListingProvider({ surfacePermissionErrors: process.platform === 'darwin' }), {}, parsed.value.query);
      } catch (error) {
        if (process.platform !== 'darwin' || !isPermissionDeniedError(error)) throw error;
        permissionError = error;
      }
    }
    if (!listing) listing = await listDirectoryViaMacosAppOrThrow(requestedPath, sentinelDenied ? sentinelKind : undefined, permissionError, parsed.value.query);
    sender.send({
      type: FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE,
      requestId: parsed.value.requestId,
      path: parsed.value.path,
      resolvedPath: listing.realPath,
      entries: listing.entries,
      ...(listing.truncated ? { truncated: true as const, total: listing.total as number } : {}),
      ...(listing.partial ? { partial: true as const } : {}),
    } satisfies FileDirectoryListDone);
  } catch (error) {
    // Covers both the explicit throw above (well-known resolution already
    // determined FDA is missing) and a later `lstat`/`readdir` failing with
    // EPERM/EACCES on a well-known sentinel that the resolution step's own
    // stat happened to let through -- TCC enforces some macOS protections at
    // `readdir` rather than `stat`.
    const isMacosFdaDenial = process.platform === 'darwin'
      && isFileTransferWellKnownDirectoryPath(parsed.value.path)
      && (
        (error instanceof Error && error.message === FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED)
        || isPermissionDeniedError(error)
      );
    const code = error instanceof Error && error.message === FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED_APP
      ? FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED_APP
      : isMacosFdaDenial
      ? FILE_TRANSFER_DIRECTORY_LIST_ERROR.MACOS_FULL_DISK_ACCESS_REQUIRED
      : isNotFoundError(error)
        ? 'not_found'
        : error instanceof Error && /^[a-z0-9_:-]{1,128}$/.test(error.message)
          ? error.message
          : 'directory_list_failed';
    sendDirectoryListError(sender, parsed.value.requestId, code);
  }
}

/**
 * macOS-only: reveal the native Full Disk Access settings pane in the
 * signed-in user's own session so they can grant it to this binary
 * themselves, after a well-known-directory listing failed for exactly that
 * reason. Fire-and-forget once launched -- there is no callback for "the
 * user flipped the switch"; the next directory-list retry is the real test.
 */
export async function handleMacosOpenFullDiskAccess(cmd: Record<string, unknown>, sender: FileTransferSender): Promise<void> {
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
  if (!requestId) return;
  if (process.platform !== 'darwin') {
    sender.send({
      type: FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS_ERROR,
      requestId,
      error: MACOS_OPEN_FULL_DISK_ACCESS_ERROR.UNSUPPORTED_PLATFORM,
    } satisfies MacosOpenFullDiskAccessError);
    return;
  }
  try {
    const user = await resolveMacosUserSession();
    launchMacosUserSessionCommand(user, {
      executable: '/usr/bin/open',
      args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
    });
    sender.send({
      type: FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS_DONE,
      requestId,
    } satisfies MacosOpenFullDiskAccessDone);
  } catch {
    sender.send({
      type: FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS_ERROR,
      requestId,
      error: MACOS_OPEN_FULL_DISK_ACCESS_ERROR.NO_ACTIVE_GUI_SESSION,
    } satisfies MacosOpenFullDiskAccessError);
  }
}

/** Controlled-node explicit-path registration; bytes still use the existing download path. */
export async function handleFilePathHandle(cmd: Record<string, unknown>, sender: FileTransferSender): Promise<void> {
  const parsed = validateFilePathHandleRequest(cmd);
  const requestId = typeof cmd.requestId === 'string' ? cmd.requestId : '';
  if (!parsed.ok) {
    if (requestId) sender.send({ type: FILE_TRANSFER_MSG.PATH_HANDLE_ERROR, requestId, error: FILE_PATH_HANDLE_ERROR.INVALID_PATH });
    return;
  }
  try {
    const requested = path.resolve(parsed.value.path);
    const { stat: requestedStat, device, inode } = await lstatWithExactIds(requested);
    if (requestedStat.isSymbolicLink()) throw new Error('symbolic_link');
    if (!requestedStat.isFile()) throw new Error('not_regular_file');
    if (requestedStat.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
      throw new Error(FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE);
    }
    const validated = await validateProjectFilePath(requested).catch((err) => {
      if (isNotFoundError(err)) throw err;
      throw new Error(FS_GENERIC_ERROR_CODES.FORBIDDEN_PATH);
    });
    const attachment = createProjectFileHandleFromValidatedPath(
      validated,
      path.basename(requested),
      undefined,
      requestedStat.size,
      { device, inode, mtimeMs: requestedStat.mtimeMs },
    );
    sender.send({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_DONE,
      requestId: parsed.value.requestId,
      attachment,
      sourceIdentity: {
        size: requestedStat.size,
        mtimeMs: requestedStat.mtimeMs,
        device,
        inode,
      },
    });
  } catch (err) {
    sender.send({
      type: FILE_TRANSFER_MSG.PATH_HANDLE_ERROR,
      requestId: parsed.value.requestId,
      error: stablePathHandleError(err),
    });
  }
}

// ── Lifecycle cleanup ───────────────────────────────────────────────────────

async function cleanupExpiredUploads(): Promise<void> {
  const now = Date.now();
  await loadPersistedUploadRoots();

  // Clean registry entries
  for (const [id, entry] of attachmentRegistry) {
    if (now > entry.expiresAt) {
      attachmentRegistry.delete(id);
    }
  }

  const defaultRoot = path.resolve(defaultUploadDir());

  // Clean actual files across all verified known upload dirs
  for (const root of allKnownUploadDirs()) {
  try {
    if (path.resolve(root) !== defaultRoot && !(await verifyKnownUploadRoot(root))) {
      continue;
    }
    const files = await readdir(root);
    for (const file of files) {
      if (file === SERVICE_META_DIR_NAME || file === UPLOAD_ROOTS_INDEX_FILE) continue;
      try {
        const filePath = path.join(root, file);
        const fileStat = await lstat(filePath);
        if (fileStat.isSymbolicLink()) continue;
        const age = now - fileStat.mtimeMs;
        if (age > FILE_TRANSFER_LIMITS.TEMP_TTL_MS) {
          if (fileStat.isDirectory() && UPLOAD_ID_RE.test(file)) {
            const subEntries = await readdir(filePath).catch(() => []);
            let hasSymlinkChild = false;
            for (const sub of subEntries) {
              const subStat = await lstat(path.join(filePath, sub)).catch(() => null);
              if (subStat?.isSymbolicLink()) {
                hasSymlinkChild = true;
                break;
              }
            }
            if (hasSymlinkChild) continue;
            await rm(filePath, { recursive: true, force: true });
            await unlink(path.join(serviceMetaDir(), `${file}.meta.json`)).catch(() => {});
          } else if (fileStat.isFile()) {
            await unlink(filePath);
            await unlink(uploadMetadataPath(filePath)).catch(() => {});
          }
          logger.debug({ file }, 'Cleaned up expired upload');
        }
      } catch { /* ignore individual file errors */ }
    }
  } catch { /* upload dir may not exist yet */ }
  }

  // Reclaim expired sidecars in service metadata directory
  try {
    const metaFiles = await readdir(serviceMetaDir());
    for (const metaFile of metaFiles) {
      try {
        const metaPath = path.join(serviceMetaDir(), metaFile);
        const metaStat = await lstat(metaPath);
        if (metaStat.isSymbolicLink() || !metaStat.isFile()) continue;
        if (now - metaStat.mtimeMs > FILE_TRANSFER_LIMITS.TEMP_TTL_MS) {
          await unlink(metaPath).catch(() => {});
        }
      } catch { /* ignore */ }
    }
  } catch { /* service meta dir may not exist yet */ }
}

/** Run periodic cleanup. Call from daemon startup. */
export function startCleanupTimer(): ReturnType<typeof setInterval> {
  // Run cleanup every hour
  return setInterval(() => {
    cleanupExpiredUploads().catch((err) =>
      logger.error({ err }, 'Upload cleanup failed'),
    );
  }, 60 * 60 * 1000);
}
