import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat, statfs, unlink, rename, writeFile, lstat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import path from 'node:path';
import logger from '../util/logger.js';
import { isPathInsideUploadServiceRoot, publishWindowsCrossRootFile } from '../node/windows-upload-root.js';
import {
  DIRECT_CONNECTIVITY_RUNTIME_ERROR,
  DIRECT_CONNECTIVITY_RUNTIME_STATE,
  DIRECT_FILE_TRANSFER_DATA_MSG,
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_ERROR,
  directFileTransferAttemptBindingMatches,
  DIRECT_FILE_TRANSFER_HEALTH_CHANNEL_PREFIX,
  DIRECT_FILE_TRANSFER_ERROR_SCOPE,
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_LIMITS,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_OPERATION_CHANNEL_PREFIX,
  DIRECT_FILE_TRANSFER_OPERATION_STATE,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
  DIRECT_FILE_TRANSFER_TERMINAL_STATE,
  validateDirectFileTransferDaemonCommand,
  validateDirectFileTransferDataMessage,
  type DirectFileTransferAttemptBinding,
  type DirectFileTransferDaemonCommand,
  type DirectFileTransferDirection,
  type DirectFileTransferError,
  type DirectFileTransferIceServerConfig,
  type DirectFileTransferLeaseIce,
  type DirectFileTransferLeaseOffer,
  type DirectFileTransferLeasePrepare,
  type DirectConnectivityCandidateInfo,
  type DirectFileTransferPrepare,
  type DirectFileTransferTerminalState,
  type DirectConnectivityRuntimeError,
  type DirectConnectivityRuntimeStatus,
} from '../../shared/direct-file-transfer.js';
import type { AttachmentRef } from '../../shared/transport/file-transfer.js';
import {
  createDirectUploadFilename,
  ensureUploadDirectory,
  resolveUploadPath,
  type DirectFileDownloadSource,
} from './file-transfer-handler.js';

import {
  DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX,
  DIRECT_FILE_TRANSFER_HOST_METHOD,
  DIRECT_FILE_TRANSFER_WORKER_KIND,
  DIRECT_FILE_TRANSFER_WORKER_MSG,
  DIRECT_FILE_TRANSFER_WORKER_PROTOCOL_VERSION,
  validateDirectFileTransferWorkerEnvelope,
} from '../../shared/direct-file-transfer.js';
import { decodeSessionIdentityDirectHandle, type SessionIdentityScope } from '../../shared/session-identity.js';

/**
 * The worker's stand-in for a main-thread transport.
 *
 * The socket stays on the main thread; the worker addresses it only by opaque
 * id. Keeping the `.send()` shape means every existing call site is unchanged,
 * so moving this module across the thread boundary did not rewrite its logic.
 */
interface WorkerControlSender {
  send(message: unknown): unknown;
}

/**
 * Spawn-scoped identity, supplied by the parent at boot. Every envelope this
 * worker emits carries it so a reply that outlives a crash-and-replace is
 * recognisably stale on arrival and is dropped by the parent.
 */
let activeWorkerGeneration = 0;
let childProcessPost: ((envelope: Record<string, unknown>) => void) | null = null;
let inProcessPost: ((envelope: Record<string, unknown>) => void) | null = null;
let requestHardRecycle: (() => void) | null = null;

function post(envelope: Record<string, unknown>): void {
  const stamped = {
    v: DIRECT_FILE_TRANSFER_WORKER_PROTOCOL_VERSION,
    generation: activeWorkerGeneration,
    ...envelope,
  };
  if (childProcessPost) childProcessPost(stamped);
  else inProcessPost?.(stamped);
}

/* --------------------------------------------------------------------------
 * Host authority calls.
 *
 * Attachment registration and client-upload claims are single-authority state
 * shared with the RELAY path, which runs on the main thread. Keeping a second
 * copy in this isolate is what let a direct and a relay upload claim the same
 * id independently, and hid worker-registered attachments from the main thread.
 * The worker therefore owns none of it and asks the host instead.
 *
 * Only metadata crosses. File contents are read, hashed and written here and
 * never appear in a host call.
 * ------------------------------------------------------------------------ */

interface PendingHostCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

const pendingHostCalls = new Map<string, PendingHostCall>();
let hostCallSeq = 0;

class DirectFileTransferHostCallTimeout extends Error {
  readonly code = DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT;

  constructor() {
    super(DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT);
    this.name = 'DirectFileTransferHostCallTimeout';
  }
}

function isHostCallTimeout(error: unknown): boolean {
  return error instanceof DirectFileTransferHostCallTimeout
    || (error as { code?: unknown } | null)?.code === DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT;
}

/**
 * In-process host, for tests that exercise the state machine directly.
 *
 * Deliberately an explicit seam rather than an implicit "no child transport
 * means I am the host" fallback: that fallback would silently reinstate the two-copy
 * authority bug the host call exists to remove, in any future path where
 * parentPort happened to be absent. Production must fail closed instead.
 */
let inProcessHost: ((method: string, args: unknown[]) => Promise<unknown>) | null = null;

export function __setDirectFileTransferWorkerHostForTests(
  host: ((method: string, args: unknown[]) => Promise<unknown>) | null,
): void {
  inProcessHost = host;
}

