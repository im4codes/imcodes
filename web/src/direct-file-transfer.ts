import { getFileRelayUser, isFileRelaySelected, isServerHttpFileRelayEnabled, isServerR2RelayEnabled } from './r2-relay-preference.js';
import { doesWsMatchRemoteDesktopHost } from './ws-target-guard.js';
import { hasSavedR2MultipartUpload, type R2UploadPhase } from './r2-resumable-upload.js';
import { getStagedFileIdentity } from './util/blob-materialize.js';
import { R2_RELAY_ERROR, FILE_RELAY_MODE, type R2RelayProgress } from '@shared/r2-relay.js';
import {
  directFileTransferAttemptBindingMatches,
  type DirectFileTransferAttemptBinding,
  DIRECT_CONNECTIVITY_PROBE_STAGE,
  DIRECT_CONNECTIVITY_ROUTE,
  DIRECT_FILE_CONNECTION_STATUS,
  DIRECT_FILE_TRANSFER_DATA_MSG,
  DIRECT_FILE_TRANSFER_DIRECTION,
  DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION,
  DIRECT_FILE_TRANSFER_ERROR,
  DIRECT_FILE_TRANSFER_HEALTH_CHANNEL_PREFIX,
  DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
  DIRECT_FILE_TRANSFER_LIMITS,
  uploadDirectConnectFallbackMs,
  DIRECT_FILE_TRANSFER_MSG,
  DIRECT_FILE_TRANSFER_OPERATION_STATE,
  DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
  DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
  DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
  classifyDirectConnectivityRoute,
  classifyDirectFileTransferFailure,
  isDirectFileTransferLinkFailure,
  validateDirectFileTransferAuthorized,
  validateDirectFileTransferServerMessage,
  validateDirectFileTransferDataMessage,
  type DirectConnectivityProbeDiagnostics,
  type DirectConnectivityProbeResult,
  type DirectConnectivityRoute,
  type DirectConnectivityCandidateType,
  type DirectFileConnectionStatus,
  type DirectFileTransferAuthorized,
  type DirectFileTransferDataMessage,
  type DirectFileTransferDirection,
  type DirectFileTransferError,
  type DirectFileTransferIceServerConfig,
  type DirectFileTransferLeaseAnswer,
  type DirectFileTransferLeaseReady,
  type DirectFileTransferOperationInit,
  type DirectFileTransferServerMessage,
} from '@shared/direct-file-transfer.js';
import { sanitizeUploadFilename } from '@shared/upload-filename.js';
import { encodeSessionIdentityDirectHandle } from '@shared/session-identity.js';
import {
  PendingWebRtcCandidates,
  readWebRtcCandidateType,
  toWebRtcIceServers,
} from '@shared/webrtc-connectivity.js';
import {
  FILE_TRANSFER_LIMITS,
  FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR,
} from '@shared/transport/file-transfer.js';
import { httpFileRelayDisabledBody } from './upload-error.js';
import {
  prepareR2AttachmentDownload,
  handoffR2Download,
  tryUploadR2File,
  downloadAttachment,
  streamAttachmentDownloadToWritable,
  uploadFile,
  ApiError,
  type AttachmentRefResponse,
} from './api.js';
import { canUseNativeFileShare, shareBlobOrDownload } from './browser-download.js';
import { withBackgroundTransferKeepAlive } from './background-transfer-keepalive.js';
import {
  createUploadLifecycleRecoveryState,
  getUploadBackgroundEpoch,
  isUploadEnvironmentSuspended,
  recoverUploadFromLifecycleIfNeeded,
  waitForUploadResumeIfSuspended,
} from './upload-suspend-wait.js';
import { isNative } from './native.js';
import type { ServerMessage, WsClient } from './ws-client.js';
import {
  DirectFileTransferFailure,
  isFileSystemAbortError,
  isQuotaOrCapacityError,
  isFileSystemAccessRefusalError,
  isFileUploadCanceled,
  isPcAppDownloadDestination,
  selectPreviewDownloadDestination,
  type FileSystemWritableFileStreamLike,
  type FileSystemFileHandleLike,
  type DirectPreviewDownloadDestination,
} from './download-destination.js';

export {
  DirectFileTransferFailure,
  isFileUploadCanceled,
  isPcAppDownloadDestination,
  selectPreviewDownloadDestination,
  type FileSystemWritableFileStreamLike,
  type FileSystemFileHandleLike,
  type DirectPreviewDownloadDestination,
};

/**
 * Presentation states only.  They are intentionally browser-local rather than
 * shared protocol states: the daemon never receives these values.
 */
export const FILE_UPLOAD_TRANSPORT_MODE = {
  CONNECTING: 'connecting',
  DIRECT: 'direct',
  FALLING_BACK: 'falling_back',
  RELAY: 'relay',
  RECOVERING: 'recovering',
} as const;

export type FileUploadTransportMode = typeof FILE_UPLOAD_TRANSPORT_MODE[keyof typeof FILE_UPLOAD_TRANSPORT_MODE];

export const FILE_DOWNLOAD_TRANSPORT_MODE = {
  R2: FILE_RELAY_MODE.R2,
  CONNECTING: 'connecting',
  DIRECT: 'direct',
  RECOVERING: 'recovering',
  FALLING_BACK: 'falling_back',
  HTTP: 'http',
  BROWSER: 'browser',
} as const;

export type FileDownloadTransportMode = typeof FILE_DOWNLOAD_TRANSPORT_MODE[keyof typeof FILE_DOWNLOAD_TRANSPORT_MODE];
export type FileDownloadProgress = { loadedBytes: number; totalBytes: number | null } & Partial<Pick<R2RelayProgress, 'phase' | 'speedBps' | 'etaSeconds'>>;

/** Redacted browser observability: never include ids, names, paths, SDP, or authority. */
export const DIRECT_FILE_TRANSFER_CLIENT_METRIC = {
  LEASE_REUSED: 'lease_reused',
  REBIND: 'rebind',
  STATUS_RECOVERED: 'status_recovered',
  ATTEMPT: 'attempt',
  RETRY_EXHAUSTED: 'retry_exhausted',
  CANCELED: 'canceled',
  DIRECT_SUCCESS: 'direct_success',
  BYTES: 'bytes',
  ROUTE: 'route',
  /** Why a lease peer was reused, restarted or rebuilt for an operation. */
  PEER: 'peer',
  /** Wall time of one establishment stage, so a slow upload can be attributed. */
  STAGE: 'stage',
} as const;

/**
 * Why `ensureLeasePeer` took the branch it did.
 *
 * Establishment previously reported nothing between "lease reused" and "bytes
 * flowing", so a slow upload could not be attributed: an operation waiting on
 * authorization looked exactly like one waiting on ICE. These reasons name the
 * decision itself.
 */
export const DIRECT_FILE_TRANSFER_PEER_REASON = {
  /** Live peer from a previous probe/operation carried the new channel. */
  REUSED: 'reused',
  /** Another caller was already building it; we joined that attempt. */
  JOINED_PENDING: 'joined_pending',
  /** No peer yet, or the old one was closed. */
  BUILT_COLD: 'built_cold',
  /** Peer was failed/disconnected; bounded ICE restart on the same lease. */
  ICE_RESTART: 'ice_restart',
  /** ICE restart already spent on this generation; full lease re-init. */
  LEASE_REINIT: 'lease_reinit',
} as const;

/** Establishment stages, in the order an operation passes through them. */
export const DIRECT_FILE_TRANSFER_STAGE = {
  OPERATION_AUTHORIZE: 'operation_authorize',
  PEER_READY: 'peer_ready',
  CHANNEL_OPEN: 'channel_open',
  FIRST_CHUNK: 'first_chunk',
} as const;

type DirectFileTransferClientMetric = typeof DIRECT_FILE_TRANSFER_CLIENT_METRIC[keyof typeof DIRECT_FILE_TRANSFER_CLIENT_METRIC];

type DirectFileTransferMetricFields = {
  direction?: DirectFileTransferDirection;
  attempt?: number;
  bytes?: number;
  /** Candidate type only; never an address, port, id, or URL. */
  route?: DirectConnectivityRoute | 'unknown';
  reused?: boolean;
  /** One of DIRECT_FILE_TRANSFER_PEER_REASON; never free text. */
  reason?: string;
  /** One of DIRECT_FILE_TRANSFER_STAGE. */
  stage?: string;
  elapsedMs?: number;
};

function recordDirectFileTransferMetric(metric: DirectFileTransferClientMetric, fields: DirectFileTransferMetricFields = {}): void {
  // Best-effort local telemetry only; failure to log must never affect transfer.
  try { console.debug('[direct-file-transfer]', { metric, ...fields }); } catch { /* no console */ }
}

function reportProbeStage(
  onDiagnostics: ((diagnostics: DirectConnectivityProbeDiagnostics) => void) | undefined,
  stage: DirectConnectivityProbeDiagnostics['stage'],
  lease?: Lease,
): void {
  onDiagnostics?.({
    stage,
    browserCandidateTypes: [...(lease?.browserCandidateTypes ?? [])],
    daemonCandidateTypes: [...(lease?.daemonCandidateTypes ?? [])],
  });
}

type Lease = {
  readonly ws: WsClient;
  readonly serverId: string;
  readonly browserTabId: string;
  leaseId: string | null;
  leaseGeneration: number | null;
  daemonGeneration: number | null;
  resumeTicket: string | null;
  /** Server-authoritative idle deadline, measured from lease init/activity. */
  idleExpiresAt: number;
  expiresAt: number;
  iceServers: readonly DirectFileTransferIceServerConfig[];
  peer: RTCPeerConnection | null;
  bootstrapChannel: RTCDataChannel | null;
  /** Live subscription to the daemon's trickled ICE, torn down with the peer. */
  leaseIceOff: (() => void) | null;
  /** Redacted candidate kinds retained for diagnostics; never addresses. */
  browserCandidateTypes: Set<DirectConnectivityCandidateType>;
  daemonCandidateTypes: Set<DirectConnectivityCandidateType>;
  peerState: RTCPeerConnectionState | null;
  refs: number;
  /** Mounted attachment surfaces waiting for (or retaining) a warm peer. */
  prewarmRefs: number;
  connectionStatus: DirectFileConnectionStatus;
  connectionStatusListeners: Set<(status: DirectFileConnectionStatus) => void>;
  warming: Promise<void> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  creating: Promise<void> | null;
  rebinding: Promise<void> | null;
  iceRestartedGeneration: number | null;
  peerCreating: Promise<void> | null;
  /** Daemon generation the live peer was negotiated against. A warm transport
   *  is valid only for the lease that created it. After lease expiry or a
   *  daemon restart the far side is gone and reusing it would hang every new
   *  channel. */
  peerDaemonGeneration: number | null;
  /** Timestamp (epoch ms) of the last proven data-plane activity (bootstrap open,
   *  health pong, or operation data frame) on `peer`. */
  lastDataProofAt: number;
  /** Marked when control/WS resumed while active attempts existed; prevents reuse
   *  once those attempts drain and forces a clean peer on the next attempt. */
  peerStale: boolean;
  leaseSignalRequestId: string | null;
  /**
   * Browser WebSocket lifecycle generation. Any lease/SDP wait started on an
   * older control socket must be rejected when that socket is torn down;
   * otherwise a resumed mobile app keeps awaiting a promise that can only be
   * satisfied by frames from the dead socket.
   */
  controlEpoch: number;
  controlAbort: AbortController;
  /** Bounded retry of a retained warm rebuild that raced daemon recovery. */
  warmRetryTimer: ReturnType<typeof setTimeout> | null;
  warmRetryAttempt: number;
  unsubscribeCapability: (() => void) | null;
  unsubscribeTerminalObserver: (() => void) | null;
  active: Map<string, ActiveAttempt>;
  terminalGrace: Map<string, TerminalGrace>;
};

/**
 * Receiver-confirmed progress for an upload attempt.
 *
 * The upload direction had no receiver-to-sender signal during transfer:
 * UPLOAD_COMMITTED is a terminal message carrying the finished attachment, and
 * CREDIT was validated for DOWNLOAD only. So the sender judged liveness purely
 * from its own `bufferedAmount`, which cannot separate "the peer is committing
 * steadily but slowly" from "the peer is gone" — and a single drain slower than
 * the no-progress budget killed a transfer that was in fact advancing.
 */
type UploadCommitTracker = {
  committedBytes: number;
  /** Incremented on every advance so a sleeping waiter can tell it moved. */
  advances: number;
  /** Bytes this attempt has actually handed to the channel, resume prefix
   *  included. A receiver cannot have committed more than was sent. */
  sentBytes: number;
  /** Total size of the file, so an ACK past the end is rejected. */
  totalBytes: number;
  /** Last rounded percentage delivered to `onProgress` (starts at -1). */
  lastReportedProgress: number;
  /** Sleeping `waitForBufferedAmount` callbacks woken whenever `committedBytes` advances. */
  onAdvanceWaiters: Set<() => void>;
  /** Set once an ACK proves impossible; the pump stops rather than trusting it. */
  fatal?: DirectFileTransferFailure;
};

type ActiveAttempt = {
  readonly requestId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly direction: DirectFileTransferDirection;
  readonly attempt: number;
  /** Frozen from AUTHORIZED; data-plane frames survive a control rebind. */
  daemonGeneration: number | null;
  authority: string | null;
  channel: RTCDataChannel | null;
  /** Present for uploads only; fed by the daemon's committed-offset reports. */
  uploadCommit?: UploadCommitTracker;
  /** Invoked when the app returns to foreground/online so a silently frozen
   *  SCTP channel is probed and failed fast instead of waiting full timeouts. */
  onForegroundResume?: () => void;
  signal?: AbortSignal;
};

/**
 * Data ACK/FINISH is deliberately faster than the Server control terminal.
 * Keep only this redacted correlation tuple until the Server returns its
 * freshly re-armed idle deadline (or the bounded recovery grace elapses).
 */
type TerminalGrace = {
  readonly requestId: string;
  readonly attemptId: string;
  readonly operationId: string;
  readonly direction: DirectFileTransferDirection;
  readonly attempt: number;
  readonly timer: ReturnType<typeof setTimeout>;
};

type DirectUploadAttempt = {
  kind: 'upload';
  file: File;
  operationId: string;
  /**
   * Byte offset the NEXT attempt of this operation may continue from.
   *
   * Only ever set from an offset the previous attempt saw confirmed on its own
   * live channel, so a replacement never inherits a number it could not verify.
   * A transient channel/ICE loss then costs the remaining bytes instead of the
   * whole file (and instead of falling back to the relay with all of them).
   */
  resumeFromBytes?: number;
  sessionName?: string;
  destinationDirectory?: string;
  onProgress?: (pct: number) => void;
  onConnected?: () => void;
  /** Fires when the bytes are already sent and the client is waiting out a
   *  lost commit acknowledgement (e.g. the daemon's transfer worker recycled
   *  right as this attempt finished) instead of a live transfer. Without this
   *  the composer row sits at 100% with no visible activity for up to
   *  MAX_STATUS_RECOVERY_QUERIES rounds, which reads as stuck rather than
   *  recovering. */
  onMode?: (mode: FileUploadTransportMode) => void;
  signal?: AbortSignal;
};

type DirectDownloadAttempt = {
  kind: 'download';
  previewHandle: string;
  operationId: string;
  sessionName?: string;
  writer: FileSystemWritableFileStreamLike;
  /** Bytes durably committed in the caller-owned destination. */
  resumeFromBytes?: number;
  /** A retry must never splice bytes from a replacement source file. */
  expectedTotalBytes?: number;
  onDurableProgress?: (committedBytes: number, totalBytes: number) => void;
  onProgress?: (progress: FileDownloadProgress) => void;
  onConnected?: () => void;
  onMode?: (mode: FileDownloadTransportMode) => void;
  signal?: AbortSignal;
};

type DirectAttempt = DirectUploadAttempt | DirectDownloadAttempt;

type OperationSuccess = { kind: 'upload'; attachment: AttachmentRefResponse } | { kind: 'download' };

const brokers = new WeakMap<WsClient, Map<string, Lease>>();
const TAB_ID_STORAGE_KEY = 'imcodes.direct_file.browser_tab.v2';
const UPLOAD_RESUME_ID_STORAGE_PREFIX = 'imcodes.file_upload.resume.v1:';
const DOWNLOAD_RESUME_STATE_STORAGE_PREFIX = 'imcodes.file_download.resume.v1:';
const DOWNLOAD_RESUME_STATE_TTL_MS = 24 * 60 * 60 * 1000;
const TRANSFER_RESUME_STORAGE_MAX_ENTRIES = 64;
const TRANSFER_RESUME_STORAGE_SCAN_LIMIT = 256;

type UploadResumeState = { clientUploadId: string; updatedAt: number };

function transferResumeStateUpdatedAt(key: string, value: string): number | null {
  try {
    const parsed = JSON.parse(value) as { updatedAt?: unknown } | null;
    return parsed && Number.isSafeInteger(parsed.updatedAt) ? parsed.updatedAt as number : null;
  } catch {
    // Upload identities written by the first resumable release were raw UUIDs.
    // They cannot prove freshness, so bounded cleanup may safely restart them.
    return key.startsWith(UPLOAD_RESUME_ID_STORAGE_PREFIX) ? 0 : null;
  }
}

/** Keep restart state useful but bounded even when many transfers are abandoned. */
function sweepTransferResumeStorage(preserveKey?: string): void {
  try {
    const entries: Array<{ key: string; updatedAt: number }> = [];
    const expired: string[] = [];
    const count = Math.min(localStorage.length, TRANSFER_RESUME_STORAGE_SCAN_LIMIT);
    for (let index = 0; index < count; index += 1) {
      const key = localStorage.key(index);
      if (!key || (!key.startsWith(UPLOAD_RESUME_ID_STORAGE_PREFIX)
        && !key.startsWith(DOWNLOAD_RESUME_STATE_STORAGE_PREFIX))) continue;
      const value = localStorage.getItem(key);
      if (value === null) continue;
      const updatedAt = transferResumeStateUpdatedAt(key, value);
      if (updatedAt === null || Date.now() - updatedAt > DOWNLOAD_RESUME_STATE_TTL_MS) {
        if (key !== preserveKey) expired.push(key);
        continue;
      }
      entries.push({ key, updatedAt });
    }
    for (const key of expired) localStorage.removeItem(key);
    entries.sort((left, right) => right.updatedAt - left.updatedAt);
    for (const entry of entries.slice(TRANSFER_RESUME_STORAGE_MAX_ENTRIES)) {
      if (entry.key !== preserveKey) localStorage.removeItem(entry.key);
    }
  } catch { /* restricted storage */ }
}

function stableTransferFingerprint(parts: unknown[]): string {
  const metadata = JSON.stringify(parts);
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < metadata.length; index += 1) {
    const code = metadata.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ code, 0x85ebca6b) >>> 0;
  }
  return `${left.toString(16).padStart(8, '0')}${right.toString(16).padStart(8, '0')}`;
}

