/**
 * Daemon-to-daemon Cloudflare R2 presigned relay client (Tier 2 fallback).
 *
 * Strictly control-plane only on the IM.codes HTTP server: file bytes PUT/GET
 * directly against R2 presigned URLs without ever passing through the server.
 * A `204` response from the control plane means R2 is disabled or unsupported
 * by the target daemon; `403` fails closed immediately with no fallback.
 */
import { openAsBlob } from 'node:fs';
import { open } from 'node:fs/promises';
import {
  FILE_TRANSFER_LIMITS,
  validateAttachmentRef,
  type AttachmentRef,
} from '../../shared/transport/file-transfer.js';
import {
  MACHINE_FILE_TRANSFER_TRANSPORT,
} from '../../shared/machine-direct-file-transfer.js';
import {
  R2_RELAY_API,
  R2_RELAY_LIMITS,
  R2_RELAY_PHASE,
  R2_RELAY_UPLOAD_MODE,
  type R2MultipartPartSpec,
} from '../../shared/r2-relay.js';
import { FS_GENERIC_ERROR_CODES } from '../../shared/fs-error-codes.js';
import {
  extractHttpErrorDetailsFromObject,
  formatAllowlistedDiagnosticCode,
  MachineControlPlaneError,
  sanitizeDiagnosticText,
} from './machine-exec-client.js';
import { AUTHORITY_DENIAL_HEADER, SHARED_MACHINE_AUTHORITY_HEADER, TURN_AUTHORITY_INVALIDATED_REASON } from '../../shared/shared-machine-authority.js';

const MAX_NDJSON_LINE_BYTES = 64 * 1024;
const OPAQUE_ATTACHMENT_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

export interface R2RelayAuthParams {
  serverUrl: string;
  sourceServerId: string;
  sourceToken: string;
  targetServerId: string;
  sharedMachineAuthority?: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  timeoutMs: number;
}

export interface R2RelaySendResult {
  size: number;
  attachmentId: string;
  transport: typeof MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY;
  remotePath?: string;
}

export type R2RelaySendOutcome =
  | { kind: 'ok'; result: R2RelaySendResult }
  | { kind: 'disabled' }
  | { kind: 'failed'; reason: string };

export type R2RelayFetchOutcome =
  | { kind: 'ok'; size: number; attachmentId: string }
  | { kind: 'disabled'; handleAttachment?: AttachmentRef; handleSourceIdentity?: Record<string, unknown> }
  | { kind: 'failed'; reason: string; handleAttachment?: AttachmentRef; handleSourceIdentity?: Record<string, unknown> };

function r2AuthHeaders(params: Pick<R2RelayAuthParams, 'sourceServerId' | 'sourceToken' | 'sharedMachineAuthority'>): Record<string, string> {
  return {
    'X-Server-Id': params.sourceServerId,
    authorization: `Bearer ${params.sourceToken}`,
    ...(params.sharedMachineAuthority ? { [SHARED_MACHINE_AUTHORITY_HEADER]: params.sharedMachineAuthority } : {}),
  };
}

function makeBoundedSignal(external: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('r2 relay timed out', 'TimeoutError'));
  }, timeoutMs);
  controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  if (!external) return controller.signal;
  if (external.aborted) {
    clearTimeout(timer);
    return external;
  }
  external.addEventListener('abort', () => clearTimeout(timer), { once: true });
  return AbortSignal.any([external, controller.signal]);
}

function r2ErrorDetail(err: unknown): string {
  if (err instanceof Error && err.message) return sanitizeDiagnosticText(err.message);
  return sanitizeDiagnosticText(String(err));
}

function isForbiddenResponse(res: Response): boolean {
  return res.status === 403;
}

function isForbiddenControlError(err: unknown): boolean {
  return err instanceof MachineControlPlaneError && err.kind === 'http_status' && err.details?.status === 403;
}

function buildForbiddenError(prefix: string, body: unknown, res: Response): MachineControlPlaneError {
  const headerInvalidated = res.headers?.get?.(AUTHORITY_DENIAL_HEADER)?.trim() === TURN_AUTHORITY_INVALIDATED_REASON;
  const details = extractHttpErrorDetailsFromObject(body, res.status, headerInvalidated);
  const label = formatAllowlistedDiagnosticCode(details) ?? `http_${res.status}`;
  return new MachineControlPlaneError('http_status', `${prefix}${label}`, details);
}