function callHost(method: string, args: unknown[]): Promise<unknown> {
  if (inProcessHost) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new DirectFileTransferHostCallTimeout()), DIRECT_FILE_TRANSFER_LIMITS.HOST_CALL_TIMEOUT_MS);
      timer.unref?.();
    });
    return Promise.race([inProcessHost(method, args), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
  if (!childProcessPost && !inProcessPost) {
    return Promise.reject(new Error('direct_file_transfer_host_unavailable'));
  }
  hostCallSeq += 1;
  const callId = `dft-host-${activeWorkerGeneration}-${hostCallSeq}`;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = pendingHostCalls.get(callId);
      if (!pending) return;
      pendingHostCalls.delete(callId);
      pending.reject(new DirectFileTransferHostCallTimeout());
    }, DIRECT_FILE_TRANSFER_LIMITS.HOST_CALL_TIMEOUT_MS);
    timer.unref?.();
    pendingHostCalls.set(callId, { resolve, reject, timer });
    try {
      post({ type: DIRECT_FILE_TRANSFER_WORKER_MSG.HOST_CALL, callId, method, args });
    } catch (error) {
      clearTimeout(timer);
      pendingHostCalls.delete(callId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Test-only seam for proving that a stalled host RPC is bounded. */
export function __callDirectFileTransferHostForTests(method: string, args: unknown[]): Promise<unknown> {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only direct file transfer host seam');
  return callHost(method, args);
}

function settleHostCall(callId: string, ok: boolean, value: unknown, error?: string): void {
  const pending = pendingHostCalls.get(callId);
  if (!pending) return;
  pendingHostCalls.delete(callId);
  if (pending.timer) clearTimeout(pending.timer);
  if (ok) pending.resolve(value);
  else pending.reject(new Error(error ?? 'direct_file_transfer_host_call_failed'));
}

/**
 * Fail every in-flight host call.
 *
 * A host that will never answer must not leave upload/download paths awaiting
 * forever; failing closed surfaces the error to the existing transfer error
 * handling instead of stranding the attempt.
 */
function rejectAllHostCalls(reason: string): void {
  for (const [callId, pending] of [...pendingHostCalls]) {
    pendingHostCalls.delete(callId);
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(new Error(reason));
  }
}

/**
 * Opaque claim handle.
 *
 * The real claim token is a symbol, which structured clone cannot carry, so the
 * host keeps the symbol and the worker holds only this string handle.
 */
type UploadClaimHandle = string;

async function tryClaimClientUpload(operationId: string): Promise<UploadClaimHandle | null> {
  const value = await callHost(DIRECT_FILE_TRANSFER_HOST_METHOD.TRY_CLAIM_CLIENT_UPLOAD, [operationId]);
  return typeof value === 'string' ? value : null;
}

async function releaseClientUploadClaim(operationId: string, handle: UploadClaimHandle): Promise<void> {
  await callHost(DIRECT_FILE_TRANSFER_HOST_METHOD.RELEASE_CLIENT_UPLOAD_CLAIM, [operationId, handle]);
}

async function touchClientUploadClaim(operationId: string, handle: UploadClaimHandle): Promise<void> {
  await callHost(DIRECT_FILE_TRANSFER_HOST_METHOD.TOUCH_CLIENT_UPLOAD_CLAIM, [operationId, handle]);
}

async function lookupAttachmentByClientUploadId(clientUploadId: string): Promise<AttachmentRef | undefined> {
  const value = await callHost(
    DIRECT_FILE_TRANSFER_HOST_METHOD.LOOKUP_ATTACHMENT_BY_CLIENT_UPLOAD_ID, [clientUploadId],
  );
  return (value ?? undefined) as AttachmentRef | undefined;
}

async function resolveDirectFileDownloadSource(previewHandle: string): Promise<DirectFileDownloadSource> {
  return await callHost(
    DIRECT_FILE_TRANSFER_HOST_METHOD.RESOLVE_DIRECT_FILE_DOWNLOAD_SOURCE, [previewHandle],
  ) as DirectFileDownloadSource;
}

async function finalizeDirectUploadedFile(params: Record<string, unknown>): Promise<AttachmentRef> {
  return await callHost(
    DIRECT_FILE_TRANSFER_HOST_METHOD.FINALIZE_DIRECT_UPLOADED_FILE, [params],
  ) as AttachmentRef;
}

interface IdentityDownloadSource { content: string; filename: string; size: number }
interface IdentityUploadFinalizeResult { contentHash: string; revision: number; updatedAt: number }

async function resolveIdentityDownloadSource(previewHandle: string): Promise<IdentityDownloadSource> {
  return await callHost(
    DIRECT_FILE_TRANSFER_HOST_METHOD.RESOLVE_IDENTITY_DOWNLOAD_SOURCE, [previewHandle],
  ) as IdentityDownloadSource;
}

async function finalizeIdentityUpload(params: {
  scope: SessionIdentityScope; scopeKey: string; content: string; source: 'web' | 'mcp'; sourceFile?: string;
}): Promise<IdentityUploadFinalizeResult> {
  return await callHost(
    DIRECT_FILE_TRANSFER_HOST_METHOD.FINALIZE_IDENTITY_UPLOAD, [params],
  ) as IdentityUploadFinalizeResult;
}

const senderCache = new Map<string, WorkerControlSender>();

/** One stable shim per sender id, so lease rebinding keeps object identity. */
function senderFor(senderId: string): WorkerControlSender {
  const existing = senderCache.get(senderId);
  if (existing) return existing;
  const created: WorkerControlSender = {
    send: (message: unknown) => {
      post({
        type: DIRECT_FILE_TRANSFER_WORKER_MSG.CONTROL,
        senderId,
        message: message as Record<string, unknown>,
        emittedAt: Date.now(),
      });
      return undefined;
    },
  };
  senderCache.set(senderId, created);
  return created;
};

type NodeDataChannelDescriptionType = 'offer' | 'answer' | 'pranswer' | 'rollback';

interface NodeDataChannelIceServerConfig {
  hostname: string;
  port: number;
  username?: string;
  password?: string;
  relayType?: 'TurnUdp' | 'TurnTcp' | 'TurnTls';
}

type NodeDataChannelIceServer = string | NodeDataChannelIceServerConfig;

interface NodeDataChannelRtcConfig {
  iceServers: NodeDataChannelIceServer[];
  maxMessageSize?: number;
}

interface NodeDataChannelSelectedCandidateInfo {
  address: string;
  port: number;
  type: string;
  transportType: string;
}

interface DataChannel {
  getLabel(): string;
  getId(): number;
  getProtocol(): string;
  close(): void;
  sendMessage(msg: string): boolean;
  sendMessageBinary(buffer: Buffer | Uint8Array): boolean;
  isOpen(): boolean;
  bufferedAmount(): number;
  maxMessageSize(): number;
  setBufferedAmountLowThreshold(newSize: number): void;
  onOpen(cb: () => void): void;
  onClosed(cb: () => void): void;
  onError(cb: (err: string) => void): void;
  onBufferedAmountLow(cb: () => void): void;
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void;
}

interface PeerConnection {
  close(): void;
  setLocalDescription(type?: NodeDataChannelDescriptionType): void;
  setRemoteDescription(sdp: string, type: NodeDataChannelDescriptionType): void;
  localDescription(): { type: NodeDataChannelDescriptionType; sdp: string } | null;
  remoteDescription(): { type: NodeDataChannelDescriptionType; sdp: string } | null;
  addRemoteCandidate(candidate: string, mid: string): void;
  createDataChannel(label: string, config?: unknown): DataChannel;
  state(): string;
  iceState(): string;
  signalingState(): string;
  gatheringState(): string;
  onLocalDescription(cb: (sdp: string, type: NodeDataChannelDescriptionType) => void): void;
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void;
  onStateChange(cb: (state: string) => void): void;
  onIceStateChange(cb: (state: string) => void): void;
  onSignalingStateChange(cb: (state: string) => void): void;
  onGatheringStateChange(cb: (state: string) => void): void;
  onDataChannel(cb: (dc: DataChannel) => void): void;
  rtt(): number;
  getSelectedCandidatePair(): { local: NodeDataChannelSelectedCandidateInfo; remote: NodeDataChannelSelectedCandidateInfo } | null;
  maxMessageSize(): number;
}

interface NodeDataChannel {
  initLogger(level: 'Verbose' | 'Debug' | 'Info' | 'Warning' | 'Error' | 'Fatal' | 'None', cb?: (level: string, message: string) => void): void;
  cleanup(): void;
  PeerConnection: new (peerName: string, config: NodeDataChannelRtcConfig) => PeerConnection;
}

interface PendingLeaseCandidate {
  requestId: string;
  candidate: string;
  mid: string;
}

interface PendingOperationChannel {
  channel: DataChannel;
  timer: ReturnType<typeof setTimeout>;
  /** The browser sends only START before waiting for ACCEPTED. */
  startMessage: string | null;
}

interface DirectLease {
  binding: Omit<DirectFileTransferLeasePrepare, 'type' | 'protocolVersion' | 'requestId' | 'iceServers'>;
  peer: PeerConnection;
  /** Retained so an abandoned browser peer can be replaced on the same lease. */
  iceServers: NodeDataChannelIceServer[];
  sender: WorkerControlSender;
  expiresAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  remoteDescriptionSet: boolean;
  /** Candidates are scoped to the SDP exchange that produced them. */
  pendingRemoteCandidates: PendingLeaseCandidate[];
  negotiationRequestId: string | null;
  activeAttempts: Set<string>;
  /** Channels that reached an already-warm peer just before their PREPARE. */
  pendingOperationChannels: Map<string, PendingOperationChannel>;
  /** The one authority-free bootstrap/health channel negotiated with this peer. */
  healthChannel: DataChannel | null;
  /** Native callbacks from a replaced peer are fenced by this epoch. */
  callbackGeneration: number;
  /** One serialized teardown owns all native close calls for this lease. */
  closePromise: Promise<void> | null;
  closing: boolean;
}

interface ActiveDirectTransfer {
  authority: DirectFileTransferPrepare;
  lease: DirectLease;
  channel: DataChannel | null;
  uploadFileHandle: FileHandle | null;
  downloadFileHandle: FileHandle | null;
  partPath: string | null;
  finalPath: string | null;
  finalFilename: string | null;
  /** Opaque host-issued claim handle; the real symbol stays on the main thread. */
  uploadClaim: string | null;
  received: number;
  /** Last `received` value already reported to the sender as a commit point. */
  committedReported: number;
  lastCommittedReportAt: number;
  lastClaimTouchAt: number;
  pendingBytes: number;
  downloadCredit: number;
  downloadSource: DirectFileDownloadSource | null;
  downloadPumping: boolean;
  hash: ReturnType<typeof createHash>;
  writeChain: Promise<void>;
  /** Duplicate START frames are retransmissions; setup must be single-flight. */
  startPromise: Promise<void> | null;
  /** Duplicate FINISH frames must join the in-flight durable commit. */
  finishPromise: Promise<void> | null;
  started: boolean;
  sourceFinished: boolean;
  settled: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /**
   * Identity-over-lease (phase 2): an in-memory stand-in for
   * uploadFileHandle/downloadFileHandle/downloadSource, set instead of (never
   * alongside) those when `authority.filename`/`authority.previewHandle`
   * decodes as an identity handle. `uploadBuffer` is pre-allocated to
   * `authority.size` and filled by offset; `downloadBuffer` is the full
   * content read once at start. No temp file is ever created for either.
   */
  uploadBuffer: Buffer | null;
  downloadBuffer: Buffer | null;
  identityUpload: { scope: SessionIdentityScope; scopeKey: string; source: 'web' | 'mcp'; sourceFile?: string } | null;
}

interface LedgerRecord {
  serverId: string;
  browserTabId: string;
  leaseId: string;
  leaseGeneration: number;
  direction: DirectFileTransferDirection;
  operationId: string;
  state: typeof DIRECT_FILE_TRANSFER_OPERATION_STATE[keyof typeof DIRECT_FILE_TRANSFER_OPERATION_STATE];
  terminalState?: DirectFileTransferTerminalState;
  attachment?: AttachmentRef;
  error?: DirectFileTransferError;
  expiresAt: number;
}

/**
 * Server-owned resume state for an in-progress upload, keyed by operationId.
 *
 * A transient DataChannel/ICE replacement used to cost the whole file. The
 * receiver already knows how many bytes it durably wrote, so the next attempt
 * for the SAME logical upload can continue from there — but only if the
 * partial file survives and can be proven to belong to that operation.
 *
 * The path is generated here from `randomBytes` and never contains anything
 * the client supplied: an operationId or filename interpolated into a path is
 * a traversal/collision surface, and the client must not be able to point the
 * daemon at a file of its choosing. The client only ever sends a byte offset,
 * which is checked against `stat()` of this path.
 */
interface UploadResumeState {
  partPath: string;
  finalPath: string;
  finalFilename: string;
  size: number;
  /** Authorized identity this partial belongs to; a mismatch fails closed. */
  serverId: string;
  browserTabId: string;
  leaseId: string;
  expiresAt: number;
}

const uploadResumeStates = new Map<string, UploadResumeState>();

/**
 * Partials this daemon created: `<final>.<32 hex>.part`. Nothing else in the
 * upload directory is ever a sweep candidate — an operator's own `.part` file
 * or any committed upload must survive untouched.
 */
const ORPHAN_PARTIAL_RE = /\.[0-9a-f]{32}\.part$/;

/**
 * One sweep is bounded work. A directory that has somehow grown very large
 * must not turn daemon startup into an unbounded stall.
 */
const ORPHAN_SWEEP_MAX_ENTRIES = 1_000;

/** A partial still owned by a live resume state or an in-flight transfer. */
function partialIsInUse(partPath: string, exceptOperationId?: string): boolean {
  for (const [operationId, state] of uploadResumeStates) {
    // The entry being released must not count as its own reason to survive.
    if (operationId === exceptOperationId) continue;
    if (state.partPath === partPath) return true;
  }
  for (const transfer of activeAttempts.values()) {
    // A settled transfer no longer owns its partial even if its entry has not
    // been reaped yet. Treating it as an owner is what makes the orphan
    // permanent: the state expires, the file is judged "in use" forever, and
    // nothing can ever name it again.
    if (!transfer.settled && transfer.partPath === partPath) return true;
  }
  return false;
}

/**
 * Drop a resume state AND the file it was the only reference to.
 *
 * The part path is `randomBytes(16)` and is recorded nowhere but this map, so
 * deleting the entry alone leaves a file that no later request can name, prove
 * ownership of, or resume from: a permanent orphan. The file is kept only when
 * an in-flight transfer still holds it, which stays true after a capacity
 * eviction races a live upload.
 */
async function releaseUploadResumeState(operationId: string, state: UploadResumeState): Promise<boolean> {
  // Asked BEFORE the entry is dropped, not after. A live transfer owns both
  // the state and the bytes; deleting the entry and keeping the file would
  // leave that upload holding a file it can no longer name — unable to resume,
  // and an orphan the moment it settles.
  if (partialIsInUse(state.partPath, operationId)) return false;
  uploadResumeStates.delete(operationId);
  await unlink(state.partPath).catch(() => {});
  await removeUploadResumeSidecar(state.partPath);
  return true;
}

/**
 * Durable twin of one `uploadResumeStates` entry, co-located next to the
 * partial it describes (`<partPath>.resume.json`) so the orphan sweep's own
 * existing per-`.part` bookkeeping keeps them associated with no separate
 * index to maintain.
 *
 * Exists because `uploadResumeStates` is this child process's own memory: a
 * hard native-resource recycle (see DIRECT_FILE_TRANSFER_MAX_RETIRED_NATIVE_RESOURCES)
 * or a genuine crash wipes it, but the partial bytes on disk survive fine —
 * without this, ANY multi-minute upload that outlives one such recycle
 * permanently loses resume eligibility and a legitimate retry is rejected
 * with INVALID_AUTHORITY (see startUpload), even though nothing was actually
 * wrong with the request. `operationId` rides along in the JSON because the
 * sidecar's own filename carries no identity of its own (it borrows the
 * `.part` file's already-safe, server-random name) — recovery finds it by
 * operationId via loadUploadResumeSidecar's directory scan, not by name.
 */
function servicePrivateUploadDir(): string {
  return path.dirname(resolveUploadPath('probe.bin', undefined, { servicePrivate: true }));
}

function isValidDirectUploadFinalPath(
  finalPath: string,
  storageFilename: string,
  serviceDir: string,
  options: { requireInsideServiceDir?: boolean } = {},
): boolean {
  if (!storageFilename || storageFilename !== path.basename(storageFilename)) return false;
  const resolvedServiceDir = path.resolve(serviceDir);
  const resolvedFinal = path.resolve(finalPath);
  const fileBase = path.basename(resolvedFinal);
  if (!fileBase || fileBase === '.' || fileBase === '..') return false;
  const parentDir = path.dirname(resolvedFinal);
  if (fileBase === storageFilename) {
    return parentDir === resolvedServiceDir;
  }
  const parentBase = path.basename(parentDir);
  if (!/^[a-f0-9]{32}$/i.test(storageFilename) || parentBase !== storageFilename) {
    return false;
  }
  if (options.requireInsideServiceDir) {
    return path.dirname(parentDir) === resolvedServiceDir;
  }
  return true;
}

async function moveFileSafely(srcPath: string, destPath: string): Promise<void> {
  const serviceDir = path.resolve(servicePrivateUploadDir());
  if (isPathInsideUploadServiceRoot(destPath, serviceDir)) {
    await mkdir(path.dirname(path.resolve(destPath)), { recursive: true });
    await rename(srcPath, destPath);
    return;
  }
  // Cross-root publish into a user-readable partition: never rename across permission
  // boundaries because same-volume NTFS moves retain the service-private ACL.
  await publishWindowsCrossRootFile(srcPath, destPath);
}

type UploadResumeSidecar = UploadResumeState & { operationId: string };

function uploadResumeSidecarPath(partPath: string): string {
  return `${partPath}.resume.json`;
}

/** Best-effort by design: resume durability is an optimization on top of an
 *  upload that already works without it. A write failure here must never
 *  fail, slow, or retry the transfer itself — it only means this operation
 *  falls back to today's behavior (no resume across a recycle), not that the
 *  upload in progress is affected at all. */
async function writeUploadResumeSidecar(operationId: string, state: UploadResumeState): Promise<void> {
  const sidecar: UploadResumeSidecar = { operationId, ...state };
  try {
    await writeFile(uploadResumeSidecarPath(state.partPath), JSON.stringify(sidecar), 'utf8');
  } catch { /* best-effort; see comment above */ }
}

async function removeUploadResumeSidecar(partPath: string): Promise<void> {
  await unlink(uploadResumeSidecarPath(partPath)).catch(() => {});
}

/**
 * Rehydrate a resume-eligible state that outlived this process's own memory.
 *
 * Bounded directory scan, not a second index: sidecars are one-per-in-flight-
 * upload (rare), and this only ever runs on an in-memory ledger MISS for a
 * resume request — at most once per operation per process generation, never
 * on the hot path of an already-tracked transfer. Every field is
 * type-checked and the TTL is honored exactly like the in-memory path before
 * this is trusted: a rehydrated state still has to pass the SAME identity and
 * on-disk size checks startUpload already applies to an in-memory one, so
 * this adds no new trust boundary — only a second place that state can come
 * from.
 */
async function loadUploadResumeSidecar(operationId: string): Promise<UploadResumeState | undefined> {
  let directory: string;
  try {
    directory = servicePrivateUploadDir();
  } catch { return undefined; }
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch { return undefined; }
  const resolvedDir = path.resolve(directory);
  for (const entry of entries.slice(0, ORPHAN_SWEEP_MAX_ENTRIES)) {
    if (!entry.endsWith('.resume.json')) continue;
    const sidecarPath = path.join(directory, entry);
    const sidecarStat = await lstat(sidecarPath).catch(() => null);
    if (!sidecarStat || sidecarStat.isSymbolicLink() || !sidecarStat.isFile()) continue;
    let parsed: Partial<UploadResumeSidecar> | null = null;
    try {
      parsed = JSON.parse(await readFile(sidecarPath, 'utf8')) as Partial<UploadResumeSidecar>;
    } catch { continue; }
    if (!parsed || parsed.operationId !== operationId) continue;
    if (typeof parsed.partPath !== 'string' || typeof parsed.finalPath !== 'string'
      || typeof parsed.finalFilename !== 'string' || typeof parsed.size !== 'number'
      || typeof parsed.serverId !== 'string' || typeof parsed.browserTabId !== 'string'
      || typeof parsed.leaseId !== 'string' || typeof parsed.expiresAt !== 'number') {
      return undefined;
    }
    if (path.dirname(path.resolve(parsed.partPath)) !== resolvedDir) return undefined;
    if (!isValidDirectUploadFinalPath(parsed.finalPath, parsed.finalFilename, resolvedDir)) return undefined;
    if (parsed.expiresAt <= Date.now()) return undefined;
    return {
      partPath: parsed.partPath,
      finalPath: parsed.finalPath,
      finalFilename: parsed.finalFilename,
      size: parsed.size,
      serverId: parsed.serverId,
      browserTabId: parsed.browserTabId,
      leaseId: parsed.leaseId,
      expiresAt: parsed.expiresAt,
    };
  }
  return undefined;
}

/**
 * @param resumingOperationId the operation this prune is running on behalf of,
 *   which must survive CAPACITY eviction.
 *
 * Capacity eviction picks the oldest entry, and between an interruption and
 * its retry the interrupted operation is legitimately settled — so "skip live
 * states" alone does not protect it. Without this, a busy ledger silently
 * evicts the exact state the retry is about to resume from, and the retry
 * fails closed with invalid_authority having done nothing wrong. TTL expiry is
 * deliberately NOT overridden: an expired state is expired, and the resume
 * identity check rejects it anyway.
 */
async function pruneUploadResumeStates(resumingOperationId?: string): Promise<void> {
  const now = Date.now();
  for (const [key, state] of uploadResumeStates) {
    if (state.expiresAt <= now) await releaseUploadResumeState(key, state);
  }
  if (uploadResumeStates.size > DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_CAPACITY) {
    // Oldest first, skipping anything still live, and stopping as soon as the
    // ledger is back within capacity. One pass over the map, so the work stays
    // bounded even when every entry is live — in which case the bound is the
    // number of concurrent in-flight uploads, which is the honest limit: a
    // live upload cannot be evicted without breaking it.
    for (const [key, state] of uploadResumeStates) {
      if (uploadResumeStates.size <= DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_CAPACITY) break;
      if (key === resumingOperationId) continue;
      await releaseUploadResumeState(key, state);
    }
  }
}

/**
 * Reclaim partials whose in-memory resume state died with a previous process.
 *
 * Event-driven, never polled: one bounded pass at startup. A crash or restart
 * is the only way a partial can outlive its state now that eviction unlinks,
 * and startup is exactly when that backlog is visible.
 *
 * Deliberately conservative about what it will delete. Only files matching
 * this daemon's own random-suffix pattern are candidates, never a committed
 * upload (which carries no `.part`) and never one still referenced by a live
 * state or in-flight transfer. Age is the deciding test: within the resume
 * window a partial may still be legitimately recoverable, so only files older
 * than that window — which no surviving authority could still resume — are
 * removed.
 */
export async function scavengeOrphanUploadPartials(now = Date.now()): Promise<number> {
  let directory: string;
  try {
    directory = servicePrivateUploadDir();
  } catch { return 0; }
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch { return 0; }
  let removed = 0;
  for (const entry of entries.slice(0, ORPHAN_SWEEP_MAX_ENTRIES)) {
    if (!ORPHAN_PARTIAL_RE.test(entry)) continue;
    const candidate = path.join(directory, entry);
    if (partialIsInUse(candidate)) continue;
    const info = await lstat(candidate).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isFile()) continue;
    if (now - info.mtimeMs <= DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_TTL_MS) continue;
    await unlink(candidate).catch(() => {});
    await removeUploadResumeSidecar(candidate);
    removed += 1;
  }
  if (removed > 0) {
    logger.info({ event: 'direct_file_v2.orphan_partials_reclaimed', removed }, 'Reclaimed orphaned upload partials');
  }
  return removed;
}

/**
 * Write-ahead commit intent: `<final>.commit-intent.json`.
 *
 * Publishing a finished upload takes two steps that cannot be made one atomic
 * one: the rename that moves `<final>.<hex>.part` into place, and the registry
 * write that makes the file discoverable. A crash between them leaves a file
 * that is neither resumable — its partial is gone, so `scavengeOrphanUploadPartials`
 * will never see it — nor terminal, because nothing references it. It is
 * invisible forever.
 *
 * The intent is written and fsynced BEFORE the rename and removed after the
 * registry write, so a later boot can always tell which side of that window the
 * process died on and finish the job.
 */
interface UploadCommitIntent {
  clientUploadId: string;
  filename: string;
  originalName: string;
  mime?: string;
  resolved: string;
  size: number;
  destinationDirectory?: string;
  sessionName?: string;
}

function commitIntentPathFor(finalPath: string, filename?: string): string {
  const serviceDir = path.resolve(servicePrivateUploadDir());
  if (path.dirname(path.resolve(finalPath)) === serviceDir) {
    return `${finalPath}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`;
  }
  const key = filename && filename === path.basename(filename) ? filename : path.basename(finalPath);
  return path.join(serviceDir, `${key}${DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX}`);
}

/** Durably record the intent to publish. Must complete before the rename. */
async function writeUploadCommitIntent(intent: UploadCommitIntent): Promise<void> {
  const intentPath = commitIntentPathFor(intent.resolved, intent.filename);
  await mkdir(path.dirname(intentPath), { recursive: true });
  const handle = await open(intentPath, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(intent), 'utf8');
    // fsync: an intent that is only in the page cache is exactly the intent a
    // power loss destroys, which is the case it exists to survive.
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Parse a persisted intent. Fail closed on anything unexpected: this is disk
 * input, and a malformed record must never be coerced into a registry write.
 */
function parseUploadCommitIntent(raw: string): UploadCommitIntent | null {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const strings = ['clientUploadId', 'filename', 'originalName', 'resolved'] as const;
  for (const key of strings) {
    if (typeof record[key] !== 'string' || !record[key]) return null;
  }
  if (record.mime !== undefined && typeof record.mime !== 'string') return null;
  if (typeof record.size !== 'number' || !Number.isSafeInteger(record.size) || record.size < 0) return null;
  if (record.destinationDirectory !== undefined && typeof record.destinationDirectory !== 'string') return null;
  if (record.sessionName !== undefined && typeof record.sessionName !== 'string') return null;
  return record as unknown as UploadCommitIntent;
}

/**
 * Resolve every upload the previous process left mid-publish.
 *
 * Each intent ends in exactly one of two states, never a third:
 *   - the file was published  -> register it, so it is durable and discoverable
 *   - the file was not        -> drop the intent, so the operation is terminal
 *     and its partial (if any) stays under the ordinary resume/scavenge path
 *
 * A registry write that FAILS keeps its intent on disk, so the next boot tries
 * again rather than stranding the published file the way a swallowed error
 * would.
 */
export async function recoverInterruptedUploadCommits(): Promise<number> {
  let directory: string;
  try {
    directory = servicePrivateUploadDir();
  } catch { return 0; }
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch { return 0; }
  let recovered = 0;
  for (const entry of entries.slice(0, ORPHAN_SWEEP_MAX_ENTRIES)) {
    if (!entry.endsWith(DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX)) continue;
    const intentPath = path.join(directory, entry);
    const intentStat = await lstat(intentPath).catch(() => null);
    if (!intentStat || intentStat.isSymbolicLink() || !intentStat.isFile()) continue;
    // The file to publish is named by the record entry basename inside the
    // service-private directory. User-accessible directories are never scanned
    // for intents, and custom destinationDirectory intents MUST resolve inside
    // the service-private directory.
    const expectedKey = entry.slice(0, -DIRECT_FILE_TRANSFER_COMMIT_INTENT_SUFFIX.length);
    const raw = await readFile(intentPath, 'utf8').catch(() => null);
    const intent = raw === null ? null : parseUploadCommitIntent(raw);
    const validTarget = Boolean(
      intent
      && intent.filename === expectedKey
      && isValidDirectUploadFinalPath(intent.resolved, expectedKey, directory, {
        requireInsideServiceDir: Boolean(intent.destinationDirectory),
      }),
    );
    if (!validTarget || !intent) {
      // Unreadable, malformed, or forged: discard without trusting it.
      await unlink(intentPath).catch(() => {});
      continue;
    }
    const published = await lstat(intent.resolved).catch(() => null);
    if (!published || published.isSymbolicLink() || !published.isFile()) {
      // Died before the rename (or target is a symlink). Nothing trusted was
      // published; drop intent and let partial stay owned by resume/scavenge.
      await unlink(intentPath).catch(() => {});
      continue;
    }
    try {
      const existing = await lookupAttachmentByClientUploadId(intent.clientUploadId);
      if (!existing) {
        await finalizeDirectUploadedFile({
          clientUploadId: intent.clientUploadId,
          filename: intent.filename,
          originalName: intent.originalName,
          resolved: intent.resolved,
          size: intent.size,
          ...(intent.mime ? { mime: intent.mime } : {}),
          ...(intent.destinationDirectory ? { destinationDirectory: intent.destinationDirectory } : {}),
          ...(intent.sessionName ? { sessionName: intent.sessionName } : {}),
        });
        recovered += 1;
      }
    } catch (error) {
      // Fail closed: keep the intent so the next boot retries.
      logger.warn(
        { err: error, event: 'direct_file_v2.commit_intent_replay_failed' },
        'Interrupted upload commit could not be replayed; intent retained for retry',
      );
      continue;
    }
    await unlink(intentPath).catch(() => {});
  }
  if (recovered > 0) {
    logger.info(
      { event: 'direct_file_v2.upload_commits_recovered', recovered },
      'Republished uploads interrupted between rename and registry write',
    );
  }
  return recovered;
}

/** Drop resume state and its partial file. Only for terminal outcomes. */
async function discardUploadResumeState(operationId: string): Promise<void> {
  const state = uploadResumeStates.get(operationId);
  if (!state) return;
  uploadResumeStates.delete(operationId);
  await unlink(state.partPath).catch(() => {});
  await removeUploadResumeSidecar(state.partPath);
}



/* --------------------------------------------------------------------------
 * Upgrade quiesce.
 *
 * Ported unchanged from the main-thread implementation on dev: every piece of
 * state it reasons about — the addon handle, `leases`, `closeLease`, the
 * operation ledger — now lives on this side of the boundary, so this is where
 * the proof of native idleness has to be produced. The proxy asks; only this
 * isolate can answer.
 * ------------------------------------------------------------------------ */

/**
 * Admission is closed and the native addon must never be entered again.
 *
 * Set BEFORE any draining so nothing new can be admitted while we drain.
 */
let nativeAdmissionClosed = false;
/**
 * Quiesce COMPLETED: drained AND cleaned up. Distinct from admission closure on
 * purpose — closing admission is the first step, not proof that the addon is
 * safe to replace. Treating the admission flag as completion let a repeat call
 * authorize a package replacement while leases were still live.
 */
let nativeQuiesceCompleted = false;
/**
 * The addon reference, preserved across retries. `rtc` is cleared on the first
 * attempt to shut admission, so a later attempt would otherwise find null and
 * skip cleanup entirely while reporting success.
 */
let quiescedNativeRef: NodeDataChannel | null = null;
/** In-flight quiesce, so concurrent callers share the real outcome. */
let inFlightNativeQuiesce: Promise<{ ok: boolean; reason?: string; closedLeases: number }> | null = null;
/**
 * The REAL drain, retained across deadline responses.
 *
 * closeLease() removes a lease from `leases` BEFORE awaiting active transfer
 * shutdown. In an in-process test transport it can still call into the addon
 * afterwards; in the shipped child it retires those wrappers and requests a
 * process recycle. So a drain that outran
 * its deadline leaves `leases` empty while teardown is still pending: a
 * retry that re-snapshotted the map would see nothing to drain, clean up
 * immediately, and report success while the original close was still running —
 * re-creating the native-entry-after-replacement hazard this whole path exists
 * to remove. Every attempt therefore joins THIS promise instead of taking a
 * fresh snapshot.
 */
let inFlightNativeDrain: Promise<void> | null = null;
/** Count captured with the drain, so a joining retry reports the same number. */
let inFlightNativeDrainLeases = 0;

/**
 * Deadline for draining peers during an upgrade quiesce.
 *
 * Deliberately local rather than in `shared/`: this is an internal drain
 * deadline for this module, not a protocol value exchanged with the server or
 * the browser, so it has no cross-boundary contract to keep in sync.
 */
const DIRECT_FILE_TRANSFER_NATIVE_QUIESCE_TIMEOUT_MS = 10_000;

let rtc: NodeDataChannel | null = null;
let loadAttempted = false;
let rtcLoadError: DirectConnectivityRuntimeError | undefined;
const leases = new Map<string, DirectLease>();
const activeAttempts = new Map<string, ActiveDirectTransfer>();
const recentOperations = new Map<string, LedgerRecord>();
const retiredNativeResources: unknown[] = [];
let nativeRecycleTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Hard per-process ceiling for wrappers that cannot safely enter native close.
 * Reaching it fences new work and recycles the whole child address space. The
 * parent keeps the capability advertised and applies its normal retryable,
 * capped-backoff generation recovery.
 *
 * A retirement is not just a completed transfer: every lease teardown retires
 * its peer AND its health channel (see closeOrRetireNative call sites), and a
 * lease is torn down every time a client's File Browser closes (prewarm/
 * release), not only when a transfer finishes. Production logs showed the
 * previous ceiling of 16 -- only ~8 ordinary open/close cycles -- getting hit
 * every 6-18 minutes under completely routine, transfer-free usage, which
 * forces this hard recycle (SIGKILL, unlike the idle-only recycle path,
 * regardless of any transfer active on the connection at that instant) far
 * more often than the rare/pathological case this ceiling exists for. Each
 * retired wrapper holds a modest, bounded amount of native state (no file
 * bytes -- those stream through, never retained), so raising this by 16x
 * bounds worst-case leaked memory at a small, acceptable cost in exchange for
 * making this disruption roughly 16x rarer -- turning a routine multi-minute
 * occurrence into an edge case that only sustained, heavy, gap-free usage
 * would reach (the opportunistic idle-recycle path in
 * scheduleNativeRecycleWhenIdle still reclaims well before this ceiling
 * whenever the system actually goes idle).
 */
export const DIRECT_FILE_TRANSFER_MAX_RETIRED_NATIVE_RESOURCES = 256;
let nativeRetirementRecycleRequested = false;

/**
 * Never call node-datachannel close() in the shipped child process.
 *
 * node-datachannel 0.32.3 resets its ThreadSafeCallback holders only after
 * rtc::PeerConnection::close(), while native callbacks may concurrently be
 * constructing their JS arguments. That is the exact close/callback race that
 * produced the production SIGSEGV. JS generation checks run too late to make
 * that C++ boundary safe. The isolated child therefore retires the wrappers
 * without entering native close, keeps them strongly reachable, and lets the
 * OS reclaim the entire address space once no live lease/attempt remains.
 * In-process tests retain the old close behavior because no OS boundary exists.
 */
function closeOrRetireNative(resource: { close(): void } | null | undefined): void {
  if (!resource) return;
  if (!childProcessPost) {
    try { resource.close(); } catch { /* already closed */ }
    return;
  }
  // Production requestHardRecycle() sends SIGKILL to this exact child. Once
  // fenced, no later request is admitted and this stack reference remains live
  // until the kernel tears the process down; never grow a second overflow list.
  if (nativeRetirementRecycleRequested) return;
  retiredNativeResources.push(resource);
  if (retiredNativeResources.length >= DIRECT_FILE_TRANSFER_MAX_RETIRED_NATIVE_RESOURCES) {
    nativeRetirementRecycleRequested = true;
    if (nativeRecycleTimer) clearTimeout(nativeRecycleTimer);
    nativeRecycleTimer = null;
    directFileMetric('native_retirement_budget_reached', {
      retiredResources: retiredNativeResources.length,
      activeAttempts: activeAttempts.size,
    });
    // Declare intent before dying: the parent sees only a SIGKILL otherwise and
    // would charge this healthy recycle to the crash-backoff counter.
    post({ type: DIRECT_FILE_TRANSFER_WORKER_MSG.RECYCLING });
    requestHardRecycle?.();
    return;
  }
  scheduleNativeRecycleWhenIdle();
}

function scheduleNativeRecycleWhenIdle(): void {
  if (!requestHardRecycle || nativeAdmissionClosed || nativeRecycleTimer
    || retiredNativeResources.length === 0 || activeAttempts.size > 0 || leases.size > 0) return;
  // Let the current IPC dispatch finish and flush its terminal/control messages
  // before killing the child. A live replacement lease is not idle: recycling
  // immediately after swapping its old peer kills the new negotiation that
  // caused the retirement. The hard retirement ceiling above remains the
  // production backstop while leases stay live. Once the last lease closes,
  // the parent treats the recycle exactly like any other isolated-child loss
  // and starts a fresh generation with capped backoff.
  nativeRecycleTimer = setTimeout(() => {
    nativeRecycleTimer = null;
    if (!requestHardRecycle || nativeAdmissionClosed || activeAttempts.size > 0 || leases.size > 0) return;
    post({ type: DIRECT_FILE_TRANSFER_WORKER_MSG.RECYCLING });
    requestHardRecycle();
  }, 0);
  nativeRecycleTimer.unref?.();
}

const TURN_URL_RE = /^(turn|turns):(\[[^\]]+\]|[^:?]+)(?::(\d{1,5}))?(?:\?transport=(udp|tcp))?$/i;

