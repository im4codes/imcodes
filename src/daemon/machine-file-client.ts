import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, openAsBlob } from 'node:fs';
import { link, lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  FILE_TRANSFER_LIMITS,
  FILE_TRANSFER_HTTP_HEADER,
  FILE_PATH_HANDLE_ERROR,
  FILE_TRANSFER_RESUMABLE_UPLOAD,
  FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD,
  fileTransferSourceIdentityEquals,
  formatFileTransferRangeRequest,
  parseFileTransferContentRange,
  validateAttachmentRef,
  validateFileTransferSourceIdentity,
  type AttachmentRef,
  type FileTransferIdentityInteger,
  type FileTransferSourceIdentity,
} from '../../shared/transport/file-transfer.js';
import { withPreConnectRetry, type PreConnectRetryOptions } from '../util/pre-connect-retry.js';
import { isFilePreviewPathAllowed } from './file-preview-path-policy.js';
import {
  extractHttpErrorDetailsFromObject,
  formatAllowlistedDiagnosticCode,
  MachineControlPlaneError,
  parseControlPlaneHttpError,
  sanitizeDiagnosticText,
} from './machine-exec-client.js';
import {
  MACHINE_FILE_TRANSFER_TRANSPORT,
  MACHINE_DIRECT_FILE_TRANSFER_LIMITS,
  MACHINE_DIRECT_FILE_TRANSFER_MSG,
  validateMachineDirectFetchResponse,
  validateMachineDirectUploadResponse,
  type MachineFileTransferTransport,
  type MachineDirectUploadRequest,
} from '../../shared/machine-direct-file-transfer.js';
import {
  bindMachineFetchResumeIdentity,
  discardMachineFetchResume,
  readMachineFetchResumeIdentity,
  removeMachineFetchResumeIdentity,
  startMachineDirectFetchReceiver,
  startMachineDirectSender,
} from './machine-direct-transfer.js';
import { lstatWithExactIds } from './file-transfer-handler.js';
import { tryFetchFileViaR2Relay, trySendFileViaR2Relay } from './machine-r2-relay-client.js';
import { AUTHORITY_DENIAL_HEADER, SHARED_MACHINE_AUTHORITY_HEADER, TURN_AUTHORITY_INVALIDATED_REASON } from '../../shared/shared-machine-authority.js';

const MAX_CONTROL_RESPONSE_BYTES = 64 * 1024;

interface MachineFileBaseOptions {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  targetServerId: string;
  sharedMachineAuthority?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /**
   * When `false`, strictly forbids Tier 3 IM.codes Server HTTP byte relay
   * (`/upload` and `/uploads/:id/download`). Transfers use Tier 1 direct P2P
   * and Tier 2 Cloudflare R2 presigned relay (only when enabled) and fail
   * cleanly otherwise. Defaults to `true` for explicit manual CLI/MCP tools.
   */
  allowHttpRelay?: boolean;
  /** Internal seam for bounded timeout tests; production callers use defaults. */
  timeoutPolicy?: Partial<MachineFileTransferTimeoutPolicy>;
}

export interface MachineFileTransferTimeoutPolicy {
  directControlMs: number;
  directStallMs: number;
  relayAttemptMs: number;
  relayTotalMs?: number;
  /** Backoff override for connect-phase retries of the single-shot relay calls (test seam). */
  preConnectRetry?: PreConnectRetryOptions;
}

const DEFAULT_TIMEOUT_POLICY: MachineFileTransferTimeoutPolicy = {
  directControlMs: MACHINE_DIRECT_FILE_TRANSFER_LIMITS.CONTROL_TIMEOUT_MS,
  directStallMs: MACHINE_DIRECT_FILE_TRANSFER_LIMITS.STALL_TIMEOUT_MS,
  relayAttemptMs: FILE_TRANSFER_RESUMABLE_UPLOAD.ATTEMPT_TIMEOUT_MS,
};

function resolveTimeoutPolicy(policy: Partial<MachineFileTransferTimeoutPolicy> | undefined): MachineFileTransferTimeoutPolicy {
  return { ...DEFAULT_TIMEOUT_POLICY, ...policy };
}