async function readJsonSafe(res: Response): Promise<Record<string, unknown>> {
  const parsed = await res.json().catch(() => null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {};
}

export function isValidOpaqueAttachmentId(value: string | undefined | null): value is string {
  return typeof value === 'string' && OPAQUE_ATTACHMENT_ID_RE.test(value);
}

async function putBlobToR2(
  doFetch: typeof fetch,
  url: string,
  body: Blob,
  contentLength: number,
  signal: AbortSignal,
): Promise<Response> {
  // Never attach IM.codes auth headers to presigned R2 URLs.
  return doFetch(url, {
    method: 'PUT',
    headers: { 'content-length': String(contentLength) },
    body,
    signal,
  });
}

async function uploadMultipartPartsToR2(params: {
  auth: R2RelayAuthParams;
  base: string;
  uploadId: string;
  sourceBlob: Blob;
  size: number;
  partSize: number;
  totalParts: number;
  uploadedParts: readonly number[];
}): Promise<void> {
  const done = new Set<number>(params.uploadedParts);
  const pending: number[] = [];
  for (let p = 1; p <= params.totalParts; p += 1) {
    if (!done.has(p)) pending.push(p);
  }
  const headers = r2AuthHeaders(params.auth);
  const batchAbort = new AbortController();
  const combinedSignal = params.auth.signal
    ? AbortSignal.any([params.auth.signal, batchAbort.signal])
    : batchAbort.signal;
  let forbiddenError: MachineControlPlaneError | null = null;
  for (let i = 0; i < pending.length; i += R2_RELAY_LIMITS.MULTIPART_PART_BATCH_MAX) {
    if (forbiddenError) throw forbiddenError;
    const batch = pending.slice(i, i + R2_RELAY_LIMITS.MULTIPART_PART_BATCH_MAX);
    const partsRes = await params.auth.fetchImpl(
      `${params.base}/api/server/${encodeURIComponent(params.auth.targetServerId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/${encodeURIComponent(params.uploadId)}/parts`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ partNumbers: batch }),
        signal: makeBoundedSignal(combinedSignal, params.auth.timeoutMs),
      },
    );
    if (isForbiddenResponse(partsRes)) {
      throw buildForbiddenError('r2 relay upload parts rejected: ', await readJsonSafe(partsRes), partsRes);
    }
    if (!partsRes.ok) {
      throw new Error(`r2_parts_http_${partsRes.status}`);
    }
    const partsJson = await readJsonSafe(partsRes);
    const parts = Array.isArray(partsJson.parts) ? partsJson.parts as R2MultipartPartSpec[] : [];
    if (parts.length !== batch.length) {
      throw new Error('r2_parts_incomplete');
    }
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(R2_RELAY_LIMITS.MULTIPART_CONCURRENCY, parts.length) },
      async () => {
        for (;;) {
          if (forbiddenError) return;
          const idx = cursor++;
          if (idx >= parts.length) return;
          const part = parts[idx]!;
          const start = (part.partNumber - 1) * params.partSize;
          const end = Math.min(params.size, start + part.contentLength);
          const slice = params.sourceBlob.slice(start, end);
          let uploaded = false;
          let lastErr: unknown;
          for (let attempt = 0; attempt <= R2_RELAY_LIMITS.PART_MAX_RETRIES; attempt += 1) {
            if (forbiddenError) return;
            try {
              const putRes = await putBlobToR2(
                params.auth.fetchImpl,
                part.url,
                slice,
                part.contentLength,
                makeBoundedSignal(combinedSignal, Math.max(params.auth.timeoutMs, R2_RELAY_LIMITS.PART_STALL_TIMEOUT_MS)),
              );
              if (putRes.ok) {
                uploaded = true;
                break;
              }
              if (isForbiddenResponse(putRes)) {
                const err = buildForbiddenError('r2 relay part PUT rejected: ', {}, putRes);
                void putRes.body?.cancel?.().catch(() => {});
                forbiddenError = err;
                batchAbort.abort(err);
                throw err;
              }
              lastErr = new Error(`r2_part_put_http_${putRes.status}`);
            } catch (err) {
              if (isForbiddenControlError(err)) {
                forbiddenError = err as MachineControlPlaneError;
                batchAbort.abort(err);
                throw err;
              }
              if (forbiddenError) return;
              lastErr = err;
            }
          }
          if (!uploaded) {
            if (forbiddenError) return;
            throw lastErr instanceof Error ? lastErr : new Error('r2_part_put_failed');
          }
        }
      },
    );
    try {
      await Promise.all(workers);
    } catch (err) {
      if (forbiddenError) throw forbiddenError;
      throw err;
    }
    if (forbiddenError) throw forbiddenError;
  }
}

