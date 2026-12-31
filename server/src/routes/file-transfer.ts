import { sniffAttachmentFileMime as sniffStagedUploadMime } from '../../../shared/attachment-mime-file.js';
import {
  FILE_RELAY_MODE,
  R2_RELAY_API,
  R2_RELAY_MSG,
  R2_RELAY_CAPABILITY,
  R2_RELAY_LIMITS,
  R2_RELAY_PHASE,
  R2_RELAY_ERROR,
  R2_RELAY_UPLOAD_MODE,
  computeR2MultipartPartSize,
  expectedR2PartSize,
  createR2Progress,
} from '../../../shared/r2-relay.js';
import {
  r2RelayConfig,
  r2StagingKey,
  presignR2,
  presignR2PartUpload,
  r2Request,
  createR2MultipartUpload,
  listR2MultipartParts,
  completeR2MultipartUpload,
  abortR2MultipartUpload,
  type R2MultipartPartInfo,
} from '../services/r2-relay.js';
/**
 * File transfer routes: upload and download via HTTP, relayed to daemon over WS.
 */
import { isUserActive } from '../security/user-status.js';
import { AUTH_ERROR_CODES } from '../../../shared/auth-error-codes.js';
import { AUTH_IDENTITY_ERRORS } from '../../../shared/auth-identity.js';
import { ACCEPT_ENCODING_HEADER } from '../../../shared/http-header-names.js';
import { NODE_ROLE } from '../../../shared/remote-exec.js';
import { Hono, type Context } from 'hono';
import { isHttpFileRelayEnabled, type Env } from '../env.js';
import { requireAuth, resolveAuthOutcomeFresh } from '../security/authorization.js';
import { isRequestAccountWebSessionRevoked } from '../services/remote-desktop-account-auth.js';
import { resolveHttpShareAccess, resolveHttpShareAccessForCoveredSession, resolveServerMemberAccessOrShareDeny } from './share-http-auth.js';
import { shareTargetFromSessionName } from '../db/tab-sharing.js';
import { WsBridge } from '../ws/bridge.js';
import { daemonPodRebalancer } from '../ws/daemon-pod-rebalance.js';
import { randomHex } from '../security/crypto.js';
import {
  FILE_TRANSFER_LIMITS,
  fileTransferStagedUploadTtlMs,
  fileTransferUploadTimeoutMs,
  fileTransferLegacyFilename,
  FILE_TRANSFER_DIRECTORY_CAPABILITY,
  FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY,
  FILE_TRANSFER_UPLOAD_ERROR_CODE,
  FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
  FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
  FILE_TRANSFER_SHARED_ACTOR_CAPABILITY,
  FILE_TRANSFER_HTTP_HEADER,
  FILE_TRANSFER_RELAY_HEADER,
  FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD,
  FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR,
  FILE_TRANSFER_HTTP_RELAY_ERROR,
  FILE_TRANSFER_DOWNLOAD_RESUME,
  formatFileTransferContentRange,
  parseFileTransferRangeRequest,
  FILE_TRANSFER_DELETE_ERROR,
  FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
  FILE_TRANSFER_PATH_MAX_BYTES,
  FILE_TRANSFER_MSG,
  isOpaqueAttachmentId,
  MACOS_OPEN_FULL_DISK_ACCESS_ERROR,
  validateFileDeleteRequest,
  validateFileDirectoryListRequest,
  validateFilePathHandleRequest,
  validateFileTransferSourceIdentity,
  validateMacosOpenFullDiskAccessRequest,
} from '../../../shared/transport/file-transfer.js';
import {
  DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
  isDirectFileTransferClientUploadId,
} from '../../../shared/direct-file-transfer.js';
import {
  MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY,
  MACHINE_DIRECT_FILE_FETCH_CAPABILITY,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  refreshMachineDirectUploadAuthority,
  refreshMachineDirectFetchAuthority,
  validateMachineDirectFetchRequest,
  validateMachineDirectUploadRequest,
} from '../../../shared/machine-direct-file-transfer.js';
import {
  resolveControlledMachineOperatorAccess,
} from '../share/machine-access.js';
import { describeActionPayload, gateMachineAction } from '../security/machine-action-gate.js';
import { recordMachineActionAuthorized } from '../security/machine-exec-audit.js';
import { MACHINE_ACTION, MACHINE_ACTION_RATE_LIMIT, MACHINE_DENIAL_REASON, MACHINE_INTERACTIVE_SOURCE, evaluateMachineAction, type MachineAction } from '../../../shared/machine-access-policy.js';
import { admitMachineAction, type MachineActionAdmissionInput } from '../share/shared-machine-authority.js';
import { resolveDaemonCallerAuthority } from '../security/daemon-scope.js';
import { AUTHORITY_DENIAL_HEADER, SHARED_MACHINE_AUTHORITY_HEADER, TURN_AUTHORITY_INVALIDATED_REASON } from '../../../shared/shared-machine-authority.js';
import { sanitizeUploadFilename } from '../../../shared/upload-filename.js';
import { FS_GENERIC_ERROR_CODES } from '../../../shared/fs-error-codes.js';
import { type EffectiveCoverage, type SharedActorEnvelope } from '../../../shared/tab-sharing.js';
import type {
  AttachmentRef,
  FileDownloadRequest,
  FileDownloadStreamRequest,
  FilePathHandleRequest,
  FileDirectoryListRequest,
  FileDeleteRequest,
  FileUploadFetchRequest,
  FileUploadRequest,
} from '../../../shared/transport/file-transfer.js';
import logger from '../util/logger.js';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, webcrypto } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PayloadTooLargeError } from '../util/bounded-stream.js';
import { attachmentContentDisposition, resolveAttachmentDelivery } from '../../../shared/attachment-delivery.js';

type FileTransferEnv = { Bindings: Env; Variables: { userId: string; role: string } };
export const fileTransferRoutes = new Hono<FileTransferEnv>();

// ── Native download tokens (in-memory, 15min expiry) ─────────────────────────
// Allows native apps to open download URLs in a system browser/download manager
// without needing auth cookies. Android download handoff may request the same
// URL more than once, so tokens are resource-bound and short-lived with a small
// use budget instead of being consumed on the first GET.
const DOWNLOAD_TOKEN_MAX_USES = FILE_TRANSFER_DOWNLOAD_RESUME.TOKEN_MAX_USES;
const MULTIPART_UPLOAD_OVERHEAD_BYTES = 1024 * 1024;
const STAGED_UPLOAD_PREFIX = 'imcodes-staged-upload-';
const STAGED_UPLOAD_FETCH_CLEANUP_GRACE_MS = 30_000;
const UPLOAD_PROGRESS_STREAM_MIME = 'application/x-ndjson';
const STAGED_DOWNLOAD_TTL_MS = FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS;
const MACHINE_FILE_HANDLE_BODY_MAX_BYTES = FILE_TRANSFER_PATH_MAX_BYTES + 1024;
type ControlledFileAdmission = Omit<MachineActionAdmissionInput, 'now' | 'signingKey'>;
const downloadTokens = new Map<string, {
  serverId: string;
  attachmentId: string;
  userId: string;
  expiresAt: number;
  remainingUses: number;
  sessionName?: string;
  sharedActor?: SharedActorEnvelope;
  controlledAdmission?: ControlledFileAdmission;
}>();
const stagedUploads = new Map<string, {
  serverId: string;
  controlledAccessUserId?: string;
  /** The shared-session participant behind the owner's agent: their own access is re-read with the owner's. */
  controlledActorUserId?: string;
  controlledAdmission?: ControlledFileAdmission;
  token: string;
  dir: string;
  filePath: string;
  size: number;
  mime?: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  deleteAfterFetchTimer?: ReturnType<typeof setTimeout>;
  preserveUntilExpires?: boolean;
}>();
const stagedDownloads = new Map<string, {
  serverId: string;
  controlledAccessUserId?: string;
  controlledActorUserId?: string;
  controlledAdmission?: ControlledFileAdmission;
  token: string;
  stream: PassThrough;
  ready: Promise<Record<string, unknown>>;
  resolveReady: (msg: Record<string, unknown>) => void;
  rejectReady: (err: Error) => void;
  readySettled: boolean;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  started: boolean;
  maxBytes?: number;
}>();

/** Every attachment download advertises resume support. */
function setAttachmentRangeHeaders(c: Context, offset: number, total: number | undefined): number {
  c.header(FILE_TRANSFER_HTTP_HEADER.ACCEPT_RANGES, 'bytes');
  if (offset > 0 && total !== undefined) {
    c.header(FILE_TRANSFER_HTTP_HEADER.CONTENT_RANGE, formatFileTransferContentRange(offset, total));
    return 206;
  }
  return 200;
}

function rangeNotSatisfiable(c: Context, total: number): Response {
  c.header(FILE_TRANSFER_HTTP_HEADER.CONTENT_RANGE, `bytes */${total}`);
  return c.json({ error: 'range_not_satisfiable' }, 416);
}

async function hasCurrentControlledStageAccess(
  db: Env['DB'],
  entry: { serverId: string; controlledAccessUserId?: string; controlledActorUserId?: string; controlledAdmission?: ControlledFileAdmission },
  signingKey: string,
): Promise<boolean> {
  if (entry.controlledAdmission) {
    if (entry.controlledAdmission.targetServerId !== entry.serverId) return false;
    return (await admitMachineAction(db, { ...entry.controlledAdmission, signingKey, now: Date.now() })).ok;
  }
  if (entry.controlledActorUserId) return false; // Unknown delegated provenance must never become an owner stage.
  if (!entry.controlledAccessUserId) return true;
  // A staged download is a file READ on the node: it keeps passing the execute rule (exec switch, owner / execute grant) until the end,
  // so the kill switch and a revoked grant stop a transfer that is already staged.
  const now = Date.now();
  const ownerAccess = await resolveControlledMachineOperatorAccess(db, entry.controlledAccessUserId, entry.serverId, now);
  if (!ownerAccess) return false;
  const access = ownerAccess;
  const decision = evaluateMachineAction({
    accessRole: access.access_role,
    accessSource: access.access_source,
    execGranted: access.exec_granted === true,
    execEnabled: access.exec_enabled === true,
    participantTurn: Boolean(entry.controlledActorUserId),
  }, MACHINE_ACTION.FILE_FETCH);
  return decision.allowed;
}

function settleStagedDownloadReady(downloadId: string, settle: (entry: NonNullable<ReturnType<typeof stagedDownloads.get>>) => void): void {
  const entry = stagedDownloads.get(downloadId);
  if (!entry || entry.readySettled) return;
  entry.readySettled = true;
  settle(entry);
}

function resolveStagedDownloadReady(downloadId: string, msg: Record<string, unknown>): void {
  settleStagedDownloadReady(downloadId, (entry) => entry.resolveReady(msg));
}

function rejectStagedDownloadReady(downloadId: string, err: Error): void {
  settleStagedDownloadReady(downloadId, (entry) => entry.rejectReady(err));
}

function waitForStagedDownloadReady(entry: { ready: Promise<Record<string, unknown>> }): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('download_stream_not_ready')), FILE_TRANSFER_LIMITS.DOWNLOAD_STREAM_READY_TIMEOUT_MS);
    timer.unref?.();
    entry.ready.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function decodeRelayFilename(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function deleteStagedDownload(downloadId: string, err?: Error): void {
  const entry = stagedDownloads.get(downloadId);
  if (!entry) return;
  stagedDownloads.delete(downloadId);
  clearTimeout(entry.timer);
  if (!entry.readySettled) {
    entry.readySettled = true;
    entry.rejectReady(err ?? new Error('download_stream_closed'));
  }
  if (err) {
    entry.stream.destroy(err);
  } else if (!entry.stream.destroyed) {
    entry.stream.end();
  }
}

function deleteStagedUpload(uploadId: string): void {
  const entry = stagedUploads.get(uploadId);
  if (!entry) return;
  stagedUploads.delete(uploadId);
  clearTimeout(entry.timer);
  if (entry.deleteAfterFetchTimer) clearTimeout(entry.deleteAfterFetchTimer);
  void rm(entry.dir, { recursive: true, force: true }).catch((err) => {
    logger.warn({ uploadId, err }, 'Failed to clean staged upload');
  });
}

function scheduleStagedUploadFetchCleanup(uploadId: string): void {
  const entry = stagedUploads.get(uploadId);
  if (!entry || entry.deleteAfterFetchTimer) return;
  if (entry.preserveUntilExpires) return;
  entry.deleteAfterFetchTimer = setTimeout(
    () => deleteStagedUpload(uploadId),
    STAGED_UPLOAD_FETCH_CLEANUP_GRACE_MS,
  );
  entry.deleteAfterFetchTimer.unref?.();
}

async function persistStagedUpload(file: File, filePath: string): Promise<number> {
  await pipeline(
    Readable.fromWeb(file.stream() as never),
    createWriteStream(filePath),
  );
  const fileStat = await stat(filePath);
  return fileStat.size;
}

type ResumableBrowserUploadMeta = {
  version: 1;
  serverId: string;
  userId: string;
  clientUploadId: string;
  filename: string;
  originalName: string;
  mime?: string;
  destinationDirectory?: string;
  totalSize: number;
  lastModified: number;
  expiresAt: number;
  chunkSha256: Record<string, string>;
};

const resumableUploadLocks = new Map<string, Promise<void>>();
let lastResumableUploadSweepAt = 0;

async function sweepExpiredResumableUploads(now = Date.now()): Promise<void> {
  if (now - lastResumableUploadSweepAt < 60 * 60 * 1000) return;
  lastResumableUploadSweepAt = now;
  const names = await readdir(tmpdir()).catch(() => []);
  const prefix = `${STAGED_UPLOAD_PREFIX}resume-`;
  await Promise.all(names.filter((name) => name.startsWith(prefix)).slice(0, 64).map(async (name) => {
    const dir = path.join(tmpdir(), name);
    const metaPath = path.join(dir, 'upload.json');
    const expiresAt = await readFile(metaPath, 'utf8')
      .then((raw) => (JSON.parse(raw) as { expiresAt?: unknown }).expiresAt)
      .catch(() => undefined);
    const fallbackExpiry = await stat(dir).then((entry) => entry.mtimeMs + fileTransferStagedUploadTtlMs()).catch(() => 0);
    if ((typeof expiresAt === 'number' ? expiresAt : fallbackExpiry) < now) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }));
}

async function withResumableUploadLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const prior = resumableUploadLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const queued = prior.then(() => current);
  resumableUploadLocks.set(key, queued);
  await prior;
  try {
    return await action();
  } finally {
    release();
    if (resumableUploadLocks.get(key) === queued) resumableUploadLocks.delete(key);
  }
}

function resumableUploadPaths(serverId: string, userId: string, clientUploadId: string): {
  key: string;
  dir: string;
  filePath: string;
  metaPath: string;
} {
  const key = createHash('sha256').update(`${serverId}\0${userId}\0${clientUploadId}`).digest('hex');
  const dir = path.join(tmpdir(), `${STAGED_UPLOAD_PREFIX}resume-${key}`);
  return { key, dir, filePath: path.join(dir, 'upload.part'), metaPath: path.join(dir, 'upload.json') };
}

async function writeResumableUploadMeta(metaPath: string, meta: ResumableBrowserUploadMeta): Promise<void> {
  const temporary = `${metaPath}.${randomHex(8)}.tmp`;
  await writeFile(temporary, JSON.stringify(meta), { mode: 0o600 });
  await rename(temporary, metaPath);
}

async function sha256HexAsync(bytes: Uint8Array): Promise<string> {
  const normalized = bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
  const digest = await webcrypto.subtle.digest('SHA-256', normalized);
  return Buffer.from(digest).toString('hex');
}

async function hashExistingRange(filePath: string, offset: number, length: number): Promise<string> {
  const handle = await open(filePath, 'r');
  try {
    const bytes = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
      const result = await handle.read(bytes, read, length - read, offset + read);
      if (result.bytesRead <= 0) throw new Error('upload_state_short_read');
      read += result.bytesRead;
    }
    return sha256HexAsync(bytes);
  } finally {
    await handle.close();
  }
}