function resumableUploadIdentity(options: {
  serverId: string;
  sessionName?: string;
  destinationDirectory?: string;
  file: File;
  clientUploadId?: string;
}): { clientUploadId: string; storageKey: string | null } {
  // File metadata is available synchronously during the user gesture, so
  // deriving this lookup key never delays direct-channel setup or consumes
  // file slices that belong to the transfer pump. The receiving Server still
  // hashes every accepted chunk and rejects content changes fail-closed.
  const stagedIdentity = getStagedFileIdentity(options.file);
  const fingerprint = stableTransferFingerprint([
    options.serverId,
    options.sessionName ?? '',
    options.destinationDirectory ?? '',
    options.file.name,
    options.file.size,
    options.file.lastModified,
    options.file.type,
    ...(stagedIdentity ? [stagedIdentity] : []),
  ]);
  const storageKey = `${UPLOAD_RESUME_ID_STORAGE_PREFIX}${fingerprint}`;
  if (options.clientUploadId) {
    try {
      sweepTransferResumeStorage(storageKey);
      localStorage.setItem(storageKey, JSON.stringify({
        clientUploadId: options.clientUploadId,
        updatedAt: Date.now(),
      } satisfies UploadResumeState));
      return { clientUploadId: options.clientUploadId, storageKey };
    } catch {
      return { clientUploadId: options.clientUploadId, storageKey: null };
    }
  }
  try {
    sweepTransferResumeStorage(storageKey);
    const existing = localStorage.getItem(storageKey);
    if (existing) {
      try {
        const parsed = JSON.parse(existing) as Partial<UploadResumeState> | null;
        if (parsed && typeof parsed.clientUploadId === 'string' && parsed.clientUploadId) {
          localStorage.setItem(storageKey, JSON.stringify({
            clientUploadId: parsed.clientUploadId,
            updatedAt: Date.now(),
          } satisfies UploadResumeState));
          return { clientUploadId: parsed.clientUploadId, storageKey };
        }
      } catch {
        // Migrate the original raw-UUID representation in place.
        localStorage.setItem(storageKey, JSON.stringify({
          clientUploadId: existing,
          updatedAt: Date.now(),
        } satisfies UploadResumeState));
        return { clientUploadId: existing, storageKey };
      }
      localStorage.removeItem(storageKey);
    }
    const created = crypto.randomUUID();
    localStorage.setItem(storageKey, JSON.stringify({
      clientUploadId: created,
      updatedAt: Date.now(),
    } satisfies UploadResumeState));
    sweepTransferResumeStorage(storageKey);
    return { clientUploadId: created, storageKey };
  } catch {
    return { clientUploadId: crypto.randomUUID(), storageKey: null };
  }
}

type DownloadResumeState = { committedBytes: number; totalBytes: number; updatedAt: number };

function downloadResumeStorageKey(options: {
  serverId: string;
  sessionName?: string;
  previewHandle: string;
}): string {
  return `${DOWNLOAD_RESUME_STATE_STORAGE_PREFIX}${stableTransferFingerprint([
    options.serverId,
    options.sessionName ?? '',
    options.previewHandle,
  ])}`;
}

function readDownloadResumeState(key: string): DownloadResumeState | null {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? 'null') as Partial<DownloadResumeState> | null;
    if (!parsed
      || !Number.isSafeInteger(parsed.committedBytes) || parsed.committedBytes! < 0
      || !Number.isSafeInteger(parsed.totalBytes) || parsed.totalBytes! < parsed.committedBytes!
      || !Number.isSafeInteger(parsed.updatedAt)
      || Date.now() - parsed.updatedAt! > DOWNLOAD_RESUME_STATE_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return parsed as DownloadResumeState;
  } catch {
    return null;
  }
}

function writeDownloadResumeState(key: string, committedBytes: number, totalBytes: number): void {
  if (!Number.isSafeInteger(committedBytes) || committedBytes < 0
    || !Number.isSafeInteger(totalBytes) || totalBytes < committedBytes) return;
  try {
    localStorage.setItem(key, JSON.stringify({ committedBytes, totalBytes, updatedAt: Date.now() }));
    sweepTransferResumeStorage(key);
  } catch { /* restricted or full storage */ }
}

function clearDownloadResumeState(key: string): void {
  try { localStorage.removeItem(key); } catch { /* restricted storage */ }
}

export function resolveResumableUploadIdentity(options: {
  serverId: string;
  sessionName?: string;
  destinationDirectory?: string;
  file: File;
  clientUploadId?: string;
}): { clientUploadId: string; storageKey: string | null } {
  return resumableUploadIdentity(options);
}

function clearResumableUploadIdentity(storageKey: string | null, clientUploadId: string): void {
  if (!storageKey) return;
  try {
    const stored = localStorage.getItem(storageKey);
    if (!stored) return;
    let storedId = stored;
    try {
      const parsed = JSON.parse(stored) as Partial<UploadResumeState> | null;
      if (parsed && typeof parsed.clientUploadId === 'string') storedId = parsed.clientUploadId;
    } catch { /* legacy raw UUID */ }
    if (storedId === clientUploadId) localStorage.removeItem(storageKey);
  } catch { /* restricted storage */ }
}

function shouldCommitInterruptedHttpPrefix(
  error: unknown,
  signal: AbortSignal | undefined,
  progress: FileDownloadProgress | null,
  initialBytes: number,
): boolean {
  if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) return false;
  // ApiError covers authorization, range/integrity and explicit HTTP terminal
  // responses. The streaming helper unwraps exhausted network interruptions to
  // their transport cause, so only that non-ApiError path may retain bytes.
  if (error instanceof ApiError) return false;
  return progress !== null
    && progress.totalBytes !== null
    && progress.loadedBytes > initialBytes
    && progress.loadedBytes <= progress.totalBytes;
}

function browserTabId(): string {
  try {
    const existing = sessionStorage.getItem(TAB_ID_STORAGE_KEY);
    if (existing) return existing;
    const created = crypto.randomUUID();
    sessionStorage.setItem(TAB_ID_STORAGE_KEY, created);
    return created;
  } catch {
    // A blocked storage environment remains isolated to this document; the
    // opaque id still never carries file authority.
    return crypto.randomUUID();
  }
}

function directError(code: DirectFileTransferError | string, retryable = true, detail?: string): DirectFileTransferFailure {
  return new DirectFileTransferFailure(code, retryable, detail ?? code);
}

function supportsCapabilities(ws: WsClient, required: readonly string[]): boolean {
  if (typeof RTCPeerConnection === 'undefined') return false;
  const snapshot = ws.getDaemonCapabilitySnapshot();
  return !!snapshot && required.every((capability) => snapshot.capabilities.includes(capability));
}

function supportsLease(ws: WsClient): boolean {
  return supportsCapabilities(ws, [DIRECT_FILE_TRANSFER_LEASE_CAPABILITY]);
}

function supportsUpload(ws: WsClient): boolean {
  return supportsCapabilities(ws, [
    DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
    DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
  ]);
}

function supportsDirectoryUpload(ws: WsClient): boolean {
  return supportsCapabilities(ws, [
    DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
    DIRECT_FILE_TRANSFER_UPLOAD_RECOVERY_CAPABILITY,
    DIRECT_FILE_TRANSFER_DIRECTORY_UPLOAD_CAPABILITY,
  ]);
}

function supportsPreviewDownload(ws: WsClient): boolean {
  return supportsCapabilities(ws, [
    DIRECT_FILE_TRANSFER_LEASE_CAPABILITY,
    DIRECT_FILE_TRANSFER_PREVIEW_DOWNLOAD_CAPABILITY,
  ]);
}

/** Identity-over-lease needs both directions -- fail this fast (no lease attempt at all) before even asking the server to resolve anything. */
export function supportsSessionIdentityDirect(ws: WsClient): boolean {
  return supportsUpload(ws) && supportsPreviewDownload(ws);
}

export function toBrowserIceServers(iceServers: readonly DirectFileTransferIceServerConfig[]): RTCIceServer[] {
  return toWebRtcIceServers(iceServers);
}

function parseMatchingControl(
  raw: ServerMessage,
  requestId: string,
): DirectFileTransferServerMessage | null {
  if (typeof (raw as { requestId?: unknown }).requestId !== 'string'
    || (raw as { requestId: string }).requestId !== requestId) return null;
  const parsed = validateDirectFileTransferServerMessage(raw);
  return parsed.ok ? parsed.value : null;
}

function getBroker(ws: WsClient, serverId: string): Lease {
  let byServer = brokers.get(ws);
  if (!byServer) {
    byServer = new Map();
    brokers.set(ws, byServer);
  }
  const existing = byServer.get(serverId);
  if (existing) return existing;
  const lease: Lease = {
    ws,
    serverId,
    browserTabId: browserTabId(),
    leaseId: null,
    leaseGeneration: null,
    daemonGeneration: null,
    resumeTicket: null,
    idleExpiresAt: 0,
    expiresAt: 0,
    iceServers: [],
    peer: null,
    bootstrapChannel: null,
    leaseIceOff: null,
    browserCandidateTypes: new Set(),
    daemonCandidateTypes: new Set(),
    peerState: null,
    refs: 0,
    prewarmRefs: 0,
    connectionStatus: DIRECT_FILE_CONNECTION_STATUS.NONE,
    connectionStatusListeners: new Set(),
    warming: null,
    idleTimer: null,
    creating: null,
    rebinding: null,
    iceRestartedGeneration: null,
    peerCreating: null,
    peerDaemonGeneration: null,
    lastDataProofAt: 0,
    peerStale: false,
    leaseSignalRequestId: null,
    controlEpoch: 0,
    controlAbort: new AbortController(),
    warmRetryTimer: null,
    warmRetryAttempt: 0,
    unsubscribeCapability: null,
    unsubscribeTerminalObserver: null,
    active: new Map(),
    terminalGrace: new Map(),
  };
  // Capability state is scoped to one browser WebSocket. In particular, a
  // null snapshot is not merely a UI hint: every request/SDP waiter registered
  // on the old socket is now impossible to satisfy. Invalidate it immediately
  // so a foregrounded mobile app can create a fresh lease without being held
  // behind a suspended pre-background promise.
  lease.unsubscribeCapability = ws.onDaemonCapabilitySnapshot((snapshot) => {
    if (!snapshot || !snapshot.capabilities.includes(DIRECT_FILE_TRANSFER_LEASE_CAPABILITY)) {
      invalidateLeaseControl(lease);
      return;
    }
    // SessionControls commonly mounts before daemon.hello arrives. The old
    // prewarm path inspected the empty snapshot once and returned forever, so
    // clicking Upload still paid the full cold ICE/DTLS setup. A retained
    // attachment surface is an explicit request to warm as soon as this WS
    // generation advertises the capability.
    if (!lease.leaseId) {
      warmRetainedLease(lease);
      return;
    }
    void rebindLease(lease).catch(() => {
      if (lease.active.size === 0 && !lease.leaseId && lease.prewarmRefs > 0 && supportsLease(lease.ws)) {
        queueMicrotask(() => warmRetainedLease(lease));
      }
    });
  });
  lease.unsubscribeTerminalObserver = ws.onMessage((raw) => {
    observeLeaseLost(lease, raw);
    observeLateTerminalDeadline(lease, raw);
  });
  byServer.set(serverId, lease);
  return lease;
}

function clearLeaseTimer(lease: Lease): void {
  if (lease.idleTimer) clearTimeout(lease.idleTimer);
  lease.idleTimer = null;
}

function setConnectionStatus(lease: Lease, status: DirectFileConnectionStatus): void {
  if (lease.connectionStatus === status) return;
  lease.connectionStatus = status;
  for (const listener of lease.connectionStatusListeners) listener(status);
}

function disposeLease(lease: Lease): void {
  clearLeaseTimer(lease);
  lease.controlEpoch++;
  lease.controlAbort.abort(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
  lease.creating = null;
  lease.rebinding = null;
  lease.peerCreating = null;
  lease.warming = null;
  for (const active of lease.active.values()) {
    try { active.channel?.close(); } catch { /* best effort */ }
  }
  lease.active.clear();
  for (const grace of lease.terminalGrace.values()) clearTimeout(grace.timer);
  lease.terminalGrace.clear();
  closePeer(lease);
  lease.leaseId = null;
  lease.leaseGeneration = null;
  lease.daemonGeneration = null;
  lease.resumeTicket = null;
  lease.idleExpiresAt = 0;
  lease.expiresAt = 0;
  lease.iceServers = [];
  lease.leaseSignalRequestId = null;
  lease.unsubscribeCapability?.();
  lease.unsubscribeCapability = null;
  lease.unsubscribeTerminalObserver?.();
  lease.unsubscribeTerminalObserver = null;
  brokers.get(lease.ws)?.delete(lease.serverId);
}

function armLeaseIdleTimer(lease: Lease): void {
  // The bounded grace owns the binding after data ACK/local cancel until the
  // Server returns its re-armed deadline. Do not let an outer release arm the
  // stale pre-operation deadline in that interval.
  if (lease.active.size !== 0 || lease.terminalGrace.size !== 0
    || lease.creating || lease.rebinding || lease.peerCreating) return;
  clearLeaseTimer(lease);
  // A verified TURN route deliberately retires its lease while retaining the
  // yellow presentation state. There is no authority deadline left to arm;
  // treating the zeroed timestamp as an expiry would immediately erase that
  // truthful route status.
  if (!lease.leaseId) return;
  // A mounted attachment surface explicitly retains its warmed data plane.
  // Refresh the exact signed binding before either authoritative deadline,
  // rather than destroying a healthy peer every five minutes. Once the
  // surface releases its prewarm reference, the original bounded expiry again
  // owns cleanup and no keepalive traffic is emitted.
  const deadline = Math.min(lease.idleExpiresAt, lease.expiresAt);
  const retainedWarmLease = lease.prewarmRefs > 0 && lease.refs > 0;
  const renewLead = retainedWarmLease ? DIRECT_FILE_TRANSFER_LIMITS.LEASE_RENEW_LEAD_MS : 0;
  const delay = deadline - renewLead - Date.now();
  if (!Number.isFinite(delay) || delay <= 0) {
    if (retainedWarmLease && deadline > Date.now()) {
      renewRetainedLease(lease);
    } else if (lease.refs === 0) disposeLease(lease);
    else clearLeaseBinding(lease);
    return;
  }
  lease.idleTimer = setTimeout(() => {
    if (lease.active.size !== 0) return;
    if (lease.prewarmRefs > 0 && lease.refs > 0) {
      renewRetainedLease(lease);
      return;
    }
    if (lease.refs === 0) {
      disposeLease(lease);
      return;
    }
    // The daemon destroys the peer together with this lease. The browser must
    // do the same: an apparently-open SCTP channel from the expired lease
    // cannot carry a HEALTH_PROBE for the next lease identity. Rewarm now when
    // an attachment surface is still mounted so the next click remains hot.
    clearLeaseBinding(lease);
    if (lease.prewarmRefs > 0) queueMicrotask(() => warmRetainedLease(lease));
  }, delay);
}

function renewRetainedLease(lease: Lease): void {
  if (lease.active.size !== 0 || lease.terminalGrace.size !== 0
    || lease.prewarmRefs === 0 || lease.refs === 0) {
    armLeaseIdleTimer(lease);
    return;
  }
  void rebindLease(lease).then(() => {
    // leaseFromReady observes the authoritative deadlines while rebindLease
    // still owns the in-flight slot, so re-arm after that slot is released.
    armLeaseIdleTimer(lease);
  }).catch(() => {
    if (lease.active.size !== 0) return;
    clearLeaseBinding(lease);
    if (lease.prewarmRefs > 0 && supportsLease(lease.ws)) {
      queueMicrotask(() => warmRetainedLease(lease));
    }
  });
}

function releaseLease(lease: Lease): void {
  lease.refs = Math.max(0, lease.refs - 1);
  if (lease.active.size === 0) armLeaseIdleTimer(lease);
}

function acquireLease(ws: WsClient, serverId: string): { lease: Lease; release: () => void } {
  const lease = getBroker(ws, serverId);
  lease.refs++;
  clearLeaseTimer(lease);
  let released = false;
  return {
    lease,
    release: () => {
      if (released) return;
      released = true;
      releaseLease(lease);
    },
  };
}

/**
 * Bounded retry for a retained warm rebuild that raced the daemon's recovery.
 *
 * LEASE_LOST is emitted the instant a child generation dies, but the daemon
 * only spawns its replacement after its own backoff. The rebuild this triggers
 * can therefore land inside that window and be answered `retryable`
 * (`direct_runtime_child_recovering`). Nothing else would ever try again: the
 * capability deliberately stays advertised -- withdrawing it would flap the
 * whole feature during a crash loop -- and the idle timer returns early because
 * the binding was just cleared. Without this the lease parks at NONE until an
 * unrelated user action, which is precisely the dead window LEASE_LOST exists
 * to remove.
 *
 * Bounded on purpose: a daemon that is genuinely down must not be spun against.
 * Once the attempts are spent the lease parks as before, and the next real use
 * or capability snapshot owns recovery.
 */
const RETAINED_WARM_RETRY_BASE_MS = 100;
const RETAINED_WARM_RETRY_MAX_ATTEMPTS = 5;

function clearWarmRetry(lease: Lease): void {
  if (lease.warmRetryTimer) clearTimeout(lease.warmRetryTimer);
  lease.warmRetryTimer = null;
}

function scheduleRetainedWarmRetry(lease: Lease, error: unknown): void {
  clearWarmRetry(lease);
  if (lease.prewarmRefs === 0 || lease.connectionStatus !== DIRECT_FILE_CONNECTION_STATUS.NONE) return;
  // Only a daemon that said "try again" is retried. A terminal refusal is an
  // answer, and repeating it would be a busy loop against a settled outcome.
  if (!(error instanceof DirectFileTransferFailure) || !error.retryable) return;
  if (lease.warmRetryAttempt >= RETAINED_WARM_RETRY_MAX_ATTEMPTS) return;
  const attempt = ++lease.warmRetryAttempt;
  // Epoch-guarded: a control invalidation that happens while this is pending
  // owns the next rebuild itself, and this timer must not start a second one.
  const epoch = lease.controlEpoch;
  lease.warmRetryTimer = setTimeout(() => {
    lease.warmRetryTimer = null;
    if (lease.controlEpoch !== epoch || lease.prewarmRefs === 0) return;
    warmRetainedLease(lease);
  }, RETAINED_WARM_RETRY_BASE_MS * (2 ** (attempt - 1)));
}

function warmRetainedLease(lease: Lease): void {
  if (lease.prewarmRefs === 0 || !supportsLease(lease.ws)) return;
  // Both resolved states are stable until the control socket/network changes.
  // DIRECT retains its peer; RELAY deliberately retains only the result and
  // must not allocate another idle TURN connection on every surface mount.
  if (lease.connectionStatus !== DIRECT_FILE_CONNECTION_STATUS.NONE || lease.warming) return;
  let warming!: Promise<void>;
  warming = (async () => {
    await ensureLease(lease);
    const result = await probeLeasePeer(lease);
    if (result.route === DIRECT_CONNECTIVITY_ROUTE.RELAY) {
      // TURN is a valid P2P path for IPv6/mobile clients, but it must not stay
      // prewarmed while idle. Retire the whole lease rather than only the
      // browser peer: node-datachannel cannot ICE-restart the still-bound
      // daemon peer, so reusing that split lease makes the real upload fail.
      if (lease.active.size === 0) clearLeaseBinding(lease);
      lease.warmRetryAttempt = 0;
      setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.RELAY);
      return;
    }
    lease.warmRetryAttempt = 0;
    setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.DIRECT);
  })().catch((error: unknown) => {
    if (lease.active.size === 0) closePeer(lease);
    setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.NONE);
    scheduleRetainedWarmRetry(lease, error);
  }).finally(() => {
    if (lease.warming === warming) lease.warming = null;
    armLeaseIdleTimer(lease);
  });
  lease.warming = warming;
}