/**
 * Transport-only observability.  Keep this deliberately small and structural:
 * values here describe lifecycle, route and byte counts, never user supplied
 * names/paths/content or any credential-bearing control-plane field.
 */
function directFileMetric(
  event: string,
  fields: Record<string, string | number | boolean | undefined> = {},
): void {
  logger.info(
    { event: `direct_file_v2.${event}`, ...fields },
    'Direct file transfer v2 metric',
  );
}

function leaseKey(leaseId: string, generation: number): string {
  return `${leaseId}:${generation}`;
}

function ledgerKey(binding: Pick<DirectFileTransferAttemptBinding, 'serverId' | 'browserTabId' | 'leaseId' | 'leaseGeneration' | 'direction' | 'operationId'>): string {
  return [binding.serverId, binding.browserTabId, binding.leaseId, binding.leaseGeneration, binding.direction, binding.operationId].join(':');
}

function attemptBinding(authority: DirectFileTransferPrepare): DirectFileTransferAttemptBinding {
  return {
    serverId: authority.serverId,
    browserTabId: authority.browserTabId,
    leaseId: authority.leaseId,
    leaseGeneration: authority.leaseGeneration,
    daemonGeneration: authority.daemonGeneration,
    requestId: authority.requestId,
    attemptId: authority.attemptId,
    attempt: authority.attempt,
    direction: authority.direction,
    operationId: authority.operationId,
  };
}

function sameAttempt(authority: DirectFileTransferPrepare, value: Record<string, unknown>): boolean {
  return directFileTransferAttemptBindingMatches(authority, value);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function toNodeDataChannelIceServers(
  iceServers: readonly DirectFileTransferIceServerConfig[],
): NodeDataChannelIceServer[] {
  const resolved: NodeDataChannelIceServer[] = [];
  for (const entry of iceServers) {
    if (typeof entry === 'string') {
      resolved.push(entry);
      continue;
    }
    for (const url of entry.urls) {
      if (/^stuns?:/i.test(url)) {
        resolved.push(url);
        continue;
      }
      const match = TURN_URL_RE.exec(url);
      if (!match || !entry.username || !entry.credential) throw new Error('Invalid authenticated TURN server configuration');
      const secure = match[1].toLowerCase() === 'turns';
      const port = Number(match[3] ?? (secure ? 5349 : 3478));
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('Invalid TURN server port');
      resolved.push({
        hostname: match[2].replace(/^\[|\]$/g, ''),
        port,
        username: entry.username,
        password: entry.credential,
        relayType: secure ? 'TurnTls' : match[4]?.toLowerCase() === 'tcp' ? 'TurnTcp' : 'TurnUdp',
      });
    }
  }
  return resolved;
}

export async function initializeDirectFileTransfer(): Promise<boolean> {
  if (loadAttempted) return rtc !== null;
  loadAttempted = true;
  try {
    const nodeDataChannelSpecifier: string = 'node-datachannel';
    rtc = (await import(nodeDataChannelSpecifier)) as NodeDataChannel;
    // Native transport diagnostics can include SDP/candidate material.  Keep
    // this lifecycle signal structural rather than forwarding that payload.
    rtc.initLogger('Warning', () => logger.debug({ event: 'direct_file_v2.native_warning' }, 'node-datachannel warning'));
    rtcLoadError = undefined;
    logger.info({ capability: DIRECT_FILE_TRANSFER_LEASE_CAPABILITY }, 'Direct file transfer v2 available');
  } catch (error) {
    rtc = null;
    const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
    rtcLoadError = detail.includes('node_datachannel.node') || detail.includes('MODULE_NOT_FOUND')
      ? DIRECT_CONNECTIVITY_RUNTIME_ERROR.NATIVE_MODULE_MISSING
      : DIRECT_CONNECTIVITY_RUNTIME_ERROR.LOAD_FAILED;
    logger.info({ event: 'direct_file_v2.runtime_unavailable', reason: rtcLoadError }, 'Direct file transfer unavailable; HTTP transfer remains enabled');
  }
  // Reclaim what a previous process left behind. Bounded, one pass, and it
  // runs whether or not the native transport loaded: the orphans exist either
  // way, and this must never be the reason startup fails.
  try {
    await scavengeOrphanUploadPartials();
  } catch { /* startup must not fail on cleanup */ }
  return rtc !== null;
}

export function isDirectFileTransferAvailable(): boolean {
  return rtc !== null;
}

export function getDirectConnectivityRuntimeStatus(): DirectConnectivityRuntimeStatus {
  return rtc
    ? { state: DIRECT_CONNECTIVITY_RUNTIME_STATE.AVAILABLE }
    : { state: DIRECT_CONNECTIVITY_RUNTIME_STATE.RUNTIME_UNAVAILABLE, ...(rtcLoadError ? { error: rtcLoadError } : {}) };
}

function sendControl(lease: DirectLease, message: Record<string, unknown>): void {
  lease.sender.send(message);
}

function sendAttemptError(
  transfer: ActiveDirectTransfer,
  error: DirectFileTransferError,
  retryable: boolean,
  detail?: string,
): void {
  sendControl(transfer.lease, {
    type: DIRECT_FILE_TRANSFER_MSG.ERROR,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
    ...attemptBinding(transfer.authority),
    error,
    retryable,
    ...(detail ? { detail: detail.slice(0, DIRECT_FILE_TRANSFER_LIMITS.ERROR_DETAIL_BYTES) } : {}),
  });
  if (transfer.channel) {
    try {
      transfer.channel.sendMessage(JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.ERROR,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...attemptBinding(transfer.authority),
        error,
      }));
    } catch { /* peer already closed */ }
  }
}

function putLedger(
  authority: DirectFileTransferPrepare,
  state: LedgerRecord['state'],
  terminalState?: DirectFileTransferTerminalState,
  attachment?: AttachmentRef,
  error?: DirectFileTransferError,
): void {
  const key = ledgerKey(authority);
  recentOperations.set(key, {
    serverId: authority.serverId,
    browserTabId: authority.browserTabId,
    leaseId: authority.leaseId,
    leaseGeneration: authority.leaseGeneration,
    direction: authority.direction,
    operationId: authority.operationId,
    state,
    ...(terminalState ? { terminalState } : {}),
    ...(attachment ? { attachment } : {}),
    ...(error ? { error } : {}),
    expiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_TTL_MS,
  });
  while (recentOperations.size > DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_CAPACITY) {
    const oldest = recentOperations.keys().next().value as string | undefined;
    if (!oldest) break;
    recentOperations.delete(oldest);
  }
}

function findLedger(binding: DirectFileTransferAttemptBinding): LedgerRecord | undefined {
  const record = recentOperations.get(ledgerKey(binding));
  if (!record) return undefined;
  if (record.expiresAt <= Date.now()) {
    recentOperations.delete(ledgerKey(binding));
    return undefined;
  }
  return record;
}

function resetLeaseIdleTimer(lease: DirectLease): void {
  if (lease.idleTimer) clearTimeout(lease.idleTimer);
  if (lease.closing) {
    lease.idleTimer = null;
    return;
  }
  if (lease.activeAttempts.size > 0) {
    lease.idleTimer = null;
    return;
  }
  lease.idleTimer = setTimeout(() => { void closeLease(lease, true); }, DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS);
  lease.idleTimer.unref?.();
}

function resetTransferIdleTimer(transfer: ActiveDirectTransfer): void {
  if (transfer.idleTimer) clearTimeout(transfer.idleTimer);
  if (transfer.settled || transfer.lease.closing) {
    transfer.idleTimer = null;
    return;
  }
  transfer.idleTimer = setTimeout(() => {
    void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.NO_PROGRESS_TIMEOUT, true, 'Direct file attempt made no progress');
  }, DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS);
  transfer.idleTimer.unref?.();
}

function routeMetricClass(lease: DirectLease): 'direct' | 'relay' | 'unknown' {
  try {
    const selected = lease.peer.getSelectedCandidatePair();
    const localType = typeof selected?.local?.type === 'string' ? selected.local.type.toLowerCase() : '';
    const remoteType = typeof selected?.remote?.type === 'string' ? selected.remote.type.toLowerCase() : '';
    if (!localType || !remoteType) return 'unknown';
    return localType === 'relay' || remoteType === 'relay' ? 'relay' : 'direct';
  } catch {
    return 'unknown';
  }
}