async function acceptResumableBrowserChunk(params: {
  serverId: string;
  userId: string;
  clientUploadId: string;
  chunk: File;
  offset: number;
  totalSize: number;
  originalName: string;
  lastModified: number;
  destinationDirectory?: string;
  revalidate?: () => Promise<boolean>;
}): Promise<{
  complete: boolean;
  committedBytes: number;
  dir: string;
  filePath: string;
  filename: string;
  mime?: string;
}> {
  const paths = resumableUploadPaths(params.serverId, params.userId, params.clientUploadId);
  await sweepExpiredResumableUploads();
  return withResumableUploadLock(paths.key, async () => {
    if (params.revalidate && !await params.revalidate()) throw new Error('target_forbidden');
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    let meta: ResumableBrowserUploadMeta | null = null;
    try {
      meta = JSON.parse(await readFile(paths.metaPath, 'utf8')) as ResumableBrowserUploadMeta;
    } catch { /* first chunk */ }
    if (!meta) {
      if (params.offset !== 0) throw Object.assign(new Error('upload_offset_mismatch'), { committedBytes: 0 });
      meta = {
        version: 1,
        serverId: params.serverId,
        userId: params.userId,
        clientUploadId: params.clientUploadId,
        // The daemon owns the durable layout. This is the stable attachment
        // id; the original name is carried separately and sanitized there.
        filename: randomHex(16),
        originalName: params.originalName,
        ...(params.chunk.type ? { mime: params.chunk.type } : {}),
        ...(params.destinationDirectory ? { destinationDirectory: params.destinationDirectory } : {}),
        totalSize: params.totalSize,
        lastModified: params.lastModified,
        expiresAt: Date.now() + fileTransferStagedUploadTtlMs(params.totalSize),
        chunkSha256: {},
      };
      await writeFile(paths.filePath, new Uint8Array(0), { flag: 'wx', mode: 0o600 }).catch(async (error) => {
        const existing = await stat(paths.filePath).catch(() => null);
        if (!existing) throw error;
      });
      await writeResumableUploadMeta(paths.metaPath, meta);
    }
    if (meta.version !== 1
      || meta.serverId !== params.serverId
      || meta.userId !== params.userId
      || meta.clientUploadId !== params.clientUploadId
      || meta.originalName !== params.originalName
      || meta.totalSize !== params.totalSize
      || meta.lastModified !== params.lastModified
      || (meta.mime ?? '') !== (params.chunk.type || '')
      || (meta.destinationDirectory ?? '') !== (params.destinationDirectory ?? '')) {
      throw new Error(FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.IDENTITY_MISMATCH);
    }
    if (Date.now() > meta.expiresAt) {
      await rm(paths.dir, { recursive: true, force: true });
      throw new Error(FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.EXPIRED);
    }
    const committedBytes = await stat(paths.filePath).then((entry) => entry.size);
    if (committedBytes > meta.totalSize) throw new Error('upload_state_invalid');
    if (params.offset > committedBytes) {
      throw Object.assign(new Error('upload_offset_mismatch'), { committedBytes });
    }
    const chunkBytes = Buffer.from(await params.chunk.arrayBuffer());
    if (params.revalidate && !await params.revalidate()) throw new Error('target_forbidden');
    const chunkHash = await sha256HexAsync(chunkBytes);
    if (params.offset < committedBytes) {
      if (params.offset + chunkBytes.length > committedBytes) {
        throw Object.assign(new Error('upload_offset_mismatch'), { committedBytes });
      }
      const knownHash = meta.chunkSha256[String(params.offset)]
        ?? await hashExistingRange(paths.filePath, params.offset, chunkBytes.length);
      if (knownHash !== chunkHash) throw new Error(FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.CONTENT_MISMATCH);
      return {
        complete: committedBytes === meta.totalSize,
        committedBytes,
        dir: paths.dir,
        filePath: paths.filePath,
        filename: meta.filename,
        ...(meta.mime ? { mime: meta.mime } : {}),
      };
    }
    if (committedBytes + chunkBytes.length > meta.totalSize) throw new Error('upload_size_mismatch');
    await appendFile(paths.filePath, chunkBytes);
    const nextCommitted = committedBytes + chunkBytes.length;
    meta.chunkSha256[String(params.offset)] = chunkHash;
    meta.expiresAt = Date.now() + fileTransferStagedUploadTtlMs(meta.totalSize);
    await writeResumableUploadMeta(paths.metaPath, meta);
    return {
      complete: nextCommitted === meta.totalSize,
      committedBytes: nextCommitted,
      dir: paths.dir,
      filePath: paths.filePath,
      filename: meta.filename,
      ...(meta.mime ? { mime: meta.mime } : {}),
    };
  });
}

function buildRelayUrl(requestUrl: string, configuredServerUrl: string | undefined): URL {
  return configuredServerUrl?.trim() ? new URL(configuredServerUrl) : new URL(requestUrl);
}

function buildStagedUploadUrl(requestUrl: string, configuredServerUrl: string | undefined, serverId: string, uploadId: string, token: string): string {
  const url = buildRelayUrl(requestUrl, configuredServerUrl);
  url.pathname = `/api/server/${encodeURIComponent(serverId)}/upload-staged/${encodeURIComponent(uploadId)}`;
  url.search = `token=${encodeURIComponent(token)}`;
  return url.toString();
}

function buildStagedDownloadUrl(requestUrl: string, configuredServerUrl: string | undefined, serverId: string, downloadId: string, token: string): string {
  const url = buildRelayUrl(requestUrl, configuredServerUrl);
  url.pathname = `/api/server/${encodeURIComponent(serverId)}/download-staged/${encodeURIComponent(downloadId)}`;
  url.search = `token=${encodeURIComponent(token)}`;
  return url.toString();
}

/**
 * The ONE place a download response gets its type, disposition and security headers (shared/attachment-delivery.ts): both the inline
 * base64 path and the streaming relay go through it, so no download can be served inline as a document on the app origin.
 */
function setAttachmentDeliveryHeaders(c: Context, claimedMime: string | undefined, filename: string): void {
  const delivery = resolveAttachmentDelivery(claimedMime);
  c.header('Content-Type', delivery.contentType);
  c.header('Content-Disposition', attachmentContentDisposition(delivery.disposition, filename));
  for (const [name, value] of Object.entries(delivery.securityHeaders)) c.header(name, value);
}


/**
 * Send a `file.download_done` (base64 inline) daemon result to the browser as a
 * binary attachment response. Shared by the inline small-file fast path, the
 * legacy (no-stream-capability) path, and the relay-failure fallback — repo
 * rule: never copy code.
 */
function respondBase64Download(
  c: Context,
  result: Record<string, unknown>,
  attachmentId: string,
  offset = 0,
): Response {
  const whole = Buffer.from(result.content as string, 'base64');
  // A resumed request against the inline/base64 paths: the whole file is here,
  // so serve just the missing tail.
  if (offset > 0 && offset >= whole.length) return rangeNotSatisfiable(c, whole.length);
  const content = offset > 0 ? whole.subarray(offset) : whole;
  const filename = (result.filename as string) || attachmentId;
  const status = setAttachmentRangeHeaders(c, offset, whole.length);
  setAttachmentDeliveryHeaders(c, result.mime as string | undefined, filename);
  c.header('Content-Length', String(content.length));
  return c.body(content, status as 200 | 206);
}

/**
 * One streaming-relay download attempt. Stages a sink, asks the daemon to stream
 * to it, and waits up to DOWNLOAD_STREAM_READY_TIMEOUT_MS for bytes to START
 * flowing. Returns a terminal `{ kind: 'done', response }` for a delivered
 * stream, an inline small-file reply, or a genuine missing/expired handle
 * (404/410). Returns `{ kind: 'retry' }` when the relay errored or did not begin
 * delivering in time — the caller retries (a fresh attempt can recover a wedged
 * PUT) and ultimately falls back to base64. A ready relay still returns as soon
 * as the first byte lands, so this never waits longer than necessary.
 */
async function attemptStreamedDownload(
  c: Context,
  bridge: ReturnType<typeof WsBridge.get>,
  serverId: string,
  attachmentId: string,
  controlledAccessUserId?: string,
  controlledActorUserId?: string,
  offset = 0,
  gate?: Extract<ControlledTargetGate, { ok: true }>,
  sharedActor?: SharedActorEnvelope,
): Promise<{ kind: 'done'; response: Response } | { kind: 'retry' }> {
  const downloadId = randomHex(16);
  const token = randomHex(32);
  const stream = new PassThrough();
  // Guard against an uncaught 'error' if the sink is destroyed while still
  // unconsumed (relay failure / timeout before we hand it to the Response).
  stream.on('error', () => {});
  const timer = setTimeout(() => {
    deleteStagedDownload(downloadId, new Error('download_timeout'));
  }, STAGED_DOWNLOAD_TTL_MS);
  timer.unref?.();
  let resolveReady!: (msg: Record<string, unknown>) => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  stagedDownloads.set(downloadId, {
    serverId,
    ...(controlledAccessUserId ? { controlledAccessUserId } : {}),
    ...(controlledActorUserId ? { controlledActorUserId } : {}),
    ...(gate?.admission ? { controlledAdmission: gate.admission } : {}),
    token,
    stream,
    ready,
    resolveReady,
    rejectReady,
    readySettled: false,
    expiresAt: Date.now() + STAGED_DOWNLOAD_TTL_MS,
    timer,
    started: false,
  });

  const streamMsg: FileDownloadStreamRequest = {
    type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
    downloadId,
    attachmentId,
    uploadUrl: buildStagedDownloadUrl(c.req.url, c.env.SERVER_URL, serverId, downloadId, token),
    ...(offset > 0 ? { offset } : {}),
    ...(sharedActor ? { sharedActor } : {}),
  };
  void sendControlledFileRequest(c, gate ?? { ok: true, bridge, controlled: false },
    downloadId,
    streamMsg as unknown as Record<string, unknown>,
    FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
  ).then((result) => {
    // Settle readiness from the WS ack only for an explicit error or an inline
    // reply. A success/READY ack is premature (bytes aren't flowing yet) — the
    // download-staged PUT handler settles the streaming success case.
    const resultType = result && (result as { type?: string }).type;
    if (resultType === 'file.download_error' || resultType === 'file.download_done') {
      resolveStagedDownloadReady(downloadId, result as Record<string, unknown>);
    }
  }).catch((err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    rejectStagedDownloadReady(downloadId, error);
    deleteStagedDownload(downloadId, error);
  });

  const entry = stagedDownloads.get(downloadId);
  if (!entry) return { kind: 'retry' };
  try {
    const result = await waitForStagedDownloadReady(entry);

    if (result.type === 'file.download_error') {
      const errMsg = result.message as string;
      deleteStagedDownload(downloadId, new Error(String(errMsg ?? 'download_failed')));
      // Genuine missing/expired handle is terminal (base64 would fail too).
      if (errMsg === 'not_found') return { kind: 'done', response: c.json({ error: 'not_found' }, 404) };
      if (errMsg === 'expired') return { kind: 'done', response: c.json({ error: 'handle_expired' }, 410) };
      if (errMsg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
        return { kind: 'done', response: c.json({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }, 403) };
      }
      return { kind: 'retry' }; // relay/transport error → retry, then base64
    }

    if (result.type === 'file.download_done') {
      // Small file returned inline — no relay/PassThrough involved.
      deleteStagedDownload(downloadId);
      return { kind: 'done', response: respondBase64Download(c, result, attachmentId, offset) };
    }

    const filename = (result.filename as string) || attachmentId;
    const size = typeof result.size === 'number' && Number.isFinite(result.size) && result.size >= 0
      ? Math.trunc(result.size)
      : undefined;
    // The node says where its body starts (the relay PUT's offset header); it
    // must be exactly what was asked for.
    const servedOffset = typeof result.offset === 'number' ? result.offset : 0;
    if (servedOffset !== offset || (offset > 0 && size === undefined)) {
      deleteStagedDownload(downloadId, new Error('download_offset_mismatch'));
      return { kind: 'retry' };
    }
    const status = setAttachmentRangeHeaders(c, offset, size === undefined ? undefined : offset + size);
    setAttachmentDeliveryHeaders(c, result.mime as string | undefined, filename);
    if (size !== undefined) c.header('Content-Length', String(size));
    c.header('Cache-Control', 'no-store');
    return {
      kind: 'done',
      response: new Response(Readable.toWeb(stream) as ReadableStream, { status, headers: c.res.headers }),
    };
  } catch (error) {
    if (error instanceof Error && ['target_forbidden', 'authorization_revoked', TURN_AUTHORITY_INVALIDATED_REASON].includes(error.message)) {
      deleteStagedDownload(downloadId, error);
      return {
        kind: 'done',
        response: error.message === TURN_AUTHORITY_INVALIDATED_REASON
          ? controlledFileAccessFailureResponse(c, TURN_AUTHORITY_INVALIDATED_REASON)
          : c.json({ error: 'forbidden' }, 403),
      };
    }
    // Did not start delivering in time — retry / fall back.
    deleteStagedDownload(downloadId, new Error('download_stream_not_ready'));
    return { kind: 'retry' };
  }
}

function wantsUploadProgressStream(accept: string | undefined): boolean {
  return (accept ?? '').split(',').some((part) => part.trim().toLowerCase().startsWith(UPLOAD_PROGRESS_STREAM_MIME));
}

function jsonLine(payload: unknown): string {
  return `${JSON.stringify(payload)}\n`;
}

// Token-auth middleware for download endpoint only — scoped to upload/download paths
// to avoid shadowing other sub-apps mounted at the same /api/server prefix.
const authMiddleware = requireAuth();

fileTransferRoutes.use('/:id/upload', authMiddleware);
fileTransferRoutes.use('/:id/machine-file-handle', authMiddleware);
fileTransferRoutes.use('/:id/machine-file-list', authMiddleware);
fileTransferRoutes.use('/:id/macos-open-full-disk-access', authMiddleware);
fileTransferRoutes.use('/:id/machine-direct-upload', authMiddleware);
fileTransferRoutes.use('/:id/machine-direct-fetch', authMiddleware);
fileTransferRoutes.use('/:id/uploads/:attachmentId/download-token', authMiddleware);
fileTransferRoutes.use('/:id/uploads/:attachmentId', authMiddleware);
fileTransferRoutes.use('/:id/uploads/:attachmentId/download', async (c, next) => {
  // Token-based auth bypass for native downloads (system browser has no app auth)
  const token = c.req.query('token');
  if (token && c.req.method === 'GET') {
    const entry = downloadTokens.get(token);
    if (!entry || Date.now() > entry.expiresAt) {
      downloadTokens.delete(token ?? '');
      return c.json({ error: 'invalid_or_expired_token' }, 401);
    }
    const serverId = c.req.param('id')!;
    const attachmentId = c.req.param('attachmentId')!;
    if (entry.serverId !== serverId || entry.attachmentId !== attachmentId) {
      return c.json({ error: 'token_resource_mismatch' }, 403);
    }
    // The token stands in for its issuer's login: a user disabled since it was issued downloads nothing (security/user-status.ts).
    if (!await isUserActive(c.env.DB, entry.userId)) {
      downloadTokens.delete(token);
      return c.json({ error: AUTH_ERROR_CODES.ACCOUNT_DISABLED }, 403);
    }
    entry.remainingUses -= 1;
    if (entry.remainingUses <= 0) downloadTokens.delete(token);
    c.set('userId' as never, entry.userId as never);
    c.set('tokenServerId' as never, entry.serverId as never);
    c.set('tokenAttachmentId' as never, entry.attachmentId as never);
    if (entry.sessionName) c.set('tokenSessionName' as never, entry.sessionName as never);
    if (entry.sharedActor) c.set('tokenSharedActor' as never, entry.sharedActor as never);
    if (entry.controlledAdmission) c.set('controlledTokenAdmission' as never, entry.controlledAdmission as never);
    return next();
  }
  // No token — fall back to cookie/bearer auth
  return (authMiddleware as any)(c, next);
});

type ControlledTargetGate =
  | { ok: true; bridge: ReturnType<typeof WsBridge.get>; controlled: boolean; daemonGeneration?: number; delegatedActorUserId?: string; admission?: ControlledFileAdmission; accessSource?: string | null }
  | { ok: false; reason: 'scoped_auth' | typeof TURN_AUTHORITY_INVALIDATED_REASON | 'target_forbidden' | 'exec_disabled' | 'daemon_offline' | 'capability_unavailable' | 'rate_limited' };

/**
 * What each file capability DOES on the node. All file operations (fetch/send/handle and directory listing) are
 * EXECUTE-class and require an owner or effective participant with the node's exec switch ON. A capability nobody mapped is treated as a write.
 */
const FILE_CAPABILITY_ACTION: Readonly<Record<string, MachineAction>> = {
  [FILE_TRANSFER_PATH_HANDLE_CAPABILITY]: MACHINE_ACTION.FILE_FETCH,
  [FILE_TRANSFER_DIRECTORY_CAPABILITY]: MACHINE_ACTION.FILE_LIST,
  [MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY]: MACHINE_ACTION.FILE_SEND,
  [MACHINE_DIRECT_FILE_FETCH_CAPABILITY]: MACHINE_ACTION.FILE_FETCH,
  [FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY]: MACHINE_ACTION.FILE_SEND,
  [FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY]: MACHINE_ACTION.FILE_FETCH,
};