function createProgressDeadline(
  external: AbortSignal | undefined,
  initialMs: number,
  stallMs: number,
): { signal: AbortSignal; progress(): void; close(): void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reset = (timeoutMs: number) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new DOMException('transfer stalled', 'TimeoutError')), timeoutMs);
  };
  const close = () => { if (timer !== undefined) clearTimeout(timer); };
  controller.signal.addEventListener('abort', close, { once: true });
  reset(initialMs);
  if (external) {
    if (external.aborted) controller.abort(external.reason);
    else external.addEventListener('abort', () => controller.abort(external.reason), { once: true });
  }
  return {
    signal: external ? AbortSignal.any([external, controller.signal]) : controller.signal,
    progress: () => reset(stallMs),
    close,
  };
}

export interface SendFileToMachineOptions extends MachineFileBaseOptions {
  sourcePath: string;
  /**
   * Opt-in version-skew fallback for cross-machine attachment relays only:
   * when an older server returns HTTP 403 `{ error: "target_forbidden" }` on
   * Tier 1 `/machine-direct-upload` (before FULL daemon direct upload existed),
   * fall through to Tier 2 R2 presigned relay (which still enforces server-side
   * auth fail-closed). Authority invalidation, scoped_auth, and exec_disabled
   * always fail closed with 403. Defaults to `false`.
   */
  fallbackToR2OnDirectTargetForbidden?: boolean;
}

export interface FetchFileFromMachineOptions extends MachineFileBaseOptions {
  sourcePath: string;
  destinationPath: string;
  overwrite?: boolean;
  /** Optional known attachment id on the target machine to skip an extra handle RPC on R2 download. */
  sourceAttachmentId?: string;
}

export interface MachineFileTransferResult {
  size: number;
  attachmentId: string;
  transport: MachineFileTransferTransport;
  remotePath?: string;
  destinationPath?: string;
}

function authHeaders(sourceServerId: string, sourceToken: string, sharedMachineAuthority?: string): Record<string, string> {
  return {
    'X-Server-Id': sourceServerId,
    authorization: `Bearer ${sourceToken}`,
    ...(sharedMachineAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: sharedMachineAuthority } : {}),
  };
}

function boundedTransferSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new DOMException('transfer timed out', 'TimeoutError'));
  }, timeoutMs);
  timeoutController.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  if (!signal) return timeoutController.signal;
  if (signal.aborted) {
    clearTimeout(timer);
    return signal;
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return AbortSignal.any([signal, timeoutController.signal]);
}

async function boundedPromise<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new MachineControlPlaneError('transport', message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readBoundedJson(response: Response, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new MachineControlPlaneError('malformed', 'empty control-plane response');
  const chunks: Uint8Array[] = [];
  let total = 0;
  const read = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!signal) return reader.read();
    if (signal.aborted) throw signal.reason ?? new Error('aborted');
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        void reader.cancel().catch(() => {});
        reject(signal.reason ?? new Error('aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void reader.read().then((result) => {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      }, (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      });
    });
  };
  try {
    for (;;) {
      const { done, value } = await read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_CONTROL_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new MachineControlPlaneError('malformed', 'oversized control-plane response');
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid object');
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof MachineControlPlaneError) throw error;
    throw new MachineControlPlaneError('malformed', 'malformed control-plane response');
  }
}

export async function resolveReadableRegularFile(sourcePath: string): Promise<{
  path: string;
  size: number;
  mtimeMs: number;
  device: FileTransferIdentityInteger;
  inode: FileTransferIdentityInteger;
}> {
  const requested = resolve(sourcePath);
  let rawSnap;
  try {
    rawSnap = await lstatWithExactIds(requested);
  } catch {
    throw new MachineControlPlaneError('malformed', 'source file is unavailable');
  }
  const rawStat = rawSnap.stat;
  if (rawStat.isSymbolicLink() || !rawStat.isFile()) {
    throw new MachineControlPlaneError('malformed', 'source must be a regular file');
  }
  const canonical = await realpath(requested).catch(() => null);
  if (!canonical || !isFilePreviewPathAllowed(canonical)) {
    throw new MachineControlPlaneError('malformed', 'source path is forbidden');
  }
  // Probe actual read permission (and reject late symlink swaps) before any
  // control-plane RPC or target lookup can fire on an unreadable file.
  let probe: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const flags = (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);
    probe = await open(canonical, flags);
  } catch {
    throw new MachineControlPlaneError('malformed', 'source file is unreadable');
  } finally {
    await probe?.close().catch(() => {});
  }
  return {
    path: canonical,
    size: rawStat.size,
    mtimeMs: rawStat.mtimeMs,
    device: rawSnap.device,
    inode: rawSnap.inode,
  };
}