async function closeTransferResources(transfer: ActiveDirectTransfer, removePart: boolean): Promise<void> {
  try {
    if (transfer.idleTimer) clearTimeout(transfer.idleTimer);
    transfer.idleTimer = null;
    await transfer.writeChain.catch(() => {});
    if (transfer.uploadFileHandle) await transfer.uploadFileHandle.close().catch(() => {});
    if (transfer.downloadFileHandle) await transfer.downloadFileHandle.close().catch(() => {});
    transfer.uploadFileHandle = null;
    transfer.downloadFileHandle = null;
    closeOrRetireNative(transfer.channel);
    if (removePart) {
    // `removePart` marks a terminal outcome — explicit cancel, expiry, or a
    // final integrity failure — so the resume state goes with the bytes. A
    // transient channel/ICE failure passes false and deliberately keeps both,
    // which is what makes resuming from the confirmed offset possible.
    await discardUploadResumeState(transfer.authority.operationId);
    if (transfer.partPath) await unlink(transfer.partPath).catch(() => {});
    // After the atomic staging rename, directory validation/commit can still
    // fail (missing directory, symlink, existing target). Do not strand the
    // promoted upload or metadata when that attempt terminalizes as failed.
    if (transfer.finalPath && transfer.finalPath !== transfer.partPath) {
      await unlink(transfer.finalPath).catch(() => {});
      await unlink(`${transfer.finalPath}.meta.json`).catch(() => {});
      // The write-ahead record dies with the file it described. Recovery would
      // reach the same verdict from the missing file alone, but leaving the
      // record behind until the next boot is needless litter.
      await unlink(commitIntentPathFor(transfer.finalPath)).catch(() => {});
    }
    }
    activeAttempts.delete(transfer.authority.attemptId);
    transfer.lease.activeAttempts.delete(transfer.authority.attemptId);
  } finally {
    // Claim release is the final safety invariant.  Cleanup/finalization can
    // throw (including child shutdown races); never strand a clientUploadId.
    if (transfer.uploadClaim) {
      const claim = transfer.uploadClaim;
      transfer.uploadClaim = null;
      await releaseClientUploadClaim(transfer.authority.operationId, claim).catch(() => undefined);
    }
  }
  resetLeaseIdleTimer(transfer.lease);
  // A warm/renewed lease must not pin retired native wrappers forever. Once
  // the last operation is settled, recycle this child generation even if the
  // signalling lease remains warm; the next P2P request is retried against a
  // fresh generation by the parent proxy.
  scheduleNativeRecycleWhenIdle();
}

function isCurrentLeaseCallback(lease: DirectLease, callbackGeneration: number): boolean {
  return !lease.closing
    && lease.callbackGeneration === callbackGeneration
    && leases.get(leaseKey(lease.binding.leaseId, lease.binding.leaseGeneration)) === lease;
}

async function closeLease(lease: DirectLease, cancelActive: boolean): Promise<void> {
  if (lease.closePromise) return lease.closePromise;
  lease.closing = true;
  // Fence every already-registered callback before the first await or native
  // close. A close() implementation is allowed to invoke callbacks inline.
  lease.callbackGeneration += 1;
  if (lease.idleTimer) clearTimeout(lease.idleTimer);
  lease.idleTimer = null;
  const key = leaseKey(lease.binding.leaseId, lease.binding.leaseGeneration);
  if (leases.get(key) === lease) leases.delete(key);
  // Tell the main thread to forget this lease. It remembers every established
  // lease so it can notify the browser when a generation dies holding one; a
  // lease that ended normally must not stay on that list, and only this side
  // knows it ended.
  post({
    type: DIRECT_FILE_TRANSFER_WORKER_MSG.LEASE_CLOSED,
    leaseId: lease.binding.leaseId,
    leaseGeneration: lease.binding.leaseGeneration,
  });
  const run = Promise.resolve().then(async () => {
    directFileMetric('lease_evicted', { activeAttempts: lease.activeAttempts.size, canceled: cancelActive });
    if (cancelActive) {
      const transfers = [...activeAttempts.values()].filter((transfer) => transfer.lease === lease);
      await Promise.all(transfers.map((transfer) => failTransfer(
        transfer, DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED, true, undefined, false,
      )));
    }
    for (const pending of lease.pendingOperationChannels.values()) {
      clearTimeout(pending.timer);
      closeOrRetireNative(pending.channel);
    }
    lease.pendingOperationChannels.clear();
    const healthChannel = lease.healthChannel;
    lease.healthChannel = null;
    closeOrRetireNative(healthChannel);
    // JS callbacks were fenced synchronously above, but the C++ addon may still
    // be constructing one before JS can observe that fence. In the OS child we
    // therefore retire instead of entering peer.close(); once this was the last
    // live lease the child hard-recycles and the kernel tears down the mapping.
    closeOrRetireNative(lease.peer);
    scheduleNativeRecycleWhenIdle();
  });
  lease.closePromise = run;
  return run;
}

/**
 * The transport went away and the same operation can pick up where it stopped.
 *
 * Deliberately narrower than `retryable`: a failed write or a failed commit is
 * also retryable, but it is a LOCAL failure whose half-written staging must be
 * cleaned up rather than preserved. Only these three describe "the connection
 * died", which is the case resuming exists for.
 */
const RETRYABLE_TRANSPORT_LOSS: ReadonlySet<string> = new Set([
  DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED,
  DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
  DIRECT_FILE_TRANSFER_ERROR.NO_PROGRESS_TIMEOUT,
  DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT,
]);

function isRetryableTransportLoss(error: DirectFileTransferError, retryable: boolean): boolean {
  return retryable && RETRYABLE_TRANSPORT_LOSS.has(error);
}

/**
 * @param discardPartial whether this outcome also destroys the partial file.
 *
 * Only terminal outcomes should: an explicit cancel, an expired lease/resume
 * window, or a final integrity failure. A transient channel/ICE loss, or a
 * resume request whose offset does not match, must leave the partial intact —
 * otherwise one dropped channel (or one malformed request) throws away bytes a
 * legitimate sender could have continued from, which is exactly the whole-file
 * restart this work exists to remove.
 */
/**
 * @param discardPartial whether this outcome also destroys the partial file.
 *
 * Defaults to "keep it exactly when this was retryable TRANSPORT LOSS". The
 * point of resuming is that losing the connection costs the remaining bytes
 * rather than the whole file, so those outcomes must keep BOTH the resume map
 * entry and the bytes on disk. Everything else — terminal outcomes like
 * cancel, lease/authority expiry, size or checksum failure, and equally a
 * retryable LOCAL failure such as a failed write or a failed commit, which is
 * not transport loss at all — takes the partial with it.
 *
 * This was previously defaulted to `true`, so every retryable path that did
 * not remember to pass the argument — `channel.onError`, every peer
 * failed/closed/disconnected transition, the no-progress timeout, write
 * failures — silently destroyed exactly what the next attempt needed. Only the
 * clean-close path happened to pass it, which is why a resume test that only
 * closed the channel could not see the defect.
 *
 * Call sites that are non-retryable but must still NOT destroy the file (a
 * wrong or hostile resume request) keep passing `false` explicitly.
 */
async function failTransfer(
  transfer: ActiveDirectTransfer,
  error: DirectFileTransferError,
  retryable: boolean,
  detail?: string,
  discardPartial = !isRetryableTransportLoss(error, retryable),
): Promise<void> {
  if (transfer.settled) return;
  transfer.settled = true;
  // `error` and `detail` are the whole reason this metric exists. Without them
  // every failure looked identical in the logs -- direction, attempt, retryable,
  // zero bytes -- so a 3ms channel_closed and a 20s no_progress_timeout, which
  // have nothing in common and need opposite fixes, were indistinguishable.
  directFileMetric(
    error === DIRECT_FILE_TRANSFER_ERROR.CANCELED ? 'canceled' : 'attempt_failed',
    {
      direction: transfer.authority.direction,
      attempt: transfer.authority.attempt,
      retryable,
      bytes: transfer.received,
      // The enum only. `detail` is deliberately NOT logged: on the write-failure
      // paths it carries an underlying error string that can contain a
      // filesystem path, and this metric is asserted elsewhere to leak neither
      // paths nor authority. The enum is a closed vocabulary and is all the
      // diagnosis needed.
      error,
    },
  );
  putLedger(transfer.authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.FAILED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED, undefined, error);
  sendAttemptError(transfer, error, retryable, detail);
  sendControl(transfer.lease, {
    type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...attemptBinding(transfer.authority),
    state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.FAILED,
    error,
  });
  await closeTransferResources(transfer, discardPartial);
}

/** True when a write/preflight failure is disk-full (ENOSPC) rather than a generic I/O fault. */
function isInsufficientCapacityFailure(error: unknown): boolean {
  if (error instanceof Error && error.message === DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY) return true;
  if ((error as { code?: unknown } | null)?.code === 'ENOSPC') return true;
  const msg = (error instanceof Error ? error.message : String(error ?? '')).toLowerCase();
  return msg.includes('enospc') || msg.includes('no space left');
}

/**
 * Map a local upload write/preflight failure to the wire error the browser
 * classifies. Capacity is terminal and must not be disguised as write_failed
 * (which retries / HTTP-falls-back onto the same full disk).
 */
function mapUploadWriteFailure(error: unknown): { error: DirectFileTransferError; retryable: boolean } {
  if (isHostCallTimeout(error)) {
    return { error: DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT, retryable: true };
  }
  if (isInsufficientCapacityFailure(error)) {
    return { error: DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY, retryable: false };
  }
  return { error: DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, retryable: true };
}

/** Test-only: exercise ENOSPC / capacity mapping without spying ESM fs bindings. */
export function __mapUploadWriteFailureForTests(error: unknown): {
  error: DirectFileTransferError;
  retryable: boolean;
} {
  return mapUploadWriteFailure(error);
}

async function ensureDiskCapacity(size: number, targetPath: string): Promise<void> {
  const stats = await statfs(path.dirname(targetPath));
  const free = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(free) || free - DIRECT_FILE_TRANSFER_LIMITS.DISK_RESERVE_BYTES < size) {
    throw new Error(DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY);
  }
}

/**
 * When a PREPARE arrives against a lease/generation the worker no longer holds,
 * still return a prior successful commit for the same client upload id instead
 * of refusing with stale_daemon_generation (which made the browser retry and
 * write a second directory for a file already on disk).
 */
async function replyCommittedUploadIfPresent(
  authority: DirectFileTransferPrepare,
  sender: WorkerControlSender,
): Promise<boolean> {
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return false;
  const existing = await lookupAttachmentByClientUploadId(authority.clientUploadId);
  if (!existing) return false;
  putLedger(
    authority,
    DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED,
    DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
    existing,
  );
  directFileMetric('direct_success', {
    direction: authority.direction,
    attempt: authority.attempt,
    bytes: typeof existing.size === 'number' ? existing.size : 0,
    route: 'direct',
  });
  try {
    sender.send({
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...attemptBinding(authority),
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
      attachment: existing,
    });
  } catch { /* control socket already gone; the browser will time out as before */ }
  return true;
}

function makeDataBinding(authority: DirectFileTransferPrepare): DirectFileTransferAttemptBinding {
  return attemptBinding(authority);
}

function channelMatches(transfer: ActiveDirectTransfer, channel: DataChannel): boolean {
  try { return channel.getLabel() === transfer.authority.channelLabel; } catch { return false; }
}

function isLeaseHealthChannel(channel: DataChannel): boolean {
  try { return channel.getLabel().startsWith(DIRECT_FILE_TRANSFER_HEALTH_CHANNEL_PREFIX); } catch { return false; }
}

function channelLabel(channel: DataChannel): string | null {
  try { return channel.getLabel(); } catch { return null; }
}

function takePendingOperationChannel(lease: DirectLease, label: string): PendingOperationChannel | null {
  const pending = lease.pendingOperationChannels.get(label);
  if (!pending) return null;
  clearTimeout(pending.timer);
  lease.pendingOperationChannels.delete(label);
  try {
    if (!pending.channel.isOpen()) return null;
    directFileMetric('channel_bound_after_prepare');
    return pending;
  } catch { return null; }
}

function countUnsettledLeaseAttempts(lease: DirectLease): number {
  let count = 0;
  for (const attemptId of lease.activeAttempts) {
    const transfer = activeAttempts.get(attemptId);
    if (!transfer || !transfer.settled) count += 1;
  }
  return count;
}

/**
 * PREPARE and the data channel travel over independent transports. On a warm
 * peer the channel can arrive first, so retain only a recognized operation
 * label for one signalling window. START still has to prove the full opaque
 * authority before the channel can touch a file.
 */
function retainPendingOperationChannel(lease: DirectLease, channel: DataChannel): boolean {
  const label = channelLabel(channel);
  if (!label?.startsWith(DIRECT_FILE_TRANSFER_OPERATION_CHANNEL_PREFIX)) return false;
  if (lease.pendingOperationChannels.has(label)
    || lease.pendingOperationChannels.size + countUnsettledLeaseAttempts(lease) >= DIRECT_FILE_TRANSFER_LIMITS.MAX_ACTIVE_CHANNELS_PER_LEASE) return false;

  const pending = {} as PendingOperationChannel;
  const callbackGeneration = lease.callbackGeneration;
  const discard = () => {
    if (lease.pendingOperationChannels.get(label) !== pending) return;
    lease.pendingOperationChannels.delete(label);
    clearTimeout(pending.timer);
  };
  pending.channel = channel;
  pending.startMessage = null;
  pending.timer = setTimeout(() => {
    discard();
    directFileMetric('channel_prepare_timeout');
    closeOrRetireNative(channel);
  }, DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS);
  lease.pendingOperationChannels.set(label, pending);
  channel.onMessage((message) => {
    if (!isCurrentLeaseCallback(lease, callbackGeneration)) {
      closeOrRetireNative(channel);
      return;
    }
    if (lease.pendingOperationChannels.get(label) !== pending) return;
    if (typeof message !== 'string' || pending.startMessage !== null) {
      discard();
      closeOrRetireNative(channel);
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(message); } catch { raw = null; }
    const parsed = validateDirectFileTransferDataMessage(raw);
    if (!parsed.ok || parsed.value.type !== DIRECT_FILE_TRANSFER_DATA_MSG.START) {
      discard();
      closeOrRetireNative(channel);
      return;
    }
    pending.startMessage = message;
  });
  channel.onClosed(discard);
  channel.onError(discard);
  directFileMetric('channel_held_before_prepare');
  return true;
}

function toCandidateInfo(value: unknown): DirectConnectivityCandidateInfo | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.address !== 'string' || typeof candidate.port !== 'number'
    || !Number.isInteger(candidate.port) || candidate.port < 1 || candidate.port > 65_535
    || typeof candidate.type !== 'string' || typeof candidate.transportType !== 'string') return null;
  return {
    address: candidate.address,
    port: candidate.port,
    type: candidate.type,
    transportType: candidate.transportType,
  };
}

/**
 * The explicit connectivity diagnostic is allowed on a ready lease, but is
 * deliberately incapable of opening a file operation: it has no authority,
 * no operation binding, and accepts only a bounded nonce probe.
 */
function attachLeaseHealthChannel(lease: DirectLease, channel: DataChannel): void {
  if (lease.healthChannel && lease.healthChannel !== channel) {
    closeOrRetireNative(channel);
    return;
  }
  lease.healthChannel = channel;
  const callbackGeneration = lease.callbackGeneration;
  const retire = () => {
    if (lease.healthChannel !== channel) return;
    lease.healthChannel = null;
    closeOrRetireNative(channel);
  };
  channel.onMessage((message) => {
    if (lease.healthChannel !== channel || !isCurrentLeaseCallback(lease, callbackGeneration)) {
      retire();
      return;
    }
    if (typeof message !== 'string') {
      retire();
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(message); } catch { raw = null; }
    const parsed = validateDirectFileTransferDataMessage(raw);
    if (!parsed.ok || parsed.value.type !== DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE
      || parsed.value.serverId !== lease.binding.serverId
      || parsed.value.browserTabId !== lease.binding.browserTabId
      || parsed.value.leaseId !== lease.binding.leaseId
      || parsed.value.leaseGeneration !== lease.binding.leaseGeneration
      || parsed.value.daemonGeneration !== lease.binding.daemonGeneration) {
      retire();
      return;
    }
    const selected = lease.peer.getSelectedCandidatePair();
    const localCandidate = toCandidateInfo(selected?.local);
    const remoteCandidate = toCandidateInfo(selected?.remote);
    if (!localCandidate || !remoteCandidate) {
      retire();
      return;
    }
    try {
      const sent = channel.sendMessage(JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        serverId: lease.binding.serverId,
        browserTabId: lease.binding.browserTabId,
        leaseId: lease.binding.leaseId,
        leaseGeneration: lease.binding.leaseGeneration,
        daemonGeneration: lease.binding.daemonGeneration,
        nonce: parsed.value.nonce,
        rttMs: Math.max(0, lease.peer.rtt()),
        localCandidate,
        remoteCandidate,
      }));
      if (!sent) retire();
    } catch {
      retire();
    }
  });
  channel.onClosed(retire);
  channel.onError(retire);
}