async function authorizeControlledFileTarget(
  c: Context,
  serverId: string,
  capability: string,
  requireControlled: boolean,
  allowInteractiveUser = false,
): Promise<ControlledTargetGate> {
  const target = await c.env.DB.queryOne(
    'SELECT user_id, node_role, exec_enabled, revoked_at FROM servers WHERE id = $1',
    [serverId],
  ) as {
    user_id: string;
    node_role: string | null;
    exec_enabled: boolean;
    revoked_at: number | null;
  } | null;
  const controlled = target?.node_role === 'controlled';
  if (!target || (requireControlled && !controlled)) return { ok: false, reason: 'target_forbidden' };

  const bridge = WsBridge.get(serverId);
  if (!controlled) return { ok: true, bridge, controlled: false };

  const userId = c.get('userId' as never) as string;
  const nodeRole = c.get('nodeRole' as never) as string | undefined;
  const sourceServerId = c.get('authServerId' as never) as string | undefined;
  const authenticatedFullDaemon = nodeRole === 'full'
    && typeof sourceServerId === 'string'
    && sourceServerId !== serverId;
  const authenticatedInteractiveUser = allowInteractiveUser
    && nodeRole === undefined
    && sourceServerId === undefined;
  if (!authenticatedFullDaemon && !authenticatedInteractiveUser) {
    return { ok: false, reason: 'scoped_auth' };
  }
  const now = Date.now();
  const action = FILE_CAPABILITY_ACTION[capability] ?? MACHINE_ACTION.FILE_SEND;
  // One admission for both callers: a FULL daemon (possibly carrying a share participant's turn authority) or the signed-in user's own
  // browser. Execute rule, audit (refusals too) and rate limit are the same for both.
  const tokenAdmission = c.get('controlledTokenAdmission' as never) as ControlledFileAdmission | undefined;
  if (tokenAdmission && (tokenAdmission.targetServerId !== serverId || tokenAdmission.sourceOwnerUserId !== userId)) {
    return { ok: false, reason: 'target_forbidden' };
  }
  const admission: ControlledFileAdmission = tokenAdmission ? { ...tokenAdmission, action } : {
    token: authenticatedFullDaemon ? c.req.header(SHARED_MACHINE_AUTHORITY_HEADER) : undefined,
    authenticatedSourceServerId: authenticatedFullDaemon ? sourceServerId! : '',
    sourceOwnerUserId: userId, targetServerId: serverId, action,
  };
  const gate = await gateMachineAction(c.env.DB, {
    ...admission, signingKey: c.env.JWT_SIGNING_KEY, now,
    payload: describeActionPayload(`${action}:${capability}`),
  });
  if (!gate.ok) {
    return {
      ok: false,
      reason: gate.status === 429
        ? 'rate_limited'
        : gate.wireReason === 'exec_disabled'
          ? 'exec_disabled'
          : gate.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED
            ? TURN_AUTHORITY_INVALIDATED_REASON
            : 'target_forbidden',
    };
  }
  const operational = gate.admission;
  // Recorded before the transfer starts, fail closed: a file operation that cannot be audited does not start.
  try {
    await recordMachineActionAuthorized(c.env.DB, {
      correlationId: randomHex(16),
      userId,
      sourceServerId: authenticatedFullDaemon ? sourceServerId! : MACHINE_INTERACTIVE_SOURCE,
      targetServerId: serverId,
      ...describeActionPayload(`${action}:${capability}`),
      shell: action,
      now,
      action,
      ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
      accessSource: operational.target.access_source,
    });
  } catch (err) {
    logger.error({ serverId, action, err }, 'Refusing a machine file operation — durable audit could not be persisted');
    return { ok: false, reason: 'daemon_offline' };
  }
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return { ok: false, reason: 'daemon_offline' };
  }
  // Capture the exact socket generation synchronously with the capability
  // observation. Callers can spend time reading/validating request bodies, but
  // must never dispatch the authorized command to a replacement generation.
  const daemonGeneration = bridge.daemonConnectionGeneration();
  if (!bridge.hasDaemonCapability(capability)) return { ok: false, reason: 'capability_unavailable' };
  return {
    ok: true, bridge, controlled: true, daemonGeneration, admission, accessSource: operational.target.access_source,
    ...(operational.delegatedActorUserId ? { delegatedActorUserId: operational.delegatedActorUserId } : {}),
  };
}

async function currentControlledFileAccessFailure(
  c: Context,
  gate: Extract<ControlledTargetGate, { ok: true }>,
): Promise<'target_forbidden' | typeof TURN_AUTHORITY_INVALIDATED_REASON | null> {
  if (!gate.controlled) return null;
  if (!gate.admission) return 'target_forbidden';
  const admission = await admitMachineAction(c.env.DB, { ...gate.admission, signingKey: c.env.JWT_SIGNING_KEY, now: Date.now() });
  if (admission.ok) return null;
  return admission.reason === MACHINE_DENIAL_REASON.TURN_AUTHORITY_INVALIDATED
    ? TURN_AUTHORITY_INVALIDATED_REASON
    : 'target_forbidden';
}

async function hasCurrentControlledFileAccess(c: Context, gate: Extract<ControlledTargetGate, { ok: true }>): Promise<boolean> {
  return (await currentControlledFileAccessFailure(c, gate)) === null;
}

function controlledFileAccessFailureResponse(
  c: Context,
  reason: 'target_forbidden' | typeof TURN_AUTHORITY_INVALIDATED_REASON,
): Response {
  return reason === TURN_AUTHORITY_INVALIDATED_REASON
    ? c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403)
    : c.json({ error: 'target_forbidden' }, 403);
}

function controlledFileThrownErrorResponse(
  c: Context,
  error: unknown,
  opts: {
    timeoutError?: string;
    offlineMatches?: readonly string[];
    extra403Code?: boolean;
  } = {},
): Response | null {
  const msg = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (opts.extra403Code && (msg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || code === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN)) {
    return c.json({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }, 403);
  }
  if (msg === TURN_AUTHORITY_INVALIDATED_REASON) return controlledFileAccessFailureResponse(c, TURN_AUTHORITY_INVALIDATED_REASON);
  if (msg === 'target_forbidden') return controlledFileAccessFailureResponse(c, 'target_forbidden');
  const offlineSet = opts.offlineMatches ?? ['daemon_offline', 'daemon_disconnected', 'daemon_generation_changed'];
  if (offlineSet.includes(msg)) return c.json({ error: 'daemon_offline' }, 503);
  if (msg === 'timeout') return c.json({ error: opts.timeoutError ?? 'timeout' }, 504);
  return null;
}

/** Recheck live resource/provenance after body staging, immediately before dispatch, and before consuming a device result. */
async function sendControlledFileRequest(
  c: Context, gate: Extract<ControlledTargetGate, { ok: true }>,
  ...args: Parameters<ReturnType<typeof WsBridge.get>['sendFileTransferRequest']>
): Promise<Record<string, unknown>> {
  const preFailure = await currentControlledFileAccessFailure(c, gate);
  if (preFailure) throw new Error(preFailure);
  const result = await (gate.controlled
    ? gate.bridge.sendFileTransferRequest(args[0], args[1], args[2], args[3], gate.daemonGeneration ?? args[4])
    : gate.bridge.sendFileTransferRequest(...args));
  const postFailure = await currentControlledFileAccessFailure(c, gate);
  if (postFailure) throw new Error(postFailure);
  return result;
}

// Actor-bound handle registrations are bounded and ephemeral, like the node's handles themselves.
// A share authorizes the resource, never somebody else's short-lived handle; legacy owner handles remain usable.
const controlledHandles = new Map<string, Map<string, number>>();
function controlledHandleActor(c: Context, gate: Extract<ControlledTargetGate, { ok: true }>): string {
  return gate.delegatedActorUserId ?? String(c.get('userId' as never));
}
function rememberControlledHandle(c: Context, gate: Extract<ControlledTargetGate, { ok: true }>, attachment: AttachmentRef): void {
  if (!gate.controlled) return;
  const key = JSON.stringify([attachment.serverId, attachment.id]);
  const actors = controlledHandles.get(key) ?? new Map<string, number>();
  actors.set(controlledHandleActor(c, gate), Date.now() + FILE_TRANSFER_LIMITS.HANDLE_TTL_MS);
  if (actors.size > 100) actors.delete(actors.keys().next().value!);
  controlledHandles.delete(key); controlledHandles.set(key, actors);
  if (controlledHandles.size > 10_000) controlledHandles.delete(controlledHandles.keys().next().value!);
}
function mayConsumeControlledHandle(c: Context, gate: Extract<ControlledTargetGate, { ok: true }>, serverId: string, attachmentId: string): boolean {
  if (!gate.controlled || (!gate.delegatedActorUserId && gate.accessSource === 'owner')) return true;
  const key = JSON.stringify([serverId, attachmentId]);
  const actors = controlledHandles.get(key);
  if (actors) {
    const expires = actors.get(controlledHandleActor(c, gate));
    return expires !== undefined && expires > Date.now();
  }
  return false;
}

function controlledTargetGateError(c: Context, reason: Exclude<ControlledTargetGate, { ok: true }>['reason']): Response {
  if (reason === 'rate_limited') {
    c.header('Retry-After', String(MACHINE_ACTION_RATE_LIMIT.WINDOW_MS / 1000));
    return c.json({ error: reason }, 429);
  }
  if (reason === 'daemon_offline') return c.json({ error: reason }, 503);
  if (reason === 'capability_unavailable') return c.json({ error: reason }, 409);
  if (reason === TURN_AUTHORITY_INVALIDATED_REASON) {
    return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
  }
  return c.json({ error: reason }, 403);
}

type SharedFileAccessMode = 'read' | 'write';

async function buildFileTransferSharedActor(
  db: Env['DB'],
  params: {
    userId: string;
    effectiveActorRole: 'participant' | 'viewer';
    coverage: EffectiveCoverage | null;
    target: { kind: 'server' | 'main' | 'subsession'; serverId: string; sessionName?: string };
  },
): Promise<SharedActorEnvelope> {
  const now = Date.now();
  const user = await db.queryOne<{ display_name: string | null; username: string | null }>(
    'SELECT display_name, username FROM users WHERE id = $1',
    [params.userId],
  ).catch(() => null);
  const snapshot: EffectiveCoverage = params.coverage ?? {
    target: params.target as EffectiveCoverage['target'],
    effectiveRole: params.effectiveActorRole,
    historyCutoffAt: now,
    authorizedAt: now,
    primaryShareId: 'http-share',
    coveringShareIds: ['http-share'],
    nextCoverageRecheckAt: null,
  };
  return {
    actorUserId: params.userId,
    actorDisplayName: user?.display_name ?? user?.username ?? params.userId,
    snapshot,
    primaryShareId: snapshot.primaryShareId ?? 'http-share',
    effectiveActorRole: params.effectiveActorRole,
    actionId: `file-transfer-${randomHex(8)}`,
    origin: snapshot.target?.kind === 'server' ? 'shared-server' : 'shared-tab',
    authorizedAt: snapshot.authorizedAt ?? now,
    queuedAt: now,
  };
}

function hasSharedActorCapability(bridge: ReturnType<typeof WsBridge.get>): boolean {
  return bridge.hasDaemonCapability?.(FILE_TRANSFER_SHARED_ACTOR_CAPABILITY) === true;
}

async function authorizeSessionFileAccess(
  c: Context,
  serverId: string,
  userId: string,
  mode: SharedFileAccessMode,
): Promise<{ ok: true; sessionName?: string; sharedActor?: SharedActorEnvelope } | { ok: false; reason: string; authorityInvalidated?: boolean }> {
  let effectiveUserId = userId;
  let pinnedSessionName: string | undefined;
  let forceParticipantShareOnly = false;
  if (c.get('authServerId' as never)) {
    const authority = await resolveDaemonCallerAuthority(c, {
      targetServerId: serverId,
      allowOwnerCrossServer: true,
    });
    if (!authority.ok) {
      return {
        ok: false,
        reason: authority.reason,
        ...(authority.authorityInvalidated ? { authorityInvalidated: true } : {}),
      };
    }
    effectiveUserId = authority.actorUserId;
    if (authority.kind === 'participant_daemon') {
      forceParticipantShareOnly = true;
      if (authority.claims.shareTarget.kind !== 'server') {
        pinnedSessionName = authority.claims.sessionName;
      }
    }
  }

  const member = forceParticipantShareOnly
    ? { ok: false as const, reason: 'share-participant-pinned' }
    : await resolveServerMemberAccessOrShareDeny(c.env.DB, { serverId, userId: effectiveUserId });
  const requestedSessionName = (
    pinnedSessionName
    ?? (c.get('tokenSessionName' as never) as string | undefined)
    ?? c.req.query('sessionName')
    ?? ''
  ).trim();
  if (member.ok) {
    return mode === 'read'
      ? { ok: true }
      : { ok: true, ...(requestedSessionName ? { sessionName: requestedSessionName } : {}) };
  }

  const sessionName = requestedSessionName;

  const serverAccess = await resolveHttpShareAccess(c.env.DB, {
    serverId,
    userId: effectiveUserId,
    target: { kind: 'server', serverId },
  });
  if (serverAccess.actor.kind === 'share') {
    if (mode === 'write' && serverAccess.actor.effectiveActorRole !== 'participant') {
      return { ok: false, reason: 'share-role-denied' };
    }
    const sharedActor = await buildFileTransferSharedActor(c.env.DB, {
      userId: effectiveUserId,
      effectiveActorRole: serverAccess.actor.effectiveActorRole === 'participant' ? 'participant' : 'viewer',
      coverage: serverAccess.actor.coverage,
      target: { kind: 'server', serverId },
    });
    return mode === 'read'
      ? { ok: true, sharedActor }
      : { ok: true, sessionName: sessionName || undefined, sharedActor };
  }

  const target = shareTargetFromSessionName(serverId, sessionName);
  if (!target) return { ok: false, reason: member.reason };

  const access = await resolveHttpShareAccessForCoveredSession(c.env.DB, {
    serverId,
    userId: effectiveUserId,
    target,
  });
  if (access.actor.kind !== 'share') return { ok: false, reason: member.reason };
  if (mode === 'write' && access.actor.effectiveActorRole !== 'participant') {
    return { ok: false, reason: 'share-role-denied' };
  }
  const sharedActor = await buildFileTransferSharedActor(c.env.DB, {
    userId: effectiveUserId,
    effectiveActorRole: access.actor.effectiveActorRole === 'participant' ? 'participant' : 'viewer',
    coverage: access.actor.coverage,
    target: { kind: 'main', serverId, sessionName },
  });
  return { ok: true, sessionName, sharedActor };
}

async function readBoundedJsonObject(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; tooLarge: boolean }> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, tooLarge: true };
  const reader = request.body?.getReader();
  if (!reader) return { ok: false, tooLarge: false };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
    const parsed = JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, tooLarge: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, tooLarge: false };
  }
}

// ── GET /api/server/:id/upload-staged/:uploadId ─────────────────────────────
// Token-authenticated, relay-local temporary object fetch for daemon uploads.
// Controlled-node stages also revalidate the issuing user's current grant
// before bytes leave the Server, so a queued token cannot outlive revocation.
// The token stays reusable for a short grace window after a successful read so
// daemon-side HTTP retries do not fail, then the staged object is removed.

fileTransferRoutes.get('/:id/upload-staged/:uploadId', async (c) => {
  const serverId = c.req.param('id')!;
  const uploadId = c.req.param('uploadId')!;
  const token = c.req.query('token') ?? '';
  const entry = stagedUploads.get(uploadId);
  if (!entry || entry.serverId !== serverId) return c.json({ error: 'not_found' }, 404);
  if (Date.now() > entry.expiresAt) {
    deleteStagedUpload(uploadId);
    return c.json({ error: 'expired' }, 410);
  }
  if (!token || token !== entry.token) return c.json({ error: 'forbidden' }, 403);
  const accessCurrent = await hasCurrentControlledStageAccess(c.env.DB, entry, c.env.JWT_SIGNING_KEY);
  if (stagedUploads.get(uploadId) !== entry) return c.json({ error: 'not_found' }, 404);
  if (!accessCurrent) {
    deleteStagedUpload(uploadId);
    return c.json({ error: 'forbidden' }, 403);
  }
  if (Date.now() > entry.expiresAt) {
    deleteStagedUpload(uploadId);
    return c.json({ error: 'expired' }, 410);
  }

  const offset = parseFileTransferRangeRequest(c.req.header(FILE_TRANSFER_HTTP_HEADER.RANGE)) ?? 0;
  if (offset >= entry.size && entry.size > 0) return rangeNotSatisfiable(c, entry.size);
  const fileStream = createReadStream(entry.filePath, offset > 0 ? { start: offset } : undefined);
  fileStream.once('end', () => scheduleStagedUploadFetchCleanup(uploadId));
  fileStream.once('error', (err) => {
    logger.warn({ uploadId, err }, 'Staged upload stream failed');
  });

  const status = setAttachmentRangeHeaders(c, offset, entry.size);
  // This token-authenticated callback is still on the app origin: use the same locked delivery as the browser download route.
  setAttachmentDeliveryHeaders(c, entry.mime, path.basename(entry.filePath));
  c.header('Content-Length', String(entry.size - offset));
  c.header('Cache-Control', 'no-store');
  return new Response(Readable.toWeb(fileStream) as ReadableStream, {
    status,
    headers: {
      ...Object.fromEntries(c.res.headers.entries()),
    },
  });
});