/**
 * Retain and prewarm the inert lease. No file handle, session scope or file
 * authority is sent. If daemon.hello has not arrived yet, the broker waits for
 * that handshake and warms immediately when the capability becomes visible.
 */
export function prewarmDirectFileLease(ws: WsClient, serverId: string): () => void {
  const { lease, release } = acquireLease(ws, serverId);
  lease.prewarmRefs++;
  warmRetainedLease(lease);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    lease.prewarmRefs = Math.max(0, lease.prewarmRefs - 1);
    release();
  };
}

export function subscribeDirectFileConnectionStatus(
  ws: WsClient,
  serverId: string,
  listener: (status: DirectFileConnectionStatus) => void,
): () => void {
  const { lease, release } = acquireLease(ws, serverId);
  lease.connectionStatusListeners.add(listener);
  listener(lease.connectionStatus);
  return () => {
    lease.connectionStatusListeners.delete(listener);
    release();
  };
}

/**
 * Retire idle browser WebRTC state after an OS background/foreground cycle.
 *
 * iOS may thaw JavaScript and the control WebSocket while leaving the native
 * ICE/SCTP objects permanently frozen. Their JS-visible state can still say
 * `connected`, so connectionState is not an authority signal on resume. A
 * retained surface is warmed again immediately; a previously verified relay
 * remains yellow and intentionally is not prewarmed.
 */
export function resumeDirectFileTransfers(ws: WsClient, serverId?: string): void {
  const byServer = brokers.get(ws);
  if (!byServer) return;
  for (const lease of byServer.values()) {
    if (serverId && lease.serverId !== serverId) continue;
    if (lease.active.size === 0) {
      if (lease.connectionStatus === DIRECT_FILE_CONNECTION_STATUS.RELAY) continue;
      invalidateLeaseControl(lease);
      if (lease.prewarmRefs > 0) queueMicrotask(() => warmRetainedLease(lease));
      continue;
    }
    if (lease.peer) lease.peerStale = true;
    for (const active of lease.active.values()) {
      active.onForegroundResume?.();
    }
  }
}

function leaseFromReady(lease: Lease, message: DirectFileTransferLeaseReady): void {
  lease.leaseId = message.leaseId;
  lease.leaseGeneration = message.leaseGeneration;
  lease.daemonGeneration = message.daemonGeneration;
  lease.resumeTicket = message.resumeTicket;
  lease.idleExpiresAt = message.idleExpiresAt;
  lease.expiresAt = message.expiresAt;
  lease.iceServers = message.iceServers;
  // Arm as soon as the authority becomes visible, before SDP negotiation.
  // A malformed or already-expired deadline never leaves a usable binding.
  if (!Number.isFinite(lease.idleExpiresAt) || lease.idleExpiresAt <= Date.now()) {
    clearLeaseBinding(lease);
    return;
  }
  armLeaseIdleTimer(lease);
}

/**
 * A completed long-running operation re-arms idle expiry on the Server and
 * daemon. Terminal status is the first browser-visible point at which that
 * new authoritative deadline exists; retain it before attempt cleanup arms
 * the local idle timer. Non-terminal status deliberately has no such field.
 */
function refreshLeaseIdleDeadline(lease: Lease, message: DirectFileTransferServerMessage): void {
  if (!('idleExpiresAt' in message) || typeof message.idleExpiresAt !== 'number') return;
  lease.idleExpiresAt = message.idleExpiresAt;
  if (!Number.isFinite(lease.idleExpiresAt) || lease.idleExpiresAt <= Date.now()) {
    clearLeaseBinding(lease);
  }
}

function terminalGraceMatches(message: DirectFileTransferServerMessage, grace: TerminalGrace): boolean {
  return 'requestId' in message && message.requestId === grace.requestId
    && 'attemptId' in message && message.attemptId === grace.attemptId
    && 'operationId' in message && message.operationId === grace.operationId
    && 'direction' in message && message.direction === grace.direction
    && 'attempt' in message && message.attempt === grace.attempt;
}

function settleTerminalGrace(lease: Lease, grace: TerminalGrace): void {
  if (lease.terminalGrace.get(grace.requestId) !== grace) return;
  clearTimeout(grace.timer);
  lease.terminalGrace.delete(grace.requestId);
  if (lease.active.size === 0 && lease.terminalGrace.size === 0) armLeaseIdleTimer(lease);
}

function retainTerminalGrace(lease: Lease, active: ActiveAttempt): void {
  if (lease.terminalGrace.has(active.requestId)) return;
  // Never let the original idle deadline dispose a healthy peer while the
  // Server is still relaying the post-data terminal/status control frame.
  clearLeaseTimer(lease);
  const grace = {} as TerminalGrace;
  const timer = setTimeout(() => {
    if (lease.terminalGrace.get(active.requestId) !== grace) return;
    lease.terminalGrace.delete(active.requestId);
    if (lease.active.size === 0 && lease.terminalGrace.size === 0) armLeaseIdleTimer(lease);
  }, DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS);
  Object.assign(grace, {
    requestId: active.requestId,
    attemptId: active.attemptId,
    operationId: active.operationId,
    direction: active.direction,
    attempt: active.attempt,
    timer,
  });
  lease.terminalGrace.set(active.requestId, grace);
}

/**
 * Attempt-local listeners must be removed as soon as an ACK/FINISH succeeds.
 * This lease-scoped observer is intentionally retained for the bounded grace
 * window, so a late validated Server terminal/status/error can refresh the
 * authority's idle deadline without replaying an operation.
 */
/**
 * The daemon's transfer child died and took this lease's peer with it.
 *
 * Unsolicited by construction, so it is observed on the lease's own listener
 * rather than a request waiter: an idle lease has no outstanding request for
 * the daemon to answer. Acting on it immediately is the whole point -- the
 * remote peer is already gone, so waiting out ICE consent freshness preserves
 * nothing and cost production a median ~57s of dead direct connectivity.
 *
 * Binding-exact: a message for another lease, another lease generation or a
 * superseded daemon generation must never tear down a lease that is still
 * live, which is the failure mode that would turn this fix into an outage.
 */
function observeLeaseLost(lease: Lease, raw: ServerMessage): void {
  const parsed = validateDirectFileTransferServerMessage(raw);
  if (!parsed.ok || parsed.value.type !== DIRECT_FILE_TRANSFER_MSG.LEASE_LOST) return;
  const message = parsed.value;
  if (message.serverId !== lease.serverId
    || message.browserTabId !== lease.browserTabId
    || message.leaseId !== lease.leaseId
    || message.leaseGeneration !== lease.leaseGeneration
    || message.daemonGeneration !== lease.daemonGeneration) return;
  // invalidateLeaseControl keeps an in-flight byte stream's attempt binding on
  // purpose; those attempts are failed separately by the daemon's own
  // lost-worker sweep, which does have their request ids. Only the idle case
  // -- the one nothing else can reach -- is rebuilt here.
  invalidateLeaseControl(lease);
  // A new loss is a new recovery cycle: it must not inherit a spent budget
  // from an earlier one.
  clearWarmRetry(lease);
  lease.warmRetryAttempt = 0;
  if (lease.prewarmRefs === 0) return;
  // A warm attempt still owns `lease.warming`, and warmRetainedLease refuses to
  // start while it does. Cancelling it above is not enough: the queued rebuild
  // could run before that rejection propagates and bounce off the guard, so
  // wait for the owner to actually release instead of racing it.
  const owner = lease.warming;
  if (owner) void owner.then(() => warmRetainedLease(lease), () => warmRetainedLease(lease));
  else queueMicrotask(() => warmRetainedLease(lease));
}

function observeLateTerminalDeadline(lease: Lease, raw: ServerMessage): void {
  const parsed = validateDirectFileTransferServerMessage(raw);
  if (!parsed.ok) return;
  const message = parsed.value;
  if (message.type !== DIRECT_FILE_TRANSFER_MSG.TERMINAL
    && message.type !== DIRECT_FILE_TRANSFER_MSG.STATUS
    && message.type !== DIRECT_FILE_TRANSFER_MSG.ERROR) return;
  if (!('requestId' in message)) return;
  const grace = lease.terminalGrace.get(message.requestId);
  if (!grace || !terminalGraceMatches(message, grace)) return;
  if (!('idleExpiresAt' in message)) return;
  refreshLeaseIdleDeadline(lease, message);
  settleTerminalGrace(lease, grace);
}

function startControlWait<T extends DirectFileTransferServerMessage>(
  lease: Lease,
  requestId: string,
  predicate: (message: DirectFileTransferServerMessage) => message is T,
  timeoutMs: number,
  signal?: AbortSignal,
  abortFailure?: DirectFileTransferFailure,
): { promise: Promise<T>; cancel: (error: unknown) => void } {
  let cancel: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const finish = (error?: unknown, message?: T) => {
      if (timeout) clearTimeout(timeout);
      timeout = null;
      off();
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(message!);
    };
    const onAbort = () => finish(abortFailure ?? directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    cancel = (error) => finish(error);
    const off = lease.ws.onMessage((raw) => {
      const message = parseMatchingControl(raw, requestId);
      if (!message) return;
      if (message.type === DIRECT_FILE_TRANSFER_MSG.ERROR) {
        finish(directError(message.error, message.retryable, message.detail));
        return;
      }
      if (predicate(message)) finish(undefined, message);
    });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timeout = setTimeout(() => finish(directError(DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT)), timeoutMs);
  });
  return { promise, cancel };
}

/**
 * Bound browser-native WebRTC promises independently of Server signalling.
 *
 * WebKit can leave createOffer/setLocalDescription/setRemoteDescription
 * pending forever after a long background suspension. The shared
 * peerCreating slot then poisons every later probe and upload until the app is
 * killed, because there is no Server response waiter yet to enforce a
 * deadline. Keep the deadline owned by the shared peer setup (rather than by
 * one upload caller) so timeout always releases that slot and closes the stale
 * RTCPeerConnection for the next attempt.
 */
function waitForPeerNegotiation<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT)),
      DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS,
    );
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value as T);
    };
    const onAbort = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
    signal.addEventListener('abort', onAbort, { once: true });
    // Attaching both continuations also consumes a native promise that settles
    // after our timeout, preventing a late WebKit rejection from becoming an
    // unhandled promise rejection.
    pending.then((value) => finish(undefined, value), (error) => finish(error));
  });
}

async function ensureLease(
  lease: Lease,
  onDiagnostics?: (diagnostics: DirectConnectivityProbeDiagnostics) => void,
): Promise<void> {
  // A fresh daemon capability snapshot starts rebind asynchronously. Do not
  // race a new offer/operation against the Server's PREPARE acknowledgement.
  if (lease.rebinding) {
    try {
      await lease.rebinding;
    } catch (error) {
      const code = error instanceof DirectFileTransferFailure ? error.code : null;
      if ((code !== DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED
        && code !== DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED)
        || hasLeaseBinding(lease)) {
        throw error;
      }
    }
  }
  if (lease.leaseId && lease.leaseGeneration && lease.daemonGeneration
    && lease.expiresAt > Date.now() && lease.idleExpiresAt > Date.now()) {
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.LEASE_REUSED, { reused: true });
    await ensureLeasePeer(lease, onDiagnostics);
    return;
  }
  if (lease.creating) {
    await lease.creating;
    return ensureLeasePeer(lease, onDiagnostics);
  }
  const epoch = lease.controlEpoch;
  const signal = lease.controlAbort.signal;
  let creating!: Promise<void>;
  creating = (async () => {
    if (!supportsLease(lease.ws)) throw directError(DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
    // retryDirect owns the three-attempt transport budget. Retrying here as
    // well multiplied one stalled lease negotiation into nine long waits
    // before HTTP was allowed (3 lease attempts × 3 operation attempts).
    // One LEASE_INIT/offer per direct attempt keeps the total bounded and
    // guarantees the documented three attempts then exactly one relay path.
    const requestId = crypto.randomUUID();
    const ready = startControlWait(
      lease,
      requestId,
      (candidate): candidate is DirectFileTransferLeaseReady => candidate.type === DIRECT_FILE_TRANSFER_MSG.LEASE_READY,
      DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS,
      signal,
      directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED),
    );
    try {
      sendControl(lease, {
        type: DIRECT_FILE_TRANSFER_MSG.LEASE_INIT,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        requestId,
        serverId: lease.serverId,
        browserTabId: lease.browserTabId,
      });
    } catch (error) {
      ready.cancel(error);
      await ready.promise;
      throw error; // unreachable; preserves narrowing if cancellation changes
    }
    const message = await ready.promise;
    assertCurrentControl(lease, epoch);
    leaseFromReady(lease, message);
    if (!lease.leaseId) throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
    await ensureLeasePeer(lease, onDiagnostics);
  })().finally(() => {
    if (lease.creating === creating) lease.creating = null;
  });
  lease.creating = creating;
  return creating;
}

async function rebindLease(lease: Lease): Promise<void> {
  if (!lease.leaseId || !lease.leaseGeneration || !lease.resumeTicket) return ensureLease(lease);
  if (lease.rebinding) return lease.rebinding;
  const epoch = lease.controlEpoch;
  const signal = lease.controlAbort.signal;
  let rebinding!: Promise<void>;
  rebinding = (async () => {
    try {
      recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.REBIND);
      const requestId = crypto.randomUUID();
      const rebound = startControlWait(
        lease,
        requestId,
        (candidate): candidate is DirectFileTransferLeaseReady => candidate.type === DIRECT_FILE_TRANSFER_MSG.LEASE_REBOUND,
        DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS,
        signal,
        directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED),
      );
      try {
        sendControl(lease, {
          type: DIRECT_FILE_TRANSFER_MSG.LEASE_REBIND,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          requestId,
          serverId: lease.serverId,
          browserTabId: lease.browserTabId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          resumeTicket: lease.resumeTicket,
        });
      } catch (error) {
        rebound.cancel(error);
        await rebound.promise;
        throw error; // unreachable; preserves narrowing if cancellation changes
      }
      const message = await rebound.promise;
      assertCurrentControl(lease, epoch);
      leaseFromReady(lease, message);
      await ensureLeasePeer(lease);
      for (const active of lease.active.values()) {
        if (!active.authority || !lease.leaseId || !lease.leaseGeneration || !lease.daemonGeneration) continue;
        sendControl(lease, {
          type: DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          serverId: lease.serverId,
          browserTabId: lease.browserTabId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          daemonGeneration: lease.daemonGeneration,
          requestId: active.requestId,
          attemptId: active.attemptId,
          attempt: active.attempt,
          direction: active.direction,
          operationId: active.operationId,
        });
      }
    } catch (error) {
      const code = error instanceof DirectFileTransferFailure ? error.code : null;
      if ((code === DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED
        || code === DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED)
        && lease.controlEpoch === epoch
        && lease.active.size === 0) {
        clearLeaseBinding(lease);
      }
      throw error;
    }
  })().finally(() => {
    if (lease.rebinding === rebinding) lease.rebinding = null;
  });
  lease.rebinding = rebinding;
  return rebinding;
}

function currentBinding(lease: Lease, active: ActiveAttempt) {
  if (!lease.leaseId || !lease.leaseGeneration || !lease.daemonGeneration) {
    throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
  }
  return {
    serverId: lease.serverId,
    browserTabId: lease.browserTabId,
    leaseId: lease.leaseId,
    leaseGeneration: lease.leaseGeneration,
    daemonGeneration: lease.daemonGeneration,
    requestId: active.requestId,
    attemptId: active.attemptId,
    attempt: active.attempt,
    direction: active.direction,
    operationId: active.operationId,
  };
}

function closePeer(lease: Lease): void {
  try { lease.leaseIceOff?.(); } catch { /* best effort */ }
  lease.leaseIceOff = null;
  try { lease.bootstrapChannel?.close(); } catch { /* best effort */ }
  lease.bootstrapChannel = null;
  try { lease.peer?.close(); } catch { /* best effort */ }
  lease.peer = null;
  lease.peerState = null;
  lease.peerDaemonGeneration = null;
  lease.lastDataProofAt = 0;
  lease.peerStale = false;
  lease.browserCandidateTypes.clear();
  lease.daemonCandidateTypes.clear();
  setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.NONE);
}

/**
 * Retire one lease identity and the transport negotiated for it.
 *
 * The daemon scopes its RTCPeerConnection to leaseId + leaseGeneration and
 * destroys both at idle expiry. Keeping the browser peer while clearing only
 * those fields creates a split identity: the channel still opens locally, but
 * the old daemon peer rejects the next lease's HEALTH_PROBE. On a long-lived
 * mobile app that presented as a permanent 6/7 "verifying" stall until the app
 * was restarted. A new lease must always negotiate a new peer.
 */
function clearLeaseBinding(lease: Lease): void {
  closePeer(lease);
  lease.leaseId = null;
  lease.leaseGeneration = null;
  lease.daemonGeneration = null;
  lease.resumeTicket = null;
  lease.idleExpiresAt = 0;
  lease.expiresAt = 0;
  lease.iceServers = [];
  lease.iceRestartedGeneration = null;
  lease.leaseSignalRequestId = null;
}