/**
 * Identity-over-lease (phase 2) upload. No resume, no claim registry, no
 * temp file, no attachment: content is small (SESSION_IDENTITY_*_MAX_CHARS,
 * at most ~1.2MB), so a failed attempt just restarts from zero rather than
 * carrying the general file-upload resume/claim machinery those bounds
 * don't need. The handle is decoded from `filename` (an identity upload's
 * real "file" is a scope/scopeKey pair, not a name); `clientUploadId` stays
 * a plain opaque token because it is restricted to `[A-Za-z0-9_-]{8,128}`
 * and cannot carry an arbitrary scope key.
 */
async function startIdentityUpload(transfer: ActiveDirectTransfer): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return;
  const decoded = decodeSessionIdentityDirectHandle(authority.filename);
  if (!decoded || !Number.isSafeInteger(authority.size) || authority.size < 0) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_REQUEST, false);
    return;
  }
  // Defense in depth: the server already refuses to authorize an identity
  // handle for anyone but the daemon owner (share-policy.ts's
  // direct-file-operation check, plus direct-file-transfer-router.ts's
  // independent re-check) and stamps this marker only when it does. Never
  // trust a decoded identity handle without it -- a bug in either of those
  // upstream checks would otherwise let a shared viewer/participant read or
  // write the owner's identity content.
  if (authority.identityAuthorized !== true) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
    return;
  }
  transfer.uploadBuffer = Buffer.allocUnsafe(authority.size);
  transfer.identityUpload = { scope: decoded.scope, scopeKey: decoded.scopeKey, source: 'web' };
  transfer.started = true;
  resetTransferIdleTimer(transfer);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
  }));
}

function enqueueIdentityUploadChunk(transfer: ActiveDirectTransfer, bytes: Uint8Array): void {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return;
  if (!transfer.uploadBuffer || transfer.received + bytes.byteLength > authority.size) {
    void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  Buffer.from(bytes).copy(transfer.uploadBuffer, transfer.received);
  transfer.hash.update(bytes);
  transfer.received += bytes.byteLength;
  resetTransferIdleTimer(transfer);
  reportUploadCommit(transfer);
}

async function finishIdentityUpload(transfer: ActiveDirectTransfer, totalBytes: number, sha256?: string): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return;
  if (transfer.settled) return;
  if (!transfer.started || !transfer.uploadBuffer || !transfer.identityUpload
    || totalBytes !== transfer.received || transfer.received !== authority.size) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  const digest = transfer.hash.digest('hex');
  if ((sha256 ?? authority.sha256) && digest !== (sha256 ?? authority.sha256)) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH, false);
    return;
  }
  const content = transfer.uploadBuffer.toString('utf8');
  const identity = transfer.identityUpload;
  let result: { contentHash: string; revision: number; updatedAt: number };
  try {
    result = await finalizeIdentityUpload({ scope: identity.scope, scopeKey: identity.scopeKey, content, source: identity.source });
  } catch (error) {
    await failTransfer(
      transfer,
      isHostCallTimeout(error) ? DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT : DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED,
      true,
      errorDetail(error),
    );
    return;
  }
  transfer.settled = true;
  directFileMetric('direct_success', {
    direction: authority.direction, attempt: authority.attempt, bytes: transfer.received, route: routeMetricClass(transfer.lease),
  });
  // Reuses the file-upload wire shape (UPLOAD_COMMITTED requires an
  // AttachmentRef, TERMINAL's is optional but sent for the same resilience
  // reason existing uploads send both) rather than adding a second identity-
  // only message: there is no real attachment, so this is a synthetic,
  // internal-only stand-in the browser's identity code reads back and
  // discards, never registered anywhere as a downloadable attachment
  // (downloadable: false; daemonPath is an inert sentinel, never
  // dereferenced). `id` carries contentHash (already a valid transfer-id
  // shape) and `originalName` carries the new revision -- there is nowhere
  // else in AttachmentRef's shape for that specific number to go.
  const syntheticAttachment: AttachmentRef = {
    id: result.contentHash,
    source: 'upload',
    serverId: authority.serverId,
    daemonPath: '-',
    originalName: String(result.revision),
    size: totalBytes,
    createdAt: new Date(result.updatedAt).toISOString(),
    downloadable: false,
  };
  putLedger(authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED, syntheticAttachment);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.UPLOAD_COMMITTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    attachment: syntheticAttachment,
  }));
  sendControl(transfer.lease, {
    type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
    attachment: syntheticAttachment,
  });
  await closeTransferResources(transfer, false);
}

async function startUpload(transfer: ActiveDirectTransfer, requestedResumeOffset = 0): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD || transfer.started) return;
  if (decodeSessionIdentityDirectHandle(authority.filename)) return startIdentityUpload(transfer);
  const existing = await lookupAttachmentByClientUploadId(authority.clientUploadId);
  if (existing) {
    transfer.started = true;
    transfer.settled = true;
    putLedger(authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED, existing);
    transfer.channel?.sendMessage(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.UPLOAD_COMMITTED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...makeDataBinding(authority),
      attachment: existing,
    }));
    sendControl(transfer.lease, {
      type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...makeDataBinding(authority),
      state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
      attachment: existing,
    });
    await closeTransferResources(transfer, false);
    return;
  }
  const transferRoot = (await ensureUploadDirectory(
    authority.destinationDirectory ? { destinationDirectory: authority.destinationDirectory } : undefined,
  )) || path.dirname(resolveUploadPath('probe.bin'));
  const serviceRoot = servicePrivateUploadDir();
  await pruneUploadResumeStates(authority.operationId);
  const resumeOffset = requestedResumeOffset;
  let priorResume = uploadResumeStates.get(authority.operationId);
  // This process's own ledger has no memory of the operation (a hard native
  // recycle or a genuine crash happened since it started) — before treating
  // this as a request for something that never existed, check whether it
  // actually did: the partial and its sidecar durably survive on disk across
  // exactly that kind of restart. Every field this rehydrates through is
  // still subject to the SAME identity/size/TTL checks below as an
  // in-memory hit; this only widens where a legitimate state can come from,
  // never what counts as authorization to use it.
  if (!priorResume && resumeOffset > 0) {
    const rehydrated = await loadUploadResumeSidecar(authority.operationId);
    if (rehydrated) {
      priorResume = rehydrated;
      uploadResumeStates.set(authority.operationId, rehydrated);
    }
  }
  // Identity is checked before anything is opened. A partial file belongs to
  // one operation under one authorized identity; a request that does not match
  // must never be able to read, extend or destroy it.
  const resumeIdentityMatches = !!priorResume
    && priorResume.serverId === authority.serverId
    && priorResume.browserTabId === authority.browserTabId
    && priorResume.leaseId === authority.leaseId
    && priorResume.size === authority.size
    && priorResume.expiresAt > Date.now();

  if (resumeOffset > 0) {
    if (!resumeIdentityMatches || !priorResume || resumeOffset > authority.size) {
      // Fail closed WITHOUT deleting the partial: a wrong or hostile request
      // must not be able to destroy data a legitimate sender can still resume.
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false, undefined, false);
      return;
    }
    const actual = await stat(priorResume.partPath).catch(() => null);
    if (!actual || !actual.isFile() || actual.size !== resumeOffset) {
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false, undefined, false);
      return;
    }
    transfer.partPath = priorResume.partPath;
    transfer.finalPath = priorResume.finalPath;
    transfer.finalFilename = priorResume.finalFilename;
    // Re-derive the digest by streaming [0, resumeOffset) back. The hash state
    // cannot be serialised across attempts, and a per-chunk hash ledger would
    // be a second source of truth; a bounded re-read keeps one.
    transfer.uploadFileHandle = await open(transfer.partPath, 'r+');
    const rehash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES);
    let read = 0;
    while (read < resumeOffset) {
      const want = Math.min(buffer.length, resumeOffset - read);
      const result = await transfer.uploadFileHandle.read(buffer, 0, want, read);
      if (result.bytesRead <= 0) break;
      rehash.update(buffer.subarray(0, result.bytesRead));
      read += result.bytesRead;
    }
    if (read !== resumeOffset) {
      await transfer.uploadFileHandle.close().catch(() => {});
      transfer.uploadFileHandle = null;
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false, undefined, false);
      return;
    }
    transfer.hash = rehash;
    transfer.received = resumeOffset;
    // Left at zero on purpose: `committedReported` tracks what has been SENT to
    // this sender, and the replacement attempt has been told nothing yet.
    // Pre-seeding it would make the first report look like zero progress and
    // the throttle would swallow it, leaving the resumed sender unable to see
    // that its offset was accepted.
    transfer.committedReported = 0;
    transfer.lastCommittedReportAt = 0;
    priorResume.expiresAt = Date.now() + DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_TTL_MS;
    // Refresh the durable twin's TTL too, so a SECOND recycle later in this
    // same long-running upload still finds a not-yet-expired sidecar rather
    // than one whose durability clock started (and ended) at the very first
    // attempt.
    void writeUploadResumeSidecar(authority.operationId, priorResume);
    transfer.started = true;
    resetTransferIdleTimer(transfer);
    reportUploadCommit(transfer);
    transfer.channel?.sendMessage(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...makeDataBinding(authority),
    }));
    return;
  }

  const filename = priorResume && resumeIdentityMatches
    ? priorResume.finalFilename
    : createDirectUploadFilename(authority.filename);
  const finalPath = priorResume && resumeIdentityMatches
    ? priorResume.finalPath
    : resolveUploadPath(filename, authority.filename, transferRoot);
  await mkdir(path.dirname(finalPath), { recursive: true });
  await mkdir(serviceRoot, { recursive: true });
  await ensureDiskCapacity(authority.size, finalPath);
  // Suffix is server-random; partials always live inside service-private storage.
  const partDir = path.dirname(path.resolve(finalPath)) === path.resolve(serviceRoot)
    ? path.dirname(finalPath)
    : serviceRoot;
  const partPath = priorResume && resumeIdentityMatches
    ? priorResume.partPath
    : path.join(partDir, `${filename}.${randomBytes(16).toString('hex')}.part`);
  transfer.partPath = partPath;
  transfer.finalPath = finalPath;
  transfer.finalFilename = filename;
  // Starting from zero always begins a fresh file, so an existing partial for
  // this operation is replaced rather than silently appended to.
  await unlink(partPath).catch(() => {});
  transfer.uploadFileHandle = await open(partPath, 'wx');
  const freshResumeState: UploadResumeState = {
    partPath,
    finalPath,
    finalFilename: filename,
    size: authority.size,
    serverId: authority.serverId,
    browserTabId: authority.browserTabId,
    leaseId: authority.leaseId,
    expiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.OPERATION_LEDGER_TTL_MS,
  };
  uploadResumeStates.set(authority.operationId, freshResumeState);
  // Best-effort durable twin (see writeUploadResumeSidecar): lets a LATER
  // resume attempt against this exact operation survive a hard native-
  // resource recycle or a genuine crash of this process, instead of the
  // eligibility to resume dying with it.
  void writeUploadResumeSidecar(authority.operationId, freshResumeState);
  transfer.started = true;
  resetTransferIdleTimer(transfer);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
  }));
}

/** Identity-over-lease (phase 2) download: mirrors startDownload with an in-memory buffer as the source, no real file. */
async function startIdentityDownload(transfer: ActiveDirectTransfer, requestedResumeOffset: number): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) return;
  // Defense in depth -- see startIdentityUpload's matching check.
  if (authority.identityAuthorized !== true) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
    return;
  }
  let source: { content: string; filename: string; size: number };
  try {
    source = await resolveIdentityDownloadSource(authority.previewHandle);
  } catch (error) {
    const detail = errorDetail(error);
    await failTransfer(
      transfer,
      detail === 'not_found' ? DIRECT_FILE_TRANSFER_ERROR.PREVIEW_HANDLE_INVALID : DIRECT_FILE_TRANSFER_ERROR.PREVIEW_POLICY_DENIED,
      false,
    );
    return;
  }
  if (!Number.isSafeInteger(requestedResumeOffset) || requestedResumeOffset < 0 || requestedResumeOffset > source.size) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  transfer.downloadBuffer = Buffer.from(source.content, 'utf8');
  transfer.received = requestedResumeOffset;
  transfer.started = true;
  resetTransferIdleTimer(transfer);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
    filename: source.filename,
    size: source.size,
  }));
}

async function startDownload(transfer: ActiveDirectTransfer, requestedResumeOffset = 0): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD || transfer.started) return;
  if (decodeSessionIdentityDirectHandle(authority.previewHandle)) return startIdentityDownload(transfer, requestedResumeOffset);
  let source: DirectFileDownloadSource;
  try {
    source = await resolveDirectFileDownloadSource(authority.previewHandle);
  } catch (error) {
    const detail = errorDetail(error);
    await failTransfer(
      transfer,
      // A preview handle expiring is distinct from the per-attempt authority
      // expiring.  The browser is permitted to mint one fresh preview handle
      // for this former case, so both registry expiry and disappearance use
      // the stable, non-sensitive preview-handle error code.
      detail === 'expired' || detail === 'not_found' ? DIRECT_FILE_TRANSFER_ERROR.PREVIEW_HANDLE_INVALID
          : DIRECT_FILE_TRANSFER_ERROR.PREVIEW_POLICY_DENIED,
      false,
    );
    return;
  }
  transfer.downloadSource = source;
  if (!Number.isSafeInteger(requestedResumeOffset)
    || requestedResumeOffset < 0
    || requestedResumeOffset > source.size) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  transfer.downloadFileHandle = await open(source.readPath, 'r');
  transfer.received = requestedResumeOffset;
  transfer.started = true;
  resetTransferIdleTimer(transfer);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
    filename: source.filename,
    ...(source.mime ? { mime: source.mime } : {}),
    size: source.size,
  }));
}

/**
 * Tell the sender how many bytes are durably on disk.
 *
 * Uploads previously had no receiver-to-sender signal whatsoever, so the
 * browser judged the transfer's health purely from its own
 * `RTCDataChannel.bufferedAmount`. A receiver that was committing steadily but
 * draining slower than one no-progress window was indistinguishable from a dead
 * peer, and the transfer was killed mid-flight and re-sent whole over the HTTP
 * relay.
 *
 * Called only AFTER `write()` resolves, so the number is a commit point rather
 * than an intent, and it is monotonic by construction (`received` only grows).
 * Reports are throttled by bytes (`UPLOAD_CREDIT_REPORT_INTERVAL_BYTES`) or
 * elapsed time (`UPLOAD_CREDIT_REPORT_INTERVAL_MS`), plus completion: the sender
 * needs bounded progress/window updates, not a frame per 64 KiB write. Send
 * failures are ignored — this is advisory liveness, and losing one must never
 * fail a healthy transfer.
 */
function reportUploadCommit(transfer: ActiveDirectTransfer): void {
  if (transfer.settled || !transfer.channel) return;
  if (transfer.authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return;
  const advanced = transfer.received - transfer.committedReported;
  const now = Date.now();
  const atEnd = transfer.received >= transfer.authority.size;
  const thresholdMet = advanced >= DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_CREDIT_REPORT_INTERVAL_BYTES
    || (advanced > 0 && now - transfer.lastCommittedReportAt >= DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_CREDIT_REPORT_INTERVAL_MS);
  if (!atEnd && !thresholdMet) return;
  if (advanced <= 0 && (!atEnd || transfer.lastCommittedReportAt > 0)) return;
  transfer.committedReported = transfer.received;
  transfer.lastCommittedReportAt = now;
  if (transfer.uploadClaim && now - transfer.lastClaimTouchAt >= 250) {
    transfer.lastClaimTouchAt = now;
    void touchClientUploadClaim(transfer.authority.operationId, transfer.uploadClaim).catch(() => undefined);
  }
  try {
    transfer.channel.sendMessage(JSON.stringify({
      type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...attemptBinding(transfer.authority),
      creditBytes: DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
      committedBytes: transfer.received,
    }));
  } catch { /* peer already closed; the sender's own watchdog still applies */ }
}

function enqueueUploadChunk(transfer: ActiveDirectTransfer, bytes: Uint8Array): void {
  if (!transfer.started || transfer.settled) return;
  if (transfer.uploadBuffer) { enqueueIdentityUploadChunk(transfer, bytes); return; }
  if (!transfer.uploadFileHandle) return;
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD
    || transfer.received + transfer.pendingBytes + bytes.byteLength > authority.size) {
    void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  transfer.pendingBytes += bytes.byteLength;
  if (transfer.pendingBytes > DIRECT_FILE_TRANSFER_LIMITS.DATA_BUFFER_HIGH_WATER_BYTES) {
    void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, true, 'Receiver disk backlog exceeded');
    return;
  }
  const copy = Buffer.from(bytes);
  transfer.writeChain = transfer.writeChain.then(async () => {
    if (!transfer.uploadFileHandle || transfer.settled) return;
    await transfer.uploadFileHandle.write(copy, 0, copy.byteLength, transfer.received);
    transfer.hash.update(copy);
    transfer.received += copy.byteLength;
    transfer.pendingBytes -= copy.byteLength;
    resetTransferIdleTimer(transfer);
    reportUploadCommit(transfer);
  }).catch((error) => {
    transfer.pendingBytes = Math.max(0, transfer.pendingBytes - copy.byteLength);
    const mapped = mapUploadWriteFailure(error);
    void failTransfer(transfer, mapped.error, mapped.retryable, errorDetail(error));
  });
}