// ── PUT /api/server/:id/download-staged/:downloadId ─────────────────────────
// Token-authenticated, relay-local sink for daemon → browser streaming
// downloads. The daemon uploads raw bytes here; the browser GET response reads
// the paired PassThrough, so large files never cross the daemon WS as base64.
// Controlled-node stages revalidate access before accepting the first byte.

function parseRelayOffset(header: string | undefined): number {
  if (!header || !/^\d{1,16}$/.test(header)) return 0;
  const offset = Number(header);
  return Number.isSafeInteger(offset) ? offset : 0;
}

fileTransferRoutes.put('/:id/download-staged/:downloadId', async (c) => {
  const serverId = c.req.param('id')!;
  const downloadId = c.req.param('downloadId')!;
  const token = c.req.query('token') ?? '';
  const entry = stagedDownloads.get(downloadId);
  if (!entry || entry.serverId !== serverId) return c.json({ error: 'not_found' }, 404);
  if (Date.now() > entry.expiresAt) {
    deleteStagedDownload(downloadId, new Error('expired'));
    return c.json({ error: 'expired' }, 410);
  }
  if (!token || token !== entry.token) return c.json({ error: 'forbidden' }, 403);
  const accessCurrent = await hasCurrentControlledStageAccess(c.env.DB, entry, c.env.JWT_SIGNING_KEY);
  if (stagedDownloads.get(downloadId) !== entry) return c.json({ error: 'not_found' }, 404);
  if (!accessCurrent) {
    deleteStagedDownload(downloadId, new Error('authorization_revoked'));
    return c.json({ error: 'forbidden' }, 403);
  }
  if (Date.now() > entry.expiresAt) {
    deleteStagedDownload(downloadId, new Error('expired'));
    return c.json({ error: 'expired' }, 410);
  }
  if (entry.started) return c.json({ error: 'already_started' }, 409);

  const effectiveMaxBytes = entry.maxBytes ?? FILE_TRANSFER_LIMITS.MAX_FILE_SIZE;
  const contentLengthHeader = c.req.header('content-length');
  const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > effectiveMaxBytes) {
    deleteStagedDownload(downloadId, new PayloadTooLargeError());
    return c.json({ error: 'file_too_large', maxBytes: effectiveMaxBytes }, 413);
  }
  if (!c.req.raw.body) {
    deleteStagedDownload(downloadId, new Error('empty_body'));
    return c.json({ error: 'empty_body' }, 400);
  }

  entry.started = true;
  resolveStagedDownloadReady(downloadId, {
    type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM_READY,
    downloadId,
    mime: c.req.header('content-type') || 'application/octet-stream',
    filename: decodeRelayFilename(c.req.header(FILE_TRANSFER_RELAY_HEADER.FILENAME)),
    size: Number.isFinite(contentLength) && contentLength >= 0 ? Math.trunc(contentLength) : undefined,
    offset: parseRelayOffset(c.req.header(FILE_TRANSFER_RELAY_HEADER.OFFSET)),
  });
  let received = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > effectiveMaxBytes) {
        callback(new PayloadTooLargeError());
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      Readable.fromWeb(c.req.raw.body as never),
      limiter,
      entry.stream,
    );
    deleteStagedDownload(downloadId);
    return c.json({ ok: true });
  } catch (err) {
    deleteStagedDownload(downloadId, err instanceof Error ? err : new Error(String(err)));
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: 'file_too_large', maxBytes: effectiveMaxBytes }, 413);
    }
    logger.warn({ serverId, downloadId, err }, 'Staged download stream failed');
    return c.json({ error: 'download_stream_failed' }, 500);
  }
});

/**
 * Open a bounded streaming download from a connected daemon over the staged HTTP relay
 * (reusing `file.download_stream` + `/download-staged/:downloadId`), avoiding the 16 MiB
 * daemon WebSocket inline base64 cap while enforcing `maxBytes` at stat & stream layers.
 */
export async function openStagedDaemonDownloadStream(params: {
  serverId: string;
  attachmentId: string;
  requestUrl: string;
  serverUrl?: string;
  maxBytes?: number;
  timeoutMs?: number;
}): Promise<
  | { kind: 'stream'; stream: PassThrough; size?: number; mime?: string }
  | { kind: 'buffer'; bytes: Buffer; mime?: string }
> {
  const bridge = WsBridge.get(params.serverId);
  const downloadId = randomHex(16);
  const token = randomHex(32);
  const stream = new PassThrough();
  stream.on('error', () => {});
  const timeoutMs = params.timeoutMs ?? FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS;
  const timer = setTimeout(() => {
    deleteStagedDownload(downloadId, new Error('download_timeout'));
  }, STAGED_DOWNLOAD_TTL_MS);
  timer.unref?.();

  let resolveReady!: (msg: Record<string, unknown>) => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<Record<string, unknown>>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  stagedDownloads.set(downloadId, {
    serverId: params.serverId,
    token,
    stream,
    ready,
    resolveReady,
    rejectReady,
    readySettled: false,
    expiresAt: Date.now() + STAGED_DOWNLOAD_TTL_MS,
    timer,
    started: false,
    ...(typeof params.maxBytes === 'number' && params.maxBytes > 0 ? { maxBytes: params.maxBytes } : {}),
  });

  const streamMsg: FileDownloadStreamRequest = {
    type: FILE_TRANSFER_MSG.DOWNLOAD_STREAM,
    downloadId,
    attachmentId: params.attachmentId,
    uploadUrl: buildStagedDownloadUrl(params.requestUrl, params.serverUrl, params.serverId, downloadId, token),
    ...(typeof params.maxBytes === 'number' && params.maxBytes > 0 ? { maxBytes: params.maxBytes } : {}),
  };

  void bridge.sendFileTransferRequest(
    downloadId,
    streamMsg as unknown as Record<string, unknown>,
    timeoutMs,
  ).then((result) => {
    const resultType = result && (result as { type?: string }).type;
    if (resultType === 'file.download_error' || resultType === 'file.download_done') {
      resolveStagedDownloadReady(downloadId, result as Record<string, unknown>);
    }
  }).catch((err) => {
    const error = err instanceof Error ? err : new Error(String(err));
    rejectStagedDownloadReady(downloadId, error);
    deleteStagedDownload(downloadId, error);
  });

  const entry = stagedDownloads.get(downloadId);
  if (!entry) {
    throw new Error('download_stream_not_staged');
  }
  try {
    const result = await waitForStagedDownloadReady(entry);
    if (result.type === 'file.download_error') {
      const errMsg = String(result.message ?? 'download_failed');
      deleteStagedDownload(downloadId, new Error(errMsg));
      if (errMsg === 'file_too_large' || errMsg === FS_GENERIC_ERROR_CODES.FILE_TOO_LARGE) {
        throw new PayloadTooLargeError();
      }
      throw new Error(errMsg);
    }
    if (result.type === 'file.download_done') {
      deleteStagedDownload(downloadId);
      if (typeof result.content !== 'string') {
        throw new Error('daemon_file_download_failed');
      }
      if (typeof params.maxBytes === 'number' && typeof result.size === 'number' && result.size > params.maxBytes) {
        throw new PayloadTooLargeError();
      }
      if (typeof params.maxBytes === 'number' && Buffer.byteLength(result.content, 'base64') > params.maxBytes) {
        throw new PayloadTooLargeError();
      }
      const bytes = Buffer.from(result.content, 'base64');
      if (typeof params.maxBytes === 'number' && bytes.length > params.maxBytes) {
        throw new PayloadTooLargeError();
      }
      return {
        kind: 'buffer',
        bytes,
        mime: typeof result.mime === 'string' ? result.mime : undefined,
      };
    }

    const declaredSize = typeof result.size === 'number' && Number.isFinite(result.size) && result.size >= 0
      ? Math.trunc(result.size)
      : undefined;
    if (typeof params.maxBytes === 'number' && declaredSize !== undefined && declaredSize > params.maxBytes) {
      deleteStagedDownload(downloadId, new PayloadTooLargeError());
      throw new PayloadTooLargeError();
    }
    return {
      kind: 'stream',
      stream: entry.stream,
      size: declaredSize,
      mime: typeof result.mime === 'string' ? result.mime : undefined,
    };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      deleteStagedDownload(downloadId, err);
      throw err;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    deleteStagedDownload(downloadId, error);
    throw error;
  }
}

// ── POST /api/server/:id/upload ─────────────────────────────────────────────

// A FULL daemon asks a CONTROLLED node to turn one explicit regular-file path
// into the existing short-lived attachment handle. Directory browsing and
// arbitrary filesystem CRUD remain outside this route.
fileTransferRoutes.post('/:id/machine-file-handle', async (c) => {
  const serverId = c.req.param('id')!;
  const gate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_PATH_HANDLE_CAPABILITY,
    true,
    true,
  );
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);

  const boundedBody = await readBoundedJsonObject(c.req.raw, MACHINE_FILE_HANDLE_BODY_MAX_BYTES);
  if (!boundedBody.ok) {
    return boundedBody.tooLarge
      ? c.json({ error: 'request_too_large' }, 413)
      : c.json({ error: 'invalid_body' }, 400);
  }
  const body = boundedBody.value;
  if (Object.keys(body).length !== 1 || !Object.prototype.hasOwnProperty.call(body, 'path')) {
    return c.json({ error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }, 400);
  }
  const requestId = randomHex(16);
  const parsed = validateFilePathHandleRequest({
    ...body,
    type: FILE_TRANSFER_MSG.PATH_HANDLE,
    requestId,
  });
  if (!parsed.ok) return c.json({ error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }, 400);

  try {
    const result = await sendControlledFileRequest(c, gate,
      requestId,
      parsed.value as FilePathHandleRequest as unknown as Record<string, unknown>,
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type === FILE_TRANSFER_MSG.PATH_HANDLE_ERROR) {
      const reason = typeof result.error === 'string' ? result.error : 'path_handle_failed';
      if (reason === 'not_found') return c.json({ error: reason }, 404);
      return c.json({ error: reason }, 400);
    }
    const sourceIdentity = validateFileTransferSourceIdentity(result.sourceIdentity);
    if (result.type !== FILE_TRANSFER_MSG.PATH_HANDLE_DONE || !result.attachment || !sourceIdentity) {
      return c.json({ error: 'invalid_daemon_response' }, 502);
    }
    const attachment = result.attachment as AttachmentRef;
    attachment.serverId = serverId;
    rememberControlledHandle(c, gate, attachment);
    return c.json({ ok: true, attachment, sourceIdentity });
  } catch (err) {
    const known = controlledFileThrownErrorResponse(c, err);
    if (known) return known;
    logger.error({ serverId, err }, 'Controlled node path handle failed');
    return c.json({ error: 'path_handle_failed' }, 500);
  }
});

fileTransferRoutes.post('/:id/machine-file-list', async (c) => {
  const serverId = c.req.param('id')!;
  const gate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_DIRECTORY_CAPABILITY,
    true,
    true,
  );
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);

  const boundedBody = await readBoundedJsonObject(c.req.raw, MACHINE_FILE_HANDLE_BODY_MAX_BYTES);
  if (!boundedBody.ok) {
    return boundedBody.tooLarge
      ? c.json({ error: 'request_too_large' }, 413)
      : c.json({ error: 'invalid_body' }, 400);
  }
  const body = boundedBody.value;
  // `path` is required; `query` is optional and is only ever forwarded to a node
  // that advertises it (below). Anything else is rejected, as before.
  if (!Object.prototype.hasOwnProperty.call(body, 'path')
    || !Object.keys(body).every((key) => key === 'path' || key === 'query')) {
    return c.json({ error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }, 400);
  }
  const requestId = randomHex(16);
  const parsed = validateFileDirectoryListRequest({
    ...body,
    type: FILE_TRANSFER_MSG.DIRECTORY_LIST,
    requestId,
  });
  if (!parsed.ok) return c.json({ error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }, 400);
  // A node that predates the query capability would reject a request carrying
  // one. Dropping it answers the plain listing, which the browser shows with
  // the metadata columns marked unavailable.
  if (parsed.value.query && !gate.bridge.hasDaemonCapability(FILE_TRANSFER_DIRECTORY_QUERY_CAPABILITY)) {
    delete parsed.value.query;
  }

  try {
    const result = await sendControlledFileRequest(c, gate,
      requestId,
      parsed.value as FileDirectoryListRequest as unknown as Record<string, unknown>,
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type === FILE_TRANSFER_MSG.DIRECTORY_LIST_ERROR) {
      return c.json({ error: typeof result.error === 'string' ? result.error : 'directory_list_failed' }, 400);
    }
    if (result.type !== FILE_TRANSFER_MSG.DIRECTORY_LIST_DONE
      || !Array.isArray(result.entries)
      || typeof result.resolvedPath !== 'string') {
      return c.json({ error: 'invalid_daemon_response' }, 502);
    }
    return c.json({
      ok: true,
      resolvedPath: result.resolvedPath,
      entries: result.entries,
      ...(result.truncated === true ? { truncated: true, total: result.total } : {}),
      ...(result.partial === true ? { partial: true } : {}),
    });
  } catch (error) {
    const known = controlledFileThrownErrorResponse(c, error);
    if (known) return known;
    return c.json({ error: 'directory_list_failed' }, 500);
  }
});

/**
 * Reveal the native macOS Full Disk Access settings pane on the controlled
 * node, in the signed-in user's own session, after `/machine-file-list`
 * reported `macos_full_disk_access_required`. No request body; reuses the
 * directory capability gate since only a daemon that can list directories
 * ever needs this. Non-macOS daemons answer `unsupported_platform`.
 */
fileTransferRoutes.post('/:id/macos-open-full-disk-access', async (c) => {
  const serverId = c.req.param('id')!;
  const gate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_DIRECTORY_CAPABILITY,
    true,
    true,
  );
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);

  const requestId = randomHex(16);
  const parsed = validateMacosOpenFullDiskAccessRequest({
    type: FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS,
    requestId,
  });
  if (!parsed.ok) return c.json({ error: FS_GENERIC_ERROR_CODES.INVALID_REQUEST }, 400);

  try {
    const result = await sendControlledFileRequest(c, gate,
      requestId,
      parsed.value as unknown as Record<string, unknown>,
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type === FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS_ERROR) {
      const reason = Object.values(MACOS_OPEN_FULL_DISK_ACCESS_ERROR).includes(result.error as never)
        ? result.error
        : 'open_failed';
      return c.json({ error: reason }, 400);
    }
    if (result.type !== FILE_TRANSFER_MSG.MACOS_OPEN_FULL_DISK_ACCESS_DONE) {
      return c.json({ error: 'invalid_daemon_response' }, 502);
    }
    return c.json({ ok: true });
  } catch (error) {
    const known = controlledFileThrownErrorResponse(c, error);
    if (known) return known;
    return c.json({ error: 'open_failed' }, 500);
  }
});