function hasAuthorityInvalidationHeader(res?: Pick<Response, 'headers'>): boolean {
  return res?.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
}

function httpRejectionError(prefix: string, body: unknown, resOrStatus?: number | Pick<Response, 'status' | 'headers'>): MachineControlPlaneError {
  const status = typeof resOrStatus === 'number' ? resOrStatus : resOrStatus?.status;
  const headerInvalidated = typeof resOrStatus === 'number' ? false : hasAuthorityInvalidationHeader(resOrStatus);
  const details = extractHttpErrorDetailsFromObject(body, status, headerInvalidated);
  const label = formatAllowlistedDiagnosticCode(details)
    ?? (status !== undefined ? `http_${status}` : 'file_transfer_rejected');
  return new MachineControlPlaneError('http_status', `${prefix}${label}`, details);
}

function parseAttachmentResponse(value: Record<string, unknown>, status?: number): AttachmentRef {
  if (value.ok !== true || !Object.prototype.hasOwnProperty.call(value, 'attachment')) {
    const details = extractHttpErrorDetailsFromObject(value, status);
    const label = formatAllowlistedDiagnosticCode(details)
      ?? (status !== undefined ? `http_${status}` : 'file transfer rejected');
    throw new MachineControlPlaneError(
      'http_status',
      label,
      details,
    );
  }
  const attachment = validateAttachmentRef(value.attachment);
  if (!attachment) throw new MachineControlPlaneError('malformed', 'malformed attachment response');
  return attachment;
}

function parseMachineFileSourceIdentity(
  value: Record<string, unknown>,
  attachment: AttachmentRef,
): FileTransferSourceIdentity {
  const identity = validateFileTransferSourceIdentity(value.sourceIdentity);
  if (!identity || (attachment.size !== undefined && identity.size !== attachment.size)) {
    throw new MachineControlPlaneError('malformed', 'missing or invalid machine file source identity');
  }
  return identity;
}

function transferErrorDetail(error: unknown): string {
  if (error instanceof Error && error.message) return sanitizeDiagnosticText(error.message);
  return sanitizeDiagnosticText(String(error));
}