async function finishUpload(transfer: ActiveDirectTransfer, totalBytes: number, sha256?: string): Promise<void> {
  const authority = transfer.authority;
  if (authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) return;
  if (transfer.uploadBuffer) return finishIdentityUpload(transfer, totalBytes, sha256);
  await transfer.writeChain;
  if (transfer.settled) return;
  if (!transfer.started || !transfer.uploadFileHandle || !transfer.partPath || !transfer.finalPath || !transfer.finalFilename
    || totalBytes !== transfer.received || transfer.received !== authority.size) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  // Captured while the guard above still narrows them: the awaits below can
  // interleave with mutation of `transfer`, and a publish must never be
  // described by a name or path that changed underneath it.
  const { partPath, finalPath, finalFilename } = transfer;
  const digest = transfer.hash.digest('hex');
  if ((sha256 ?? authority.sha256) && digest !== (sha256 ?? authority.sha256)) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH, false);
    return;
  }
  await transfer.uploadFileHandle.sync();
  await transfer.uploadFileHandle.close();
  transfer.uploadFileHandle = null;
  const intent: UploadCommitIntent = {
    clientUploadId: authority.clientUploadId,
    filename: finalFilename,
    originalName: authority.originalName ?? authority.filename,
    resolved: finalPath,
    size: transfer.received,
    ...(authority.mime ? { mime: authority.mime } : {}),
    ...(authority.destinationDirectory ? { destinationDirectory: authority.destinationDirectory } : {}),
    ...(authority.sessionName ? { sessionName: authority.sessionName } : {}),
  };
  // Written BEFORE the rename: from here on, a crash is recoverable in one
  // direction or the other, never into an unreferenced published file.
  await writeUploadCommitIntent(intent);
  await moveFileSafely(partPath, finalPath);
  // Committed: the partial no longer exists, so neither should the resume state
  // (in-memory or its durable sidecar twin — the rename does not take that
  // co-located file with it).
  uploadResumeStates.delete(transfer.authority.operationId);
  await removeUploadResumeSidecar(partPath);
  const attachment = await finalizeDirectUploadedFile({ ...intent });
  // The registry now references the file; the write-ahead record has done its
  // job. A leftover here is harmless — replay is idempotent via lookup.
  await unlink(commitIntentPathFor(intent.resolved, intent.filename)).catch(() => {});
  transfer.settled = true;
  directFileMetric('direct_success', {
    direction: authority.direction,
    attempt: authority.attempt,
    bytes: transfer.received,
    route: routeMetricClass(transfer.lease),
  });
  putLedger(authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED, attachment);
  transfer.channel?.sendMessage(JSON.stringify({
    type: DIRECT_FILE_TRANSFER_DATA_MSG.UPLOAD_COMMITTED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    attachment,
  }));
  sendControl(transfer.lease, {
    type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(authority),
    state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
    attachment,
  });
  await closeTransferResources(transfer, false);
}

async function waitForChannelBuffer(channel: DataChannel): Promise<void> {
  if (channel.bufferedAmount() <= DIRECT_FILE_TRANSFER_LIMITS.DOWNLOAD_CHANNEL_BUFFER_HIGH_WATER_BYTES) return;
  channel.setBufferedAmountLowThreshold(DIRECT_FILE_TRANSFER_LIMITS.DOWNLOAD_CHANNEL_BUFFER_LOW_WATER_BYTES);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('buffer_timeout')), DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS);
    timer.unref?.();
    channel.onBufferedAmountLow(() => { clearTimeout(timer); resolve(); });
  });
}

async function pumpDownload(transfer: ActiveDirectTransfer): Promise<void> {
  const totalSize = transfer.downloadBuffer ? transfer.downloadBuffer.byteLength : transfer.downloadSource?.size;
  if (transfer.downloadPumping || transfer.settled || !transfer.started || !transfer.channel || totalSize === undefined
    || (!transfer.downloadFileHandle && !transfer.downloadBuffer)) return;
  transfer.downloadPumping = true;
  try {
    while (!transfer.settled && transfer.downloadCredit > 0 && transfer.received < totalSize) {
      await waitForChannelBuffer(transfer.channel);
      if (transfer.settled
        || !isCurrentLeaseCallback(transfer.lease, transfer.lease.callbackGeneration)) return;
      const count = Math.min(
        DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES,
        transfer.downloadCredit,
        totalSize - transfer.received,
      );
      let chunk: Uint8Array;
      if (transfer.downloadBuffer) {
        chunk = transfer.downloadBuffer.subarray(transfer.received, transfer.received + count);
        if (chunk.byteLength <= 0) throw new Error('source_short_read');
      } else {
        const buffer = Buffer.allocUnsafe(count);
        const result = await transfer.downloadFileHandle!.read(buffer, 0, count, transfer.received);
        if (result.bytesRead <= 0) throw new Error('source_short_read');
        chunk = buffer.subarray(0, result.bytesRead);
      }
      transfer.channel.sendMessageBinary(new Uint8Array(chunk));
      transfer.downloadCredit -= chunk.byteLength;
      transfer.received += chunk.byteLength;
      resetTransferIdleTimer(transfer);
    }
    if (!transfer.settled && transfer.received === totalSize && !transfer.sourceFinished) {
      transfer.sourceFinished = true;
      await transfer.downloadFileHandle?.close().catch(() => {});
      transfer.downloadFileHandle = null;
      putLedger(transfer.authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.SOURCE_FINISHED_AWAITING_ACK);
      transfer.channel.sendMessage(JSON.stringify({
        type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...makeDataBinding(transfer.authority),
        totalBytes: transfer.received,
      }));
      resetTransferIdleTimer(transfer);
    }
  } catch (error) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, true, errorDetail(error));
  } finally {
    transfer.downloadPumping = false;
  }
}

async function completeDownload(transfer: ActiveDirectTransfer, totalBytes: number): Promise<void> {
  const totalSize = transfer.downloadBuffer ? transfer.downloadBuffer.byteLength : transfer.downloadSource?.size;
  if (transfer.authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD || !transfer.sourceFinished
    || totalSize === undefined || totalBytes !== transfer.received || totalBytes !== totalSize) {
    await failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
    return;
  }
  transfer.settled = true;
  directFileMetric('direct_success', {
    direction: transfer.authority.direction,
    attempt: transfer.authority.attempt,
    bytes: transfer.received,
    route: routeMetricClass(transfer.lease),
  });
  putLedger(transfer.authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED);
  sendControl(transfer.lease, {
    type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(transfer.authority),
    state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
  });
  await closeTransferResources(transfer, false);
}

function attachChannel(transfer: ActiveDirectTransfer, channel: DataChannel, earlyStartMessage?: string | null): void {
  if (!channelMatches(transfer, channel)) {
    closeOrRetireNative(channel);
    return;
  }
  transfer.channel = channel;
  const callbackGeneration = transfer.lease.callbackGeneration;
  // A channel arriving is progress, so the no-progress window restarts here.
  // It is armed at authorization, before any channel exists, which means the
  // browser's ICE and DTLS work was being charged against a timer meant to
  // measure a stalled transfer. That was harmless while the browser gave up
  // after a few seconds; now that a relayed path is allowed to take longer to
  // open, keep the two independent rather than merely far enough apart.
  resetTransferIdleTimer(transfer);
  const onMessage = (message: string | Buffer | ArrayBuffer) => {
    if (!isCurrentLeaseCallback(transfer.lease, callbackGeneration) || transfer.settled) return;
    if (typeof message !== 'string') {
      const bytes = message instanceof ArrayBuffer
        ? new Uint8Array(message)
        : new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
      enqueueUploadChunk(transfer, bytes);
      return;
    }
    let raw: unknown;
    try { raw = JSON.parse(message); } catch { raw = null; }
    const parsed = validateDirectFileTransferDataMessage(raw);
    if (!parsed.ok || !sameAttempt(transfer.authority, parsed.value as unknown as Record<string, unknown>)) {
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
      return;
    }
    if (parsed.value.type === DIRECT_FILE_TRANSFER_DATA_MSG.START) {
      if (parsed.value.authority !== transfer.authority.authority || Date.now() >= transfer.authority.authorityExpiresAt) {
        void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
      } else if (transfer.authority.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
        if (!transfer.startPromise) {
          transfer.startPromise = startUpload(transfer, parsed.value.resumeOffset ?? 0);
          void transfer.startPromise.catch((error) => {
            const mapped = mapUploadWriteFailure(error);
            void failTransfer(transfer, mapped.error, mapped.retryable, errorDetail(error));
          });
        }
      } else {
        void startDownload(transfer, parsed.value.resumeOffset ?? 0)
          .catch((error) => void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.PREVIEW_POLICY_DENIED, false, errorDetail(error)));
      }
      return;
    }
    if (parsed.value.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT) {
      if (transfer.authority.direction !== DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD || !transfer.started || transfer.sourceFinished) return;
      transfer.downloadCredit = Math.min(
        DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES,
        transfer.downloadCredit + parsed.value.creditBytes,
      );
      resetTransferIdleTimer(transfer);
      void pumpDownload(transfer);
      return;
    }
    if (parsed.value.type === DIRECT_FILE_TRANSFER_DATA_MSG.FINISH) {
      if (!transfer.finishPromise) {
        transfer.finishPromise = finishUpload(transfer, parsed.value.totalBytes, parsed.value.sha256);
        void transfer.finishPromise.catch((error) => {
          const mapped = mapUploadWriteFailure(error);
          void failTransfer(transfer, mapped.error, mapped.retryable, errorDetail(error));
        });
      }
      return;
    }
    if (parsed.value.type === DIRECT_FILE_TRANSFER_DATA_MSG.DOWNLOAD_COMMITTED) {
      void completeDownload(transfer, parsed.value.totalBytes);
    }
  };
  channel.onMessage(onMessage);
  channel.onClosed(() => {
    if (isCurrentLeaseCallback(transfer.lease, callbackGeneration) && !transfer.settled) {
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED, true, undefined, false);
    }
  });
  channel.onError((error) => {
    if (isCurrentLeaseCallback(transfer.lease, callbackGeneration) && !transfer.settled) {
      void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED, true, error);
    }
  });
  if (earlyStartMessage) onMessage(earlyStartMessage);
}

function attachLeasePeer(lease: DirectLease): void {
  const callbackGeneration = lease.callbackGeneration;
  lease.peer.onDataChannel((channel) => {
    if (!isCurrentLeaseCallback(lease, callbackGeneration)) {
      closeOrRetireNative(channel);
      return;
    }
    const transfer = [...activeAttempts.values()].find((candidate) => candidate.lease === lease && channelMatches(candidate, channel));
    if (!transfer) {
      if (isLeaseHealthChannel(channel)) {
        attachLeaseHealthChannel(lease, channel);
        return;
      }
      if (retainPendingOperationChannel(lease, channel)) return;
      closeOrRetireNative(channel);
      return;
    }
    attachChannel(transfer, channel);
  });
  lease.peer.onLocalDescription((sdp, type) => {
    if (!isCurrentLeaseCallback(lease, callbackGeneration)) return;
    if (type !== 'answer') return;
    if (!lease.negotiationRequestId) return;
    sendControl(lease, {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: lease.negotiationRequestId,
      serverId: lease.binding.serverId,
      browserTabId: lease.binding.browserTabId,
      leaseId: lease.binding.leaseId,
      leaseGeneration: lease.binding.leaseGeneration,
      daemonGeneration: lease.binding.daemonGeneration,
      sdp,
    });
  });
  lease.peer.onLocalCandidate((candidate, mid) => {
    if (!isCurrentLeaseCallback(lease, callbackGeneration)) return;
    if (!lease.negotiationRequestId) return;
    sendControl(lease, {
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: lease.negotiationRequestId,
      serverId: lease.binding.serverId,
      browserTabId: lease.binding.browserTabId,
      leaseId: lease.binding.leaseId,
      leaseGeneration: lease.binding.leaseGeneration,
      daemonGeneration: lease.binding.daemonGeneration,
      candidate,
      mid,
    });
  });
  lease.peer.onStateChange((state) => {
    if (!isCurrentLeaseCallback(lease, callbackGeneration)) return;
    if (state !== 'failed' && state !== 'closed' && state !== 'disconnected') return;
    for (const transfer of [...activeAttempts.values()]) {
      if (transfer.lease === lease && !transfer.settled) void failTransfer(transfer, DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED, true, state);
    }
  });
}

async function prepareLease(command: DirectFileTransferLeasePrepare, sender: WorkerControlSender): Promise<void> {
  if (!rtc) return;
  if (nativeRetirementRecycleRequested) {
    sendLeaseSignalFailure(sender, command.requestId);
    return;
  }
  const key = leaseKey(command.leaseId, command.leaseGeneration);
  const existing = leases.get(key);
  if (existing) {
    // A Server/WebSocket reconnect intentionally advances the *lease control*
    // generation while retaining this daemon's live peer.  Active data
    // channels retain their original, authority-bound generation until they
    // finish: the browser cannot safely switch an in-flight START/CREDIT/
    // FINISH binding before it receives LEASE_REBOUND.  New signalling and
    // status recovery use the fresh lease generation below.
    if (existing.binding.serverId !== command.serverId || existing.binding.browserTabId !== command.browserTabId) return;
    existing.sender = sender;
    existing.expiresAt = command.expiresAt;
    existing.binding.daemonGeneration = command.daemonGeneration;
    existing.binding.expiresAt = command.expiresAt;
    resetLeaseIdleTimer(existing);
    directFileMetric('lease_reuse', { activeAttempts: existing.activeAttempts.size });
    sender.send({
      type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      requestId: command.requestId,
      serverId: command.serverId,
      browserTabId: command.browserTabId,
      leaseId: command.leaseId,
      leaseGeneration: command.leaseGeneration,
      daemonGeneration: command.daemonGeneration,
    });
    return;
  }
  const iceServers = toNodeDataChannelIceServers(command.iceServers);
  let peer: PeerConnection;
  try {
    peer = new rtc.PeerConnection(`imcodes-file-lease-${command.leaseId}`, {
      iceServers,
      maxMessageSize: DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES,
    });
  } catch {
    logger.warn({ event: 'direct_file_v2.lease_prepare_failed' }, 'Failed to prepare direct file lease');
    return;
  }
  const lease: DirectLease = {
    binding: {
      serverId: command.serverId,
      browserTabId: command.browserTabId,
      leaseId: command.leaseId,
      leaseGeneration: command.leaseGeneration,
      daemonGeneration: command.daemonGeneration,
      expiresAt: command.expiresAt,
    },
    peer,
    iceServers,
    sender,
    expiresAt: command.expiresAt,
    idleTimer: null,
    remoteDescriptionSet: false,
    pendingRemoteCandidates: [],
    negotiationRequestId: null,
    activeAttempts: new Set(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
  };
  leases.set(key, lease);
  directFileMetric('lease_prepared');
  attachLeasePeer(lease);
  resetLeaseIdleTimer(lease);
  sender.send({
    type: DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARED,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    requestId: command.requestId,
    serverId: command.serverId,
    browserTabId: command.browserTabId,
    leaseId: command.leaseId,
    leaseGeneration: command.leaseGeneration,
    daemonGeneration: command.daemonGeneration,
  });
}

/**
 * Refuse an operation the daemon has decided not to run, out loud.
 *
 * Every guard below used to `return` silently. The browser has already been
 * told AUTHORIZED by the server — the server does not wait for the daemon to
 * confirm PREPARE — so it goes on to open a data channel and send START into
 * a daemon that is never going to answer. With nothing coming back, its only
 * way to discover this is to burn its whole connect budget and then fall back,
 * which is precisely the "connecting, 0 bytes, for twenty seconds" report.
 *
 * Refusing explicitly turns that wait into an immediate fallback. It is sent
 * through `sender` rather than `sendControl` because most of these guards fire
 * exactly when there is no lease to send through.
 */
function refuseOperation(
  authority: DirectFileTransferPrepare,
  sender: WorkerControlSender,
  error: DirectFileTransferError,
  retryable: boolean,
): void {
  directFileMetric('attempt_refused', {
    direction: authority.direction,
    attempt: authority.attempt,
    error,
    retryable,
  });
  try {
    sender.send({
      type: DIRECT_FILE_TRANSFER_MSG.ERROR,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.OPERATION,
      ...attemptBinding(authority),
      error,
      retryable,
    });
  } catch { /* control socket already gone; the browser will time out as before */ }
}

async function prepareOperation(authority: DirectFileTransferPrepare, sender: WorkerControlSender): Promise<void> {
  if (!rtc) {
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
    return;
  }
  if (nativeRetirementRecycleRequested) {
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED, true);
    return;
  }
  if (Date.now() >= authority.authorityExpiresAt) {
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED, false);
    return;
  }
  const lease = leases.get(leaseKey(authority.leaseId, authority.leaseGeneration));
  if (!lease || lease.binding.serverId !== authority.serverId || lease.binding.browserTabId !== authority.browserTabId
    || lease.binding.daemonGeneration !== authority.daemonGeneration) {
    // A prior attempt may already have committed under a different generation
    // (worker recycle / daemon restart). Returning that commit avoids a false
    // stale_daemon_generation failure that would retry into a duplicate upload
    // directory for the same clientUploadId.
    if (await replyCommittedUploadIfPresent(authority, sender)) return;
    // The daemon evicts an idle lease on its own timer without telling the
    // server, so the server can still hand out authority against one that is
    // gone here. Retryable: re-initialising the lease is exactly the recovery.
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.STALE_DAEMON_GENERATION, true);
    return;
  }
  lease.sender = sender;
  if (countUnsettledLeaseAttempts(lease) >= DIRECT_FILE_TRANSFER_LIMITS.MAX_ACTIVE_CHANNELS_PER_LEASE) {
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.TOO_MANY_CHANNELS, true);
    return;
  }
  // Duplicate PREPARE for an attempt already running stays silent on purpose:
  // it is an idempotent replay, and answering it with an error would terminate
  // the live attempt it duplicates.
  if (activeAttempts.has(authority.attemptId)) return;
  directFileMetric('attempt_started', { direction: authority.direction, attempt: authority.attempt });
  if (authority.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD) {
    const existing = await lookupAttachmentByClientUploadId(authority.clientUploadId);
    if (existing) {
      putLedger(authority, DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED, DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED, existing);
      sendControl(lease, {
        type: DIRECT_FILE_TRANSFER_MSG.TERMINAL,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...attemptBinding(authority),
        state: DIRECT_FILE_TRANSFER_TERMINAL_STATE.COMMITTED,
        attachment: existing,
      });
      return;
    }
  }
  // Claimed through the host so a direct upload and a relay upload of the same
  // client upload id are serialized against ONE authority, not two per-isolate
  // copies that would both succeed.
  const uploadClaim = authority.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD
    ? await tryClaimClientUpload(authority.operationId).catch(() => null)
    : null;
  const transfer: ActiveDirectTransfer = {
    authority,
    lease,
    channel: null,
    uploadFileHandle: null,
    downloadFileHandle: null,
    partPath: null,
    finalPath: null,
    finalFilename: null,
    uploadClaim,
    received: 0,
    committedReported: 0,
    lastCommittedReportAt: 0,
    lastClaimTouchAt: 0,
    pendingBytes: 0,
    downloadCredit: 0,
    downloadSource: null,
    downloadPumping: false,
    hash: createHash('sha256'),
    writeChain: Promise.resolve(),
    startPromise: null,
    finishPromise: null,
    started: false,
    sourceFinished: false,
    settled: false,
    idleTimer: null,
    uploadBuffer: null,
    downloadBuffer: null,
    identityUpload: null,
  };
  if (authority.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD && !transfer.uploadClaim) {
    // Another attempt for this same clientUploadId still owns the claim — and
    // clientUploadId is constant across all retries of one upload, so a leaked
    // claim silently no-ops every retry. Say so instead: the browser exhausts
    // its retries in milliseconds and takes HTTP.
    refuseOperation(authority, sender, DIRECT_FILE_TRANSFER_ERROR.STALE_ATTEMPT, true);
    return;
  }
  activeAttempts.set(authority.attemptId, transfer);
  lease.activeAttempts.add(authority.attemptId);
  resetLeaseIdleTimer(lease);
  resetTransferIdleTimer(transfer);
  const pendingChannel = takePendingOperationChannel(lease, authority.channelLabel);
  if (pendingChannel) attachChannel(transfer, pendingChannel.channel, pendingChannel.startMessage);
}