async function handleFullDaemonMachineDirectUpload(c: Context, serverId: string): Promise<Response> {
  const userId = c.get('userId' as never) as string;
  const nodeRole = c.get('nodeRole' as never) as string | undefined;
  const sourceServerId = c.get('authServerId' as never) as string | undefined;
  const authenticatedFullDaemon = nodeRole === 'full'
    && typeof sourceServerId === 'string'
    && sourceServerId !== serverId;
  if (!authenticatedFullDaemon) {
    return c.json({ error: 'scoped_auth' }, 403);
  }
  const access = await authorizeSessionFileAccess(c, serverId, userId, 'write');
  if (!access.ok) {
    if (access.authorityInvalidated) {
      c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    return c.json({ error: 'target_forbidden' }, 403);
  }
  const bridge = WsBridge.get(serverId);
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }
  const daemonGeneration = bridge.daemonConnectionGeneration();
  if (!bridge.hasDaemonCapability(MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY)) {
    return c.json({ error: 'capability_unavailable' }, 409);
  }
  const body = await readBoundedJsonObject(c.req.raw, MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONTROL_BYTES);
  if (!body.ok) return c.json({ error: body.tooLarge ? 'body_too_large' : 'invalid_body' }, body.tooLarge ? 413 : 400);
  const parsed = validateMachineDirectUploadRequest(body.value);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const preDispatch = await authorizeSessionFileAccess(c, serverId, userId, 'write');
  if (!preDispatch.ok) {
    if (preDispatch.authorityInvalidated) {
      c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    return c.json({ error: 'target_forbidden' }, 403);
  }
  const forwarded = refreshMachineDirectUploadAuthority(parsed.value);
  try {
    const result = await bridge.sendFileTransferRequest(
      forwarded.requestId,
      forwarded as unknown as Record<string, unknown>,
      MACHINE_DIRECT_FILE_TRANSFER_LIMITS.TRANSFER_TIMEOUT_MS,
      undefined,
      daemonGeneration,
    );
    const postDispatch = await authorizeSessionFileAccess(c, serverId, userId, 'write');
    if (!postDispatch.ok) {
      if (postDispatch.authorityInvalidated) {
        c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
        return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
      }
      return c.json({ error: 'target_forbidden' }, 403);
    }
    if (result.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE) {
      return c.json({ error: typeof result.error === 'string' ? result.error : 'direct_failed' }, 409);
    }
    const attachment = result.attachment as AttachmentRef;
    attachment.serverId = serverId;
    return c.json({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE, requestId: forwarded.requestId, attachment });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === TURN_AUTHORITY_INVALIDATED_REASON) {
      c.header(AUTHORITY_DENIAL_HEADER, TURN_AUTHORITY_INVALIDATED_REASON);
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    if (message === 'target_forbidden') return c.json({ error: 'target_forbidden' }, 403);
    if (message === 'timeout') return c.json({ error: 'direct_timeout' }, 504);
    if (message === 'request_id_conflict') return c.json({ error: message }, 409);
    return c.json({ error: 'daemon_offline' }, 503);
  }
}

fileTransferRoutes.post('/:id/machine-direct-upload', async (c) => {
  const serverId = c.req.param('id')!;
  const target = await c.env.DB.queryOne(
    'SELECT node_role, revoked_at FROM servers WHERE id = $1',
    [serverId],
  ) as { node_role: string | null; revoked_at: number | null } | null;
  if (!target || target.revoked_at) return c.json({ error: 'target_forbidden' }, 403);
  if (target.node_role !== 'controlled') {
    return handleFullDaemonMachineDirectUpload(c, serverId);
  }
  const gate = await authorizeControlledFileTarget(c, serverId, MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY, true);
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);
  const body = await readBoundedJsonObject(c.req.raw, MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONTROL_BYTES);
  if (!body.ok) return c.json({ error: body.tooLarge ? 'body_too_large' : 'invalid_body' }, body.tooLarge ? 413 : 400);
  const parsed = validateMachineDirectUploadRequest(body.value);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  // The request reached this authenticated, pod-sticky endpoint now. Re-mint
  // its short authority window from the Server clock so source clock skew can
  // neither reject a fresh request nor create a long-lived target authority.
  const forwarded = refreshMachineDirectUploadAuthority(parsed.value);
  try {
    const result = await sendControlledFileRequest(c, gate,
      forwarded.requestId,
      forwarded as unknown as Record<string, unknown>,
      MACHINE_DIRECT_FILE_TRANSFER_LIMITS.TRANSFER_TIMEOUT_MS,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE) {
      return c.json({ error: typeof result.error === 'string' ? result.error : 'direct_failed' }, 409);
    }
    const attachment = result.attachment as AttachmentRef;
    attachment.serverId = serverId;
    rememberControlledHandle(c, gate, attachment);
    return c.json({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE, requestId: forwarded.requestId, attachment });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === TURN_AUTHORITY_INVALIDATED_REASON) {
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    if (message === 'target_forbidden') return c.json({ error: 'target_forbidden' }, 403);
    if (message === 'timeout') return c.json({ error: 'direct_timeout' }, 504);
    if (message === 'request_id_conflict') return c.json({ error: message }, 409);
    return c.json({ error: 'daemon_offline' }, 503);
  }
});

fileTransferRoutes.post('/:id/machine-direct-fetch', async (c) => {
  const serverId = c.req.param('id')!;
  const gate = await authorizeControlledFileTarget(c, serverId, MACHINE_DIRECT_FILE_FETCH_CAPABILITY, true);
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);
  const body = await readBoundedJsonObject(c.req.raw, MACHINE_DIRECT_FILE_TRANSFER_LIMITS.MAX_CONTROL_BYTES);
  if (!body.ok) return c.json({ error: body.tooLarge ? 'body_too_large' : 'invalid_body' }, body.tooLarge ? 413 : 400);
  const parsed = validateMachineDirectFetchRequest(body.value);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const forwarded = refreshMachineDirectFetchAuthority(parsed.value);
  try {
    const result = await sendControlledFileRequest(c, gate,
      forwarded.requestId,
      forwarded as unknown as Record<string, unknown>,
      MACHINE_DIRECT_FILE_TRANSFER_LIMITS.TRANSFER_TIMEOUT_MS,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type !== MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE
      || result.requestId !== forwarded.requestId
      || typeof result.size !== 'number') {
      return c.json({ error: typeof result.error === 'string' ? result.error : 'direct_failed' }, 409);
    }
    return c.json({ type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE, requestId: forwarded.requestId, size: result.size });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === TURN_AUTHORITY_INVALIDATED_REASON) {
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    if (message === 'target_forbidden') return c.json({ error: 'target_forbidden' }, 403);
    if (message === 'timeout') return c.json({ error: 'direct_timeout' }, 504);
    if (message === 'request_id_conflict') return c.json({ error: message }, 409);
    return c.json({ error: 'daemon_offline' }, 503);
  }
});

fileTransferRoutes.post('/:id/upload', async (c) => {
  if (!isHttpFileRelayEnabled(c.env)) {
    return c.json({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED }, 403);
  }
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;

  const controlledGate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
    false,
    true,
  );
  if (!controlledGate.ok) return controlledTargetGateError(c, controlledGate.reason);
  // Controlled-node shares have their own DB-authoritative Owner/Participant
  // grants. Standard daemons retain the existing member/session-share check.
  let uploadSessionName: string | undefined;
  let uploadSharedActor: SharedActorEnvelope | undefined;
  if (!controlledGate.controlled) {
    const access = await authorizeSessionFileAccess(c, serverId, userId, 'write');
    if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
    uploadSessionName = access.sessionName;
    uploadSharedActor = access.sharedActor;
    if (uploadSharedActor && !hasSharedActorCapability(controlledGate.bridge)) {
      return c.json({ error: 'capability_unavailable' }, 409);
    }
  }

  const contentLengthHeader = c.req.header('content-length');
  const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
  if (
    Number.isFinite(contentLength)
    && contentLength > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE + MULTIPART_UPLOAD_OVERHEAD_BYTES
  ) {
    return c.json({
      error: 'file_too_large',
      maxBytes: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE,
    }, 413);
  }

  // Parse multipart
  const formData = await c.req.formData().catch(() => null);
  if (!formData) return c.json({ error: 'invalid_body' }, 400);

  const file = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.FILE);
  if (!file || !(file instanceof File)) return c.json({ error: 'missing_file' }, 400);
  const rawClientUploadId = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.CLIENT_UPLOAD_ID);
  const clientUploadId = typeof rawClientUploadId === 'string' && isDirectFileTransferClientUploadId(rawClientUploadId)
    ? rawClientUploadId
    : undefined;
  const rawDestinationDirectory = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.DESTINATION_DIRECTORY);
  const destinationDirectory = typeof rawDestinationDirectory === 'string' && rawDestinationDirectory.trim()
    ? rawDestinationDirectory.trim()
    : undefined;
  if (destinationDirectory) {
    if (Buffer.byteLength(destinationDirectory, 'utf8') > FILE_TRANSFER_PATH_MAX_BYTES) {
      return c.json({ error: 'invalid_destination_directory' }, 400);
    }
    if (!controlledGate.controlled || !controlledGate.bridge.hasDaemonCapability(FILE_TRANSFER_DIRECTORY_CAPABILITY)) {
      return c.json({ error: 'capability_unavailable' }, 409);
    }
  }

  const rawUploadOffset = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.OFFSET);
  const rawUploadTotalSize = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.TOTAL_SIZE);
  const rawUploadOriginalName = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.ORIGINAL_NAME);
  const rawUploadLastModified = formData.get(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.LAST_MODIFIED);
  const resumableRequested = rawUploadOffset !== null
    || rawUploadTotalSize !== null
    || rawUploadOriginalName !== null
    || rawUploadLastModified !== null;
  const uploadOffset = typeof rawUploadOffset === 'string' ? Number(rawUploadOffset) : Number.NaN;
  const uploadTotalSize = typeof rawUploadTotalSize === 'string' ? Number(rawUploadTotalSize) : Number.NaN;
  const uploadOriginalName = typeof rawUploadOriginalName === 'string' ? rawUploadOriginalName : '';
  const storageName = sanitizeUploadFilename(uploadOriginalName || (file instanceof File ? file.name : 'file'));
  const uploadLastModified = typeof rawUploadLastModified === 'string' ? Number(rawUploadLastModified) : Number.NaN;
  if (resumableRequested && (
    !clientUploadId
    || !Number.isSafeInteger(uploadOffset) || uploadOffset < 0
    || !Number.isSafeInteger(uploadTotalSize) || uploadTotalSize < 0 || uploadTotalSize > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE
    || uploadOffset + file.size > uploadTotalSize
    || !uploadOriginalName || Buffer.byteLength(uploadOriginalName, 'utf8') > 1024
    || !Number.isSafeInteger(uploadLastModified) || uploadLastModified < 0
  )) {
    return c.json({ error: 'invalid_resumable_upload' }, 400);
  }

  // Size check
  if (file.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
    return c.json({
      error: 'file_too_large',
      maxBytes: FILE_TRANSFER_LIMITS.MAX_FILE_SIZE,
    }, 413);
  }

  // Daemon connectivity check
  const bridge = controlledGate.bridge;
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }
  // The request has an exact-key daemon validator. Include the dedupe field
  // only when the current clean v2 upload-recovery capability is advertised.
  const negotiatedClientUploadId = (
    bridge.hasDaemonCapability(DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY)
    || bridge.hasDaemonCapability(MACHINE_DIRECT_FILE_TRANSFER_CAPABILITY)
  )
    ? clientUploadId
    : undefined;

  // Generate upload ID and sanitized filename
  const uploadId = randomHex(16);
  let filename: string;
  let storageFilename: string;
  let stagedDir: string;
  let stagedPath: string;
  let stagedSize: number;
  const preUploadFailure = await currentControlledFileAccessFailure(c, controlledGate);
  if (preUploadFailure) return controlledFileAccessFailureResponse(c, preUploadFailure);
  if (resumableRequested) {
    let accepted;
    try {
      accepted = await acceptResumableBrowserChunk({
        serverId,
        userId: controlledHandleActor(c, controlledGate),
        revalidate: () => hasCurrentControlledFileAccess(c, controlledGate),
        clientUploadId: clientUploadId!,
        chunk: file,
        offset: uploadOffset,
        totalSize: uploadTotalSize,
        originalName: uploadOriginalName,
        lastModified: uploadLastModified,
        ...(destinationDirectory ? { destinationDirectory } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'upload_failed';
      if (message === 'target_forbidden') {
        const failure = await currentControlledFileAccessFailure(c, controlledGate);
        return controlledFileAccessFailureResponse(c, failure ?? 'target_forbidden');
      }
      const committedBytes = (error as { committedBytes?: unknown } | null)?.committedBytes;
      return c.json({
        error: message,
        ...(typeof committedBytes === 'number' ? { committedBytes } : {}),
      }, message === 'upload_offset_mismatch' ? 409 : 400);
    }
    const postUploadFailure = await currentControlledFileAccessFailure(c, controlledGate);
    if (postUploadFailure) return controlledFileAccessFailureResponse(c, postUploadFailure);
    if (!accepted.complete) {
      return c.json({ ok: true, complete: false, committedBytes: accepted.committedBytes });
    }
    storageFilename = accepted.filename;
    filename = fileTransferLegacyFilename(storageFilename, uploadOriginalName);
    stagedDir = accepted.dir;
    stagedPath = accepted.filePath;
    stagedSize = accepted.committedBytes;
  } else {
    storageFilename = randomHex(16);
    filename = fileTransferLegacyFilename(storageFilename, file.name || 'file');
    stagedDir = await mkdtemp(path.join(tmpdir(), STAGED_UPLOAD_PREFIX));
    stagedPath = path.join(stagedDir, storageFilename);
    stagedSize = await persistStagedUpload(file, stagedPath).catch(async (err) => {
      await rm(stagedDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    });
  }
  if (stagedSize !== (resumableRequested ? uploadTotalSize : file.size)) {
    await rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    return c.json({ error: 'upload_failed', message: 'size_mismatch' }, 400);
  }
  // For resumable uploads this reads the assembled file from byte zero, including completion retries. The client MIME remains only a
  // chunk-identity check; neither it nor the last chunk gets to label the attachment or the daemon fetch response.
  const stagedMime = await sniffStagedUploadMime(stagedPath).catch(async (err) => {
    if (!resumableRequested) await rm(stagedDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  });
  const supportsRelayFetch = bridge.hasDaemonCapability(FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY);
  let relayStaged = false;
  let legacyStageDeleted = false;
  const cleanupUploadStage = () => {
    if (relayStaged) {
      if (resumableRequested) return;
      deleteStagedUpload(uploadId);
      return;
    }
    if (legacyStageDeleted) return;
    legacyStageDeleted = true;
    void rm(stagedDir, { recursive: true, force: true }).catch((err) => {
      logger.warn({ uploadId, err }, 'Failed to clean legacy staged upload');
    });
  };

  let uploadMsg: FileUploadFetchRequest | FileUploadRequest;
  if (supportsRelayFetch) {
    const token = randomHex(32);
    const stagedTtlMs = fileTransferStagedUploadTtlMs(stagedSize);
    const expiresAt = Date.now() + stagedTtlMs;
    const timer = setTimeout(() => deleteStagedUpload(uploadId), stagedTtlMs);
    timer.unref?.();
    stagedUploads.set(uploadId, {
      serverId,
      ...(controlledGate.controlled ? { controlledAccessUserId: userId } : {}),
      ...(controlledGate.delegatedActorUserId ? { controlledActorUserId: controlledGate.delegatedActorUserId } : {}),
      ...(controlledGate.admission ? { controlledAdmission: controlledGate.admission } : {}),
      token,
      dir: stagedDir,
      filePath: stagedPath,
      size: stagedSize,
      mime: stagedMime,
      expiresAt,
      timer,
      ...(resumableRequested ? { preserveUntilExpires: true } : {}),
    });
    relayStaged = true;

    uploadMsg = {
      type: 'file.upload_fetch',
      uploadId,
      filename,
      originalName: (resumableRequested ? uploadOriginalName : file.name) || undefined,
      sanitizedName: storageName,
      mime: stagedMime,
      size: stagedSize,
      downloadUrl: buildStagedUploadUrl(c.req.url, c.env.SERVER_URL, serverId, uploadId, token),
      ...(negotiatedClientUploadId ? { clientUploadId: negotiatedClientUploadId } : {}),
      ...(destinationDirectory ? { destinationDirectory } : {}),
      ...(uploadSessionName ? { sessionName: uploadSessionName } : {}),
      ...(uploadSharedActor ? { sharedActor: uploadSharedActor } : {}),
    };
  } else {
    uploadMsg = {
      type: 'file.upload',
      uploadId,
      filename,
      originalName: (resumableRequested ? uploadOriginalName : file.name) || undefined,
      sanitizedName: storageName,
      mime: stagedMime,
      size: stagedSize,
      content: (await readFile(stagedPath)).toString('base64'),
      ...(negotiatedClientUploadId ? { clientUploadId: negotiatedClientUploadId } : {}),
      ...(destinationDirectory ? { destinationDirectory } : {}),
      ...(uploadSessionName ? { sessionName: uploadSessionName } : {}),
      ...(uploadSharedActor ? { sharedActor: uploadSharedActor } : {}),
    };
  }

  const runDaemonFetch = async (onProgress?: (msg: Record<string, unknown>) => void): Promise<Response> => {
    try {
      const result = await sendControlledFileRequest(c, controlledGate,
        uploadId,
        uploadMsg as unknown as Record<string, unknown>,
        fileTransferUploadTimeoutMs(stagedSize),
        onProgress,
        controlledGate.daemonGeneration,
      );

      if (result.type === 'file.upload_error') {
        const code = typeof (result as { code?: unknown }).code === 'string'
          ? (result as { code: string }).code
          : 'upload_failed';
        logger.warn({ serverId, uploadId, error: result.message, code }, 'Daemon upload error');
        if (code === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || result.message === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
          return c.json({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN, message: result.message }, 403);
        }
        // 507 Insufficient Storage when the daemon's disk is full; 500 otherwise.
        const status = code === FILE_TRANSFER_UPLOAD_ERROR_CODE.INSUFFICIENT_CAPACITY ? 507 : 500;
        return c.json({ error: code, message: result.message }, status);
      }

      const attachment = result.attachment as AttachmentRef;
      // Server fills serverId (daemon doesn't know it)
      attachment.serverId = serverId;
      rememberControlledHandle(c, controlledGate, attachment);
      return c.json({ ok: true, attachment });
    } catch (err) {
      const known = controlledFileThrownErrorResponse(c, err, {
        timeoutError: 'upload_timeout',
        offlineMatches: ['daemon_offline', 'daemon_disconnected', 'daemon_generation_changed', 'daemon_error'],
        extra403Code: true,
      });
      if (known) {
        if (known.status === 504) logger.warn({ serverId, uploadId }, 'Upload timeout');
        return known;
      }
      logger.error({ serverId, uploadId, err }, 'Upload relay failed');
      return c.json({ error: 'upload_failed' }, 500);
    } finally {
      cleanupUploadStage();
    }
  };

  if (!wantsUploadProgressStream(c.req.header('accept'))) {
    return runDaemonFetch();
  }

  const encoder = new TextEncoder();
  let streamTerminated = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const isInvalidStateError = (err: unknown): boolean => {
        if (!(err instanceof Error)) return false;
        return err.name === 'InvalidStateError'
          || (err as Error & { code?: unknown }).code === 'ERR_INVALID_STATE';
      };
      const terminate = (): void => {
        if (streamTerminated) return;
        streamTerminated = true;
        cleanupUploadStage();
        try {
          controller.close();
        } catch (err) {
          // A consumer may cancel the stream between the state check and close().
          // Treat the resulting controller race as an already-terminated stream.
          if (!isInvalidStateError(err)) throw err;
        }
      };
      const write = (payload: unknown) => {
        if (streamTerminated) return;
        try {
          controller.enqueue(encoder.encode(jsonLine(payload)));
        } catch (err) {
          // cancel() and an in-flight daemon callback can interleave. Never let
          // an enqueue against an externally closed controller escape to Node.
          if (!isInvalidStateError(err)) throw err;
          streamTerminated = true;
          cleanupUploadStage();
        }
      };
      try {
        write({
          type: 'file.upload_progress',
          uploadId,
          loaded: 0,
          total: file.size,
        });
        const result = await sendControlledFileRequest(c, controlledGate,
          uploadId,
          uploadMsg as unknown as Record<string, unknown>,
          fileTransferUploadTimeoutMs(stagedSize),
          (msg) => write(msg),
          controlledGate.daemonGeneration,
        );

        if (result.type === 'file.upload_error') {
          logger.warn({ serverId, uploadId, error: result.message }, 'Daemon upload error');
          write({ type: 'file.upload_error', uploadId, error: 'upload_failed', message: result.message });
          return;
        }

        const attachment = result.attachment as AttachmentRef;
        attachment.serverId = serverId;
        rememberControlledHandle(c, controlledGate, attachment);
        write({ type: 'file.upload_done', uploadId, ok: true, attachment });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === TURN_AUTHORITY_INVALIDATED_REASON) {
          write({ type: 'file.upload_error', uploadId, error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON });
        } else if (msg === 'target_forbidden') {
          write({ type: 'file.upload_error', uploadId, error: 'target_forbidden' });
        } else if (msg === 'timeout') {
          logger.warn({ serverId, uploadId }, 'Upload timeout');
          write({ type: 'file.upload_error', uploadId, error: 'upload_timeout' });
        } else if (msg === 'daemon_offline' || msg === 'daemon_disconnected' || msg === 'daemon_generation_changed' || msg === 'daemon_error') {
          write({ type: 'file.upload_error', uploadId, error: 'daemon_offline' });
        } else {
          logger.error({ serverId, uploadId, err }, 'Upload relay failed');
          write({ type: 'file.upload_error', uploadId, error: 'upload_failed' });
        }
      } finally {
        terminate();
      }
    },
    cancel() {
      // Set the shared terminal state before cleanup so late daemon progress
      // callbacks are discarded even while the async upload is still pending.
      streamTerminated = true;
      cleanupUploadStage();
    }
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': `${UPLOAD_PROGRESS_STREAM_MIME}; charset=utf-8`,
      'Cache-Control': 'no-store',
    },
  });
});