export async function sendFileToMachine(options: SendFileToMachineOptions): Promise<MachineFileTransferResult> {
  const timeouts = resolveTimeoutPolicy(options.timeoutPolicy);
  const source = await resolveReadableRegularFile(options.sourcePath);
  const doFetch = options.fetchImpl ?? fetch;
  const clientUploadId = createHash('sha256').update(JSON.stringify([
    options.sourceServerId,
    options.targetServerId,
    source.path,
    source.size,
    source.mtimeMs,
    source.device,
    source.inode,
  ])).digest('base64url');
  // The MCP process does not own the daemon's long-lived ServerLink, so the
  // direct attempt uses a short authenticated HTTP control request while file
  // bytes stay on the routed-LAN TCP socket.
  let directFailure = 'direct setup unavailable';
  {
    const requestId = randomBytes(24).toString('base64url');
    const capability = randomBytes(32).toString('base64url');
    const requestBase: Omit<MachineDirectUploadRequest, 'candidates'> = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.REQUEST,
      requestId,
      clientUploadId,
      capability,
      originalName: basename(source.path),
      size: source.size,
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    };
    const sender = await startMachineDirectSender({
      sourcePath: source.path,
      request: requestBase,
      expectedSourceIdentity: {
        size: source.size,
        mtimeMs: source.mtimeMs,
        device: source.device,
        inode: source.inode,
      },
    }).catch((error: unknown) => {
      directFailure = `direct listener setup failed: ${transferErrorDetail(error)}`;
      return null;
    });
    if (sender) {
      const directDeadline = createProgressDeadline(options.signal, timeouts.directControlMs, timeouts.directStallMs);
      const removeProgress = sender.onProgress?.(directDeadline.progress) ?? (() => {});
      try {
        const controlSignal = directDeadline.signal;
        const response = await doFetch(
          `${options.serverUrl.replace(/\/+$/, '')}/api/server/${encodeURIComponent(options.targetServerId)}/machine-direct-upload`,
          {
            method: 'POST',
            headers: { ...authHeaders(options.sourceServerId, options.sourceToken, options.sharedMachineAuthority), 'content-type': 'application/json' },
            body: JSON.stringify({ ...requestBase, candidates: sender.candidates }),
            signal: controlSignal,
          },
        );
        if (response.status === 403) {
          const forbiddenBody = await readBoundedJson(response, controlSignal).catch(() => ({}));
          const rejection = httpRejectionError('direct upload rejected at control response: ', forbiddenBody, response);
          const canFallbackOldServer = options.fallbackToR2OnDirectTargetForbidden === true
            && rejection.details?.serverError === 'target_forbidden'
            && rejection.details?.authorityInvalidatedHeader !== true
            && (!rejection.details?.serverReason || rejection.details.serverReason === 'target_forbidden');
          if (!canFallbackOldServer) {
            throw rejection;
          }
          directFailure = 'direct upload rejected at control response: target_forbidden';
        } else {
          const body = await readBoundedJson(response, controlSignal);
          const parsed = validateMachineDirectUploadResponse(body, validateAttachmentRef);
          if (response.ok
            && parsed.ok
            && parsed.value.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.DONE
            && parsed.value.requestId === requestId) {
            await boundedPromise(
              sender.completion,
              timeouts.directStallMs,
              'direct upload completion timed out',
            );
            const attachment = parsed.value.attachment;
            return {
              size: attachment.size ?? source.size,
              attachmentId: attachment.id,
              transport: MACHINE_FILE_TRANSFER_TRANSPORT.DIRECT,
              remotePath: attachment.daemonPath,
            };
          }
          const directDetails = extractHttpErrorDetailsFromObject(body, response.status);
          directFailure = `direct upload rejected at control response: ${directDetails.serverReason ?? directDetails.serverError ?? `http_${response.status}`}`;
        }
      } catch (error) {
        if (error instanceof MachineControlPlaneError && error.kind === 'http_status' && error.details?.status === 403) {
          throw error;
        }
        directFailure = `direct upload failed during control/transfer: ${transferErrorDetail(error)}`;
      } finally {
        removeProgress();
        directDeadline.close();
        sender.close();
      }
    }
  }
  // Tier 2: Cloudflare R2 presigned relay (control-plane only; 204 means disabled).
  const allowHttpRelay = options.allowHttpRelay !== false;
  let r2Failure = 'r2 relay skipped';
  const r2Outcome = await trySendFileViaR2Relay({
    auth: {
      serverUrl: options.serverUrl,
      sourceServerId: options.sourceServerId,
      sourceToken: options.sourceToken,
      targetServerId: options.targetServerId,
      sharedMachineAuthority: options.sharedMachineAuthority,
      fetchImpl: doFetch,
      signal: options.signal,
      timeoutMs: timeouts.relayAttemptMs,
    },
    sourcePath: source.path,
    filename: basename(source.path),
    size: source.size,
    clientUploadId,
  });
  if (r2Outcome.kind === 'ok') {
    return r2Outcome.result;
  }
  r2Failure = r2Outcome.kind === 'disabled' ? 'r2 relay disabled' : r2Outcome.reason;
  if (!allowHttpRelay) {
    throw new MachineControlPlaneError(
      'transport',
      `${directFailure}; ${r2Failure}; http_relay_disabled`,
    );
  }
  if (source.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
    throw new MachineControlPlaneError('malformed', 'source file is too large for Server relay fallback');
  }
  const sourceBlob = await openAsBlob(source.path);
  const relayDeadline = timeouts.relayTotalMs === undefined ? undefined : Date.now() + timeouts.relayTotalMs;
  let committedBytes = 0;
  let attachment: AttachmentRef | null = null;
  let lastRelayFailure: string | undefined;
  while (!attachment) {
    const end = Math.min(source.size, committedBytes + FILE_TRANSFER_RESUMABLE_UPLOAD.CHUNK_BYTES);
    const chunk = sourceBlob.slice(committedBytes, end, sourceBlob.type);
    let response: Response | null = null;
    let body: Record<string, unknown> | null = null;
    lastRelayFailure = undefined;
    for (let attempt = 0; attempt <= FILE_TRANSFER_RESUMABLE_UPLOAD.MAX_ATTEMPTS_WITHOUT_PROGRESS; attempt += 1) {
      const remainingRelayMs = relayDeadline === undefined ? Number.POSITIVE_INFINITY : relayDeadline - Date.now();
      if (remainingRelayMs <= 0) {
        lastRelayFailure = 'relay upload total timeout';
        break;
      }
      const form = new FormData();
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.FILE, chunk, basename(source.path));
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.CLIENT_UPLOAD_ID, clientUploadId);
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.OFFSET, String(committedBytes));
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.TOTAL_SIZE, String(source.size));
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.ORIGINAL_NAME, basename(source.path));
      form.append(FILE_TRANSFER_RESUMABLE_UPLOAD_FIELD.LAST_MODIFIED, String(Math.trunc(source.mtimeMs)));
      try {
        const relaySignal = boundedTransferSignal(
          options.signal,
              Math.min(timeouts.relayAttemptMs, remainingRelayMs),
        );
        response = await doFetch(
          `${options.serverUrl.replace(/\/+$/, '')}/api/server/${encodeURIComponent(options.targetServerId)}/upload`,
          {
            method: 'POST',
            headers: authHeaders(options.sourceServerId, options.sourceToken, options.sharedMachineAuthority),
            body: form,
            signal: relaySignal,
          },
        );
        body = await readBoundedJson(response, relaySignal);
        if (response.ok || response.status === 409) break;
        if (![408, 425, 429].includes(response.status) && response.status < 500) break;
      } catch (error) {
        response = null;
        body = null;
        lastRelayFailure = transferErrorDetail(error);
      }
      if (attempt < FILE_TRANSFER_RESUMABLE_UPLOAD.MAX_ATTEMPTS_WITHOUT_PROGRESS) {
        const remainingRelayMs = relayDeadline === undefined
          ? Number.POSITIVE_INFINITY
          : Math.max(0, relayDeadline - Date.now());
        const delay = Math.min(
          FILE_TRANSFER_RESUMABLE_UPLOAD.RETRY_BACKOFF_MS[Math.min(attempt, FILE_TRANSFER_RESUMABLE_UPLOAD.RETRY_BACKOFF_MS.length - 1)],
          remainingRelayMs,
        );
        if (delay > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
      }
    }
    if (!response || !body) {
      throw new MachineControlPlaneError(
        'transport',
        `${directFailure}; relay upload stalled at ${committedBytes}/${source.size} bytes: ${lastRelayFailure ?? 'no response'}`,
      );
    }
    if (!response.ok) {
      const receiverOffset = typeof body.committedBytes === 'number' ? body.committedBytes : -1;
      if (response.status === 409 && Number.isSafeInteger(receiverOffset)
        && receiverOffset >= 0 && receiverOffset <= source.size && receiverOffset !== committedBytes) {
        committedBytes = receiverOffset;
        continue;
      }
      throw httpRejectionError(
        `${directFailure}; relay upload rejected at ${committedBytes}/${source.size} bytes: `,
        body,
        response,
      );
    }
    if (body.complete === false) {
      const receiverOffset = body.committedBytes;
      if (typeof receiverOffset !== 'number' || !Number.isSafeInteger(receiverOffset)
        || receiverOffset <= committedBytes || receiverOffset > source.size) {
        throw new MachineControlPlaneError('malformed', 'invalid resumable upload offset');
      }
      committedBytes = receiverOffset;
      continue;
    }
    attachment = parseAttachmentResponse(body, response.status);
  }
  if (!attachment) throw new MachineControlPlaneError('malformed', 'missing upload attachment');
  return {
    size: attachment.size ?? source.size,
    attachmentId: attachment.id,
    transport: MACHINE_FILE_TRANSFER_TRANSPORT.RELAY,
    remotePath: attachment.daemonPath,
  };
}