function findActive(command: { attemptId: string; authority: string }): ActiveDirectTransfer | undefined {
  const transfer = activeAttempts.get(command.attemptId);
  if (!transfer || transfer.authority.authority !== command.authority || !sameAttempt(transfer.authority, command as unknown as Record<string, unknown>)) return undefined;
  return transfer;
}

function findLeaseForSignal(command: DirectFileTransferLeaseOffer | DirectFileTransferLeaseIce): DirectLease | undefined {
  const lease = leases.get(leaseKey(command.leaseId, command.leaseGeneration));
  if (!lease
    || lease.binding.serverId !== command.serverId
    || lease.binding.browserTabId !== command.browserTabId
    || lease.binding.daemonGeneration !== command.daemonGeneration) return undefined;
  return lease;
}

/**
 * A browser refresh loses its RTCPeerConnection but intentionally retains the
 * tab id and lease ticket.  The next offer therefore belongs to the same
 * lease, not to the daemon's old peer.  Recreate the inert peer before
 * accepting it; never do this while a file channel is active.
 */
function replaceInactiveLeasePeer(lease: DirectLease): boolean {
  if (!rtc || nativeRetirementRecycleRequested || lease.closing || lease.activeAttempts.size > 0) return false;
  let peer: PeerConnection;
  try {
    peer = new rtc.PeerConnection(`imcodes-file-lease-${lease.binding.leaseId}`, {
      iceServers: lease.iceServers,
      maxMessageSize: DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES,
    });
  } catch {
    return false;
  }
  const previous = lease.peer;
  const previousHealthChannel = lease.healthChannel;
  lease.healthChannel = null;
  for (const pending of lease.pendingOperationChannels.values()) {
    clearTimeout(pending.timer);
    closeOrRetireNative(pending.channel);
  }
  lease.pendingOperationChannels.clear();
  // Invalidate every callback registered on the previous native peer before
  // closing it; close() may synchronously emit state/data callbacks.
  lease.callbackGeneration += 1;
  lease.peer = peer;
  lease.remoteDescriptionSet = false;
  lease.negotiationRequestId = null;
  attachLeasePeer(lease);
  closeOrRetireNative(previousHealthChannel);
  closeOrRetireNative(previous);
  return true;
}

function sendLeaseSignalFailure(
  sender: WorkerControlSender,
  requestId: string,
  error: DirectFileTransferError = DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
): void {
  sender.send({
    type: DIRECT_FILE_TRANSFER_MSG.ERROR,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    scope: DIRECT_FILE_TRANSFER_ERROR_SCOPE.LEASE,
    requestId,
    error,
    retryable: true,
  });
}