// ── DELETE /api/server/:id/uploads/:attachmentId ───────────────────────────

fileTransferRoutes.delete('/:id/uploads/:attachmentId', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const attachmentId = c.req.param('attachmentId')!;

  const gate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_UPLOAD_FETCH_CAPABILITY,
    false,
    true,
  );
  if (!gate.ok) return controlledTargetGateError(c, gate.reason);
  if (!gate.controlled) {
    const access = await authorizeSessionFileAccess(c, serverId, userId, 'write');
    if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
  }
  if (!mayConsumeControlledHandle(c, gate, serverId, attachmentId)) return c.json({ error: 'forbidden' }, 403);
  if (!gate.bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }

  const requestId = randomHex(16);
  const parsed = validateFileDeleteRequest({ type: FILE_TRANSFER_MSG.DELETE, requestId, attachmentId });
  if (!parsed.ok) return c.json({ error: 'invalid_attachment_id' }, 400);

  try {
    const result = await sendControlledFileRequest(c, gate,
      requestId,
      parsed.value as FileDeleteRequest as unknown as Record<string, unknown>,
      30_000,
      undefined,
      gate.daemonGeneration,
    );
    if (result.type === FILE_TRANSFER_MSG.DELETE_DONE) return c.json({ ok: true });
    const reason = typeof result.error === 'string' ? result.error : FILE_TRANSFER_DELETE_ERROR.DELETE_FAILED;
    return c.json({ error: reason }, reason === FILE_TRANSFER_DELETE_ERROR.FORBIDDEN ? 403 : 500);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason === TURN_AUTHORITY_INVALIDATED_REASON) {
      return c.json({ error: TURN_AUTHORITY_INVALIDATED_REASON, reason: TURN_AUTHORITY_INVALIDATED_REASON }, 403);
    }
    if (reason === 'target_forbidden') return c.json({ error: 'target_forbidden' }, 403);
    if (reason === 'daemon_offline' || reason === 'daemon_disconnected' || reason === 'daemon_generation_changed') {
      return c.json({ error: 'daemon_offline' }, 503);
    }
    if (reason === 'timeout') return c.json({ error: 'timeout' }, 504);
    logger.error({ serverId, attachmentId, error }, 'Attachment deletion failed');
    return c.json({ error: FILE_TRANSFER_DELETE_ERROR.DELETE_FAILED }, 500);
  }
});

// ── POST /api/server/:id/uploads/:attachmentId/download-token ────────────────
// Generate a one-time token for downloading without cookies (iOS native app).

fileTransferRoutes.post('/:id/uploads/:attachmentId/download-token', async (c) => {
  if (!isHttpFileRelayEnabled(c.env)) {
    return c.json({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED }, 403);
  }
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const attachmentId = c.req.param('attachmentId')!;

  const controlledGate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
    false,
    true,
  );
  if (!controlledGate.ok) return controlledTargetGateError(c, controlledGate.reason);
  const access = controlledGate.controlled
    ? { ok: true as const, sessionName: undefined as string | undefined, sharedActor: undefined as SharedActorEnvelope | undefined }
    : await authorizeSessionFileAccess(c, serverId, userId, 'read');
  if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
  if (access.sharedActor && !hasSharedActorCapability(controlledGate.bridge)) {
    return c.json({ error: 'capability_unavailable' }, 409);
  }

  if (!isOpaqueAttachmentId(attachmentId)) {
    return c.json({ error: 'invalid_attachment_id' }, 400);
  }

  if (!mayConsumeControlledHandle(c, controlledGate, serverId, attachmentId)) return c.json({ error: 'forbidden' }, 403);
  const token = randomHex(32);
  downloadTokens.set(token, {
    serverId,
    attachmentId,
    userId,
    expiresAt: Date.now() + 900_000,
    remainingUses: DOWNLOAD_TOKEN_MAX_USES,
    ...(access.sessionName ? { sessionName: access.sessionName } : {}),
    ...(access.sharedActor ? { sharedActor: access.sharedActor } : {}),
    ...(controlledGate.admission ? { controlledAdmission: controlledGate.admission } : {}),
  });

  // Cleanup expired tokens periodically (max 1000 entries)
  if (downloadTokens.size > 1000) {
    const now = Date.now();
    for (const [k, v] of downloadTokens) {
      if (now > v.expiresAt) downloadTokens.delete(k);
    }
  }

  return c.json({ token, expiresIn: 900 });
});

// ── GET /api/server/:id/uploads/:attachmentId/download ──────────────────────

fileTransferRoutes.get('/:id/uploads/:attachmentId/download', async (c) => {
  const userId = c.get('userId' as never) as string;
  const serverId = c.req.param('id')!;
  const attachmentId = c.req.param('attachmentId')!;

  // Token-auth binding: defense-in-depth. The middleware already checks this
  // before decrementing remainingUses.
  const tokenServerId = c.get('tokenServerId' as never) as string | undefined;
  const tokenAttachmentId = c.get('tokenAttachmentId' as never) as string | undefined;
  if (tokenServerId && (tokenServerId !== serverId || tokenAttachmentId !== attachmentId)) {
    return c.json({ error: 'token_resource_mismatch' }, 403);
  }
  if (!isHttpFileRelayEnabled(c.env)) {
    return c.json({ error: FILE_TRANSFER_HTTP_RELAY_ERROR.DISABLED }, 403);
  }

  const controlledGate = await authorizeControlledFileTarget(
    c,
    serverId,
    FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY,
    false,
    true,
  );
  if (!controlledGate.ok) return controlledTargetGateError(c, controlledGate.reason);
  let downloadSharedActor: SharedActorEnvelope | undefined =
    c.get('tokenSharedActor' as never) as SharedActorEnvelope | undefined;
  if (!controlledGate.controlled) {
    const access = await authorizeSessionFileAccess(c, serverId, userId, 'read');
    if (!access.ok) return c.json({ error: 'forbidden', reason: access.reason }, 403);
    downloadSharedActor = access.sharedActor ?? downloadSharedActor;
  }

  // Validate attachment ID format (TS hex or Rust edge pth_/upl_/dir_ handle + optional extension)
  if (!isOpaqueAttachmentId(attachmentId)) {
    return c.json({ error: 'invalid_attachment_id' }, 400);
  }

  if (!mayConsumeControlledHandle(c, controlledGate, serverId, attachmentId)) return c.json({ error: 'forbidden' }, 403);
  // Daemon connectivity check
  const bridge = controlledGate.bridge;
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(serverId, c.env.DB);
    return c.json({ error: 'daemon_offline' }, 503);
  }
  if (downloadSharedActor && !hasSharedActorCapability(bridge)) {
    return c.json({ error: 'capability_unavailable' }, 409);
  }

  const downloadId = randomHex(16);
  const supportsStreamDownload = bridge.hasDaemonCapability?.(FILE_TRANSFER_DOWNLOAD_STREAM_CAPABILITY) === true;
  // Resume of an interrupted download (`Range: bytes=N-`).
  const offset = parseFileTransferRangeRequest(c.req.header(FILE_TRANSFER_HTTP_HEADER.RANGE));

  try {
    if (supportsStreamDownload) {
      // Give the streaming relay several chances to START delivering before
      // falling back to base64. Each attempt waits DOWNLOAD_STREAM_READY_TIMEOUT_MS
      // (long enough to catch a relay that's ready a few seconds in), and a fresh
      // attempt can recover a wedged PUT — while a ready relay returns as soon as
      // the first byte lands. Only a delivered stream / inline reply / genuine
      // missing-or-expired handle is terminal; everything else retries, then
      // falls through to base64.
      for (let attempt = 0; attempt < FILE_TRANSFER_LIMITS.DOWNLOAD_STREAM_MAX_ATTEMPTS; attempt++) {
        const outcome = await attemptStreamedDownload(
          c,
          bridge,
          serverId,
          attachmentId,
          controlledGate.controlled ? userId : undefined,
          controlledGate.delegatedActorUserId,
          offset,
          controlledGate,
          downloadSharedActor,
        );
        if (outcome.kind === 'done') return outcome.response;
      }
      logger.warn(
        { serverId, attachmentId, attempts: FILE_TRANSFER_LIMITS.DOWNLOAD_STREAM_MAX_ATTEMPTS },
        'Streamed download relay did not deliver after retries — falling back to base64 download',
      );
      // fall through to the legacy base64 path below (relay-failure fallback)
    }

    // Legacy base64 download: the path for daemons without stream capability AND
    // the fallback when the stream relay above failed to deliver. Use a fresh id
    // because the stream attempt (if any) already consumed `downloadId` for its
    // WS request, whose RPC may still be pending.
    const legacyDownloadId = supportsStreamDownload ? randomHex(16) : downloadId;
    const downloadMsg: FileDownloadRequest = {
      type: 'file.download',
      downloadId: legacyDownloadId,
      attachmentId,
      ...(downloadSharedActor ? { sharedActor: downloadSharedActor } : {}),
    };
    const result = await sendControlledFileRequest(c, controlledGate,
      legacyDownloadId,
      downloadMsg as unknown as Record<string, unknown>,
      FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS,
    );

    if (result.type === 'file.download_error') {
      const errMsg = result.message as string;
      if (errMsg === 'not_found') return c.json({ error: 'not_found' }, 404);
      if (errMsg === 'expired') return c.json({ error: 'handle_expired' }, 410);
      if (errMsg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
        return c.json({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }, 403);
      }
      return c.json({ error: 'download_failed', message: errMsg }, 500);
    }

    return respondBase64Download(c, result, attachmentId, offset);
  } catch (err) {
    deleteStagedDownload(downloadId, err instanceof Error ? err : new Error(String(err)));
    const known = controlledFileThrownErrorResponse(c, err, {
      timeoutError: 'download_timeout',
      offlineMatches: ['daemon_offline', 'daemon_disconnected', 'daemon_generation_changed', 'daemon_error'],
      extra403Code: true,
    });
    if (known) return known;
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === 'download_stream_not_ready') return c.json({ error: 'download_stream_not_ready' }, 504);
    logger.error({ serverId, downloadId, err }, 'Download relay failed');
    return c.json({ error: 'download_failed' }, 500);
  }
});

// R2 is a metadata/control plane only. No file bytes pass through this server.
type R2UploadTicket = {
  serverId: string;
  userId: string;
  key: string;
  filename: string;
  size: number;
  expiresAt: number;
  sessionName?: string;
  clientUploadId?: string;
  destinationDirectory?: string;
  sharedActor?: SharedActorEnvelope;
  mode: 'single' | 'multipart';
  s3UploadId?: string;
  partSize?: number;
  totalParts?: number;
  completedInR2?: boolean;
  completePromise?: Promise<void>;
  committedAttachment?: AttachmentRef;
  commitPromise?: Promise<AttachmentRef>;
  progressListeners?: Set<(loaded: number, total: number) => void>;
  aborted?: boolean;
  cancelPromise?: Promise<void>;
};
type R2InFlightStage = {
  id: string;
  key: string;
  serverId: string;
  userId: string;
  sessionName?: string;
  filename: string;
  size: number;
  clientUploadId: string;
  aborted: boolean;
  waiters: number;
  promise: Promise<{ id: string; ticket: R2UploadTicket }>;
};
const r2UploadTickets = new Map<string, R2UploadTicket>();
const r2StagingInFlight = new Map<string, R2InFlightStage>();
const R2_COMMIT_PREFLIGHT_TIMEOUT_MS = 15_000;
fileTransferRoutes.use(`/:id/${R2_RELAY_API.ROOT}/*`, authMiddleware);

function r2RelayFailureCode(err: unknown): string {
  if (err instanceof Error) {
    const status = /^r2_status_[1-5]\d{2}$/.exec(err.message);
    if (status) return status[0];
    if (err.message === 'r2_missing_upload_id' || err.message === 'r2_repeated_page' || err.message === 'r2_complete_failed') {
      return err.message;
    }
    if (err.name === 'TimeoutError') return 'r2_timeout';
    if (err.name === 'AbortError') return 'r2_aborted';
    if (err instanceof TypeError) return 'r2_network_error';
  }
  return R2_RELAY_ERROR.FAILED;
}

function r2RelayBadGateway(c: Context<FileTransferEnv>, serverId: string, operation: string, err: unknown) {
  // Fetch messages, causes and upstream response bodies may include signed URLs.
  logger.warn({ serverId, operation, err: r2RelayFailureCode(err) }, 'R2 relay request failed');
  return c.json({ error: R2_RELAY_ERROR.FAILED }, 502);
}

function r2DaemonFetchTtlSeconds(sizeBytes: number): number {
  const budgetMs = fileTransferUploadTimeoutMs(sizeBytes);
  if (budgetMs <= FILE_TRANSFER_LIMITS.UPLOAD_TIMEOUT_MS) {
    return R2_RELAY_LIMITS.URL_TTL_SECONDS;
  }
  return Math.min(
    Math.floor(R2_RELAY_LIMITS.OBJECT_TTL_MS / 1000),
    Math.max(R2_RELAY_LIMITS.URL_TTL_SECONDS, Math.ceil((budgetMs + 15 * 60_000) / 1000)),
  );
}

async function headR2StagingObject(
  config: NonNullable<ReturnType<typeof r2RelayConfig>>,
  key: string,
  expectedSize: number,
  signal?: AbortSignal,
): Promise<'match' | 'mismatch' | 'missing'> {
  try {
    // Compression negotiation can hide the stored object's byte count.
    const head = await r2Request(config, 'HEAD', key, {}, {
      headers: { [ACCEPT_ENCODING_HEADER]: 'identity' },
      signal,
    });
    const contentLength = head.headers.get('content-length');
    if (contentLength === null || !/^\d+$/.test(contentLength)) return 'mismatch';
    const size = Number(contentLength);
    return Number.isSafeInteger(size) && size === expectedSize ? 'match' : 'mismatch';
  } catch (err) {
    if (err instanceof Error && err.message === 'r2_status_404') return 'missing';
    throw err;
  }
}