function invalidateLeaseControl(lease: Lease): void {
  lease.controlEpoch++;
  const stale = lease.controlAbort;
  lease.controlAbort = new AbortController();
  // Clear the ownership slots synchronously. The stale promises use
  // identity-guarded finally handlers below, so they cannot erase a newer
  // request that starts before their rejection microtask runs.
  lease.creating = null;
  lease.rebinding = null;
  lease.peerCreating = null;
  stale.abort(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));

  if (lease.active.size === 0) {
    // No data plane has to survive this control reconnect. A clean lease and
    // RTCPeerConnection is both cheaper and safer than trying to infer whether
    // a mobile WebView's old association is still viable.
    //
    clearLeaseBinding(lease);
    return;
  }

  // Active byte streams retain their immutable attempt binding and peer. Only
  // old-socket signalling listeners are impossible to recover; the fresh
  // daemon capability snapshot will rebind the control generation.
  // Also mark the peer suspect so once active attempts drain (or fail on a
  // frozen SCTP channel), a stale peer is closed instead of permanently reused.
  if (lease.peer) lease.peerStale = true;
  for (const active of lease.active.values()) {
    active.onForegroundResume?.();
  }
  try { lease.leaseIceOff?.(); } catch { /* best effort */ }
  lease.leaseIceOff = null;
  lease.leaseSignalRequestId = null;
}

function assertCurrentControl(lease: Lease, epoch: number): void {
  if (lease.controlEpoch !== epoch || lease.controlAbort.signal.aborted) {
    throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
  }
}

/**
 * File-transfer control messages are request/response traffic and must never
 * use WsClient.send(), whose fire-and-forget contract intentionally drops
 * frames while a foreground liveness probe has `_connected=false`. The OS
 * socket can still be OPEN in that window; sendUrgent writes to it directly
 * and throws on a genuinely absent socket so retry/HTTP fallback can run.
 */
function sendControl(lease: Lease, message: object): void {
  try {
    lease.ws.sendUrgent(message);
  } catch (error) {
    throw directError(
      DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED,
      true,
      error instanceof Error ? error.message : undefined,
    );
  }
}

function hasLeaseBinding(lease: Lease): lease is Lease & {
  leaseId: string;
  leaseGeneration: number;
  daemonGeneration: number;
} {
  return !!lease.leaseId && !!lease.leaseGeneration && !!lease.daemonGeneration;
}

function leaseSignalMatches(
  message: DirectFileTransferServerMessage,
  lease: Lease,
  requestId: string,
): boolean {
  // An unsolicited message (LEASE_LOST) has no request to correlate to and
  // must never satisfy a waiter.
  return 'requestId' in message && message.requestId === requestId
    && hasLeaseBinding(lease)
    && 'leaseId' in message && message.leaseId === lease.leaseId
    && message.leaseGeneration === lease.leaseGeneration
    && message.daemonGeneration === lease.daemonGeneration;
}

/**
 * Establish the file-agnostic lease peer.  This is deliberately separate from
 * operation authorization: File Browser prewarming sends only a tab/daemon
 * lease binding and SDP/ICE, never a path, preview handle, session name, or
 * file authority.
 */
const IDLE_REUSE_PROBE_THRESHOLD_MS = 10_000;
const IDLE_REUSE_PROBE_TIMEOUT_MS = 1_000;

async function ensureLeasePeer(
  lease: Lease,
  onDiagnostics?: (diagnostics: DirectConnectivityProbeDiagnostics) => void,
  onReusedPeerEvicted?: () => void,
): Promise<void> {
  if (!hasLeaseBinding(lease)) throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
  // A second caller must join the negotiation already in flight. The cold
  // peer is assigned before its offer/answer settles, so inspecting it first
  // would mistake `new` plus a connecting bootstrap channel for reusable
  // transport and open an operation channel on an unnegotiated association.
  if (lease.peerCreating) {
    reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.CREATING_OFFER, lease);
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER, {
      reason: DIRECT_FILE_TRANSFER_PEER_REASON.JOINED_PENDING,
    });
    await lease.peerCreating;
    reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN, lease);
    return;
  }
  // Mobile WebViews commonly leave a WebRTC peer in `disconnected` after a
  // long background suspension while the browser-server WebSocket recovers.
  // Reusing that peer makes every new data channel wait on an association that
  // no longer has a viable path; killing the app appeared to fix the issue
  // only because it constructed a fresh RTCPeerConnection. Treat an explicit
  // operation/probe against a disconnected peer as a bounded ICE restart.
  // A warm transport may carry a new operation only when it is both healthy
  // AND still facing the same daemon it was negotiated against.
  const generationMatches = lease.peerDaemonGeneration === null
    || lease.peerDaemonGeneration === lease.daemonGeneration;
  const bootstrapCanCarryData = lease.bootstrapChannel?.readyState === 'open';
  const peerReusable = Boolean(
    lease.peer
    && !lease.peerStale
    && generationMatches
    && bootstrapCanCarryData
    && lease.peer.connectionState !== 'failed'
    && lease.peer.connectionState !== 'disconnected'
    && lease.peer.connectionState !== 'closed',
  );
  const needsIdleProbe = peerReusable
    && lease.active.size <= 1
    && (lease.lastDataProofAt === 0 || Date.now() - lease.lastDataProofAt >= IDLE_REUSE_PROBE_THRESHOLD_MS);
  if (peerReusable && !needsIdleProbe) {
    if (lease.peerDaemonGeneration === null) lease.peerDaemonGeneration = lease.daemonGeneration;
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER, {
      reason: DIRECT_FILE_TRANSFER_PEER_REASON.REUSED,
    });
    reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN, lease);
    return;
  }
  if (!peerReusable && lease.peer && (lease.peerStale
    || !generationMatches
    || (lease.peer.connectionState !== 'failed'
      && lease.peer.connectionState !== 'disconnected'
      && lease.peer.connectionState !== 'closed'
      && !bootstrapCanCarryData))) {
    // WebKit can retain `connected` after SCTP has closed, and a mobile OS
    // suspend while active leaves lease.peerStale marked. Rebuild now; do not
    // spend a retry on the known-stale peer.
    closePeer(lease);
  }
  const peerNeedsIceRestart = !needsIdleProbe
    && (lease.peer?.connectionState === 'failed' || lease.peer?.connectionState === 'disconnected');
  if (peerNeedsIceRestart && lease.iceRestartedGeneration === lease.leaseGeneration) {
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER, {
      reason: DIRECT_FILE_TRANSFER_PEER_REASON.LEASE_REINIT,
    });
    // Re-enter before claiming peerCreating. The old implementation did this
    // inside the peerCreating promise; the replacement ensureLeasePeer then
    // joined that same promise and awaited itself forever. On a mobile app's
    // second background disconnect this left diagnostics stuck at 1/7 until
    // the process was killed.
    clearLeaseBinding(lease);
    return ensureLease(lease, onDiagnostics);
  }
  const epoch = lease.controlEpoch;
  const signal = lease.controlAbort.signal;
  let peerCreating!: Promise<void>;
  peerCreating = (async () => {
    assertCurrentControl(lease, epoch);
    if (!hasLeaseBinding(lease)) throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
    if (needsIdleProbe && lease.bootstrapChannel?.readyState === 'open' && lease.peer) {
      let idleAlive = false;
      try {
        await sendBootstrapHealthProbe(lease, lease.bootstrapChannel, signal, IDLE_REUSE_PROBE_TIMEOUT_MS);
        idleAlive = true;
      } catch (error) {
        assertCurrentControl(lease, epoch);
        if (!hasLeaseBinding(lease)) throw error;
        idleAlive = false;
      }
      if (idleAlive && lease.peer && !lease.peerStale && lease.bootstrapChannel?.readyState === 'open') {
        if (lease.peerDaemonGeneration === null) lease.peerDaemonGeneration = lease.daemonGeneration;
        recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER, {
          reason: DIRECT_FILE_TRANSFER_PEER_REASON.REUSED,
        });
        reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN, lease);
        return;
      }
      // Idle warm transport silently went stale over NAT/UDP while JS still
      // reported connected/open; drop it immediately and negotiate a cold peer.
      closePeer(lease);
      onReusedPeerEvicted?.();
    }
    const restarting = lease.peer?.connectionState === 'failed'
      || lease.peer?.connectionState === 'disconnected';
    let peer = lease.peer;
    reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.CREATING_OFFER, lease);
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.PEER, {
      reason: restarting
        ? DIRECT_FILE_TRANSFER_PEER_REASON.ICE_RESTART
        : DIRECT_FILE_TRANSFER_PEER_REASON.BUILT_COLD,
    });
    if (!peer || peer.connectionState === 'closed') {
      closePeer(lease);
      peer = new RTCPeerConnection({ iceServers: toBrowserIceServers(lease.iceServers) });
      const createdPeer = peer;
      lease.peer = createdPeer;
      lease.peerState = createdPeer.connectionState;
      lease.peerDaemonGeneration = lease.daemonGeneration;
      // A cold RTCPeerConnection has no application m-line until a data
      // channel exists. Creating this authority-free lease channel before the
      // first offer makes the initial SDP acceptable to node-datachannel and
      // lets later operation channels open without a second negotiation.
      lease.bootstrapChannel = createdPeer.createDataChannel(
        `${DIRECT_FILE_TRANSFER_HEALTH_CHANNEL_PREFIX}${crypto.randomUUID()}`,
        { ordered: true },
      );
      createdPeer.addEventListener('connectionstatechange', () => { lease.peerState = createdPeer.connectionState; });
      createdPeer.addEventListener('icecandidate', (event) => {
        // Firefox emits an RTCIceCandidate object with an empty candidate
        // before the final null event. It is an end-of-candidates marker, not
        // a candidate node-datachannel can parse.
        if (!event.candidate?.candidate || lease.peer !== createdPeer || !hasLeaseBinding(lease)) return;
        const candidateType = readWebRtcCandidateType(
          event.candidate.candidate,
          'type' in event.candidate ? event.candidate.type : undefined,
        );
        if (candidateType) lease.browserCandidateTypes.add(candidateType);
        try {
          sendControl(lease, {
            type: DIRECT_FILE_TRANSFER_MSG.LEASE_ICE,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            serverId: lease.serverId,
            browserTabId: lease.browserTabId,
            leaseId: lease.leaseId,
            leaseGeneration: lease.leaseGeneration,
            daemonGeneration: lease.daemonGeneration,
            requestId: lease.leaseSignalRequestId ?? crypto.randomUUID(),
            candidate: event.candidate.candidate,
            mid: event.candidate.sdpMid ?? '',
          });
        } catch {
          // The outstanding answer waiter/reconnect lifecycle owns recovery.
        }
      });
    }
    if (!peer) throw directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED);
    const leasePeer = peer;
    const requestId = crypto.randomUUID();
    lease.leaseSignalRequestId = requestId;
    const candidates = new PendingWebRtcCandidates<RTCIceCandidateInit>();
    // This subscription must outlive the answer. Host candidates come from
    // local interfaces and arrive at once, but a server-reflexive candidate
    // costs a STUN round trip and a relay candidate a TURN allocation, so both
    // land well after the answer has been applied. Unsubscribing there dropped
    // exactly the candidates a relayed path depends on, leaving the remote peer
    // with nothing but unroutable private addresses — which is why a LAN
    // connected and a phone never could.
    lease.leaseIceOff?.();
    // `RTCPeerConnection.remoteDescription` remains populated with the
    // previous answer during an ICE restart.  Using that property as the
    // readiness check sends trickled candidates for the new request to the
    // old description; Chromium rejects them (and the old code intentionally
    // swallowed that rejection), which is fatal on TURN-only networks.  The
    // answer for *this* request is the only description candidates may target.
    let remoteDescriptionReady = false;
    const off = lease.ws.onMessage((raw) => {
      const message = parseMatchingControl(raw, requestId);
      if (!message || message.type !== DIRECT_FILE_TRANSFER_MSG.LEASE_ICE || !leaseSignalMatches(message, lease, requestId)) return;
      const candidateType = readWebRtcCandidateType(message.candidate);
      if (candidateType) lease.daemonCandidateTypes.add(candidateType);
      const candidate = { candidate: message.candidate, sdpMid: message.mid };
      if (remoteDescriptionReady) void leasePeer.addIceCandidate(candidate).catch(() => undefined);
      else candidates.push(candidate);
    });
    lease.leaseIceOff = off;
    try {
      if (restarting) {
        lease.iceRestartedGeneration = lease.leaseGeneration;
        leasePeer.restartIce();
      }
      const offer = await waitForPeerNegotiation((async () => {
        const createdOffer = await leasePeer.createOffer(restarting ? { iceRestart: true } : undefined);
        assertCurrentControl(lease, epoch);
        if (lease.peer !== leasePeer || !hasLeaseBinding(lease)) {
          throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
        }
        await leasePeer.setLocalDescription(createdOffer);
        assertCurrentControl(lease, epoch);
        if (lease.peer !== leasePeer || !hasLeaseBinding(lease)) {
          throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
        }
        return createdOffer;
      })(), signal);
      assertCurrentControl(lease, epoch);
      if (!hasLeaseBinding(lease)) throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
      const answer = startControlWait(
        lease,
        requestId,
        (message): message is DirectFileTransferLeaseAnswer => (
          message.type === DIRECT_FILE_TRANSFER_MSG.LEASE_ANSWER && leaseSignalMatches(message, lease, requestId)
        ),
        DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS,
        signal,
        directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED),
      );
      try {
        sendControl(lease, {
          type: DIRECT_FILE_TRANSFER_MSG.LEASE_OFFER,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          serverId: lease.serverId,
          browserTabId: lease.browserTabId,
          leaseId: lease.leaseId,
          leaseGeneration: lease.leaseGeneration,
          daemonGeneration: lease.daemonGeneration,
          requestId,
          sdp: offer.sdp ?? '',
        });
        reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.EXCHANGING_CANDIDATES, lease);
      } catch (error) {
        answer.cancel(error);
        await answer.promise;
        throw error; // unreachable; preserves narrowing if cancellation changes
      }
      const remote = await answer.promise;
      assertCurrentControl(lease, epoch);
      await waitForPeerNegotiation((async () => {
        await leasePeer.setRemoteDescription({ type: 'answer', sdp: remote.sdp });
        // Mark this negotiation ready only after its answer is installed.  A
        // candidate arriving before this point is retained and flushed below,
        // even when the peer still exposes a stale prior remoteDescription.
        remoteDescriptionReady = true;
        assertCurrentControl(lease, epoch);
        if (lease.peer !== leasePeer || !hasLeaseBinding(lease)) {
          throw directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED);
        }
        await candidates.flush((candidate) => leasePeer.addIceCandidate(candidate));
      })(), signal);
      reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.CHECKING, lease);
      const bootstrap = lease.bootstrapChannel;
      if (!bootstrap) throw directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED);
      // SDP/ICE signalling completion is not transport readiness. The old
      // prewarm resolved here while SCTP was still connecting, so uploads
      // appeared "prewarmed" but paid the full channel-open timeout anyway.
      await waitForChannelOpen(bootstrap, leasePeer, signal);
      lease.lastDataProofAt = Date.now();
      reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.DATA_CHANNEL_OPEN, lease);
    } catch (error) {
      if (lease.controlEpoch === epoch) {
        closePeer(lease);
        if (restarting) clearLeaseBinding(lease);
      }
      throw error instanceof DirectFileTransferFailure
        ? error
        : directError(restarting ? DIRECT_FILE_TRANSFER_ERROR.ICE_RESTART_FAILED : DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED);
    }
  })().finally(() => {
    if (lease.peerCreating === peerCreating) lease.peerCreating = null;
  });
  lease.peerCreating = peerCreating;
  return peerCreating;
}

/**
 * Keep direct-transfer telemetry redacted. WebRTC stats expose the selected
 * candidate *type* without requiring us to retain or report either endpoint.
 * A missing/unsupported report is intentionally reported as unknown rather
 * than pretending every successful peer was direct: TURN-selected pairs must
 * remain visible as relay in aggregate diagnostics.
 */
async function selectedPeerRoute(peer: RTCPeerConnection | null): Promise<DirectConnectivityRoute | 'unknown'> {
  if (!peer) return 'unknown';
  try {
    const stats = await peer.getStats();
    type CandidatePairStat = {
      type?: string;
      selected?: boolean;
      nominated?: boolean;
      state?: string;
      localCandidateId?: string;
      remoteCandidateId?: string;
    };
    type CandidateStat = { candidateType?: string };
    const selectedPairs: CandidatePairStat[] = [];
    stats.forEach((report) => {
      const pair = report as unknown as CandidatePairStat;
      if (pair.type !== 'candidate-pair') return;
      if (pair.selected || (pair.nominated && pair.state === 'succeeded')) selectedPairs.push(pair);
    });
    const selected = selectedPairs[0];
    if (!selected?.localCandidateId || !selected.remoteCandidateId) return 'unknown';
    const local = stats.get(selected.localCandidateId) as unknown as CandidateStat | undefined;
    const remote = stats.get(selected.remoteCandidateId) as unknown as CandidateStat | undefined;
    if (!local?.candidateType || !remote?.candidateType) return 'unknown';
    return local.candidateType === DIRECT_CONNECTIVITY_ROUTE.RELAY || remote.candidateType === DIRECT_CONNECTIVITY_ROUTE.RELAY
      ? DIRECT_CONNECTIVITY_ROUTE.RELAY
      : DIRECT_CONNECTIVITY_ROUTE.DIRECT;
  } catch {
    return 'unknown';
  }
}

function attemptMessageMatches(message: DirectFileTransferServerMessage, active: ActiveAttempt): boolean {
  return 'requestId' in message && message.requestId === active.requestId
    && 'attemptId' in message && message.attemptId === active.attemptId
    && 'operationId' in message && message.operationId === active.operationId;
}


function makeOperationInit(lease: Lease, active: ActiveAttempt, op: DirectAttempt): DirectFileTransferOperationInit {
  const base = currentBinding(lease, active);
  if (op.kind === 'upload') {
    return {
      type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      ...base,
      direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
      clientUploadId: op.operationId,
      filename: sanitizeUploadFilename(op.file.name || 'file'),
      originalName: op.file.name || 'file',
      ...(op.file.type ? { mime: op.file.type } : {}),
      ...(op.sessionName ? { sessionName: op.sessionName } : {}),
      ...(op.destinationDirectory ? { destinationDirectory: op.destinationDirectory } : {}),
      size: op.file.size,
    };
  }
  return {
    type: DIRECT_FILE_TRANSFER_MSG.OPERATION_INIT,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...base,
    direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
    clientDownloadId: op.operationId,
    previewHandle: op.previewHandle,
    ...(op.sessionName ? { sessionName: op.sessionName } : {}),
  };
}

/**
 * Wait for a data channel to open, on a budget that a relayed path can meet.
 *
 * `peer` is watched as well as the channel: ICE reports `failed` as soon as
 * every candidate pair is exhausted, so a genuinely dead path surfaces at once
 * instead of holding the caller until the timeout. That is what makes the long
 * window safe — it is spent only on connections still making progress, and the
 * HTTP fallback is still reached promptly when direct cannot work at all.
 */