async function prepareDestination(destinationPath: string, overwrite: boolean): Promise<{ destination: string; temp: string }> {
  const destination = resolve(destinationPath);
  const parent = await realpath(dirname(destination)).catch(() => null);
  if (!parent || !isFilePreviewPathAllowed(parent)) {
    throw new MachineControlPlaneError('malformed', 'destination directory is unavailable or forbidden');
  }
  const existing = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing && (!overwrite || existing.isDirectory() || existing.isSymbolicLink())) {
    throw new MachineControlPlaneError('malformed', existing.isDirectory() || existing.isSymbolicLink()
      ? 'destination must be a regular file path'
      : 'destination already exists');
  }
  return {
    destination,
    // The destination path is already the caller's explicit authority. A
    // deterministic sibling partial survives process retries without granting
    // access to any additional path.
    temp: join(parent, `.${basename(destination)}.imcodes-resume.part`),
  };
}

async function commitDownloadedFile(temp: string, destination: string, overwrite: boolean): Promise<void> {
  if (overwrite) {
    // Never unlink first: if the platform cannot atomically replace the target,
    // fail and preserve the original destination rather than exposing a gap.
    await rename(temp, destination);
    return;
  }
  // Hard-linking a sibling temp file gives no-overwrite semantics even if a
  // destination appears after validation. The temp and destination share a FS.
  await link(temp, destination);
  await unlink(temp);
}