async function receiveLeaseOffer(command: DirectFileTransferLeaseOffer, sender: WorkerControlSender): Promise<void> {
  const lease = findLeaseForSignal(command);
  if (!lease) {
    sendLeaseSignalFailure(sender, command.requestId, DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
    return;
  }
  if (lease.remoteDescriptionSet && lease.negotiationRequestId === command.requestId) return;
  if (lease.negotiationRequestId !== null && lease.negotiationRequestId !== command.requestId
    && !replaceInactiveLeasePeer(lease)) {
    // An active file channel cannot be silently replaced. Let the browser
    // retry after its authoritative operation outcome instead of stranding it
    // behind an 8-second answer timeout.
    sendLeaseSignalFailure(lease.sender, command.requestId);
    return;
  }
  try {
    lease.negotiationRequestId = command.requestId;
    lease.peer.setRemoteDescription(command.sdp, 'offer');
    lease.remoteDescriptionSet = true;
    const pending = lease.pendingRemoteCandidates.splice(0)
      .filter((candidate) => candidate.requestId === command.requestId);
    for (const candidate of pending) {
      lease.peer.addRemoteCandidate(candidate.candidate, candidate.mid);
    }
  } catch {
    lease.remoteDescriptionSet = false;
    logger.warn({ event: 'direct_file_v2.lease_offer_failed' }, 'Failed to accept direct file lease offer');
    sendLeaseSignalFailure(lease.sender, command.requestId);
  }
}

async function receiveLeaseIce(command: DirectFileTransferLeaseIce, sender: WorkerControlSender): Promise<void> {
  const lease = findLeaseForSignal(command);
  if (!lease) {
    sendLeaseSignalFailure(sender, command.requestId, DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
    return;
  }
  try {
    if (!lease.remoteDescriptionSet || lease.negotiationRequestId !== command.requestId) {
      // setLocalDescription() can emit a trickle candidate before the browser
      // has posted its matching offer. Preserve it for that request, but keep
      // the queue bounded and discard every nonmatching request at offer time.
      if (lease.pendingRemoteCandidates.length < DIRECT_FILE_TRANSFER_LIMITS.PENDING_ICE_CANDIDATE_LIMIT) {
        lease.pendingRemoteCandidates.push({ requestId: command.requestId, candidate: command.candidate, mid: command.mid });
      }
      return;
    }
    lease.peer.addRemoteCandidate(command.candidate, command.mid);
  } catch {
    logger.warn({ event: 'direct_file_v2.lease_ice_failed' }, 'Failed to add direct file lease ICE candidate');
  }
}

export async function handleDirectFileTransferCommand(message: unknown, sender: WorkerControlSender): Promise<boolean> {
  const parsed = validateDirectFileTransferDaemonCommand(message);
  if (!parsed.ok) return false;
  const command = parsed.value;
  if (command.type === DIRECT_FILE_TRANSFER_MSG.LEASE_PREPARE) {
    await prepareLease(command, sender);
    return true;
  }
  if (command.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND) {
    const lease = leases.get(leaseKey(command.leaseId, command.leaseGeneration));
    if (lease) lease.sender = sender;
    return true;
  }
  if (command.type === DIRECT_FILE_TRANSFER_MSG.PREPARE) {
    try {
      await prepareOperation(command, sender);
    } catch (error) {
      // Host metadata/claim RPCs are independent of the WebRTC worker. A
      // daemon startup stall must become an explicit retryable response, not
      // an unhandled command rejection that leaves the browser waiting until
      // its full connect deadline and then showing a red upload.
      if (isHostCallTimeout(error)) {
        refuseOperation(command, sender, DIRECT_FILE_TRANSFER_ERROR.HOST_CALL_TIMEOUT, true);
      } else {
        throw error;
      }
    }
    return true;
  }
  if (command.type === DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY) {
    const lease = leases.get(leaseKey(command.leaseId, command.leaseGeneration));
    if (!lease || lease.binding.serverId !== command.serverId || lease.binding.browserTabId !== command.browserTabId
      || lease.binding.daemonGeneration !== command.daemonGeneration) return true;
    lease.sender = sender;
    const ledger = findLedger(command);
    directFileMetric('status_recovery', {
      direction: command.direction,
      attempt: command.attempt,
      state: ledger?.state ?? DIRECT_FILE_TRANSFER_OPERATION_STATE.ATTEMPTING,
    });
    const {
      type: _type,
      protocolVersion: _protocolVersion,
      ...binding
    } = command;
    sendControl(lease, {
      type: DIRECT_FILE_TRANSFER_MSG.STATUS,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      // Status recovery is bound by the exact scope/operation tuple rather
      // than a consumed single-use authority.
      ...binding,
      state: ledger?.state ?? DIRECT_FILE_TRANSFER_OPERATION_STATE.ATTEMPTING,
      ...(ledger?.attachment ? { attachment: ledger.attachment } : {}),
    });
    return true;
  }
  if (command.type === DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER) {
    await receiveLeaseOffer(command, sender);
    return true;
  }
  if (command.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ICE) {
    await receiveLeaseIce(command, sender);
    return true;
  }
  const transfer = findActive(command);
  if (!transfer) return true;
  if (command.type === DIRECT_FILE_TRANSFER_MSG.CANCEL) {
    await failTransfer(transfer, command.reason, false);
    return true;
  }
  return true;
}

export async function shutdownDirectFileTransfers(): Promise<void> {
  // Close admission before retiring native wrappers so the ordinary idle
  // recycle cannot race the explicit shutdown/quiesce handshake.
  nativeAdmissionClosed = true;
  if (nativeRecycleTimer) clearTimeout(nativeRecycleTimer);
  nativeRecycleTimer = null;
  const current = [...leases.values()];
  await Promise.all(current.map((lease) => closeLease(lease, true)));
  recentOperations.clear();
  // Exactly once, and `rtc === null` is what guarantees it. Quiesce clears the
  // reference before draining and keeps a local one, so a later SIGTERM sees
  // null and cannot re-enter a possibly-replaced mapping. A second concurrent
  // shutdown cannot slip through either: the tail after the await is
  // synchronous, so whichever resumes first clears the reference before the
  // other observes it. A separate "cleanup done" latch was tried here and
  // removed — it was provably redundant, and its only effect was to look
  // load-bearing while no test could distinguish it.
  const pending = rtc ?? (nativeQuiesceCompleted ? null : quiescedNativeRef);
  if (pending && !childProcessPost) {
    try { pending.cleanup(); } catch { /* native runtime already cleaned */ }
    nativeQuiesceCompleted = true;
  }
  quiescedNativeRef = null;
  rtc = null;
}

/**
 * Quiesce the native transport BEFORE anything may replace its files on disk.
 *
 * WHY THIS EXISTS — the upgrade SIGBUS.
 *
 * A detached upgrade replaces the global package, and therefore
 * node_datachannel.node, IN PLACE while this process still has the addon
 * mapped. The daemon then restarts and its shutdown path finally runs the
 * direct-transfer cleanup — by which time the pages behind that live mapping
 * belong to a different file, so the first call back into the addon faults.
 * Both production crashes landed at the same relative offset with addr2line
 * resolving inside rtc::Description::Media::RtpMap's copy constructor.
 *
 * The invariant is NOT "do not re-import after quiesce": `import()` is
 * ESM-cached, so a re-import would hand back the same module pointing at the
 * replaced mapping, and a guard built on re-import would fix nothing. The
 * invariant is that once the file may have been replaced, NOTHING may enter
 * the addon again.
 *
 * Ordering matters and is deliberate: `rtc` is cleared FIRST and
 * synchronously. Every admission gate in this module is `if (!rtc)`, so that
 * single assignment closes new leases and new PeerConnections immediately —
 * before draining begins, rather than after it finishes. The local reference
 * is what keeps `cleanup()` reachable exactly once, while the file is still
 * the original one.
 *
 * A caller that gets `ok: false` MUST NOT replace anything. Admission stays
 * closed, so the daemon keeps running with direct transfer degraded to relay
 * rather than risking a fault.
 *
 * @param timeoutMs bound on draining. This is a deadline for reporting
 *   failure, never a substitute for the acknowledgement itself.
 */
export async function quiesceDirectFileTransferNative(
  timeoutMs = DIRECT_FILE_TRANSFER_NATIVE_QUIESCE_TIMEOUT_MS,
): Promise<{ ok: boolean; reason?: string; closedLeases: number }> {
  // Only a COMPLETED quiesce is standing authority. Admission closure is not:
  // a first attempt whose drain timed out leaves admission shut with leases
  // still live, and inheriting that flag would authorize replacement without
  // ever proving the addon is idle.
  if (nativeQuiesceCompleted) return { ok: true, closedLeases: 0 };
  // Concurrent callers must observe the REAL outcome, not a second half-run.
  if (inFlightNativeQuiesce) return inFlightNativeQuiesce;
  const run = (async () => {
    if (rtc) {
      // Close admission first, synchronously, so nothing is admitted mid-drain.
      quiescedNativeRef = rtc;
      rtc = null;
    }
    nativeAdmissionClosed = true;
    if (!inFlightNativeDrain) {
      const current = [...leases.values()];
      inFlightNativeDrainLeases = current.length;
      // Started once and retained. A later attempt awaits this same promise
      // rather than re-snapshotting a map the first attempt has already emptied.
      inFlightNativeDrain = Promise.all(current.map((lease) => closeLease(lease, true)))
        .then(() => undefined);
    }
    const drain = inFlightNativeDrain;
    const current = { length: inFlightNativeDrainLeases };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        drain,
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('quiesce_drain_timeout')), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      // Peers may still be live, so the addon must NOT be cleaned up here and
      // the caller must not replace it either. A later attempt re-drains.
      return {
        ok: false,
        reason: error instanceof Error ? error.message : 'quiesce_drain_failed',
        closedLeases: 0,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
    recentOperations.clear();
    if (quiescedNativeRef && !childProcessPost) {
      try {
        quiescedNativeRef.cleanup();
      } catch (error) {
        // Fail CLOSED. A cleanup that threw leaves the old mapping potentially
        // callable, so replacing the file underneath it is exactly the fault
        // this exists to prevent. Not completed, so a retry runs again.
        return {
          ok: false,
          reason: error instanceof Error ? `native_cleanup_failed: ${error.message}` : 'native_cleanup_failed',
          closedLeases: 0,
        };
      }
      quiescedNativeRef = null;
    }
    // In a shipped child the parent terminates the entire process immediately
    // after this acknowledgement. Skipping addon cleanup is deliberate: cleanup
    // itself calls PeerConnection::close and re-enters the unsafe native race.
    if (childProcessPost) quiescedNativeRef = null;
    nativeQuiesceCompleted = true;
    logger.info({ event: 'direct_file_v2.native_quiesced', closedLeases: current.length }, 'Direct file transfer native runtime quiesced');
    return { ok: true, closedLeases: current.length };
  })();
  inFlightNativeQuiesce = run;
  try {
    return await run;
  } finally {
    inFlightNativeQuiesce = null;
  }
}

/**
 * Test seam: a PRODUCTION-SHAPED lease whose close blocks exactly where the
 * real one does — after `leases.delete`, inside closeTransferResources awaiting
 * `transfer.writeChain`, and therefore before the native `channel.close()` and
 * `lease.peer.close()` calls that follow it.
 *
 * The previous fixture was a bare cast with no `binding`, so production
 * closeLease threw on the first dereference and the drain rejected before it
 * ever removed the lease. Both quiesce calls then returned false for a fixture
 * TypeError rather than for the property under test — a false green.
 *
 * `nativeCallsAfterDrain` counts the addon entries that happen after the block
 * is released, which is the hazard: they must never run after a cleanup that a
 * retry authorized.
 */
export function __installBlockedLeaseForTests(): {
  release: () => void;
  nativeCallsAfterDrain: () => number;
} | null {
  if (process.env.NODE_ENV !== 'test') return null;
  let releaseWrite: (() => void) | undefined;
  let nativeCalls = 0;
  const writeChain = new Promise<void>((resolve) => { releaseWrite = resolve; });
  const binding = {
    serverId: 'seam-server', browserTabId: 'seam-tab', leaseId: 'seam-lease',
    leaseGeneration: 1, daemonGeneration: 1, requestId: 'seam-request',
    expiresAt: Date.now() + 60_000,
  };
  const lease = {
    binding,
    sender: { send: () => {} },
    peer: { close: () => { nativeCalls += 1; } },
    activeAttempts: new Set(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    idleTimer: null,
    iceServers: [],
    controlEpoch: 0,
    terminalGrace: new Map(),
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
  } as unknown as DirectLease;
  const transfer = {
    lease,
    settled: false,
    received: 0,
    writeChain,
    idleTimer: null,
    uploadFileHandle: null,
    downloadFileHandle: null,
    partPath: null,
    finalPath: null,
    channel: { close: () => { nativeCalls += 1; }, getLabel: () => 'seam-channel' },
    authority: {
      ...binding, attemptId: 'seam-attempt', attempt: 1, operationId: 'seam-operation',
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD, clientUploadId: 'seam-upload',
      filename: 'seam.bin', size: 1, authority: 'seam', authorityExpiresAt: Date.now() + 60_000,
      channelLabel: 'seam-channel',
    },
  } as unknown as ActiveDirectTransfer;
  leases.set(leaseKey(binding.leaseId, binding.leaseGeneration), lease);
  activeAttempts.set('seam-attempt', transfer);
  return {
    release: () => releaseWrite?.(),
    nativeCallsAfterDrain: () => nativeCalls,
  };
}

/**
 * Exercise the production lease-retirement path with an actual native peer.
 * The caller must run this in an expendable OS child: successful retirement
 * deliberately hard-recycles that child instead of invoking peer.close().
 */
export async function __retireNativePeerThroughLeaseForTests(peer: PeerConnection): Promise<void> {
  if (process.env.NODE_ENV !== 'test' || !childProcessPost || !requestHardRecycle) {
    throw new Error('test-only isolated native retirement seam');
  }
  const id = `native-retire-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const binding = {
    serverId: 'native-retire-server',
    browserTabId: 'native-retire-tab',
    leaseId: id,
    leaseGeneration: 1,
    daemonGeneration: 1,
    requestId: `${id}-request`,
    expiresAt: Date.now() + 60_000,
  };
  const lease = {
    binding,
    sender: { send: () => {} },
    peer,
    activeAttempts: new Set(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    idleTimer: null,
    iceServers: [],
    controlEpoch: 0,
    terminalGrace: new Map(),
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
  } as unknown as DirectLease;
  leases.set(leaseKey(binding.leaseId, binding.leaseGeneration), lease);
  await closeLease(lease, true);
}

/**
 * Exercise normal transfer completion while its lease remains warm/renewed.
 * The child must still recycle, otherwise each completed native channel would
 * remain strongly reachable for the lifetime of a continuously renewed lease.
 */
export async function __retireNativeChannelUnderLiveLeaseForTests(
  peer: PeerConnection,
  channel: DataChannel,
): Promise<void> {
  if (process.env.NODE_ENV !== 'test' || !childProcessPost || !requestHardRecycle) {
    throw new Error('test-only isolated native retirement seam');
  }
  const id = `native-live-lease-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const binding = {
    serverId: 'native-live-lease-server',
    browserTabId: 'native-live-lease-tab',
    leaseId: id,
    leaseGeneration: 1,
    daemonGeneration: 1,
    requestId: `${id}-request`,
    expiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
  };
  const lease = {
    binding,
    sender: { send: () => {} },
    peer,
    activeAttempts: new Set(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    idleTimer: null,
    iceServers: [],
    controlEpoch: 0,
    terminalGrace: new Map(),
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
  } as unknown as DirectLease;
  const transfer = {
    lease,
    settled: true,
    received: 0,
    writeChain: Promise.resolve(),
    idleTimer: null,
    uploadFileHandle: null,
    downloadFileHandle: null,
    partPath: null,
    finalPath: null,
    channel,
    authority: {
      ...binding,
      attemptId: `${id}-attempt`,
      attempt: 1,
      operationId: `${id}-operation`,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      previewHandle: 'native-live-lease-preview',
      channelLabel: channel.getLabel(),
    },
  } as unknown as ActiveDirectTransfer;
  leases.set(leaseKey(binding.leaseId, binding.leaseGeneration), lease);
  lease.activeAttempts.add(transfer.authority.attemptId);
  activeAttempts.set(transfer.authority.attemptId, transfer);
  resetLeaseIdleTimer(lease);
  await closeTransferResources(transfer, false);
}

/**
 * Exercise the production peer-replacement path while an unrelated transfer
 * remains active. Each replacement retires one real native PeerConnection;
 * the hard budget must recycle this child instead of waiting for global idle.
 */
export function __replaceNativePeersUnderConcurrentActiveTransferForTests(
  blockingPeer: PeerConnection,
  blockingChannel: DataChannel,
): void {
  if (process.env.NODE_ENV !== 'test' || !childProcessPost || !requestHardRecycle || !rtc) {
    throw new Error('test-only isolated native retirement budget seam');
  }
  const id = `native-retirement-budget-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const binding = {
    serverId: 'native-retirement-budget-server',
    browserTabId: 'native-retirement-budget-tab',
    leaseId: `${id}-blocking`,
    leaseGeneration: 1,
    daemonGeneration: 1,
    requestId: `${id}-blocking-request`,
    expiresAt: Date.now() + DIRECT_FILE_TRANSFER_LIMITS.LEASE_IDLE_TTL_MS,
  };
  const blockingLease = {
    binding,
    sender: { send: () => {} },
    peer: blockingPeer,
    activeAttempts: new Set<string>(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    idleTimer: null,
    iceServers: [],
    controlEpoch: 0,
    terminalGrace: new Map(),
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
  } as unknown as DirectLease;
  const blockingAttemptId = `${id}-blocking-attempt`;
  const blockingTransfer = {
    lease: blockingLease,
    settled: false,
    channel: blockingChannel,
    authority: {
      ...binding,
      attemptId: blockingAttemptId,
      attempt: 1,
      operationId: `${id}-blocking-operation`,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      previewHandle: 'native-retirement-budget-preview',
      channelLabel: blockingChannel.getLabel(),
    },
  } as unknown as ActiveDirectTransfer;
  blockingLease.activeAttempts.add(blockingAttemptId);
  leases.set(leaseKey(binding.leaseId, binding.leaseGeneration), blockingLease);
  activeAttempts.set(blockingAttemptId, blockingTransfer);

  const rotatingBinding = {
    ...binding,
    leaseId: `${id}-rotating`,
    requestId: `${id}-rotating-request`,
  };
  const rotatingLease = {
    binding: rotatingBinding,
    sender: { send: () => {} },
    peer: new rtc.PeerConnection(`imcodes-file-lease-${rotatingBinding.leaseId}`, {
      iceServers: [],
      maxMessageSize: DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES,
    }),
    activeAttempts: new Set<string>(),
    pendingOperationChannels: new Map(),
    healthChannel: null,
    idleTimer: null,
    iceServers: [],
    controlEpoch: 0,
    terminalGrace: new Map(),
    callbackGeneration: 1,
    closePromise: null,
    closing: false,
    remoteDescriptionSet: false,
    pendingRemoteCandidates: [],
    negotiationRequestId: null,
  } as unknown as DirectLease;
  leases.set(leaseKey(rotatingBinding.leaseId, rotatingBinding.leaseGeneration), rotatingLease);
  attachLeasePeer(rotatingLease);
  for (let i = 0; i < DIRECT_FILE_TRANSFER_MAX_RETIRED_NATIVE_RESOURCES; i += 1) {
    if (!replaceInactiveLeasePeer(rotatingLease)) {
      throw new Error(`native_peer_replacement_stopped_before_budget:${i}`);
    }
  }
}

export function __nativeRetirementBudgetForTests(): { retired: number; limit: number; fenced: boolean } {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only native retirement budget seam');
  return {
    retired: retiredNativeResources.length,
    limit: DIRECT_FILE_TRANSFER_MAX_RETIRED_NATIVE_RESOURCES,
    fenced: nativeRetirementRecycleRequested,
  };
}

export function __setNativeRetirementBackpressureForTests(value: boolean): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only native retirement backpressure seam');
  nativeRetirementRecycleRequested = value;
}

/**
 * Simulates exactly what a hard native-resource recycle (or a genuine crash)
 * does to resume eligibility: wipes this process's in-memory
 * `uploadResumeStates` ledger while leaving everything else — leases, active
 * attempts, the partial bytes and sidecar files already on disk — untouched.
 * Lets a test prove a resume survives losing the in-memory ledger via
 * loadUploadResumeSidecar, without simulating a full child-process restart.
 */
export function __clearUploadResumeStatesForTests(): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only upload resume ledger seam');
  uploadResumeStates.clear();
}

/** Whether new peers/leases are refused because the addon was quiesced. */
export function isDirectTransferNativeQuiesced(): boolean {
  return nativeAdmissionClosed;
}

/* ------------------------------------------------------------------------- *
 * Worker dispatch.
 *
 * Everything above this line is the transfer state machine, unchanged by the
 * move: RTC/ICE/DataChannel callbacks, no-progress and lease timers, sha256
 * hashing and all file reads/writes execute here, on the worker's own event
 * loop. A stalled daemon loop therefore cannot delay them.
 *
 * Only control envelopes cross back. File bytes never do.
 * ------------------------------------------------------------------------- */

async function handleWorkerEnvelope(raw: unknown): Promise<void> {
  const envelope = validateDirectFileTransferWorkerEnvelope(raw);
  // Fail closed: an envelope that is not exactly well-formed, or that is
  // addressed to a different worker generation, is dropped rather than coerced.
  if (!envelope || envelope.generation !== activeWorkerGeneration) return;

  if (envelope.type === DIRECT_FILE_TRANSFER_WORKER_MSG.HOST_RESULT) {
    settleHostCall(envelope.callId, envelope.ok, envelope.value, envelope.error);
    return;
  }

  if (envelope.type === DIRECT_FILE_TRANSFER_WORKER_MSG.COMMAND) {
    // The command is re-validated by the transfer state machine itself, so a
    // malformed payload cannot reach lease or attempt authority through IPC.
    await handleDirectFileTransferCommand(envelope.command, senderFor(envelope.senderId));
    return;
  }

  if (envelope.type === DIRECT_FILE_TRANSFER_WORKER_MSG.STATUS_REQUEST) {
    const status = getDirectConnectivityRuntimeStatus();
    post({
      type: DIRECT_FILE_TRANSFER_WORKER_MSG.STATUS_REPLY,
      available: isDirectFileTransferAvailable(),
      ...(status.error ? { detail: String(status.error) } : {}),
    });
    return;
  }

  if (envelope.type === DIRECT_FILE_TRANSFER_WORKER_MSG.QUIESCE) {
    // The answer is produced here because only this isolate holds the mapping.
    // Whatever it is — drained, timed out, cleanup threw — it goes back as the
    // real outcome; the proxy is not allowed to guess on our behalf.
    const result = await quiesceDirectFileTransferNative(envelope.timeoutMs);
    post({
      type: DIRECT_FILE_TRANSFER_WORKER_MSG.QUIESCE_RESULT,
      ok: result.ok,
      closedLeases: result.closedLeases,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return;
  }

  if (envelope.type === DIRECT_FILE_TRANSFER_WORKER_MSG.SHUTDOWN) {
    // Idempotent: closing an already-closed set of leases is a no-op, so a
    // repeated or duplicated shutdown cannot corrupt state or double-ack.
    let cleanupOk = true;
    let detail: string | undefined;
    try {
      await shutdownDirectFileTransfers();
    } catch (error) {
      // Report the failure instead of swallowing it. Leases or partial uploads
      // may still be held, so the host must not treat this as a safe quiesce.
      cleanupOk = false;
      detail = String(error instanceof Error ? error.message : error).slice(0, 512);
      logger.warn({ err: error, event: 'direct_file_v2.worker_shutdown_error' }, 'worker shutdown cleanup failed');
    } finally {
      // In-flight host calls are rejected either way: a cleanup failure must not
      // also leave the host holding promises that can never settle.
      rejectAllHostCalls('direct_file_transfer_worker_shutdown');
    }
    post({
      type: DIRECT_FILE_TRANSFER_WORKER_MSG.SHUTDOWN_ACK,
      cleanupOk,
      ...(detail ? { detail } : {}),
    });
  }
}

/**
 * In-process transport seam for integration tests whose value is the complete
 * browser↔daemon transfer protocol, not worker-thread isolation. Vite runs
 * those tests under jsdom and cannot carry its mocked native DataChannel
 * implementation into a new Node isolate. Production never calls this seam;
 * the real-worker stall proof continues to exercise the actual thread.
 */
export async function __startDirectFileTransferWorkerInProcessForTests(
  generation: number,
  emit: (envelope: Record<string, unknown>) => void,
): Promise<void> {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only direct transfer worker seam');
  activeWorkerGeneration = generation;
  inProcessPost = emit;
  await initializeDirectFileTransfer().catch(() => false);
  const status = getDirectConnectivityRuntimeStatus();
  post({
    type: DIRECT_FILE_TRANSFER_WORKER_MSG.STATUS_REPLY,
    available: isDirectFileTransferAvailable(),
    ...(status.error ? { detail: String(status.error) } : {}),
  });
  post({ type: DIRECT_FILE_TRANSFER_WORKER_MSG.READY });
  void recoverInterruptedUploadCommits().catch(() => {});
}

export async function __dispatchDirectFileTransferWorkerInProcessForTests(raw: unknown): Promise<void> {
  if (process.env.NODE_ENV !== 'test') throw new Error('test-only direct transfer worker seam');
  await handleWorkerEnvelope(raw);
}

export interface DirectFileTransferChildTransport {
  kind: unknown;
  generation: number;
  send(envelope: Record<string, unknown>): void;
  subscribe(handler: (raw: unknown) => void): void;
  requestHardRecycle(): void;
}

/** Start exactly one OS-child-owned native runtime. */
export async function startDirectFileTransferChildRuntime(
  transport: DirectFileTransferChildTransport,
): Promise<void> {
  if (transport.kind !== DIRECT_FILE_TRANSFER_WORKER_KIND
    || !Number.isSafeInteger(transport.generation)
    || transport.generation <= 0
    || childProcessPost) {
    throw new Error('invalid_direct_file_transfer_child_identity');
  }
  activeWorkerGeneration = transport.generation;
  childProcessPost = transport.send;
  requestHardRecycle = transport.requestHardRecycle;
  retiredNativeResources.length = 0;
  nativeRetirementRecycleRequested = false;
  let dispatchTail = Promise.resolve();
  transport.subscribe((raw: unknown) => {
    const envelope = validateDirectFileTransferWorkerEnvelope(raw);
    // HOST_RESULT must bypass the serial command tail: a command can be
    // awaiting that very host call, and queueing its result behind itself
    // would deadlock the child. All lifecycle/command messages stay ordered.
    if (envelope?.type === DIRECT_FILE_TRANSFER_WORKER_MSG.HOST_RESULT) {
      void handleWorkerEnvelope(raw);
      return;
    }
    dispatchTail = dispatchTail
      .then(() => handleWorkerEnvelope(raw))
      .catch((error: unknown) => {
        logger.warn({ err: error, event: 'direct_file_v2.worker_dispatch_error' }, 'worker dispatch failed');
      });
  });
  await initializeDirectFileTransfer().catch(() => false);
  const status = getDirectConnectivityRuntimeStatus();
  post({
    type: DIRECT_FILE_TRANSFER_WORKER_MSG.STATUS_REPLY,
    available: isDirectFileTransferAvailable(),
    ...(status.error ? { detail: String(status.error) } : {}),
  });
  post({ type: DIRECT_FILE_TRANSFER_WORKER_MSG.READY });
  // After READY on purpose. Recovery needs host RPC and must not wedge boot.
  void recoverInterruptedUploadCommits().catch((error: unknown) => {
    logger.warn(
      { err: error, event: 'direct_file_v2.commit_recovery_failed' },
      'Upload commit recovery sweep failed',
    );
  });
}