function waitForChannelOpen(
  channel: RTCDataChannel,
  peer: RTCPeerConnection,
  signal?: AbortSignal,
): Promise<void> {
  if (channel.readyState === 'open') return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(directError(DIRECT_FILE_TRANSFER_ERROR.NEGOTIATION_TIMEOUT)), DIRECT_FILE_TRANSFER_LIMITS.CHANNEL_OPEN_TIMEOUT_MS);
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      channel.removeEventListener('open', onOpen);
      channel.removeEventListener('close', onClose);
      peer.removeEventListener('connectionstatechange', onPeerState);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onOpen = () => finish();
    const onClose = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
    const onAbort = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    const onPeerState = () => {
      if (peer.connectionState === 'failed'
        || peer.connectionState === 'disconnected'
        || peer.connectionState === 'closed') {
        finish(directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED));
      }
    };
    channel.addEventListener('open', onOpen, { once: true });
    channel.addEventListener('close', onClose, { once: true });
    peer.addEventListener('connectionstatechange', onPeerState);
    signal?.addEventListener('abort', onAbort, { once: true });
    onPeerState();
  });
}

const UPLOAD_MACROTASK_YIELD_INTERVAL_MS = 16;

function canSendUploadChunk(channel: RTCDataChannel, commit?: UploadCommitTracker): boolean {
  const unacknowledged = commit ? commit.sentBytes - commit.committedBytes : 0;
  return channel.bufferedAmount <= DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_CHANNEL_BUFFER_HIGH_WATER_BYTES
    && unacknowledged <= DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_MAX_INFLIGHT_BYTES;
}

function yieldToUploadMacrotask(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
        return;
      }
      resolve();
    }, 0);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitForBufferedAmount(channel: RTCDataChannel, commit?: UploadCommitTracker, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
  }
  if (channel.readyState === 'closed' || channel.readyState === 'closing') {
    return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
  }
  if (commit?.fatal) {
    return Promise.reject(commit.fatal);
  }
  // Two bounds: `bufferedAmount` covers what SCTP/TURN still holds locally
  // (capped at UPLOAD_CHANNEL_BUFFER_HIGH_WATER_BYTES to prevent bufferbloat);
  // `unacknowledged` covers what the receiver has not yet durably committed
  // (capped at UPLOAD_MAX_INFLIGHT_BYTES). Waiters wake on BOTH
  // `bufferedamountlow` AND `CREDIT` advances so an already-low channel never
  // stalls waiting on `bufferedamountlow` when unacknowledged drops below cap.
  if (canSendUploadChunk(channel, commit)) return Promise.resolve(false);
  channel.bufferedAmountLowThreshold = DIRECT_FILE_TRANSFER_LIMITS.UPLOAD_CHANNEL_BUFFER_LOW_WATER_BYTES;
  return new Promise((resolve, reject) => {
    let seenAdvances = commit?.advances ?? 0;
    let timer: ReturnType<typeof setTimeout>;
    let settled = false;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (commit && commit.advances !== seenAdvances) {
          seenAdvances = commit.advances;
          arm();
          return;
        }
        finish(directError(DIRECT_FILE_TRANSFER_ERROR.NO_PROGRESS_TIMEOUT));
      }, DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS);
    };
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.removeEventListener('bufferedamountlow', onLow);
      channel.removeEventListener('close', onClose);
      signal?.removeEventListener('abort', onAbort);
      commit?.onAdvanceWaiters.delete(onAdvance);
      if (error) reject(error); else resolve(true);
    };
    const onLow = () => {
      if (channel.readyState === 'closed' || channel.readyState === 'closing') {
        finish(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
        return;
      }
      if (canSendUploadChunk(channel, commit)) finish();
    };
    const onAdvance = () => {
      if (commit?.fatal) {
        finish(commit.fatal);
        return;
      }
      if (canSendUploadChunk(channel, commit)) finish();
    };
    const onClose = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
    const onAbort = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    channel.addEventListener('bufferedamountlow', onLow);
    channel.addEventListener('close', onClose, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    commit?.onAdvanceWaiters.add(onAdvance);
    if (canSendUploadChunk(channel, commit)) {
      finish();
      return;
    }
    arm();
  });
}

export const __waitForUploadBufferedAmountForTests = waitForBufferedAmount;

function sendData(channel: RTCDataChannel, message: object): void {
  channel.send(JSON.stringify(message));
}

/**
 * The exact tuple every data-plane frame of this attempt must carry — both the
 * one we send and the one we will accept back. Returns null instead of
 * throwing so the inbound path can reject rather than fail the transfer.
 *
 * A control-plane rebind can switch the lease's current daemon generation
 * while this already-authorized channel is still carrying FINISH/CREDIT or
 * CANCEL, so the attempt's authority stays bound to the generation frozen at
 * AUTHORIZED rather than to whatever the lease holds now.
 */
function expectedDataBinding(lease: Lease, active: ActiveAttempt): DirectFileTransferAttemptBinding | null {
  if (!lease.leaseId || !lease.leaseGeneration || active.daemonGeneration === null) return null;
  return {
    serverId: lease.serverId,
    browserTabId: lease.browserTabId,
    leaseId: lease.leaseId,
    leaseGeneration: lease.leaseGeneration,
    daemonGeneration: active.daemonGeneration,
    requestId: active.requestId,
    attemptId: active.attemptId,
    attempt: active.attempt,
    direction: active.direction,
    operationId: active.operationId,
  };
}

function makeDataBinding(lease: Lease, active: ActiveAttempt) {
  // Keeps the pre-existing failure shapes: an unusable lease is LEASE_EXPIRED,
  // an attempt with no frozen generation is INVALID_AUTHORITY.
  currentBinding(lease, active);
  const expected = expectedDataBinding(lease, active);
  if (!expected) throw directError(DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
  return expected;
}

/**
 * Reads one chunk of `file` starting at `start`, sized to the shared
 * DATA_CHUNK_BYTES envelope both peers negotiate around.
 */
function readUploadChunk(file: File, start: number): Promise<ArrayBuffer> {
  const end = Math.min(file.size, start + DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES);
  return file.slice(start, end).arrayBuffer();
}

async function pumpUpload(
  channel: RTCDataChannel,
  lease: Lease,
  active: ActiveAttempt,
  file: File,
): Promise<void> {
  const commit = active.uploadCommit;
  const pumpStartedAt = Date.now();
  // Start where the receiver has already durably committed. The prefix is on
  // disk on the far side; re-sending it is exactly the whole-file restart this
  // exists to avoid.
  let offset = commit?.committedBytes ?? 0;
  // Read one chunk ahead of what is actually being sent. `File.slice(...).
  // arrayBuffer()` is not free: for a real on-disk File, a browser typically
  // has to round-trip to its own file/blob storage to satisfy it, a fixed
  // per-call cost that has nothing to do with network speed. Awaiting that
  // read and only THEN sending -- and only starting the next read after that
  // send returns -- serializes this fixed cost behind every single chunk, on
  // top of network time, which is what made this loop top out at a small
  // fraction of both the link's and the disk's actual throughput (well below
  // e.g. a plain `scp` on the same link, which has no such per-chunk
  // round-trip). Starting the next read immediately, before waiting on
  // backpressure or on the current chunk's own bytes, lets that read latency
  // overlap network time instead of stacking on top of it. This changes
  // nothing about what is sent or in what order -- only when the read for
  // the NEXT chunk begins relative to the CURRENT chunk's send.
  let pendingChunk: Promise<ArrayBuffer> | null = offset < file.size ? readUploadChunk(file, offset) : null;
  let lastYieldAt = Date.now();
  while (offset < file.size) {
    if (commit?.fatal) throw commit.fatal;
    const end = Math.min(file.size, offset + DIRECT_FILE_TRANSFER_LIMITS.DATA_CHUNK_BYTES);
    const nextChunk = end < file.size ? readUploadChunk(file, end) : null;
    const didWait = await waitForBufferedAmount(channel, commit, active.signal);
    if (didWait) {
      lastYieldAt = Date.now();
    } else if (Date.now() - lastYieldAt >= UPLOAD_MACROTASK_YIELD_INTERVAL_MS) {
      await yieldToUploadMacrotask(active.signal);
      if (commit?.fatal) throw commit.fatal;
      lastYieldAt = Date.now();
    }
    channel.send(await pendingChunk!);
    pendingChunk = nextChunk;
    if (commit) commit.sentBytes = end;
    if (offset === 0) {
      recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.STAGE, {
        direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
        stage: DIRECT_FILE_TRANSFER_STAGE.FIRST_CHUNK,
        elapsedMs: Date.now() - pumpStartedAt,
      });
    }
    offset = end;
    // Do not report bytes merely handed to the browser's SCTP queue as bytes
    // transferred.  In particular, a file smaller than the 8 MiB high-water
    // mark can be queued immediately while a TURN/cross-region route still
    // needs many seconds to deliver it.  That made the UI jump to 99% and look
    // frozen for the whole real transfer.  Receiver CREDIT frames below are
    // the authoritative, durable progress signal.
  }
  recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.BYTES, {
    direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
    bytes: file.size,
  });
  sendData(channel, {
    type: DIRECT_FILE_TRANSFER_DATA_MSG.FINISH,
    protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
    ...makeDataBinding(lease, active),
    totalBytes: file.size,
  });
}