async function abortR2Ticket(
  config: NonNullable<ReturnType<typeof r2RelayConfig>>,
  uploadIdParam: string,
  ticket: R2UploadTicket,
): Promise<void> {
  ticket.aborted = true;
  r2UploadTickets.delete(uploadIdParam);
  if (!ticket.cancelPromise) {
    ticket.cancelPromise = (async () => {
      if (ticket.completePromise) {
        await ticket.completePromise.catch(() => {});
      }
      if (ticket.mode === R2_RELAY_UPLOAD_MODE.MULTIPART && ticket.s3UploadId && !ticket.completedInR2) {
        let abortHit404 = false;
        await abortR2MultipartUpload(config, ticket.key, ticket.s3UploadId).catch((err) => {
          if (err instanceof Error && err.message === 'r2_status_404') abortHit404 = true;
        });
        if (abortHit404) {
          await r2Request(config, 'DELETE', ticket.key).then((res) => res.body?.cancel()).catch(() => {});
        }
      } else {
        await r2Request(config, 'DELETE', ticket.key).then((res) => res.body?.cancel()).catch(() => {});
      }
    })();
  }
  await ticket.cancelPromise;
}

function isOwnedR2UploadTicket(
  ticket: R2UploadTicket | undefined,
  access: { serverId: string; userId: string; sessionName?: string },
  now = Date.now(),
): ticket is R2UploadTicket {
  return Boolean(
    ticket
    && !ticket.aborted
    && ticket.serverId === access.serverId
    && ticket.userId === access.userId
    && ticket.sessionName === access.sessionName
    && ticket.expiresAt > now,
  );
}

function findReusableMultipartTicket(
  access: { serverId: string; userId: string; sessionName?: string },
  filename: string,
  size: number,
  clientUploadId: unknown,
  resumeUploadId: unknown,
  now = Date.now(),
): [string, R2UploadTicket] | null {
  if (typeof resumeUploadId === 'string' && resumeUploadId) {
    const candidate = r2UploadTickets.get(resumeUploadId);
    if (
      isOwnedR2UploadTicket(candidate, access, now)
      && candidate.mode === R2_RELAY_UPLOAD_MODE.MULTIPART
      && candidate.filename === filename
      && candidate.size === size
    ) {
      return [resumeUploadId, candidate];
    }
  }
  if (typeof clientUploadId === 'string' && clientUploadId) {
    for (const [id, candidate] of r2UploadTickets) {
      if (
        isOwnedR2UploadTicket(candidate, access, now)
        && candidate.mode === R2_RELAY_UPLOAD_MODE.MULTIPART
        && candidate.clientUploadId === clientUploadId
        && candidate.filename === filename
        && candidate.size === size
      ) {
        return [id, candidate];
      }
    }
  }
  return null;
}

function isR2DownloadTargetPreserved(
  before: SharedActorEnvelope['snapshot']['target'] | undefined,
  after: SharedActorEnvelope['snapshot']['target'] | undefined,
): boolean {
  if (!before || !after) return false;
  if (before.serverId !== after.serverId) return false;
  if (after.kind === 'server') return true;
  if (before.kind === 'server') return false;
  if (before.kind === 'main') {
    return after.kind === 'main' && after.sessionName === before.sessionName;
  }
  if (after.kind === 'main') {
    // Broadening from a sub-session share to its parent main-session share only
    // matters if they belong to the same server; keeping strict match unless server-wide.
    return false;
  }
  return after.kind === 'subsession' && after.subSessionId === before.subSessionId;
}

const EFFECTIVE_ACTOR_ROLE_RANK: Record<SharedActorEnvelope['effectiveActorRole'], number> = {
  viewer: 1,
  participant: 2,
  'server-member': 3,
  'server-manager': 4,
  system: 5,
};

function isR2DownloadAuthorityPreserved(
  before: SharedActorEnvelope | undefined,
  after: SharedActorEnvelope | undefined,
): boolean {
  // Unrestricted owner/member access during staging must never be signed after
  // narrowing to a share-restricted scope (or a narrower cutoff/target/role).
  if (!before) return after === undefined;
  if (!after) return true;
  if (after.actorUserId !== before.actorUserId) return false;
  if (EFFECTIVE_ACTOR_ROLE_RANK[after.effectiveActorRole] < EFFECTIVE_ACTOR_ROLE_RANK[before.effectiveActorRole]) {
    return false;
  }
  if (!isR2DownloadTargetPreserved(before.snapshot?.target, after.snapshot?.target)) return false;
  if (
    typeof before.snapshot?.historyCutoffAt === 'number'
    && typeof after.snapshot?.historyCutoffAt === 'number'
    && after.snapshot.historyCutoffAt > before.snapshot.historyCutoffAt
  ) {
    return false;
  }
  if (
    Array.isArray(before.snapshot?.coveringShareIds)
    && Array.isArray(after.snapshot?.coveringShareIds)
    && !before.snapshot.coveringShareIds.every((id) => after.snapshot.coveringShareIds.includes(id))
  ) {
    return false;
  }
  return true;
}

async function r2ControlPlaneAccess(c: Context, mode: SharedFileAccessMode) {
  const serverId = c.req.param('id')!;
  const userId = c.get('userId' as never) as string;
  const access = await authorizeSessionFileAccess(c, serverId, userId, mode);
  if (!access.ok) return { response: c.json({ error: 'forbidden' }, 403) } as const;
  const config = r2RelayConfig(c.env);
  const target = await c.env.DB.queryOne('SELECT node_role FROM servers WHERE id = $1', [serverId]) as { node_role?: string } | null;
  // Controlled nodes keep their established handle/authority path unchanged.
  if (!config || !target || target.node_role === 'controlled') {
    return { response: c.body(null, 204) } as const;
  }
  return { config, serverId, userId, sessionName: access.sessionName, sharedActor: access.sharedActor } as const;
}