export async function fetchFileFromMachine(options: FetchFileFromMachineOptions): Promise<MachineFileTransferResult> {
  const timeouts = resolveTimeoutPolicy(options.timeoutPolicy);
  const doFetch = options.fetchImpl ?? fetch;
  const base = options.serverUrl.replace(/\/+$/, '');
  const headers = authHeaders(options.sourceServerId, options.sourceToken, options.sharedMachineAuthority);
  const prepared = await prepareDestination(options.destinationPath, options.overwrite === true);
  let directFailure = 'direct setup unavailable';

  {
    const directDeadline = createProgressDeadline(options.signal, timeouts.directControlMs, timeouts.directStallMs);
    const requestId = randomBytes(24).toString('base64url');
    const requestBase = {
      type: MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_REQUEST,
      requestId,
      capability: randomBytes(32).toString('base64url'),
      expiresAt: Date.now() + MACHINE_DIRECT_FILE_TRANSFER_LIMITS.AUTHORITY_TTL_MS,
    } as const;
    const receiver = await startMachineDirectFetchReceiver({
      tempPath: prepared.temp,
      request: requestBase,
      onProgress: directDeadline.progress,
    }).catch((error: unknown) => {
      directFailure = `direct receiver setup failed: ${transferErrorDetail(error)}`;
      return null;
    });
    if (receiver) {
      try {
        const controlSignal = directDeadline.signal;
        const response = await doFetch(`${base}/api/server/${encodeURIComponent(options.targetServerId)}/machine-direct-fetch`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ ...requestBase, sourcePath: options.sourcePath, candidates: receiver.candidates }),
          signal: controlSignal,
        });
        if (response.status === 403) {
          const forbiddenBody = await readBoundedJson(response, controlSignal).catch(() => ({}));
          throw httpRejectionError('direct fetch rejected at control response: ', forbiddenBody, response);
        }
        const body = await readBoundedJson(response, controlSignal);
        const terminal = validateMachineDirectFetchResponse(body);
        if (response.ok
          && terminal.ok
          && terminal.value.type === MACHINE_DIRECT_FILE_TRANSFER_MSG.FETCH_DONE
          && terminal.value.requestId === requestId) {
          const start = await boundedPromise(
            receiver.completion,
            timeouts.directStallMs,
            'direct fetch completion timed out',
          );
          if (start.size !== terminal.value.size) throw new MachineControlPlaneError('malformed', 'direct fetch size mismatch');
          await commitDownloadedFile(prepared.temp, prepared.destination, options.overwrite === true);
          await removeMachineFetchResumeIdentity(prepared.temp);
          return {
            size: start.size,
            attachmentId: requestId,
            transport: MACHINE_FILE_TRANSFER_TRANSPORT.DIRECT,
            destinationPath: prepared.destination,
          };
        }
        const directDetails = extractHttpErrorDetailsFromObject(body, response.status);
        directFailure = `direct fetch rejected at control response: ${directDetails.serverReason ?? directDetails.serverError ?? `http_${response.status}`}`;
      } catch (error) {
        if (error instanceof MachineControlPlaneError && error.kind === 'http_status' && error.details?.status === 403) {
          throw error;
        }
        directFailure = `direct fetch failed during control/transfer: ${transferErrorDetail(error)}`;
      } finally {
        directDeadline.close();
        receiver.close();
      }
    } else {
      directDeadline.close();
    }
  }

  const resolveRemoteFileHandle = async (): Promise<{
    attachment: AttachmentRef;
    sourceIdentity: FileTransferSourceIdentity;
  }> => {
    let handleResponse: Response;
    let handleSignal: AbortSignal;
    try {
      // Nothing is sent when the connect phase fails, so a flaky link is retried
      // here instead of failing the whole fetch. Each try gets its own signal so
      // its timeout is independent.
      ({ response: handleResponse, signal: handleSignal } = await withPreConnectRetry(async () => {
        const signal = boundedTransferSignal(options.signal, FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS);
        const response = await doFetch(`${base}/api/server/${encodeURIComponent(options.targetServerId)}/machine-file-handle`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ path: options.sourcePath }),
          signal,
        });
        return { response, signal };
      }, timeouts.preConnectRetry));
    } catch (error) {
      throw new MachineControlPlaneError('transport', `${directFailure}; relay file handle transport failed: ${transferErrorDetail(error)}`);
    }
    const handleBody = await readBoundedJson(handleResponse, handleSignal);
    if (!handleResponse.ok) {
      const details = extractHttpErrorDetailsFromObject(handleBody, handleResponse.status);
      if (details.serverError === FILE_PATH_HANDLE_ERROR.FILE_TOO_LARGE) {
        throw new MachineControlPlaneError('malformed', 'source file is too large for Server relay fallback');
      }
      throw httpRejectionError(`${directFailure}; relay file handle rejected: `, handleBody, handleResponse);
    }
    const resolvedAttachment = parseAttachmentResponse(handleBody, handleResponse.status);
    const resolvedSourceIdentity = parseMachineFileSourceIdentity(handleBody, resolvedAttachment);
    return { attachment: resolvedAttachment, sourceIdentity: resolvedSourceIdentity };
  };

  // Tier 2: Cloudflare R2 presigned relay (control-plane only; 204 means disabled).
  const allowHttpRelay = options.allowHttpRelay !== false;
  let cachedHandle: { attachment: AttachmentRef; sourceIdentity: FileTransferSourceIdentity } | null = null;
  let cachedHandleError: unknown = null;
  const r2Outcome = await tryFetchFileViaR2Relay({
    auth: {
      serverUrl: options.serverUrl,
      sourceServerId: options.sourceServerId,
      sourceToken: options.sourceToken,
      targetServerId: options.targetServerId,
      sharedMachineAuthority: options.sharedMachineAuthority,
      fetchImpl: doFetch,
      signal: options.signal,
      timeoutMs: timeouts.relayAttemptMs,
    },
    sourcePath: options.sourcePath,
    tempPath: prepared.temp,
    sourceAttachmentId: options.sourceAttachmentId,
    readHandle: async () => {
      try {
        cachedHandle = await resolveRemoteFileHandle();
        return {
          ok: true,
          attachment: cachedHandle.attachment,
          sourceIdentity: cachedHandle.sourceIdentity as unknown as Record<string, unknown>,
        };
      } catch (err) {
        cachedHandleError = err;
        if (err instanceof MachineControlPlaneError && err.kind === 'http_status' && err.details?.status === 403) {
          throw err;
        }
        if (err instanceof MachineControlPlaneError && err.kind === 'malformed') {
          throw err;
        }
        return { ok: false, reason: transferErrorDetail(err) };
      }
    },
  });
  if (r2Outcome.kind === 'ok') {
    await commitDownloadedFile(prepared.temp, prepared.destination, options.overwrite === true);
    await removeMachineFetchResumeIdentity(prepared.temp);
    return {
      size: r2Outcome.size,
      attachmentId: r2Outcome.attachmentId,
      transport: MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
      destinationPath: prepared.destination,
    };
  }
  const r2Failure = r2Outcome.kind === 'disabled' ? 'r2 relay disabled' : r2Outcome.reason;
  if (!allowHttpRelay) {
    throw new MachineControlPlaneError(
      'transport',
      `${directFailure}; ${r2Failure}; http_relay_disabled`,
    );
  }
  if (!cachedHandle && cachedHandleError) {
    throw cachedHandleError;
  }

  const { attachment, sourceIdentity } = cachedHandle ?? await resolveRemoteFileHandle();

  let file;
  try {
    const partial = await lstat(prepared.temp).catch(() => null);
    if (partial && !partial.isFile()) {
      await discardMachineFetchResume(prepared.temp);
      throw new MachineControlPlaneError('malformed', 'invalid download partial');
    }
    const storedIdentity = partial ? await readMachineFetchResumeIdentity(prepared.temp) : null;
    let resumeOffset = partial?.size ?? 0;
    if (!partial || !fileTransferSourceIdentityEquals(storedIdentity, sourceIdentity)) {
      await discardMachineFetchResume(prepared.temp);
      resumeOffset = 0;
    }
    if (attachment.size !== undefined && resumeOffset >= attachment.size) {
      // A newly minted path handle may refer to replacement bytes of the same
      // length. Without an end-to-end digest, an already-full or oversized
      // temp cannot be authenticated as this handle's prefix, so restart it
      // instead of issuing an unsatisfiable Range or committing stale bytes.
      await discardMachineFetchResume(prepared.temp);
      resumeOffset = 0;
    }
    await bindMachineFetchResumeIdentity(prepared.temp, sourceIdentity);
    const response = await withPreConnectRetry(() => doFetch(
      `${base}/api/server/${encodeURIComponent(options.targetServerId)}/uploads/${encodeURIComponent(attachment.id)}/download`,
      {
        headers: {
          ...headers,
          ...(resumeOffset > 0 ? { [FILE_TRANSFER_HTTP_HEADER.RANGE]: formatFileTransferRangeRequest(resumeOffset) } : {}),
        },
        signal: boundedTransferSignal(options.signal, FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS),
      },
    ), timeouts.preConnectRetry);
    if (!response.ok) {
      const details = await parseControlPlaneHttpError(response);
      const label = details.serverReason ?? (details.serverError && details.serverError !== 'forbidden' ? details.serverError : undefined);
      throw new MachineControlPlaneError(
        'http_status',
        `file download rejected: http_${response.status}${label ? ` (${label})` : ''}`,
        details,
      );
    }
    if (!response.body) {
      throw new MachineControlPlaneError('http_status', `file download rejected: http_${response.status}`);
    }
    if (resumeOffset > 0) {
      const range = response.status === 206
        ? parseFileTransferContentRange(response.headers.get(FILE_TRANSFER_HTTP_HEADER.CONTENT_RANGE))
        : null;
      if (!range || range.start !== resumeOffset) {
        // A rolling Server that ignores Range is safe only when the local
        // partial is discarded before consuming its whole-body response.
        resumeOffset = 0;
      }
    }
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && resumeOffset + contentLength > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
      throw new MachineControlPlaneError('malformed', 'download is too large');
    }
    file = await open(prepared.temp, resumeOffset > 0 ? 'r+' : 'w', 0o600);
    const reader = response.body.getReader();
    let size = resumeOffset;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (size + value.byteLength > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
        await reader.cancel().catch(() => {});
        throw new MachineControlPlaneError('malformed', 'download is too large');
      }
      let written = 0;
      while (written < value.byteLength) {
        const result = await file.write(value, written, value.byteLength - written, size + written);
        if (result.bytesWritten <= 0) throw new Error('write_failed');
        written += result.bytesWritten;
      }
      size += value.byteLength;
    }
    if (attachment.size !== undefined && size !== attachment.size) {
      throw new MachineControlPlaneError('malformed', 'download size mismatch');
    }
    await file.sync();
    await file.close();
    file = undefined;
    await commitDownloadedFile(prepared.temp, prepared.destination, options.overwrite === true);
    await removeMachineFetchResumeIdentity(prepared.temp);
    return {
      size,
      attachmentId: attachment.id,
      transport: MACHINE_FILE_TRANSFER_TRANSPORT.RELAY,
      destinationPath: prepared.destination,
    };
  } catch (error) {
    await file?.close().catch(() => {});
    if (error instanceof MachineControlPlaneError && error.kind === 'malformed') {
      await discardMachineFetchResume(prepared.temp);
    }
    if (error instanceof MachineControlPlaneError) throw error;
    throw new MachineControlPlaneError('transport', `${directFailure}; relay download failed during stream/commit: ${transferErrorDetail(error)}`);
  }
}