async function runAttempt(
  lease: Lease,
  op: DirectAttempt,
  attempt: number,
  onReusedPeerEvicted?: () => void,
): Promise<OperationSuccess> {
  // Lease creation used to ignore the upload AbortSignal. A user could press
  // Stop during negotiation, but the composer row survived until the shared
  // setup's full timeout elapsed.
  if (op.signal?.aborted) throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false);
  await waitForCaller(ensureLease(lease), op.signal);
  const active: ActiveAttempt = {
    requestId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    operationId: op.operationId,
    direction: op.kind === 'upload' ? DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD : DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
    attempt,
    daemonGeneration: null,
    authority: null,
    channel: null,
    ...(op.kind === 'upload'
      ? {
        uploadCommit: {
          // The prefix the daemon already holds is credited up front; this
          // attempt only has to prove the remainder.
          committedBytes: op.resumeFromBytes ?? 0,
          advances: 0,
          sentBytes: op.resumeFromBytes ?? 0,
          totalBytes: op.file.size,
          lastReportedProgress: -1,
          onAdvanceWaiters: new Set(),
        },
      }
      : {}),
    signal: op.signal,
  };
  const attemptStartedAt = Date.now();
  lease.active.set(active.requestId, active);
  clearLeaseTimer(lease);
  recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.ATTEMPT, {
    direction: active.direction,
    attempt,
  });
  const cleanup = () => {
    active.onForegroundResume = undefined;
    lease.active.delete(active.requestId);
    try { active.channel?.close(); } catch { /* terminal/peer may already close it */ }
    active.channel = null;
    if (lease.active.size === 0 && lease.peerStale) closePeer(lease);
    if (lease.active.size === 0 && lease.terminalGrace.size === 0) armLeaseIdleTimer(lease);
  };
  const cancel = () => {
    if (!active.authority) return;
    try {
      sendControl(lease, {
        type: DIRECT_FILE_TRANSFER_MSG.CANCEL,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...makeDataBinding(lease, active),
        authority: active.authority,
        reason: DIRECT_FILE_TRANSFER_ERROR.CANCELED,
      });
    } catch { /* best effort */ }
  };
  let downloadWriterAborted = false;
  let downloadCommittedBytes = op.kind === 'download' ? (op.resumeFromBytes ?? 0) : 0;
  let downloadWriteChain: Promise<void> = Promise.resolve();
  const settleDownloadWriter = async (error: unknown, preserve: boolean) => {
    if (op.kind !== 'download' || downloadWriterAborted) return;
    downloadWriterAborted = true;
    if (preserve) {
      await downloadWriteChain.catch(() => undefined);
      await op.writer.close().catch(() => undefined);
      op.resumeFromBytes = downloadCommittedBytes;
      if (op.expectedTotalBytes !== undefined) {
        op.onDurableProgress?.(downloadCommittedBytes, op.expectedTotalBytes);
      }
    } else {
      await op.writer.abort(error).catch(() => undefined);
    }
  };
  try {
    const init = makeOperationInit(lease, active, op);
    const authorization = startControlWait(
      lease,
      active.requestId,
      (message): message is DirectFileTransferAuthorized => message.type === DIRECT_FILE_TRANSFER_MSG.AUTHORIZED && attemptMessageMatches(message, active),
      DIRECT_FILE_TRANSFER_LIMITS.NEGOTIATION_TIMEOUT_MS,
      op.signal,
    );
    try {
      sendControl(lease, init);
    } catch (error) {
      authorization.cancel(error);
      await authorization.promise;
      throw error; // unreachable; preserves narrowing if cancellation changes
    }
    const authorized = await authorization.promise;
    const parsed = validateDirectFileTransferAuthorized(authorized);
    if (!parsed.ok) throw directError(DIRECT_FILE_TRANSFER_ERROR.INVALID_AUTHORITY, false);
    active.daemonGeneration = parsed.value.daemonGeneration;
    active.authority = parsed.value.authority;
    // The peer was established from lease-only SDP/ICE during File Browser
    // prewarm. Operation authorization merely allocates a data channel on that
    // reusable peer, so no file authority ever appears in an offer or ICE.
    if (op.signal?.aborted) throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false);
    // Establishment is timed per stage. Without this, "the upload took ages to
    // connect" could not be attributed: waiting on operation authorization and
    // waiting on ICE/DTLS look identical from the outside, and the fast daemon
    // connectivity probe covers only part of the same path.
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.STAGE, {
      direction: active.direction,
      stage: DIRECT_FILE_TRANSFER_STAGE.OPERATION_AUTHORIZE,
      elapsedMs: Date.now() - attemptStartedAt,
    });
    const peerStartedAt = Date.now();
    await waitForCaller(ensureLeasePeer(lease, undefined, onReusedPeerEvicted), op.signal);
    const peer = lease.peer;
    if (!peer) throw directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED);
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.STAGE, {
      direction: active.direction,
      stage: DIRECT_FILE_TRANSFER_STAGE.PEER_READY,
      elapsedMs: Date.now() - peerStartedAt,
    });
    const channelStartedAt = Date.now();
    const channel = peer.createDataChannel(parsed.value.channelLabel, { ordered: true });
    channel.binaryType = 'arraybuffer';
    active.channel = channel;
    await waitForChannelOpen(channel, peer, op.signal);
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.STAGE, {
      direction: active.direction,
      stage: DIRECT_FILE_TRANSFER_STAGE.CHANNEL_OPEN,
      elapsedMs: Date.now() - channelStartedAt,
    });
    const resumeOffset = op.resumeFromBytes ?? 0;
    if (op.kind === 'download' && resumeOffset > 0) {
      if (!op.writer.seek) throw directError(DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, false, 'download_resume_seek_unavailable');
      await op.writer.seek(resumeOffset);
    }

    const result = await new Promise<OperationSuccess>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;
      let started = false;
      let uploadSourceFinished = false;
      let uploadStatusRecoveryOutstanding = false;
      let uploadStatusRecoveryQueries = 0;
      let received = 0;
      let expected = -1;
      let writeChain: Promise<void> = Promise.resolve();
      const requestUploadStatusRecovery = () => {
        if (op.kind !== 'upload' || uploadStatusRecoveryOutstanding
          || uploadStatusRecoveryQueries >= DIRECT_FILE_TRANSFER_LIMITS.MAX_STATUS_RECOVERY_QUERIES) return false;
        uploadStatusRecoveryOutstanding = true;
        uploadStatusRecoveryQueries += 1;
        op.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.RECOVERING);
        try {
          sendControl(lease, {
            type: DIRECT_FILE_TRANSFER_MSG.STATUS_QUERY,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...currentBinding(lease, active),
          });
        } catch (error) {
          fail(error);
          return true;
        }
        arm(DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS);
        return true;
      };
      const arm = (timeoutMs = DIRECT_FILE_TRANSFER_LIMITS.NO_PROGRESS_TIMEOUT_MS) => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          // FINISH may have committed successfully while its data/control ACK
          // was lost during a mobile resume. Query the durable operation
          // ledger before retrying direct or uploading the same bytes by HTTP.
          if (uploadSourceFinished && requestUploadStatusRecovery()) return;
          finish(directError(DIRECT_FILE_TRANSFER_ERROR.NO_PROGRESS_TIMEOUT));
        }, timeoutMs);
      };
      const finish = (error?: unknown, value?: OperationSuccess) => {
        if (settled) return;
        settled = true;
        active.onForegroundResume = undefined;
        if (timer) clearTimeout(timer);
        timer = null;
        offControl();
        channel.removeEventListener('message', onData);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onError);
        op.signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value!);
      };
      const fail = (error: unknown) => {
        if (op.kind === 'download') {
          const preserve = failureDisposition(error, attempt) !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
          void settleDownloadWriter(error, preserve).finally(() => finish(error));
        } else finish(error);
      };
      const FOREGROUND_RESUME_PROBE_MS = 2500;
      active.onForegroundResume = () => {
        if (settled) return;
        if (channel.readyState === 'closed' || channel.readyState === 'closing') {
          fail(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
          return;
        }
        const peerState = lease.peer?.connectionState;
        if (peerState === 'failed' || peerState === 'disconnected' || peerState === 'closed') {
          fail(directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED));
          return;
        }
        if (op.kind === 'upload' && uploadSourceFinished) {
          if (requestUploadStatusRecovery()) return;
        }
        arm(FOREGROUND_RESUME_PROBE_MS);
      };
      const onAbort = () => fail(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
      const onClose = () => fail(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
      const onError = () => fail(directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED));
      const downloadOp = op.kind === 'download' ? op : null;
      const completeDownload = async (declaredTotalBytes: number) => {
        if (!downloadOp) throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false);
        await writeChain;
        if (expected < 0 || declaredTotalBytes !== expected || received !== expected) {
          throw directError(DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
        }
        try {
          await downloadOp.writer.close();
        } catch (error) {
          throw wrapFileSystemWriteError(error, 'close');
        }
        downloadOp.onDurableProgress?.(received, expected);
        recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.BYTES, {
          direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
          bytes: received,
        });
        downloadOp.onProgress?.({ loadedBytes: received, totalBytes: expected });
        sendData(channel, {
          type: DIRECT_FILE_TRANSFER_DATA_MSG.DOWNLOAD_COMMITTED,
          protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
          ...makeDataBinding(lease, active),
          totalBytes: received,
        });
        retainTerminalGrace(lease, active);
        finish(undefined, { kind: 'download' });
      };
      const onData = (event: MessageEvent) => {
        if (typeof event.data !== 'string') {
          if (op.kind !== 'download' || !started || expected < 0) {
            fail(directError(DIRECT_FILE_TRANSFER_ERROR.INVALID_REQUEST, false));
            return;
          }
          const bytes = event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : ArrayBuffer.isView(event.data)
              ? new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength)
              : new Uint8Array(event.data as ArrayBuffer);
          if (received + bytes.byteLength > expected) {
            fail(directError(DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false));
            return;
          }
          writeChain = downloadWriteChain = writeChain.then(async () => {
            try {
              // Copy into an ordinary ArrayBuffer.  DOM WebRTC can surface a
              // SharedArrayBuffer-backed view, while File System Access only
              // accepts the non-shared BufferSource union.
              const writableBytes = new Uint8Array(bytes.byteLength);
              writableBytes.set(bytes);
              await op.writer.write(writableBytes.buffer);
            } catch (error) {
              throw wrapFileSystemWriteError(error, 'write');
            }
            received += bytes.byteLength;
            downloadCommittedBytes = received;
            op.onProgress?.({ loadedBytes: received, totalBytes: expected });
            lease.lastDataProofAt = Date.now();
            arm();
            sendData(channel, {
              type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
              protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
              ...makeDataBinding(lease, active),
              creditBytes: bytes.byteLength,
            });
          }).catch(fail);
          return;
        }
        let raw: unknown;
        try { raw = JSON.parse(event.data); } catch { raw = null; }
        const parsedData = validateDirectFileTransferDataMessage(raw);
        if (!parsedData.ok) return;
        const data = parsedData.value as DirectFileTransferDataMessage;
        // A frame is only this attempt's if it echoes the WHOLE tuple. The
        // correlation pair alone let a well-formed frame from another daemon
        // generation, lease, operation, direction or attempt set the resume
        // boundary — the value that decides which bytes are never resent.
        const expectedBinding = expectedDataBinding(lease, active);
        if (!expectedBinding
          || !directFileTransferAttemptBindingMatches(expectedBinding, data as unknown as Record<string, unknown>)) return;
        lease.peerStale = false;
        lease.lastDataProofAt = Date.now();
        // Once the upload source is finished, a late/duplicate CREDIT echo for
        // bytes already sent is not new progress toward the still-missing
        // commit acknowledgement. Re-arming with the long default deadline
        // here would silently undo the tighter STATUS_RECOVERY_DEADLINE_MS
        // armed below, delaying (or entirely masking within one attempt's
        // budget) the recovery query this exists to trigger promptly.
        arm(uploadSourceFinished ? DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS : undefined);
        if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.ERROR) {
          fail(directError(data.error));
          return;
        }
        if (op.kind === 'upload') {
          if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED && !started) {
            started = true;
            op.onConnected?.();
            void pumpUpload(channel, lease, active, op.file).then(() => {
              if (settled) return;
              uploadSourceFinished = true;
              arm(DIRECT_FILE_TRANSFER_LIMITS.STATUS_RECOVERY_DEADLINE_MS);
            }).catch(fail);
            return;
          }
          if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT
            && data.direction === DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD
            && typeof data.committedBytes === 'number') {
            const tracker = active.uploadCommit;
            if (!tracker) return;
            const committed = data.committedBytes;
            // Re-stating the current offset is a harmless duplicate.
            if (committed === tracker.committedBytes) return;
            // Everything else that is not forward progress within what this
            // attempt actually sent is impossible, so it is treated as a fault
            // rather than silently ignored: going backwards, claiming more than
            // the file holds, or claiming more than we have handed over would
            // all corrupt the resume boundary a later attempt depends on.
            if (committed < tracker.committedBytes
              || committed > tracker.totalBytes
              || committed > tracker.sentBytes) {
              tracker.fatal = directError(DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false);
              for (const wake of [...tracker.onAdvanceWaiters]) wake();
              fail(tracker.fatal);
              return;
            }
            tracker.committedBytes = committed;
            tracker.advances += 1;
            for (const wake of [...tracker.onAdvanceWaiters]) wake();
            // Receiver CREDIT is emitted only after its write() resolves.
            // Keep 100 reserved for the attachment registry/rename commit.
            const pct = tracker.totalBytes
              ? Math.min(99, Math.round((committed / tracker.totalBytes) * 100))
              : 99;
            if (pct > tracker.lastReportedProgress) {
              tracker.lastReportedProgress = pct;
              op.onProgress?.(pct);
            }
            return;
          }
          if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.UPLOAD_COMMITTED) {
            if (!active.uploadCommit || active.uploadCommit.lastReportedProgress < 100) {
              if (active.uploadCommit) active.uploadCommit.lastReportedProgress = 100;
              op.onProgress?.(100);
            }
            retainTerminalGrace(lease, active);
            finish(undefined, { kind: 'upload', attachment: data.attachment as AttachmentRefResponse });
          }
          return;
        }
        if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.ACCEPTED && !started && data.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          started = true;
          expected = data.size;
          if (op.expectedTotalBytes !== undefined && op.expectedTotalBytes !== expected) {
            fail(directError(DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false));
            return;
          }
          op.expectedTotalBytes = expected;
          received = op.resumeFromBytes ?? 0;
          downloadCommittedBytes = received;
          if (received > expected) {
            fail(directError(DIRECT_FILE_TRANSFER_ERROR.SIZE_MISMATCH, false));
            return;
          }
          op.onConnected?.();
          op.onProgress?.({ loadedBytes: received, totalBytes: expected });
          sendData(channel, {
            type: DIRECT_FILE_TRANSFER_DATA_MSG.CREDIT,
            protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
            ...makeDataBinding(lease, active),
            creditBytes: Math.min(expected || 1, DIRECT_FILE_TRANSFER_LIMITS.DATA_CREDIT_BYTES),
          });
          return;
        }
        if (data.type === DIRECT_FILE_TRANSFER_DATA_MSG.FINISH && data.direction === DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD) {
          void completeDownload(data.totalBytes).catch(fail);
        }
      };
      const offControl = lease.ws.onMessage((raw) => {
        const message = parseMatchingControl(raw, active.requestId);
        if (!message) return;
        if (!attemptMessageMatches(message, active)) return;
        if (message.type === DIRECT_FILE_TRANSFER_MSG.ERROR) {
          refreshLeaseIdleDeadline(lease, message);
          fail(directError(message.error, message.retryable, message.detail));
          return;
        }
        if (message.type === DIRECT_FILE_TRANSFER_MSG.TERMINAL) {
          refreshLeaseIdleDeadline(lease, message);
          if (message.state === DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED && op.kind === 'upload' && message.attachment) {
            if (!active.uploadCommit || active.uploadCommit.lastReportedProgress < 100) {
              if (active.uploadCommit) active.uploadCommit.lastReportedProgress = 100;
              op.onProgress?.(100);
            }
            finish(undefined, { kind: 'upload', attachment: message.attachment as AttachmentRefResponse });
          } else if (message.state !== DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED) {
            fail(directError(
              message.error ?? DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR,
              isRetryableTerminalError(message.error),
            ));
          }
          return;
        }
        if (message.type !== DIRECT_FILE_TRANSFER_MSG.STATUS) return;
        uploadStatusRecoveryOutstanding = false;
        recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.STATUS_RECOVERED, {
          direction: active.direction,
          attempt: active.attempt,
        });
        // Status recovery is authoritative after a server reconnect. It must
        // settle the already-started operation, never create another channel
        // or replay START (which could duplicate an upload/download).
        if (message.state === DIRECT_FILE_TRANSFER_OPERATION_STATE.COMMITTED) {
          refreshLeaseIdleDeadline(lease, message);
          if (op.kind === 'upload' && message.attachment) {
            if (!active.uploadCommit || active.uploadCommit.lastReportedProgress < 100) {
              if (active.uploadCommit) active.uploadCommit.lastReportedProgress = 100;
              op.onProgress?.(100);
            }
            finish(undefined, { kind: 'upload', attachment: message.attachment as AttachmentRefResponse });
          } else if (op.kind === 'download') {
            finish(undefined, { kind: 'download' });
          } else {
            fail(directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR));
          }
          return;
        }
        if (message.state === DIRECT_FILE_TRANSFER_OPERATION_STATE.NOT_FOUND) {
          refreshLeaseIdleDeadline(lease, message);
          fail(directError(DIRECT_FILE_TRANSFER_ERROR.OPERATION_NOT_FOUND, false));
        } else if (message.state === DIRECT_FILE_TRANSFER_OPERATION_STATE.CANCELED) {
          refreshLeaseIdleDeadline(lease, message);
          fail(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
        } else if (message.state === DIRECT_FILE_TRANSFER_OPERATION_STATE.FAILED) {
          refreshLeaseIdleDeadline(lease, message);
          fail(directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false));
        }
        // AUTHORIZING/ATTEMPTING/STREAMING/awaiting-ack remain in-flight;
        // their existing channel resumes naturally without retransmission.
      });
      channel.addEventListener('message', onData);
      channel.addEventListener('close', onClose, { once: true });
      channel.addEventListener('error', onError, { once: true });
      op.signal?.addEventListener('abort', onAbort, { once: true });
      sendData(channel, {
        type: DIRECT_FILE_TRANSFER_DATA_MSG.START,
        protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
        ...makeDataBinding(lease, active),
        authority: parsed.value.authority,
        // Only sent when actually resuming, so an older daemon that does not
        // know the field keeps seeing exactly the frames it always saw.
        ...(resumeOffset > 0 ? { resumeOffset } : {}),
      });
      arm();
    });
    return result;
  } catch (error) {
    if (error instanceof DirectFileTransferFailure && error.code === DIRECT_FILE_TRANSFER_ERROR.CANCELED) {
      recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.CANCELED, { direction: active.direction, attempt });
      // Local abort settles the UI before the Server's synthetic canceled
      // terminal arrives. Preserve the binding long enough to accept its
      // fresh idle deadline instead of disposing the reusable peer at the
      // original pre-operation deadline.
      if (active.authority) retainTerminalGrace(lease, active);
    }
    cancel();
    await settleDownloadWriter(
      error,
      failureDisposition(error, attempt) !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL,
    );
    throw error;
  } finally {
    // Hand this attempt's OWN confirmed offset to the next one. Each attempt
    // trusts only what it saw acknowledged on its own live channel, so a
    // replacement can never inherit an unverified boundary — and the boundary
    // can only move forward, never past the file.
    if (op.kind === 'upload') {
      const confirmed = active.uploadCommit?.committedBytes ?? 0;
      if (confirmed > (op.resumeFromBytes ?? 0) && confirmed <= op.file.size) {
        op.resumeFromBytes = confirmed;
      }
    } else if (downloadCommittedBytes > (op.resumeFromBytes ?? 0)) {
      op.resumeFromBytes = downloadCommittedBytes;
    }
    cleanup();
  }
}

function retryDelay(attempt: number, lastError?: unknown): number {
  const schedule = lastError instanceof DirectFileTransferFailure
    && isDirectFileTransferLinkFailure(lastError.code as DirectFileTransferError)
    ? DIRECT_FILE_TRANSFER_LIMITS.LINK_RECOVERY_BACKOFF_MS
    : DIRECT_FILE_TRANSFER_LIMITS.RETRY_BACKOFF_MS;
  const base = schedule[attempt - 1] ?? 0;
  return base + Math.round(base * DIRECT_FILE_TRANSFER_LIMITS.RETRY_MAX_POSITIVE_JITTER_RATIO * Math.random());
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(), ms);
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve();
    };
    const onAbort = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Lease/peer setup can be shared with a prewarm or another transfer, so
 * canceling one upload must not abort that authority-free shared work. Race
 * only this caller against its signal; the setup may finish for later reuse.
 */
function waitForCaller<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  if (signal.aborted) return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value as T);
    };
    const onAbort = () => finish(directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false));
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then((value) => finish(undefined, value), (error) => finish(error));
  });
}

function failureDisposition(error: unknown, attemptsUsed: number) {
  if (error instanceof Error && error.name === 'NotReadableError') {
    return DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
  }
  if (!(error instanceof DirectFileTransferFailure)) {
    return attemptsUsed < DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS
      ? DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.RETRY_DIRECT
      : DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.HTTP_FALLBACK;
  }
  const directCode = Object.values(DIRECT_FILE_TRANSFER_ERROR).find((value) => value === error.code);
  if (!directCode) return DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
  // Server sends LEASE_REBIND_FAILED with retryable=false to reject retrying the
  // stale resumeTicket itself, and older daemons may send AUTHORITY_EXPIRED with
  // retryable=false; once clearLeaseBinding retires that dead lease/ticket,
  // retryDirect negotiates a fresh LEASE_INIT and falls back to HTTP if exhausted.
  if (
    !error.retryable
    && directCode !== DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED
    && directCode !== DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED
  ) {
    return DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
  }
  return classifyDirectFileTransferFailure(directCode, attemptsUsed);
}

/**
 * A daemon TERMINAL frame is the last control answer for an attempt and does
 * not carry the original retryable bit. Recover only transport errors; a
 * terminal authority/path/integrity result must not become an automatic retry
 * (or an HTTP fallback that hides the real failure).
 */
function isRetryableTerminalError(error: string | undefined): boolean {
  if (!error) return false;
  const known = Object.values(DIRECT_FILE_TRANSFER_ERROR).find((value) => value === error);
  return known !== undefined
    && classifyDirectFileTransferFailure(known, 1) !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
}

function isTerminalDirectFailure(error: unknown, attemptsUsed = DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS): boolean {
  return failureDisposition(error, attemptsUsed) === DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL;
}

async function retryDirect<T>(
  lease: Lease,
  createOperation: (attempt: number) => Promise<DirectAttempt> | DirectAttempt,
  signal?: AbortSignal,
  initial?: { resumeFromBytes: number; expectedDownloadBytes: number },
  onReusedPeerEvicted?: () => void,
): Promise<T> {
  let last: unknown = directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR);
  // Carried between attempts of the SAME operation: how far the receiver was
  // last seen to have durably committed. Only ever written from an offset the
  // finished attempt confirmed on its own live channel.
  let resumeFromBytes = initial?.resumeFromBytes ?? 0;
  let expectedDownloadBytes: number | undefined = initial?.expectedDownloadBytes;
  const lifecycleState = createUploadLifecycleRecoveryState();
  let skipNextBackoff = false;
  for (let attempt = 1; attempt <= DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS; attempt++) {
    if (attempt > 1 && !skipNextBackoff) await wait(retryDelay(attempt - 1, last), signal);
    skipNextBackoff = false;
    const attemptControlEpoch = lease.controlEpoch;
    const attemptBackgroundEpoch = getUploadBackgroundEpoch();
    const attemptHadExistingPeer = Boolean(lease.peer);
    const operation = await createOperation(attempt);
    if (resumeFromBytes > 0) operation.resumeFromBytes = resumeFromBytes;
    if (operation.kind === 'download' && expectedDownloadBytes !== undefined) {
      operation.expectedTotalBytes = expectedDownloadBytes;
    }
    try {
      return await runAttempt(lease, operation, attempt, onReusedPeerEvicted) as T;
    } catch (error) {
      if ((operation.resumeFromBytes ?? 0) > resumeFromBytes) {
        resumeFromBytes = operation.resumeFromBytes ?? 0;
      }
      if (operation.kind === 'download' && operation.expectedTotalBytes !== undefined) {
        expectedDownloadBytes = operation.expectedTotalBytes;
      }
      last = error;
      const disposition = failureDisposition(error, attempt);
      const leaseInvalidated = error instanceof DirectFileTransferFailure
        && (error.code === DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED
          || error.code === DIRECT_FILE_TRANSFER_ERROR.LEASE_REBIND_FAILED
          || error.code === DIRECT_FILE_TRANSFER_ERROR.AUTHORITY_EXPIRED);
      if (leaseInvalidated && lease.active.size === 0) {
        clearLeaseBinding(lease);
      } else if (disposition !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL
        && lease.active.size === 0
        && (lease.controlEpoch === attemptControlEpoch || lease.peerStale)) {
        // A retryable channel/ICE failure must not feed the next attempt back
        // into the same apparently-connected but dead mobile WebRTC peer. Do not
        // disturb sibling transfers that still own channels on the shared lease.
        // Note: lease.peerStale covers the case where invalidateLeaseControl
        // incremented lease.controlEpoch while this attempt was active.
        closePeer(lease);
        if (attemptHadExistingPeer && disposition === DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.RETRY_DIRECT) {
          onReusedPeerEvicted?.();
        }
      }
      if (disposition !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.TERMINAL && operation.kind === 'upload') {
        const recovery = await recoverUploadFromLifecycleIfNeeded(attemptBackgroundEpoch, lifecycleState, signal);
        if (recovery !== 'none') {
          operation.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.RECOVERING);
          attempt -= 1;
          skipNextBackoff = true;
          continue;
        }
      }
      if (disposition !== DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.RETRY_DIRECT) {
        if (disposition === DIRECT_FILE_TRANSFER_FAILURE_DISPOSITION.HTTP_FALLBACK) {
          recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.RETRY_EXHAUSTED, { attempt });
        }
        throw error;
      }
      if (operation.kind === 'upload') operation.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.RECOVERING);
      else operation.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.RECOVERING);
    }
  }
  throw last;
}

export async function uploadFileDirect(
  ws: WsClient,
  file: File,
  clientUploadId: string,
  onProgress?: (pct: number) => void,
  onConnected?: () => void,
  signal?: AbortSignal,
  sessionName?: string,
  serverId?: string,
  destinationDirectory?: string,
  onMode?: (mode: FileUploadTransportMode) => void,
  onReusedPeerEvicted?: () => void,
): Promise<{ ok: true; attachment: AttachmentRefResponse }> {
  if (!serverId || !supportsUpload(ws)) throw directError(DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
  const { lease, release } = acquireLease(ws, serverId);
  try {
    const result = await retryDirect<OperationSuccess>(lease, () => ({
      kind: 'upload', file, operationId: clientUploadId, sessionName, destinationDirectory, onProgress, onConnected, onMode, signal,
    }), signal, undefined, onReusedPeerEvicted);
    if (result.kind !== 'upload') throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false);
    // Route classification is diagnostics-only (a metric plus an advisory
    // connection-status update); getStats() must never be allowed to block
    // returning bytes the caller -- and the composer row already showing
    // 100% -- is waiting on. A file that finished transferring must not hang
    // forever just because this stats lookup stalls or never settles.
    void selectedPeerRoute(lease.peer).then((route) => {
      recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.DIRECT_SUCCESS, {
        direction: DIRECT_FILE_TRANSFER_DIRECTION.UPLOAD,
        route,
      });
      if (route === DIRECT_CONNECTIVITY_ROUTE.RELAY) {
        if (lease.active.size === 0) clearLeaseBinding(lease);
        setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.RELAY);
      } else if (route !== 'unknown') {
        setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.DIRECT);
      }
    }).catch(() => {});
    return { ok: true, attachment: result.attachment };
  } finally {
    release();
  }
}

function isR2FallbackTerminalError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isFileUploadCanceled(error)) return true;
  if (isQuotaOrCapacityError(error)) return true;
  if (error instanceof DirectFileTransferFailure && !error.retryable) return true;
  if (error instanceof ApiError && (error.status === 403 || error.message.includes('sensitive_path_forbidden'))) return true;
  return error instanceof Error && error.message.includes('sensitive_path_forbidden');
}