async function r2RouteAccess(c: Context, mode: SharedFileAccessMode) {
  const control = await r2ControlPlaneAccess(c, mode);
  if ('response' in control) return { response: control.response } as const;
  const bridge = WsBridge.get(control.serverId);
  if (!bridge.hasDaemonCapability(R2_RELAY_CAPABILITY)) {
    return { response: c.body(null, 204) } as const;
  }
  if (!bridge.isDaemonConnected()) {
    daemonPodRebalancer.requestDaemonRebalance(control.serverId, c.env.DB);
    return { response: c.json({ error: 'daemon_offline' }, 503) } as const;
  }
  if (control.sharedActor && !hasSharedActorCapability(bridge)) {
    return { response: c.json({ error: 'capability_unavailable' }, 409) } as const;
  }
  return {
    config: control.config,
    bridge,
    serverId: control.serverId,
    userId: control.userId,
    sessionName: control.sessionName,
    sharedActor: control.sharedActor,
  } as const;
}
fileTransferRoutes.post(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`, async (c) => {
  const access = await r2RouteAccess(c, 'write'); if ('response' in access) return access.response;
  const body = await readBoundedJsonObject(c.req.raw, 8192);
  if (!body.ok) return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  const { filename, size, clientUploadId, destinationDirectory, multipart, resumeUploadId } = body.value;
  if (typeof filename !== 'string' || filename.length > 255 || !Number.isSafeInteger(size)
    || (size as number) < 0 || (size as number) > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE
    || (clientUploadId !== undefined && !isDirectFileTransferClientUploadId(clientUploadId))
    || (destinationDirectory !== undefined && (typeof destinationDirectory !== 'string' || destinationDirectory.length > 4096))
    || (multipart !== undefined && typeof multipart !== 'boolean')
    || (resumeUploadId !== undefined && (typeof resumeUploadId !== 'string' || resumeUploadId.length === 0 || resumeUploadId.length > 64))) {
    return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  }
  if (destinationDirectory) {
    return c.json({ error: 'capability_unavailable' }, 409);
  }
  const now = Date.now();
  for (const [id, ticket] of r2UploadTickets) if (ticket.expiresAt <= now || ticket.aborted) r2UploadTickets.delete(id);

  const fileSize = size as number;
  if (multipart === true && fileSize > R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES) {
    const respondWithTicket = async (existingId: string, existing: R2UploadTicket) => {
      if (existing.aborted) return null;
      const partSize = existing.partSize!;
      const totalParts = existing.totalParts!;
      if (existing.completePromise) {
        await existing.completePromise.catch(() => {});
      }
      if (existing.aborted) return null;
      if (existing.completedInR2) {
        existing.expiresAt = Date.now() + R2_RELAY_LIMITS.OBJECT_TTL_MS;
        return c.json({
          id: existingId,
          mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
          partSize,
          totalParts,
          uploadedParts: Array.from({ length: totalParts }, (_, i) => i + 1),
          resumed: true,
          completed: true,
        });
      }
      try {
        const parts = await listR2MultipartParts(access.config, existing.key, existing.s3UploadId!);
        const uploadedParts = parts
          .filter((p) => p.size === expectedR2PartSize(fileSize, partSize, p.partNumber, totalParts))
          .map((p) => p.partNumber);
        existing.expiresAt = Date.now() + R2_RELAY_LIMITS.OBJECT_TTL_MS;
        return c.json({
          id: existingId,
          mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
          partSize,
          totalParts,
          uploadedParts,
          resumed: true,
        });
      } catch (err) {
        if (err instanceof Error && err.message === 'r2_status_404') {
          let headStatus: Awaited<ReturnType<typeof headR2StagingObject>>;
          try {
            headStatus = await headR2StagingObject(access.config, existing.key, fileSize);
          } catch (headErr) {
            return r2RelayBadGateway(c, access.serverId, 'resume_head', headErr);
          }
          if (headStatus === 'match') {
            existing.completedInR2 = true;
            existing.expiresAt = Date.now() + R2_RELAY_LIMITS.OBJECT_TTL_MS;
            return c.json({
              id: existingId,
              mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
              partSize,
              totalParts,
              uploadedParts: Array.from({ length: totalParts }, (_, i) => i + 1),
              resumed: true,
              completed: true,
            });
          }
          r2UploadTickets.delete(existingId);
          return undefined;
        }
        return r2RelayBadGateway(c, access.serverId, 'resume_list_parts', err);
      }
    };

    const reusable = findReusableMultipartTicket(access, filename, fileSize, clientUploadId, resumeUploadId, now);
    if (reusable) {
      const reusedResponse = await respondWithTicket(reusable[0], reusable[1]);
      if (reusedResponse === null) return c.json({ error: 'upload_canceled' }, 409);
      if (reusedResponse) return reusedResponse;
    }

    const stageIdentityKey = typeof clientUploadId === 'string' && clientUploadId
      ? `${access.serverId}\0${access.userId}\0${access.sessionName ?? ''}\0${clientUploadId}\0${filename}\0${fileSize}`
      : '';
    const existingInFlight = stageIdentityKey ? r2StagingInFlight.get(stageIdentityKey) : undefined;
    if (existingInFlight && !existingInFlight.aborted) {
      existingInFlight.waiters += 1;
      const reqSignal = c.req.raw.signal;
      let decremented = false;
      const onJoinerAbort = () => {
        if (!decremented) {
          decremented = true;
          existingInFlight.waiters = Math.max(0, existingInFlight.waiters - 1);
          if (existingInFlight.waiters === 0) existingInFlight.aborted = true;
        }
      };
      reqSignal?.addEventListener('abort', onJoinerAbort, { once: true });
      try {
        const joined = await existingInFlight.promise;
        if (existingInFlight.aborted || joined.ticket.aborted) {
          await abortR2Ticket(access.config, joined.id, joined.ticket);
          return c.json({ error: 'upload_canceled' }, 409);
        }
        if (reqSignal?.aborted) {
          return c.json({ error: 'upload_canceled' }, 409);
        }
        return c.json({
          id: joined.id,
          mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
          partSize: joined.ticket.partSize!,
          totalParts: joined.ticket.totalParts!,
          uploadedParts: [],
          resumed: false,
        });
      } catch (err) {
        if (existingInFlight.aborted || reqSignal?.aborted) {
          return c.json({ error: 'upload_canceled' }, 409);
        }
        return r2RelayBadGateway(c, access.serverId, 'join_multipart_create', err);
      } finally {
        reqSignal?.removeEventListener('abort', onJoinerAbort);
        if (!decremented) {
          decremented = true;
          existingInFlight.waiters = Math.max(0, existingInFlight.waiters - 1);
        }
      }
    }

    if (r2UploadTickets.size >= 1000) return c.json({ error: R2_RELAY_ERROR.FAILED }, 429);
    const id = randomHex(16);
    const key = r2StagingKey(filename);
    const partSize = computeR2MultipartPartSize(fileSize);
    const totalParts = Math.ceil(fileSize / partSize);
    const reqSignal = c.req.raw.signal;

    const inFlight: R2InFlightStage = {
      id,
      key,
      serverId: access.serverId,
      userId: access.userId,
      sessionName: access.sessionName,
      filename,
      size: fileSize,
      clientUploadId: typeof clientUploadId === 'string' ? clientUploadId : '',
      aborted: Boolean(reqSignal?.aborted),
      waiters: 1,
      promise: null as never,
    };
    let ownerDecremented = false;
    const onOwnerAbort = () => {
      if (!ownerDecremented) {
        ownerDecremented = true;
        inFlight.waiters = Math.max(0, inFlight.waiters - 1);
        if (inFlight.waiters === 0) inFlight.aborted = true;
      }
    };
    reqSignal?.addEventListener('abort', onOwnerAbort, { once: true });

    const createPromise = (async () => {
      const s3UploadId = await createR2MultipartUpload(access.config, key);
      if (inFlight.aborted || inFlight.waiters <= 0) {
        await abortR2MultipartUpload(access.config, key, s3UploadId).catch(() => {});
        throw new Error('upload_canceled');
      }
      const ticket: R2UploadTicket = {
        serverId: access.serverId,
        userId: access.userId,
        key,
        filename,
        size: fileSize,
        expiresAt: Date.now() + R2_RELAY_LIMITS.OBJECT_TTL_MS,
        sessionName: access.sessionName,
        mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
        s3UploadId,
        partSize,
        totalParts,
        completedInR2: false,
        ...(access.sharedActor ? { sharedActor: access.sharedActor } : {}),
        ...(typeof clientUploadId === 'string' ? { clientUploadId } : {}),
      };
      r2UploadTickets.set(id, ticket);
      return { id, ticket };
    })().finally(() => {
      if (stageIdentityKey && r2StagingInFlight.get(stageIdentityKey) === inFlight) {
        r2StagingInFlight.delete(stageIdentityKey);
      }
    });
    inFlight.promise = createPromise;
    if (stageIdentityKey) r2StagingInFlight.set(stageIdentityKey, inFlight);

    try {
      const created = await createPromise;
      if (inFlight.aborted || created.ticket.aborted) {
        await abortR2Ticket(access.config, created.id, created.ticket);
        return c.json({ error: 'upload_canceled' }, 409);
      }
      if (reqSignal?.aborted) {
        return c.json({ error: 'upload_canceled' }, 409);
      }
      return c.json({
        id: created.id,
        mode: R2_RELAY_UPLOAD_MODE.MULTIPART,
        partSize,
        totalParts,
        uploadedParts: [],
        resumed: false,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'upload_canceled') {
        return c.json({ error: 'upload_canceled' }, 409);
      }
      return r2RelayBadGateway(c, access.serverId, 'create_multipart', err);
    } finally {
      reqSignal?.removeEventListener('abort', onOwnerAbort);
      if (!ownerDecremented) {
        ownerDecremented = true;
        inFlight.waiters = Math.max(0, inFlight.waiters - 1);
      }
    }
  }

  if (r2UploadTickets.size >= 1000) return c.json({ error: R2_RELAY_ERROR.FAILED }, 429);
  const id = randomHex(16); const key = r2StagingKey(filename);
  r2UploadTickets.set(id, { serverId: access.serverId, userId: access.userId, key, filename, size: fileSize,
    expiresAt: now + R2_RELAY_LIMITS.OBJECT_TTL_MS, sessionName: access.sessionName, mode: R2_RELAY_UPLOAD_MODE.SINGLE,
    ...(access.sharedActor ? { sharedActor: access.sharedActor } : {}),
    ...(typeof clientUploadId === 'string' ? { clientUploadId } : {}),
    ...(typeof destinationDirectory === 'string' ? { destinationDirectory } : {}) });
  return c.json({ id, url: presignR2(access.config, 'PUT', key, {}, now, { 'content-length': String(fileSize) }) });
});
fileTransferRoutes.post(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:uploadId/parts`, async (c) => {
  const access = await r2RouteAccess(c, 'write'); if ('response' in access) return access.response;
  const ticket = r2UploadTickets.get(c.req.param('uploadId')!);
  if (!isOwnedR2UploadTicket(ticket, access)) {
    return c.json({ error: R2_RELAY_ERROR.EXPIRED }, 403);
  }
  if (ticket.mode !== R2_RELAY_UPLOAD_MODE.MULTIPART || !ticket.s3UploadId || !ticket.partSize || !ticket.totalParts) {
    return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  }
  const body = await readBoundedJsonObject(c.req.raw, 4096);
  if (!body.ok) return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  const rawParts = body.value.partNumbers;
  if (!Array.isArray(rawParts) || rawParts.length === 0 || rawParts.length > R2_RELAY_LIMITS.MULTIPART_PART_BATCH_MAX) {
    return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  }
  const seen = new Set<number>();
  const parts: Array<{ partNumber: number; url: string; contentLength: number }> = [];
  const now = Date.now();
  for (const partNum of rawParts) {
    if (typeof partNum !== 'number' || !Number.isSafeInteger(partNum) || partNum < 1 || partNum > ticket.totalParts || seen.has(partNum)) {
      return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
    }
    seen.add(partNum);
    const contentLength = expectedR2PartSize(ticket.size, ticket.partSize, partNum, ticket.totalParts);
    parts.push({
      partNumber: partNum,
      url: presignR2PartUpload(access.config, ticket.key, ticket.s3UploadId, partNum, contentLength, now),
      contentLength,
    });
  }
  ticket.expiresAt = now + R2_RELAY_LIMITS.OBJECT_TTL_MS;
  return c.json({ parts });
});
fileTransferRoutes.delete(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`, async (c) => {
  const access = await r2ControlPlaneAccess(c, 'write'); if ('response' in access) return access.response;
  const clientUploadId = c.req.query('clientUploadId');
  if (!clientUploadId || !isDirectFileTransferClientUploadId(clientUploadId)) {
    return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  }
  for (const entry of r2StagingInFlight.values()) {
    if (entry.serverId === access.serverId && entry.userId === access.userId
      && entry.sessionName === access.sessionName && entry.clientUploadId === clientUploadId) {
      entry.aborted = true;
    }
  }
  const matching: Array<[string, R2UploadTicket]> = [];
  for (const [id, ticket] of r2UploadTickets) {
    if (ticket.serverId === access.serverId && ticket.userId === access.userId
      && ticket.sessionName === access.sessionName && ticket.clientUploadId === clientUploadId) {
      matching.push([id, ticket]);
    }
  }
  for (const [id, ticket] of matching) {
    await abortR2Ticket(access.config, id, ticket);
  }
  return c.json({ ok: true });
});
fileTransferRoutes.delete(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:uploadId`, async (c) => {
  const access = await r2ControlPlaneAccess(c, 'write'); if ('response' in access) return access.response;
  const uploadIdParam = c.req.param('uploadId')!;
  const ticket = r2UploadTickets.get(uploadIdParam);
  if (ticket) {
    if (ticket.serverId !== access.serverId || ticket.userId !== access.userId || ticket.sessionName !== access.sessionName) {
      return c.json({ error: 'forbidden' }, 403);
    }
    await abortR2Ticket(access.config, uploadIdParam, ticket);
  }
  return c.json({ ok: true });
});
fileTransferRoutes.post(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/:uploadId/commit`, async (c) => {
  const access = await r2RouteAccess(c, 'write'); if ('response' in access) return access.response;
  const uploadIdParam = c.req.param('uploadId')!;
  const ticket = r2UploadTickets.get(uploadIdParam);
  if (!isOwnedR2UploadTicket(ticket, access)) {
    return c.json({ error: R2_RELAY_ERROR.EXPIRED }, 403);
  }
  if (ticket.destinationDirectory) {
    return c.json({ error: 'capability_unavailable' }, 409);
  }
  const wantsStream = (c.req.header('accept') ?? '').toLowerCase().includes('application/x-ndjson');

  try {
    let preflightParts: R2MultipartPartInfo[] | null = null;
    if (!ticket.committedAttachment && !ticket.completedInR2) {
      if (ticket.mode === R2_RELAY_UPLOAD_MODE.MULTIPART) {
        if (!ticket.s3UploadId || !ticket.partSize || !ticket.totalParts) {
          return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
        }
        if (!ticket.completePromise) {
          try {
            const listed = await listR2MultipartParts(
              access.config,
              ticket.key,
              ticket.s3UploadId,
              AbortSignal.timeout(R2_COMMIT_PREFLIGHT_TIMEOUT_MS),
            );
            const byPart = new Map<number, R2MultipartPartInfo>();
            for (const part of listed) byPart.set(part.partNumber, part);
            const missingParts: number[] = [];
            const verifiedParts: R2MultipartPartInfo[] = [];
            for (let partNumber = 1; partNumber <= ticket.totalParts; partNumber++) {
              const expectedLen = expectedR2PartSize(ticket.size, ticket.partSize, partNumber, ticket.totalParts);
              const found = byPart.get(partNumber);
              if (!found || found.size !== expectedLen) {
                missingParts.push(partNumber);
              } else {
                verifiedParts.push(found);
              }
            }
            if (missingParts.length > 0) {
              return c.json({ error: R2_RELAY_ERROR.INCOMPLETE, missingParts }, 409);
            }
            preflightParts = verifiedParts;
          } catch (err) {
            if (err instanceof Error && err.message === 'r2_status_404') {
              const headStatus = await headR2StagingObject(
                access.config,
                ticket.key,
                ticket.size,
                AbortSignal.timeout(R2_COMMIT_PREFLIGHT_TIMEOUT_MS),
              );
              if (headStatus === 'match') {
                ticket.completedInR2 = true;
              } else {
                r2UploadTickets.delete(uploadIdParam);
                return c.json({ error: R2_RELAY_ERROR.EXPIRED }, 403);
              }
            } else {
              throw err;
            }
          }
        }
      } else {
        const headStatus = await headR2StagingObject(
          access.config,
          ticket.key,
          ticket.size,
          AbortSignal.timeout(R2_COMMIT_PREFLIGHT_TIMEOUT_MS),
        );
        if (headStatus !== 'match') {
          return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
        }
      }
    }

    const ensureCompletedInR2 = async (): Promise<void> => {
      if (ticket.completedInR2) return;
      if (ticket.completePromise) {
        await ticket.completePromise;
        return;
      }
      const completeP = (async () => {
        if (ticket.aborted) throw new Error('upload_canceled');
        let partsToComplete = preflightParts;
        if (!partsToComplete) {
          const listed = await listR2MultipartParts(access.config, ticket.key, ticket.s3UploadId!);
          const byPart = new Map<number, R2MultipartPartInfo>();
          for (const part of listed) byPart.set(part.partNumber, part);
          const missing: number[] = [];
          const verified: R2MultipartPartInfo[] = [];
          for (let partNumber = 1; partNumber <= ticket.totalParts!; partNumber++) {
            const expectedLen = expectedR2PartSize(ticket.size, ticket.partSize!, partNumber, ticket.totalParts!);
            const found = byPart.get(partNumber);
            if (!found || found.size !== expectedLen) missing.push(partNumber);
            else verified.push(found);
          }
          if (missing.length > 0) {
            throw Object.assign(new Error(R2_RELAY_ERROR.INCOMPLETE), { missingParts: missing });
          }
          partsToComplete = verified;
        }
        try {
          await completeR2MultipartUpload(access.config, ticket.key, ticket.s3UploadId!, partsToComplete);
          ticket.completedInR2 = true;
        } catch (err) {
          const headStatus = await headR2StagingObject(
            access.config,
            ticket.key,
            ticket.size,
            AbortSignal.timeout(R2_COMMIT_PREFLIGHT_TIMEOUT_MS),
          ).catch(() => null);
          if (headStatus === 'match') {
            ticket.completedInR2 = true;
            return;
          }
          throw err;
        }
      })().finally(() => {
        if (ticket.completePromise === completeP) ticket.completePromise = undefined;
      });
      ticket.completePromise = completeP;
      await completeP;
    };

    const startOrJoinDaemonPull = (): Promise<AttachmentRef> => {
      if (ticket.aborted) return Promise.reject(new Error('upload_canceled'));
      if (ticket.committedAttachment) return Promise.resolve(ticket.committedAttachment);
      if (ticket.commitPromise) return ticket.commitPromise;
      const wsUploadId = randomHex(16);
      const sharedActor = access.sharedActor ?? ticket.sharedActor;
      const promise = (async () => {
        if (ticket.aborted) throw new Error('upload_canceled');
        const result = await access.bridge.sendFileTransferRequest(wsUploadId, {
          type: FILE_TRANSFER_MSG.UPLOAD_FETCH,
          relayMode: FILE_RELAY_MODE.R2,
          uploadId: wsUploadId,
          filename: fileTransferLegacyFilename(wsUploadId, ticket.filename),
          originalName: ticket.filename,
          mime: 'application/octet-stream',
          size: ticket.size,
          downloadUrl: presignR2(access.config, 'GET', ticket.key, {}, Date.now(), {}, r2DaemonFetchTtlSeconds(ticket.size)),
          clientUploadId: ticket.clientUploadId ?? uploadIdParam,
          ...(ticket.destinationDirectory ? { destinationDirectory: ticket.destinationDirectory } : {}),
          ...(ticket.sessionName ? { sessionName: ticket.sessionName } : {}),
          ...(sharedActor ? { sharedActor } : {}),
        }, fileTransferUploadTimeoutMs(ticket.size), (msg) => {
          if (msg.type === 'file.upload_progress' && typeof msg.loaded === 'number' && ticket.progressListeners) {
            const total = typeof msg.total === 'number' && msg.total > 0 ? msg.total : ticket.size;
            for (const listener of ticket.progressListeners) listener(msg.loaded, total);
          }
        });
        if (result.type !== FILE_TRANSFER_MSG.UPLOAD_DONE) {
          const errCode = typeof (result as { code?: unknown }).code === 'string'
            ? (result as { code: string }).code
            : undefined;
          const errMsg = typeof (result as { message?: unknown }).message === 'string'
            ? (result as { message: string }).message
            : (typeof (result as { error?: unknown }).error === 'string' ? (result as { error: string }).error : undefined);
          if (errCode === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || errMsg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
            throw new Error(FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
          }
          throw new Error(R2_RELAY_ERROR.FAILED);
        }
        const attachment = result.attachment as AttachmentRef;
        attachment.serverId = access.serverId;
        ticket.committedAttachment = attachment;
        ticket.expiresAt = Math.min(ticket.expiresAt, Date.now() + 5 * 60_000);
        return attachment;
      })().finally(() => {
        if (ticket.commitPromise === promise) ticket.commitPromise = undefined;
      });
      ticket.commitPromise = promise;
      return promise;
    };

    const ensureCompleteAndPull = async (): Promise<AttachmentRef> => {
      if (ticket.aborted) throw new Error('upload_canceled');
      if (ticket.committedAttachment) return ticket.committedAttachment;
      if (ticket.mode === R2_RELAY_UPLOAD_MODE.MULTIPART) {
        await ensureCompletedInR2();
      }
      if (ticket.aborted) throw new Error('upload_canceled');
      return await startOrJoinDaemonPull();
    };

    if (!wantsStream) {
      const attachment = await ensureCompleteAndPull();
      if (ticket.mode === R2_RELAY_UPLOAD_MODE.SINGLE) r2UploadTickets.delete(uploadIdParam);
      return c.json({ ok: true, attachment });
    }

    let canceled = false;
    let stopProgress = () => {};
    const encoder = new TextEncoder();
    return new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        const write = (payload: unknown) => {
          if (!canceled) controller.enqueue(encoder.encode(jsonLine(payload)));
        };
        const tracker = createR2Progress(ticket.size);
        let latestLoaded = 0;
        let lastFrameAt = Date.now();
        const listener = (loaded: number) => {
          latestLoaded = Math.max(latestLoaded, loaded);
          lastFrameAt = Date.now();
          write(tracker(latestLoaded));
        };
        ticket.progressListeners ??= new Set();
        ticket.progressListeners.add(listener);
        // Send initial NDJSON frame immediately before R2 Complete/daemon pull so proxies see live headers + bytes.
        write(tracker(0));
        const heartbeat = setInterval(() => {
          if (Date.now() - lastFrameAt >= R2_RELAY_LIMITS.COMMIT_HEARTBEAT_MS) {
            lastFrameAt = Date.now();
            write(tracker(latestLoaded));
          }
        }, Math.min(R2_RELAY_LIMITS.COMMIT_HEARTBEAT_MS, 2_000));
        heartbeat.unref?.();
        stopProgress = () => {
          clearInterval(heartbeat);
          ticket.progressListeners?.delete(listener);
        };
        try {
          const attachment = await ensureCompleteAndPull();
          write({ phase: R2_RELAY_PHASE.DONE, ok: true, attachment });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = (err as { code?: unknown } | null)?.code;
          if (msg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || code === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
            write({ phase: R2_RELAY_PHASE.ERROR, error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
          } else if (msg === 'upload_canceled') {
            write({ phase: R2_RELAY_PHASE.ERROR, error: 'upload_canceled' });
          } else {
            write({ phase: R2_RELAY_PHASE.ERROR, error: R2_RELAY_ERROR.FAILED });
          }
        } finally {
          stopProgress();
          if (!canceled) controller.close();
        }
      },
      cancel() {
        canceled = true;
        stopProgress();
      },
    }), {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: unknown } | null)?.code;
    if (msg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || code === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
      return c.json({ error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN }, 403);
    }
    if (msg === 'upload_canceled') {
      return c.json({ error: 'upload_canceled' }, 409);
    }
    return r2RelayBadGateway(c, access.serverId, 'commit', err);
  }
});
fileTransferRoutes.post(`/:id/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/:attachmentId`, async (c) => {
  const access = await r2RouteAccess(c, 'read'); if ('response' in access) return access.response;
  const attachmentId = c.req.param('attachmentId');
  if (!isOpaqueAttachmentId(attachmentId)) return c.json({ error: R2_RELAY_ERROR.INVALID }, 400);
  const downloadId = randomHex(16); const key = r2StagingKey('download');
  let canceled = false;
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      const write = (payload: unknown) => { if (!canceled) controller.enqueue(encoder.encode(jsonLine(payload))); };
      try {
        const result = await access.bridge.sendFileTransferRequest(downloadId, {
          type: R2_RELAY_MSG.DOWNLOAD, downloadId, attachmentId, uploadUrl: presignR2(access.config, 'PUT', key),
          ...(access.sharedActor ? { sharedActor: access.sharedActor } : {}),
        }, fileTransferUploadTimeoutMs(FILE_TRANSFER_LIMITS.MAX_FILE_SIZE), (msg) => {
          if (msg.type === R2_RELAY_MSG.PROGRESS) write(msg);
        });
        if (result.type !== R2_RELAY_MSG.DONE) {
          const errCode = typeof (result as { code?: unknown }).code === 'string'
            ? (result as { code: string }).code
            : undefined;
          const errMsg = typeof (result as { message?: unknown }).message === 'string'
            ? (result as { message: string }).message
            : (typeof (result as { error?: unknown }).error === 'string' ? (result as { error: string }).error : undefined);
          if (errCode === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || errMsg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
            write({ phase: R2_RELAY_PHASE.ERROR, error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
            return;
          }
          throw new Error(R2_RELAY_ERROR.FAILED);
        }
        // Re-verify fresh credentials AND resource access after daemon staging completes,
        // before signing or returning an R2 GET URL, so mid-staging revocation/role loss fails closed.
        let cleanupStaged = true;
        try {
          const freshAuth = await resolveAuthOutcomeFresh(c);
          if (
            !freshAuth.auth
            || freshAuth.auth.userId !== access.userId
            || freshAuth.auth.nodeRole === NODE_ROLE.CONTROLLED
            || freshAuth.auth.scope === 'doc_collaborator'
            || await isRequestAccountWebSessionRevoked(c, freshAuth.auth.userId, undefined, freshAuth.auth)
          ) {
            write({
              phase: R2_RELAY_PHASE.ERROR,
              error: freshAuth.identityChanged ? AUTH_IDENTITY_ERRORS.CHANGED : 'forbidden',
            });
            return;
          }
          const freshControl = await r2ControlPlaneAccess(c, 'read');
          if ('response' in freshControl || !isR2DownloadAuthorityPreserved(access.sharedActor, freshControl.sharedActor)) {
            write({ phase: R2_RELAY_PHASE.ERROR, error: 'forbidden' });
            return;
          }
          if (canceled) {
            return;
          }
          cleanupStaged = false;
          // Include a signed disposition so cross-origin native/browser navigation saves, not renders, the file.
          const filename = String(result.filename || 'download');
          const url = presignR2(freshControl.config, 'GET', key, {
            'response-content-disposition': attachmentContentDisposition('attachment', filename),
          });
          write({ phase: R2_RELAY_PHASE.READY, url });
        } finally {
          if (cleanupStaged) {
            void r2Request(access.config, 'DELETE', key).then((res) => res.body?.cancel()).catch(() => {});
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as { code?: unknown } | null)?.code;
        if (msg === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN || code === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
          write({ phase: R2_RELAY_PHASE.ERROR, error: FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN });
        } else {
          write({ phase: R2_RELAY_PHASE.ERROR, error: R2_RELAY_ERROR.FAILED });
        }
      }
      finally { if (!canceled) controller.close(); }
    },
    cancel() { canceled = true; },
  }), { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' } });
});