export async function trySendFileViaR2Relay(params: {
  auth: R2RelayAuthParams;
  sourcePath: string;
  filename: string;
  size: number;
  clientUploadId: string;
}): Promise<R2RelaySendOutcome> {
  const { auth } = params;
  const base = auth.serverUrl.replace(/\/+$/, '');
  const headers = r2AuthHeaders(auth);
  const useMultipart = params.size > R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES;

  let stageRes: Response;
  try {
    stageRes = await auth.fetchImpl(
      `${base}/api/server/${encodeURIComponent(auth.targetServerId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          filename: params.filename,
          size: params.size,
          clientUploadId: params.clientUploadId,
          ...(useMultipart ? { multipart: true } : {}),
        }),
        signal: makeBoundedSignal(auth.signal, auth.timeoutMs),
      },
    );
  } catch (err) {
    return { kind: 'failed', reason: `r2 relay stage failed: ${r2ErrorDetail(err)}` };
  }

  if (stageRes.status === 204) {
    return { kind: 'disabled' };
  }
  if (isForbiddenResponse(stageRes)) {
    throw buildForbiddenError('r2 relay upload rejected: ', await readJsonSafe(stageRes), stageRes);
  }
  if (!stageRes.ok) {
    const body = await readJsonSafe(stageRes);
    const details = extractHttpErrorDetailsFromObject(body, stageRes.status);
    return {
      kind: 'failed',
      reason: `r2 relay stage rejected: ${details.serverReason ?? details.serverError ?? `http_${stageRes.status}`}`,
    };
  }

  const stage = (await readJsonSafe(stageRes)) as Record<string, unknown>;
  if (typeof stage.id !== 'string' || !stage.id) {
    return { kind: 'failed', reason: 'r2 relay stage returned invalid id' };
  }

  try {
    const sourceBlob = await openAsBlob(params.sourcePath);
    if (stage.mode === R2_RELAY_UPLOAD_MODE.MULTIPART) {
      if (!stage.completed) {
        const partSize = typeof stage.partSize === 'number' ? stage.partSize : 0;
        const totalParts = typeof stage.totalParts === 'number' ? stage.totalParts : 0;
        if (!partSize || !totalParts) {
          return { kind: 'failed', reason: 'r2 relay multipart metadata invalid' };
        }
        await uploadMultipartPartsToR2({
          auth,
          base,
          uploadId: stage.id,
          sourceBlob,
          size: params.size,
          partSize,
          totalParts,
          uploadedParts: Array.isArray(stage.uploadedParts) ? stage.uploadedParts as number[] : [],
        });
      }
    } else {
      if (typeof stage.url !== 'string' || !stage.url) {
        return { kind: 'failed', reason: 'r2 relay stage missing upload url' };
      }
      const putRes = await putBlobToR2(
        auth.fetchImpl,
        stage.url,
        sourceBlob,
        params.size,
        makeBoundedSignal(auth.signal, Math.max(auth.timeoutMs, R2_RELAY_LIMITS.PART_STALL_TIMEOUT_MS)),
      );
      if (isForbiddenResponse(putRes)) {
        const err = buildForbiddenError('r2 relay PUT rejected: ', {}, putRes);
        void putRes.body?.cancel?.().catch(() => {});
        throw err;
      }
      if (!putRes.ok) {
        return { kind: 'failed', reason: `r2 relay PUT failed: http_${putRes.status}` };
      }
    }

    const commitRes = await auth.fetchImpl(
      `${base}/api/server/${encodeURIComponent(auth.targetServerId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}/${encodeURIComponent(stage.id)}/commit`,
      {
        method: 'POST',
        headers,
        signal: makeBoundedSignal(auth.signal, Math.max(auth.timeoutMs, R2_RELAY_LIMITS.PART_STALL_TIMEOUT_MS)),
      },
    );
    if (isForbiddenResponse(commitRes)) {
      throw buildForbiddenError('r2 relay commit rejected: ', await readJsonSafe(commitRes), commitRes);
    }
    const commitBody = await readJsonSafe(commitRes);
    if (!commitRes.ok || commitBody.ok !== true) {
      const details = extractHttpErrorDetailsFromObject(commitBody, commitRes.status);
      return {
        kind: 'failed',
        reason: `r2 relay commit rejected: ${details.serverReason ?? details.serverError ?? `http_${commitRes.status}`}`,
      };
    }
    const attachment = validateAttachmentRef(commitBody.attachment);
    if (!attachment) {
      return { kind: 'failed', reason: 'r2 relay commit returned invalid attachment' };
    }
    return {
      kind: 'ok',
      result: {
        size: attachment.size ?? params.size,
        attachmentId: attachment.id,
        transport: MACHINE_FILE_TRANSFER_TRANSPORT.R2_RELAY,
        remotePath: attachment.daemonPath,
      },
    };
  } catch (err) {
    if (isForbiddenControlError(err)) {
      throw err;
    }
    return { kind: 'failed', reason: `r2 relay upload failed: ${r2ErrorDetail(err)}` };
  }
}

async function readR2DownloadReadyUrl(res: Response): Promise<
  | { ok: true; url: string }
  | { ok: false; reason: string; forbidden?: boolean }
> {
  if (!res.body) {
    return { ok: false, reason: 'r2_download_empty_stream' };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const parseLine = (rawLine: string): { ok: true; url: string } | { ok: false; reason: string; forbidden?: boolean } | null => {
    const line = rawLine.trim();
    if (!line) return null;
    let parsed: Record<string, unknown>;
    try {
      const obj = JSON.parse(line) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      parsed = obj as Record<string, unknown>;
    } catch {
      return { ok: false, reason: 'r2_download_malformed_stream' };
    }
    if (parsed.phase === R2_RELAY_PHASE.READY && typeof parsed.url === 'string' && parsed.url) {
      return { ok: true, url: parsed.url };
    }
    if (parsed.phase === R2_RELAY_PHASE.ERROR) {
      const errCode = typeof parsed.error === 'string' && parsed.error ? parsed.error : 'r2_relay_failed';
      return {
        ok: false,
        reason: errCode,
        forbidden: errCode === 'forbidden' || errCode === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN,
      };
    }
    return null;
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      if (buf.length > MAX_NDJSON_LINE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: 'r2_download_line_too_large' };
      }
      let nl = buf.indexOf('\n');
      while (nl >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const event = parseLine(line);
        if (event) {
          await reader.cancel().catch(() => {});
          return event;
        }
        nl = buf.indexOf('\n');
      }
    }
    buf += decoder.decode();
    const tail = parseLine(buf);
    if (tail) return tail;
    return { ok: false, reason: 'r2_download_stream_ended_without_ready' };
  } catch (err) {
    return { ok: false, reason: `r2_download_stream_error: ${r2ErrorDetail(err)}` };
  }
}

async function streamR2UrlToTempFile(params: {
  fetchImpl: typeof fetch;
  url: string;
  tempPath: string;
  signal?: AbortSignal;
  timeoutMs: number;
  expectedSize?: number;
}): Promise<number> {
  // Never attach IM.codes auth headers to presigned R2 URLs.
  const res = await params.fetchImpl(params.url, {
    method: 'GET',
    signal: makeBoundedSignal(params.signal, params.timeoutMs),
  });
  if (isForbiddenResponse(res)) {
    const err = buildForbiddenError('r2 relay GET rejected: ', {}, res);
    void res.body?.cancel?.().catch(() => {});
    throw err;
  }
  if (!res.ok || !res.body) {
    throw new Error(`r2_get_http_${res.status}`);
  }
  const contentLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
    throw new MachineControlPlaneError('malformed', 'download is too large');
  }
  const file = await open(params.tempPath, 'w', 0o600);
  try {
    const reader = res.body.getReader();
    let size = 0;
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
    if (params.expectedSize !== undefined && size !== params.expectedSize) {
      throw new MachineControlPlaneError('malformed', 'download size mismatch');
    }
    await file.sync();
    return size;
  } finally {
    await file.close().catch(() => {});
  }
}

async function safeUnlinkTemp(tempPath: string): Promise<void> {
  const { unlink } = await import('node:fs/promises');
  await unlink(tempPath).catch(() => {});
}

export async function tryFetchFileViaR2Relay(params: {
  auth: R2RelayAuthParams;
  sourcePath: string;
  tempPath: string;
  sourceAttachmentId?: string;
  readHandle?: () => Promise<{ ok: true; attachment: AttachmentRef; sourceIdentity?: Record<string, unknown> } | { ok: false; reason: string }>;
}): Promise<R2RelayFetchOutcome> {
  const { auth } = params;
  const base = auth.serverUrl.replace(/\/+$/, '');
  const headers = r2AuthHeaders(auth);

  const attemptById = async (attachmentId: string, expectedSize?: number): Promise<R2RelayFetchOutcome> => {
    let res: Response;
    try {
      res = await auth.fetchImpl(
        `${base}/api/server/${encodeURIComponent(auth.targetServerId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.DOWNLOADS}/${encodeURIComponent(attachmentId)}`,
        {
          method: 'POST',
          headers,
          signal: makeBoundedSignal(auth.signal, Math.max(auth.timeoutMs, FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS)),
        },
      );
    } catch (err) {
      return { kind: 'failed', reason: `r2 relay download request failed: ${r2ErrorDetail(err)}` };
    }
    if (res.status === 204) {
      return { kind: 'disabled' };
    }
    if (isForbiddenResponse(res)) {
      throw buildForbiddenError('r2 relay download rejected: ', await readJsonSafe(res), res);
    }
    if (!res.ok) {
      const body = await readJsonSafe(res);
      const details = extractHttpErrorDetailsFromObject(body, res.status);
      return {
        kind: 'failed',
        reason: `r2 relay download rejected: ${details.serverReason ?? details.serverError ?? `http_${res.status}`}`,
      };
    }
    const ready = await readR2DownloadReadyUrl(res);
    if (!ready.ok) {
      if (ready.forbidden) {
        throw new MachineControlPlaneError('http_status', `r2 relay download rejected: ${ready.reason}`, {
          status: 403,
          serverError: ready.reason,
        });
      }
      return { kind: 'failed', reason: `r2 relay download failed: ${ready.reason}` };
    }
    try {
      const size = await streamR2UrlToTempFile({
        fetchImpl: auth.fetchImpl,
        url: ready.url,
        tempPath: params.tempPath,
        signal: auth.signal,
        timeoutMs: Math.max(auth.timeoutMs, FILE_TRANSFER_LIMITS.DOWNLOAD_TIMEOUT_MS),
        expectedSize,
      });
      return { kind: 'ok', size, attachmentId };
    } catch (err) {
      await safeUnlinkTemp(params.tempPath);
      if (isForbiddenControlError(err)) {
        throw err;
      }
      return { kind: 'failed', reason: `r2 relay GET failed: ${r2ErrorDetail(err)}` };
    }
  };

  if (isValidOpaqueAttachmentId(params.sourceAttachmentId)) {
    const directAttempt = await attemptById(params.sourceAttachmentId);
    if (directAttempt.kind === 'ok' || directAttempt.kind === 'disabled') {
      return directAttempt;
    }
  }

  if (!params.readHandle) {
    return { kind: 'failed', reason: 'r2 relay file handle resolver unavailable' };
  }
  const handle = await params.readHandle();
  if (!handle.ok) {
    return { kind: 'failed', reason: handle.reason };
  }
  const outcome = await attemptById(handle.attachment.id, handle.attachment.size);
  if (outcome.kind === 'ok') {
    return outcome;
  }
  if (outcome.kind === 'disabled') {
    return {
      kind: 'disabled',
      handleAttachment: handle.attachment,
      handleSourceIdentity: handle.sourceIdentity,
    };
  }
  return {
    kind: 'failed',
    reason: outcome.reason,
    handleAttachment: handle.attachment,
    handleSourceIdentity: handle.sourceIdentity,
  };
}