export function uploadFileWithDirectFallback(options: {
  ws: WsClient | null;
  serverId: string;
  accountUserId?: string | null;
  sessionName?: string;
  file: File;
  clientUploadId?: string;
  onProgress?: (pct: number) => void;
  onMode?: (mode: FileUploadTransportMode) => void;
  onR2Phase?: (phase: R2UploadPhase | undefined) => void;
  signal?: AbortSignal;
  destinationDirectory?: string;
  preferRelay?: boolean;
}): Promise<{ ok: boolean; attachment: AttachmentRefResponse }> {
  return withBackgroundTransferKeepAlive(async () => {
    const externalRelayOrigin = options.ws?.getExternalRelayOrigin?.() ?? null;
    const companionAccountUserId = options.accountUserId?.trim() || null;
    if (companionAccountUserId && !doesWsMatchRemoteDesktopHost(options.ws, options.serverId, companionAccountUserId, null)) {
      // R2 and HTTP upload endpoints cannot carry a companion accountUserId;
      // fail closed instead of falling back to primary account credentials.
      throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
    }
    const { clientUploadId, storageKey } = resumableUploadIdentity(options);
    // A newly requested upload can use the old-server path. An existing R2
    // ticket must survive a temporary feature/capability loss on reconnect.
    const preferR2First = Boolean(!externalRelayOrigin && !companionAccountUserId && options.preferRelay && !options.destinationDirectory && (
      isServerR2RelayEnabled()
      || hasSavedR2MultipartUpload(getFileRelayUser(), options.serverId, options.file, clientUploadId, options.sessionName)
    ));
    let r2Attempted = false;
    const tryR2Upload = async (): Promise<{ ok: boolean; attachment: AttachmentRefResponse } | null> => {
      if (externalRelayOrigin || companionAccountUserId || !isServerR2RelayEnabled() || options.destinationDirectory) return null;
      r2Attempted = true;
      options.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.RELAY);
      try {
        const relayResult = await tryUploadR2File(
          options.serverId,
          options.file,
          options.onProgress,
          clientUploadId,
          options.signal,
          options.sessionName,
          options.destinationDirectory,
          { allowServerR2: true, ...(options.onR2Phase ? { onPhase: options.onR2Phase } : {}) },
        );
        if (relayResult) {
          clearResumableUploadIdentity(storageKey, clientUploadId);
          return relayResult;
        }
        options.onR2Phase?.(undefined);
        return null;
      } catch (error) {
        if (preferR2First || isR2FallbackTerminalError(error, options.signal)) throw error;
        options.onR2Phase?.(undefined);
        return null;
      }
    };

    if (preferR2First) {
      if (options.signal?.aborted) throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false);
      const r2 = await tryR2Upload();
      if (r2) return r2;
      throw new ApiError(503, R2_RELAY_ERROR.FAILED);
    }

    let broker: ReturnType<typeof getBroker> | null = null;
    let lastDirectUploadError: unknown = null;
    if (!preferR2First && options.ws && supportsUpload(options.ws)
      && (!options.destinationDirectory || supportsDirectoryUpload(options.ws))) {
      broker = getBroker(options.ws, options.serverId);
      options.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.CONNECTING);
      const directAbort = new AbortController();
      let directConnected = false;
      const abortDirect = () => directAbort.abort();
      if (options.signal?.aborted) abortDirect();
      else options.signal?.addEventListener('abort', abortDirect, { once: true });
      let attemptBackgroundEpoch = getUploadBackgroundEpoch();
      let connectTimer: ReturnType<typeof setTimeout> | null = null;
      const armConnectTimer = () => {
        if (connectTimer !== null) clearTimeout(connectTimer);
        attemptBackgroundEpoch = getUploadBackgroundEpoch();
        connectTimer = setTimeout(() => {
          if (directConnected || directAbort.signal.aborted) return;
          if (isUploadEnvironmentSuspended() || getUploadBackgroundEpoch() !== attemptBackgroundEpoch) {
            void waitForUploadResumeIfSuspended(directAbort.signal)
              .then(() => {
                if (!directConnected && !directAbort.signal.aborted) {
                  armConnectTimer();
                }
              })
              .catch(() => {});
            return;
          }
          directAbort.abort();
        }, uploadDirectConnectFallbackMs(options.file.size));
      };
      let reusedConnectResetUsed = false;
      armConnectTimer();
      try {
        const direct = await uploadFileDirect(
          options.ws,
          options.file,
          clientUploadId,
          options.onProgress,
          () => {
            directConnected = true;
            if (connectTimer !== null) {
              clearTimeout(connectTimer);
              connectTimer = null;
            }
            options.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.DIRECT);
          },
          directAbort.signal,
          options.sessionName,
          options.serverId,
          options.destinationDirectory,
          options.onMode,
          () => {
            // If an idle reused peer turned out to be dead and was evicted
            // before establishing direct traffic, grant the cold replacement
            // one clean connect deadline instead of letting the earlier stall
            // abort attempt 2 mid-handshake.
            if (!directConnected && !reusedConnectResetUsed && !directAbort.signal.aborted) {
              reusedConnectResetUsed = true;
              armConnectTimer();
            }
          },
        );
        clearResumableUploadIdentity(storageKey, clientUploadId);
        return direct;
      } catch (error) {
        // Explicit user cancellation is terminal. The internal 20-second deadline
        // or internal lease/channel reset without caller abort preserves
        // resumable identity and continues through R2/HTTP fallback.
        if (options.signal?.aborted) {
          clearResumableUploadIdentity(storageKey, clientUploadId);
          throw error;
        }
        if (isTerminalDirectFailure(error) && !isFileUploadCanceled(error)) {
          throw error;
        }
        lastDirectUploadError = error;
        options.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.FALLING_BACK);
      } finally {
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        options.signal?.removeEventListener('abort', abortDirect);
      }
    }
    if (broker) {
      if (broker.active.size === 0) closePeer(broker);
      setConnectionStatus(broker, DIRECT_FILE_CONNECTION_STATUS.RELAY);
    }
    if (companionAccountUserId) {
      // Never downgrade a companion-account upload into primary R2 or HTTP uploadFile.
      throw lastDirectUploadError ?? directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
    }
    if (!preferR2First && !r2Attempted) {
      const r2Fallback = await tryR2Upload();
      if (r2Fallback) return r2Fallback;
    }
    if (options.file.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
      throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'relay_size_limit');
    }
    if (!externalRelayOrigin && !isServerHttpFileRelayEnabled()) {
      throw new ApiError(403, httpFileRelayDisabledBody());
    }
    options.onMode?.(FILE_UPLOAD_TRANSPORT_MODE.RELAY);
    const result = options.destinationDirectory !== undefined
      ? await (externalRelayOrigin
          ? uploadFile(options.serverId, options.file, options.onProgress, clientUploadId, options.signal, options.sessionName, options.destinationDirectory, { externalRelayOrigin })
          : uploadFile(options.serverId, options.file, options.onProgress, clientUploadId, options.signal, options.sessionName, options.destinationDirectory))
      : uploadFile(
          options.serverId,
          options.file,
          options.onProgress,
          clientUploadId,
          options.signal,
          options.sessionName,
          undefined,
          { skipR2Fallback: true, ...(externalRelayOrigin ? { externalRelayOrigin } : {}) },
        );
    try {
      const settled = await result;
      clearResumableUploadIdentity(storageKey, clientUploadId);
      return settled;
    } catch (error) {
      if (error instanceof ApiError && (
        error.code === FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.IDENTITY_MISMATCH
        || error.code === FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.CONTENT_MISMATCH
        || error.code === FILE_TRANSFER_RESUMABLE_UPLOAD_ERROR.EXPIRED
      )) {
        clearResumableUploadIdentity(storageKey, clientUploadId);
      }
      throw error;
    }
  });
}

const browserFallbackEligibleFailures = new WeakSet<object>();

function wrapFileSystemWriteError(
  error: unknown,
  stage: 'open' | 'write' | 'close',
  resumeFromBytes = 0,
): DirectFileTransferFailure {
  if (isFileSystemAbortError(error)) {
    return directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, error instanceof Error ? error.message : undefined);
  }
  if (isQuotaOrCapacityError(error)) {
    return directError(DIRECT_FILE_TRANSFER_ERROR.INSUFFICIENT_CAPACITY, false, error instanceof Error ? error.message : undefined);
  }
  const msg = error instanceof Error ? error.message : undefined;
  const failure = directError(DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, false, msg);
  const eligibleOnOpen = stage === 'open'
    && (isFileSystemAccessRefusalError(error) || (resumeFromBytes === 0 && msg !== 'download_resume_seek_unavailable'));
  const eligibleOnClose = stage === 'close' && isFileSystemAccessRefusalError(error);
  if (eligibleOnOpen || eligibleOnClose) {
    browserFallbackEligibleFailures.add(failure);
  }
  return failure;
}

function isBrowserDownloadFallbackEligible(
  error: unknown,
  nativeBlobSink: NativeBlobDownloadSink | null,
  signal?: AbortSignal,
  destination?: DirectPreviewDownloadDestination | null,
): boolean {
  if (nativeBlobSink !== null || signal?.aborted || isPcAppDownloadDestination(destination)) return false;
  if (error instanceof DirectFileTransferFailure && error.code === DIRECT_FILE_TRANSFER_ERROR.CANCELED) return false;
  if (isQuotaOrCapacityError(error) || isFileSystemAbortError(error)) return false;
  if (typeof error === 'object' && error !== null && browserFallbackEligibleFailures.has(error)) return true;
  return isFileSystemAccessRefusalError(error);
}

type NativeBlobDownloadSink = {
  destination: DirectPreviewDownloadDestination;
  takeCompletedBlob(): Blob;
};

function createNativeBlobDownloadSink(): NativeBlobDownloadSink {
  let completedBlob: Blob | null = null;
  let committed = new Uint8Array(0);
  return {
    destination: {
      handle: {
        async getFile() {
          return new File([committed], 'download');
        },
        async createWritable(options) {
          let working = options?.keepExistingData ? committed.slice() : new Uint8Array(0);
          let position = 0;
          let settled = false;
          completedBlob = null;
          return {
            async write(data) {
              if (settled) throw new Error('download_writer_closed');
              const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              const required = position + bytes.byteLength;
              if (required > working.byteLength) {
                const expanded = new Uint8Array(required);
                expanded.set(working);
                working = expanded;
              }
              working.set(bytes, position);
              position = required;
            },
            async seek(nextPosition) {
              if (settled || !Number.isSafeInteger(nextPosition) || nextPosition < 0 || nextPosition > working.byteLength) {
                throw new Error('download_seek_invalid');
              }
              position = nextPosition;
            },
            async truncate(size) {
              if (settled || !Number.isSafeInteger(size) || size < 0) throw new Error('download_truncate_invalid');
              const resized = new Uint8Array(size);
              resized.set(working.subarray(0, Math.min(size, working.byteLength)));
              working = resized;
              position = Math.min(position, size);
            },
            async close() {
              if (settled) throw new Error('download_writer_closed');
              settled = true;
              committed = working;
              completedBlob = new Blob([committed]);
            },
            async abort() {
              settled = true;
              working = new Uint8Array(0);
            },
          };
        },
      },
    },
    takeCompletedBlob() {
      if (!completedBlob) throw directError(DIRECT_FILE_TRANSFER_ERROR.WRITE_FAILED, false, 'download_blob_missing');
      const blob = completedBlob;
      completedBlob = null;
      return blob;
    },
  };
}

async function presentNativeDownloadedBlob(options: {
  blob: Blob;
  suggestedName?: string;
  onSaveReady?: (save: () => Promise<void>) => void;
}): Promise<void> {
  const fileName = options.suggestedName?.trim() || 'download';
  try {
    await shareBlobOrDownload(options.blob, fileName);
  } catch (error) {
    // Web Share requires a live user gesture. A direct or HTTP transfer
    // necessarily finishes after that gesture has expired in WKWebView. Keep
    // the completed payload and let the transfer center invoke the same save
    // operation from a fresh explicit tap instead of reporting transfer failure.
    if (!options.onSaveReady) throw error;
    options.onSaveReady(() => shareBlobOrDownload(options.blob, fileName).then(() => undefined));
  }
}

async function createPreviewWriter(
  destination: DirectPreviewDownloadDestination,
  resumeFromBytes = 0,
): Promise<FileSystemWritableFileStreamLike> {
  try {
    const writer = await destination.handle.createWritable({ keepExistingData: resumeFromBytes > 0 });
    if (resumeFromBytes > 0) {
      if (!writer.seek) throw new Error('download_resume_seek_unavailable');
      await writer.seek(resumeFromBytes);
    }
    return writer;
  } catch (error) {
    throw wrapFileSystemWriteError(error, 'open', resumeFromBytes);
  }
}

async function committedDestinationBytes(destination: DirectPreviewDownloadDestination): Promise<number> {
  if (!destination.handle.getFile) return 0;
  try {
    const file = await destination.handle.getFile();
    return Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0;
  } catch {
    return 0;
  }
}

type PrepareR2DownloadOutcome =
  | { status: 'ready'; url: string }
  | { status: 'inapplicable' }
  | { status: 'failed' };

export async function downloadPreviewWithDirectFallback(options: {
  ws: WsClient;
  serverId: string;
  accountUserId?: string | null;
  previewHandle: string;
  suggestedName?: string;
  sessionName?: string;
  destination?: DirectPreviewDownloadDestination | null;
  /** Kept for desktop browsers without File System Access. */
  httpFallback?: () => Promise<void>;
  signal?: AbortSignal;
  onProgress?: (progress: FileDownloadProgress) => void;
  onMode?: (mode: FileDownloadTransportMode) => void;
  onSaveReady?: (save: () => Promise<void>) => void;
  preferRelay?: boolean;
}): Promise<void> {
  const externalRelayOrigin = options.ws?.getExternalRelayOrigin?.() ?? null;
  const companionAccountUserId = options.accountUserId?.trim() || null;
  if (companionAccountUserId && !doesWsMatchRemoteDesktopHost(options.ws, options.serverId, companionAccountUserId, null)) {
    throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
  }
  const tryPrepareR2 = async (): Promise<PrepareR2DownloadOutcome> => {
    if (externalRelayOrigin || companionAccountUserId || !isServerR2RelayEnabled()) return { status: 'inapplicable' };
    try {
      const url = await prepareR2AttachmentDownload(
        options.serverId,
        options.previewHandle,
        options.sessionName,
        options.signal,
        (progress) => {
          options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.R2);
          options.onProgress?.(progress);
        },
        { allowServerR2: true },
      );
      return url ? { status: 'ready', url } : { status: 'inapplicable' };
    } catch (error) {
      if (isR2FallbackTerminalError(error, options.signal)) throw error;
      return { status: 'failed' };
    }
  };

  const runR2Download = async (
    r2Url: string,
    targetDestination: DirectPreviewDownloadDestination | null,
  ): Promise<boolean> => {
    if (options.signal?.aborted) {
      throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
    }
    if (!targetDestination) {
      options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
      await handoffR2Download(r2Url, options.signal);
      return true;
    }
    class R2SinkError extends Error {
      constructor(readonly sinkCause: unknown, readonly stage: 'open' | 'write' | 'close') {
        super(sinkCause instanceof Error ? sinkCause.message : String(sinkCause ?? 'r2_sink_failed'));
        this.name = 'R2SinkError';
      }
    }
    let writable: FileSystemWritableFileStreamLike | null = null;
    try {
      try {
        writable = await targetDestination.handle.createWritable();
      } catch (openErr) {
        throw new R2SinkError(openErr, 'open');
      }
      if (options.signal?.aborted) {
        throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
      }
      options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.HTTP);
      const response = await fetch(r2Url, { signal: options.signal, credentials: 'omit' });
      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new ApiError(response.status, body || R2_RELAY_ERROR.FAILED);
      }
      if (!response.body) throw new Error(R2_RELAY_ERROR.FAILED);
      const totalBytes = response.headers.has('content-length') ? Number(response.headers.get('content-length')) : null;
      let loadedBytes = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          if (options.signal?.aborted) {
            throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
          }
          const { done, value } = await reader.read();
          if (options.signal?.aborted) {
            throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
          }
          if (done) break;
          try {
            await writable.write(value);
          } catch (writeErr) {
            throw new R2SinkError(writeErr, 'write');
          }
          if (options.signal?.aborted) {
            throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
          }
          loadedBytes += value.byteLength;
          options.onProgress?.({ loadedBytes, totalBytes });
        }
      } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
      if (options.signal?.aborted) {
        throw directError(DIRECT_FILE_TRANSFER_ERROR.CANCELED, false, 'download_canceled');
      }
      if (totalBytes !== null && loadedBytes !== totalBytes) {
        throw directError(DIRECT_FILE_TRANSFER_ERROR.CHECKSUM_MISMATCH, false, R2_RELAY_ERROR.FAILED);
      }
      try {
        await writable.close();
        writable = null;
      } catch (closeErr) {
        throw new R2SinkError(closeErr, 'close');
      }
    } catch (error) {
      let writerAborted = writable === null;
      if (writable) {
        try {
          await writable.abort(error);
          writerAborted = true;
        } catch {
          writerAborted = false;
        }
        writable = null;
      }
      if (error instanceof R2SinkError) {
        const sinkFailure = wrapFileSystemWriteError(error.sinkCause, error.stage, 0);
        if (isBrowserDownloadFallbackEligible(sinkFailure, null, options.signal, targetDestination)) {
          options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
          await handoffR2Download(r2Url, options.signal);
          return true;
        }
        throw sinkFailure;
      }
      if (writerAborted && !isR2FallbackTerminalError(error, options.signal)) {
        return false;
      }
      throw error;
    }
    return true;
  };

  let r2FallbackAttempted = false;
  let skipDirectForR2 = false;
  const preferR2Requested = Boolean(options.preferRelay || isFileRelaySelected());
  // Never create an in-memory WebView nativeBlobSink for R2 signed-URL handoffs;
  // R2 uses system browser handoff when the caller has no real destination handle.
  const callerDestination = options.destination === undefined
    ? await selectPreviewDownloadDestination(options.suggestedName)
    : options.destination;
  const nativeBlobSink = callerDestination == null && isNative() && canUseNativeFileShare()
    ? createNativeBlobDownloadSink()
    : null;
  const destination = callerDestination ?? nativeBlobSink?.destination ?? null;
  if (preferR2Requested && !externalRelayOrigin && !companionAccountUserId && isServerR2RelayEnabled()) {
    r2FallbackAttempted = true;
    const prep = await tryPrepareR2();
    if (prep.status === 'ready') {
      if (await runR2Download(prep.url, callerDestination)) {
        return;
      }
      skipDirectForR2 = true;
    } else if (prep.status === 'failed') {
      skipDirectForR2 = true;
    }
  }
  const runBrowserDownloadFallback = async () => {
    if (companionAccountUserId) {
      throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
    }
    if (!r2FallbackAttempted && !externalRelayOrigin && isServerR2RelayEnabled()) {
      r2FallbackAttempted = true;
      const prep = await tryPrepareR2();
      if (prep.status === 'ready') {
        options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
        await handoffR2Download(prep.url, options.signal);
        return;
      }
    }
    if (!externalRelayOrigin && !isServerHttpFileRelayEnabled()) {
      throw new ApiError(403, httpFileRelayDisabledBody());
    }
    options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.BROWSER);
    await (options.httpFallback ?? (() => downloadAttachment(
      options.serverId,
      options.previewHandle,
      options.sessionName,
      options.signal,
      { skipR2Fallback: true, ...(externalRelayOrigin ? { externalRelayOrigin } : {}) },
    )))();
  };
  if (!destination) {
    // No File System Access API means no safe streaming sink.  Keep the
    // established HTTP browser download as the only fallback and do not start
    // an unbounded Blob/direct transfer.
    await runBrowserDownloadFallback();
    return;
  }
  const resumeStorageKey = downloadResumeStorageKey(options);
  const storedResume = readDownloadResumeState(resumeStorageKey);
  const destinationBytes = await committedDestinationBytes(destination);
  const initialResume = storedResume && destinationBytes === storedResume.committedBytes
    ? storedResume
    : null;
  if (storedResume && !initialResume) clearDownloadResumeState(resumeStorageKey);
  const runHttpToDestination = async (resumeFromBytes: number, emitFallingBack: boolean): Promise<void> => {
    if (companionAccountUserId) {
      throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
    }
    if (!externalRelayOrigin && !isServerHttpFileRelayEnabled()) {
      throw new ApiError(403, httpFileRelayDisabledBody());
    }
    let writer: FileSystemWritableFileStreamLike;
    try {
      writer = await createPreviewWriter(destination, resumeFromBytes);
    } catch (error) {
      if (companionAccountUserId) {
        clearDownloadResumeState(resumeStorageKey);
        throw error;
      }
      if (isBrowserDownloadFallbackEligible(error, nativeBlobSink, options.signal, destination)) {
        clearDownloadResumeState(resumeStorageKey);
        await runBrowserDownloadFallback();
        return;
      }
      throw error;
    }
    let httpProgress: FileDownloadProgress | null = null;
    try {
      if (emitFallingBack) options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.FALLING_BACK);
      else options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.HTTP);
      let httpStarted = !emitFallingBack;
      await streamAttachmentDownloadToWritable(
        options.serverId,
        options.previewHandle,
        writer,
        options.sessionName,
        options.signal,
        (progress) => {
          httpProgress = progress;
          if (!httpStarted) {
            httpStarted = true;
            options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.HTTP);
          }
          options.onProgress?.(progress);
        },
        resumeFromBytes,
        externalRelayOrigin ? { externalRelayOrigin } : undefined,
      );
      await writer.close();
      clearDownloadResumeState(resumeStorageKey);
    } catch (error) {
      const durableProgress = httpProgress as FileDownloadProgress | null;
      if (shouldCommitInterruptedHttpPrefix(error, options.signal, durableProgress, resumeFromBytes)) {
        try {
          await writer.close();
          writeDownloadResumeState(resumeStorageKey, durableProgress!.loadedBytes, durableProgress!.totalBytes!);
        } catch {
          await writer.abort(error).catch(() => undefined);
        }
      } else {
        await writer.abort(error).catch(() => undefined);
      }
      if (isBrowserDownloadFallbackEligible(error, nativeBlobSink, options.signal, destination)) {
        clearDownloadResumeState(resumeStorageKey);
        await runBrowserDownloadFallback();
        return;
      }
      throw error;
    }
    if (nativeBlobSink) {
      await presentNativeDownloadedBlob({
        blob: nativeBlobSink.takeCompletedBlob(),
        suggestedName: options.suggestedName,
        onSaveReady: options.onSaveReady,
      });
    }
  };
  if (!skipDirectForR2 && supportsPreviewDownload(options.ws)) {
    options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.CONNECTING);
    const { lease, release } = acquireLease(options.ws, options.serverId);
    try {
      const operationId = crypto.randomUUID();
      await retryDirect<OperationSuccess>(lease, async (attempt) => ({
        kind: 'download',
        previewHandle: options.previewHandle,
        operationId,
        sessionName: options.sessionName,
        writer: await createPreviewWriter(
          destination,
          attempt > 1 ? await committedDestinationBytes(destination) : (initialResume?.committedBytes ?? 0),
        ),
        onDurableProgress: (committedBytes, totalBytes) => {
          writeDownloadResumeState(resumeStorageKey, committedBytes, totalBytes);
        },
        onProgress: options.onProgress,
        onMode: options.onMode,
        onConnected: () => options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.DIRECT),
        signal: options.signal,
      }), options.signal, initialResume ? {
        resumeFromBytes: initialResume.committedBytes,
        expectedDownloadBytes: initialResume.totalBytes,
      } : undefined);
      clearDownloadResumeState(resumeStorageKey);
      recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.DIRECT_SUCCESS, {
        direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
        route: await selectedPeerRoute(lease.peer),
      });
    } catch (error) {
      if (companionAccountUserId) {
        clearDownloadResumeState(resumeStorageKey);
        throw error;
      }
      if (isBrowserDownloadFallbackEligible(error, nativeBlobSink, options.signal, destination)) {
        clearDownloadResumeState(resumeStorageKey);
        await runBrowserDownloadFallback();
        return;
      }
      if (isTerminalDirectFailure(error)) {
        clearDownloadResumeState(resumeStorageKey);
        throw error;
      }
      if (!r2FallbackAttempted && !externalRelayOrigin && isServerR2RelayEnabled()) {
        r2FallbackAttempted = true;
        options.onMode?.(FILE_DOWNLOAD_TRANSPORT_MODE.FALLING_BACK);
        const prep = await tryPrepareR2();
        if (prep.status === 'ready' && await runR2Download(prep.url, callerDestination)) {
          clearDownloadResumeState(resumeStorageKey);
          return;
        }
      }
      // Exactly one HTTP fallback after the full direct budget. It reuses the
      // same destination: desktop keeps streaming to its approved file handle,
      // while mobile rebuilds only the completed fallback payload for sharing.
      const resumeFromBytes = await committedDestinationBytes(destination);
      await runHttpToDestination(resumeFromBytes, true);
      return;
    } finally {
      release();
    }
    if (nativeBlobSink) {
      await presentNativeDownloadedBlob({
        blob: nativeBlobSink.takeCompletedBlob(),
        suggestedName: options.suggestedName,
        onSaveReady: options.onSaveReady,
      });
    }
    return;
  }
  if (companionAccountUserId) {
    throw directError(DIRECT_FILE_TRANSFER_ERROR.INTERNAL_ERROR, false, 'account_scope_relay_unavailable');
  }
  if (!r2FallbackAttempted && !externalRelayOrigin && isServerR2RelayEnabled()) {
    r2FallbackAttempted = true;
    const prep = await tryPrepareR2();
    if (prep.status === 'ready' && await runR2Download(prep.url, callerDestination)) {
      clearDownloadResumeState(resumeStorageKey);
      return;
    }
  }
  const resumeFromBytes = initialResume?.committedBytes ?? 0;
  await runHttpToDestination(resumeFromBytes, false);
}

export interface SessionIdentityDirectResult {
  content: string;
}

/**
 * Session identity SET over the direct v2 lease (phase 2): reuses
 * `uploadFileDirect` completely unchanged -- content is a Blob-backed `File`
 * (pure in-memory, never touches disk), and its name carries the identity
 * handle the daemon decodes (see `encodeSessionIdentityDirectHandle`). The
 * daemon's reply is a synthetic AttachmentRef (see finishIdentityUpload in
 * the worker); `id` is the new contentHash and `originalName` is the new
 * revision -- both read back here and never surfaced to the caller as a
 * real attachment.
 */
export async function setSessionIdentityDirect(
  ws: WsClient, serverId: string, scope: 'project' | 'session', scopeKey: string, content: string, sessionName: string,
): Promise<{ contentHash: string; revision: number; updatedAt: number }> {
  const handle = encodeSessionIdentityDirectHandle(scope, scopeKey);
  const file = new File([content], handle, { type: 'text/plain' });
  const clientUploadId = crypto.randomUUID().replace(/-/g, '');
  const result = await uploadFileDirect(ws, file, clientUploadId, undefined, undefined, undefined, sessionName, serverId);
  const revision = Number(result.attachment.originalName);
  const updatedAt = Date.parse(result.attachment.createdAt);
  return {
    contentHash: result.attachment.id,
    revision: Number.isFinite(revision) && revision > 0 ? revision : 1,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : Date.now(),
  };
}

/**
 * Session identity GET over the direct v2 lease (phase 2): reuses the same
 * download operation machinery `downloadPreviewWithDirectFallback` uses,
 * with the in-memory blob sink (`createNativeBlobDownloadSink`, already
 * used for mobile WebViews without File System Access) as the destination
 * instead of a real file -- content never touches disk on this end either.
 * One bounded attempt only (see `setSessionIdentityDirect`'s sibling note):
 * the caller falls back to the WS-relayed HTTP path on any rejection.
 */
/**
 * A minimal in-memory `FileSystemWritableFileStreamLike` (the same shape
 * `createNativeBlobDownloadSink`'s writer implements), decoded directly via
 * `TextDecoder` rather than through a `Blob` -- identity content is
 * decoded text, not a downloadable file, and `Blob.text()`/`arrayBuffer()`
 * are not universally available (notably: not in this project's jsdom test
 * environment), so this avoids depending on them for something that was
 * never going to be saved to disk anyway.
 */
function createInMemoryTextSink(): { destination: DirectPreviewDownloadDestination; takeContent(): string } {
  let committed = new Uint8Array(0);
  return {
    destination: {
      handle: {
        async createWritable() {
          let working = new Uint8Array(0);
          let position = 0;
          let settled = false;
          return {
            async write(data) {
              if (settled) throw new Error('download_writer_closed');
              const bytes = data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              const required = position + bytes.byteLength;
              if (required > working.byteLength) {
                const expanded = new Uint8Array(required);
                expanded.set(working);
                working = expanded;
              }
              working.set(bytes, position);
              position = required;
            },
            async close() {
              if (settled) throw new Error('download_writer_closed');
              settled = true;
              committed = working;
            },
            async abort() {
              settled = true;
              working = new Uint8Array(0);
            },
          };
        },
      },
    },
    takeContent() {
      return new TextDecoder('utf-8').decode(committed);
    },
  };
}

export async function getSessionIdentityDirect(
  ws: WsClient, serverId: string, scope: 'project' | 'session', scopeKey: string, sessionName: string,
): Promise<SessionIdentityDirectResult> {
  if (!supportsPreviewDownload(ws)) throw directError(DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
  const { lease, release } = acquireLease(ws, serverId);
  try {
    const sink = createInMemoryTextSink();
    const operationId = crypto.randomUUID();
    await retryDirect<OperationSuccess>(lease, async () => ({
      kind: 'download',
      previewHandle: encodeSessionIdentityDirectHandle(scope, scopeKey),
      sessionName,
      operationId,
      writer: await createPreviewWriter(sink.destination, 0),
    }), undefined);
    // retryDirect alone does not record this -- downloadPreviewWithDirectFallback
    // (the higher-level caller we're bypassing) is what normally does, so this
    // path records it itself.
    recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.ROUTE, {
      direction: DIRECT_FILE_TRANSFER_DIRECTION.DOWNLOAD,
      route: await selectedPeerRoute(lease.peer),
    });
    return { content: sink.takeContent() };
  } finally {
    release();
  }
}

export function isDirectFileTransferStaleHandleError(error: unknown): boolean {
  return error instanceof DirectFileTransferFailure
    && (error.code === DIRECT_FILE_TRANSFER_ERROR.PREVIEW_HANDLE_INVALID
      || error.code === DIRECT_FILE_TRANSFER_ERROR.OPERATION_NOT_FOUND);
}

function sendBootstrapHealthProbe(
  lease: Lease,
  channel: RTCDataChannel,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<DirectConnectivityProbeResult> {
  if (!lease.leaseId || !lease.leaseGeneration || !lease.daemonGeneration) {
    return Promise.reject(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
  }
  const nonce = crypto.randomUUID();
  const started = performance.now();
  return new Promise<DirectConnectivityProbeResult>((resolve, reject) => {
    // Only `waitForChannelOpen` above used to observe cancellation. Once the
    // channel was open this wait could settle on a pong or on timeoutMs
    // and nothing else -- so a worker recycle DURING the probe left the peer
    // dead while this promise kept `lease.warming` owned for the full 8s, long
    // past the window LEASE_LOST exists to close. The peer is gone; there is
    // nothing to wait for.
    if (signal.aborted) return reject(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
    let settled = false;
    const timer = setTimeout(() => done(directError(DIRECT_FILE_TRANSFER_ERROR.NO_PROGRESS_TIMEOUT)), timeoutMs);
    const onAbort = () => done(directError(DIRECT_FILE_TRANSFER_ERROR.LEASE_EXPIRED));
    const onClosed = () => done(directError(DIRECT_FILE_TRANSFER_ERROR.CHANNEL_CLOSED));
    const done = (error?: unknown, value?: DirectConnectivityProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.removeEventListener('message', onMessage);
      channel.removeEventListener('close', onClosed);
      channel.removeEventListener('error', onClosed);
      signal.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value!);
    };
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return;
      let raw: unknown;
      try { raw = JSON.parse(event.data); } catch { raw = null; }
      const parsed = validateDirectFileTransferDataMessage(raw);
      if (!parsed.ok || parsed.value.type !== DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PONG || parsed.value.nonce !== nonce) return;
      lease.lastDataProofAt = Date.now();
      done(undefined, {
        route: classifyDirectConnectivityRoute(parsed.value.localCandidate, parsed.value.remoteCandidate),
        rttMs: Math.max(0, performance.now() - started),
        localCandidate: parsed.value.localCandidate,
        remoteCandidate: parsed.value.remoteCandidate,
      });
    };
    channel.addEventListener('message', onMessage);
    channel.addEventListener('close', onClosed);
    channel.addEventListener('error', onClosed);
    signal.addEventListener('abort', onAbort, { once: true });
    sendData(channel, {
      type: DIRECT_FILE_TRANSFER_DATA_MSG.HEALTH_PROBE,
      protocolVersion: DIRECT_FILE_TRANSFER_PROTOCOL_VERSION,
      serverId: lease.serverId,
      browserTabId: lease.browserTabId,
      leaseId: lease.leaseId!,
      leaseGeneration: lease.leaseGeneration!,
      daemonGeneration: lease.daemonGeneration!,
      nonce,
    });
  });
}

async function probeLeasePeer(
  lease: Lease,
  onDiagnostics?: (diagnostics: DirectConnectivityProbeDiagnostics) => void,
): Promise<DirectConnectivityProbeResult> {
  const peer = lease.peer;
  if (!peer || !lease.leaseId || !lease.leaseGeneration || !lease.daemonGeneration) {
    throw directError(DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
  }
  reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.VERIFYING, lease);
  // The authority-free bootstrap is the lease's single bounded health
  // channel. Creating and closing a new native DataChannel for every probe
  // forced the isolated child to retire native wrappers and recycle its whole
  // generation after an otherwise successful diagnostic. The browser then
  // retained a seemingly-connected association to the retired child and the
  // next offer/ICE exchange could never converge.
  const channel = lease.bootstrapChannel;
  if (!channel) throw directError(DIRECT_FILE_TRANSFER_ERROR.CONNECTION_FAILED);
  // Captured once: invalidateLeaseControl REPLACES the controller, so reading
  // lease.controlAbort later would watch the successor's signal and never see
  // this probe's own cancellation.
  const signal = lease.controlAbort.signal;
  await waitForChannelOpen(channel, peer, signal);
  return sendBootstrapHealthProbe(lease, channel, signal, DIRECT_FILE_TRANSFER_LIMITS.PROBE_TIMEOUT_MS);
}

/**
 * The legacy v1 connectivity probe was intentionally removed. A v2 health
 * probe establishes or reuses an inert lease only after the user opens the
 * diagnostics view; it never carries file authority or falls back to v1.
 */
export async function probeDirectConnectivity(
  ws: WsClient,
  onDiagnostics?: (diagnostics: DirectConnectivityProbeDiagnostics) => void,
  serverId?: string,
): Promise<DirectConnectivityProbeResult> {
  if (!serverId || !supportsLease(ws)) throw directError(DIRECT_FILE_TRANSFER_ERROR.CAPABILITY_UNAVAILABLE, false);
  const { lease, release } = acquireLease(ws, serverId);
  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 1) await wait(retryDelay(attempt - 1));
      const probeControlEpoch = lease.controlEpoch;
      try {
        await ensureLease(lease, onDiagnostics);
        const result = await probeLeasePeer(lease, onDiagnostics);
        reportProbeStage(onDiagnostics, DIRECT_CONNECTIVITY_PROBE_STAGE.COMPLETE, lease);
        recordDirectFileTransferMetric(DIRECT_FILE_TRANSFER_CLIENT_METRIC.ROUTE, { route: result.route });
        if (result.route === DIRECT_CONNECTIVITY_ROUTE.RELAY) {
          if (lease.active.size === 0) clearLeaseBinding(lease);
          setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.RELAY);
        } else {
          setConnectionStatus(lease, DIRECT_FILE_CONNECTION_STATUS.DIRECT);
        }
        return result;
      } catch (error) {
        lastError = error;
        const childRecovering = error instanceof DirectFileTransferFailure
          && error.retryable
          && error.message === 'direct_runtime_child_recovering';
        const retryChild = childRecovering && attempt < DIRECT_FILE_TRANSFER_LIMITS.MAX_ATTEMPTS;
        // The replacement child owns no state from the retired process. A
        // retry against the old lease identity can only receive LEASE_EXPIRED;
        // retire both halves now so the next bounded attempt sends a fresh
        // LEASE_INIT/PREPARE before emitting another offer.
        if (retryChild && lease.active.size === 0 && lease.controlEpoch === probeControlEpoch) {
          clearLeaseBinding(lease);
          continue;
        }
        // A failed explicit probe is itself proof that this idle peer should
        // not be offered to the next transfer. Drop only the peer (not the
        // resumable lease), so Refresh or the next upload renegotiates without
        // requiring an app restart. Active transfers retain their peer.
        if (error instanceof DirectFileTransferFailure && error.retryable
          && lease.active.size === 0 && lease.controlEpoch === probeControlEpoch) {
          closePeer(lease);
        }
        throw error;
      }
    }
    throw lastError;
  } finally {
    release();
  }
}
