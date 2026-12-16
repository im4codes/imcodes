import {
  R2_RELAY_API,
  R2_RELAY_ERROR,
  R2_RELAY_LIMITS,
  R2_RELAY_PHASE,
  R2_RELAY_UPLOAD_MODE,
  expectedR2PartSize,
  type R2MultipartPartSpec,
  type R2RelayCommitStreamEvent,
  type R2RelayPartUrlsResponse,
  type R2RelayUploadStageResponse,
} from '@shared/r2-relay.js';
import { FS_GENERIC_ERROR_CODES } from '@shared/fs-error-codes.js';
import { getStagedFileIdentity, materializeBlob } from './util/blob-materialize.js';

const R2_RESUME_STORAGE_PREFIX = 'imcodes.r2-upload:';
const R2_RESUME_MAX_ENTRIES = 64;
const PART_URL_PREFETCH_BATCH = 8;
const DEFAULT_RETRY_BASE_MS = 500;
const DEFAULT_RETRY_MAX_MS = 15_000;

interface SavedR2UploadEntry {
  uploadId: string;
  updatedAt: number;
}

export interface R2UploadHttpError extends Error {
  status: number;
}

export interface R2ResumableUploadDeps {
  rawFetch: (path: string, init: RequestInit) => Promise<Response>;
  withSessionName: (path: string, sessionName?: string) => string;
  createError: (status: number, message: string) => Error & { status: number };
  isRetryableError: (error: unknown, signal?: AbortSignal) => boolean;
  runWithLifecycleRecovery: <T>(signal: AbortSignal | undefined, run: () => Promise<T>) => Promise<T>;
  getExpectedUserId: () => string | null;
  partStallTimeoutMs?: number;
  fetchTimeoutMs?: number;
  commitStallTimeoutMs?: number;
  retryBaseDelayMs?: number;
}

export type R2UploadPhase = 'staging' | 'uploading' | 'committing';

export interface R2ResumableUploadParams {
  serverId: string;
  file: File;
  onProgress?: (pct: number) => void;
  onPhase?: (phase: R2UploadPhase) => void;
  clientUploadId?: string;
  signal?: AbortSignal;
  sessionName?: string;
  destinationDirectory?: string;
  deps: R2ResumableUploadDeps;
}

class IncompletePartsError extends Error {
  constructor(readonly missingParts: number[]) {
    super(R2_RELAY_ERROR.INCOMPLETE);
    this.name = 'IncompletePartsError';
  }
}

function stableHash(parts: Array<string | number>): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const input = parts.join('\x1f');
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function makeResumeStorageKey(
  userId: string | null,
  serverId: string,
  sessionName: string | undefined,
  file: File,
  clientUploadId: string | undefined,
): string {
  const stagedIdentity = getStagedFileIdentity(file);
  return `${R2_RESUME_STORAGE_PREFIX}${stableHash([
    userId ?? '',
    serverId,
    sessionName ?? '',
    file.name,
    file.size,
    file.lastModified ?? 0,
    clientUploadId ?? '',
    ...(stagedIdentity ? [stagedIdentity] : []),
  ])}`;
}

function sweepR2ResumeStorage(now = Date.now()): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(R2_RESUME_STORAGE_PREFIX)) keys.push(k);
    }
    const active: Array<{ key: string; updatedAt: number }> = [];
    for (const k of keys) {
      try {
        const raw = localStorage.getItem(k);
        const parsed = raw ? JSON.parse(raw) as Partial<SavedR2UploadEntry> | null : null;
        if (!parsed || typeof parsed.uploadId !== 'string' || typeof parsed.updatedAt !== 'number'
          || now - parsed.updatedAt >= R2_RELAY_LIMITS.OBJECT_TTL_MS) {
          localStorage.removeItem(k);
          continue;
        }
        active.push({ key: k, updatedAt: parsed.updatedAt });
      } catch {
        localStorage.removeItem(k);
      }
    }
    if (active.length > R2_RESUME_MAX_ENTRIES) {
      active.sort((a, b) => a.updatedAt - b.updatedAt);
      for (const entry of active.slice(0, active.length - R2_RESUME_MAX_ENTRIES)) {
        localStorage.removeItem(entry.key);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function readSavedR2UploadId(storageKey: string, now = Date.now()): string | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined;
    sweepR2ResumeStorage(now);
    const raw = localStorage.getItem(storageKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<SavedR2UploadEntry> | null;
    if (!parsed || typeof parsed.uploadId !== 'string' || !parsed.uploadId
      || typeof parsed.updatedAt !== 'number' || now - parsed.updatedAt >= R2_RELAY_LIMITS.OBJECT_TTL_MS) {
      localStorage.removeItem(storageKey);
      return undefined;
    }
    return parsed.uploadId;
  } catch {
    return undefined;
  }
}

export function hasSavedR2MultipartUpload(
  userId: string | null,
  serverId: string,
  file: File,
  clientUploadId?: string,
  sessionName?: string,
): boolean {
  return file.size > R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES
    && Boolean(readSavedR2UploadId(makeResumeStorageKey(userId, serverId, sessionName, file, clientUploadId)));
}

function saveR2UploadId(storageKey: string, uploadId: string, now = Date.now()): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(storageKey, JSON.stringify({ uploadId, updatedAt: now } satisfies SavedR2UploadEntry));
    sweepR2ResumeStorage(now);
  } catch {
    // ignore storage errors
  }
}

function clearSavedR2UploadId(storageKey: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(storageKey);
  } catch {
    // ignore storage errors
  }
}

function createAbortError(): DOMException {
  return new DOMException('upload_canceled', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError();
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  throwIfAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(createAbortError());
    };
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function computeRetryDelayMs(attempt: number, baseMs: number): number {
  if (baseMs <= 0) return 0;
  const exp = Math.min(DEFAULT_RETRY_MAX_MS, baseMs * (2 ** Math.max(0, attempt - 1)));
  return Math.round(exp * (0.8 + Math.random() * 0.4));
}

function isTransientPutError(
  error: unknown,
  deps: R2ResumableUploadDeps,
  signal?: AbortSignal,
  allow403Refresh = false,
  allow500 = false,
): boolean {
  if (signal?.aborted) return false;
  if (error instanceof IncompletePartsError) return false;
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'NotReadableError')) {
    return false;
  }
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') {
    if (status === 403 && allow403Refresh) return true;
    if (status === 500 && allow500) return true;
    return status === 0 || status === 408 || status === 425 || status === 429
      || status === 502 || status === 503 || status === 504;
  }
  return deps.isRetryableError(error, signal);
}

async function runWithR2TransientRetry<T>(
  deps: R2ResumableUploadDeps,
  signal: AbortSignal | undefined,
  maxRetries: number,
  allow403Refresh: boolean,
  op: (attempt: number, previousError: unknown) => Promise<T>,
  allow500 = false,
): Promise<T> {
  const baseMs = deps.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_MS;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    throwIfAborted(signal);
    try {
      return await deps.runWithLifecycleRecovery(signal, () => op(attempt, lastErr));
    } catch (error) {
      lastErr = error;
      if (signal?.aborted) throw createAbortError();
      if (attempt > maxRetries || !isTransientPutError(error, deps, signal, allow403Refresh, allow500)) {
        throw error;
      }
      await sleepWithAbort(computeRetryDelayMs(attempt, baseMs), signal);
    }
  }
  throw lastErr;
}

function sendBlobViaXhr(
  url: string,
  body: Blob,
  signal: AbortSignal | undefined,
  stallTimeoutMs: number,
  createError: R2ResumableUploadDeps['createError'],
  onBytes: (loaded: number) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    throwIfAborted(signal);
    const xhr = new XMLHttpRequest();
    let settled = false;
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let lastLoaded = 0;

    const clearWatchdog = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const cleanup = () => {
      clearWatchdog();
      signal?.removeEventListener('abort', onExternalAbort);
    };
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const armWatchdog = () => {
      clearWatchdog();
      if (stallTimeoutMs <= 0) return;
      stallTimer = setTimeout(() => {
        stalled = true;
        try {
          xhr.abort();
        } catch {
          // ignore
        }
        finish(createError(0, 'r2_part_stalled'));
      }, stallTimeoutMs);
    };
    const onExternalAbort = () => {
      try {
        xhr.abort();
      } catch {
        // ignore
      }
      finish(createAbortError());
    };

    xhr.open('PUT', url); // no app credentials or authorization headers on the R2 request
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        // The Blob size is already known even when WebKit cannot report a
        // computable total. Actual increasing loaded bytes still mean progress.
        const loaded = Math.min(body.size, Math.max(0, event.loaded));
        if (loaded > lastLoaded) {
          lastLoaded = loaded;
          armWatchdog();
          onBytes(loaded);
        }
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onBytes(body.size);
        finish();
      } else {
        finish(createError(xhr.status, R2_RELAY_ERROR.FAILED));
      }
    };
    xhr.onerror = () => {
      finish(createError(0, R2_RELAY_ERROR.FAILED));
    };
    xhr.onabort = () => {
      if (signal?.aborted) finish(createAbortError());
      else if (stalled) finish(createError(0, 'r2_part_stalled'));
      else finish(createError(0, R2_RELAY_ERROR.FAILED));
    };

    signal?.addEventListener('abort', onExternalAbort, { once: true });
    if (signal?.aborted) {
      onExternalAbort();
      return;
    }
    armWatchdog();
    xhr.send(body);
  });
}

function uploadBlobViaXhr(
  url: string,
  body: Blob,
  signal: AbortSignal | undefined,
  stallTimeoutMs: number,
  createError: R2ResumableUploadDeps['createError'],
  onBytes: (loaded: number) => void,
): Promise<void> {
  try {
    throwIfAborted(signal);
  } catch (err) {
    return Promise.reject(err);
  }
  const maybeBlob = materializeBlob(body);
  if (maybeBlob instanceof Promise) {
    return maybeBlob.then((realBody) => {
      throwIfAborted(signal);
      return sendBlobViaXhr(url, realBody, signal, stallTimeoutMs, createError, onBytes);
    });
  }
  return sendBlobViaXhr(url, maybeBlob, signal, stallTimeoutMs, createError, onBytes);
}

/**
 * Bound the entire attempt, including its response body. Commit streams extend
 * the deadline when bytes arrive; metadata attempts use a fixed deadline.
 */
async function withR2RequestWatchdog<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  createError: R2ResumableUploadDeps['createError'],
  run: (attemptSignal: AbortSignal, onBytes: () => void) => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectAttempt!: (error: Error) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAttempt = reject; });

  const abort = (error: Error) => {
    rejectAttempt(error);
    controller.abort(error);
  };
  const onAbort = () => abort(createAbortError());
  const arm = () => {
    if (controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => abort(createError(408, R2_RELAY_ERROR.FAILED)), timeoutMs);
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    arm();
    return await Promise.race([aborted, run(controller.signal, arm)]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function consumeCommitResponse<TAttachment>(
  response: Response,
  createError: R2ResumableUploadDeps['createError'],
  onCommitProgress: (loadedBytes: number, totalBytes: number) => void,
  signal: AbortSignal,
  onBytes: () => void,
): Promise<{ ok: boolean; attachment: TAttachment }> {
  if (response.status === 409) {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { error?: string; missingParts?: unknown };
      if (parsed.error === R2_RELAY_ERROR.INCOMPLETE && Array.isArray(parsed.missingParts)) {
        const missing = parsed.missingParts.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1);
        if (missing.length > 0) throw new IncompletePartsError(missing);
      }
    } catch (err) {
      if (err instanceof IncompletePartsError) throw err;
    }
    throw createError(409, text);
  }
  if (!response.ok) {
    throw createError(response.status, await response.text());
  }
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!contentType.includes('application/x-ndjson')) {
    return await response.json() as { ok: boolean; attachment: TAttachment };
  }
  const reader = response.body?.getReader();
  if (!reader) throw createError(502, R2_RELAY_ERROR.FAILED);
  // A stalled underlying source may never settle cancel().
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder();
  let pending = '';
  let result: { ok: boolean; attachment: TAttachment } | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as R2RelayCommitStreamEvent<TAttachment>;
    if (event.phase === R2_RELAY_PHASE.ERROR) {
      if (event.error === FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN) {
        throw createError(403, FS_GENERIC_ERROR_CODES.SENSITIVE_PATH_FORBIDDEN);
      }
      throw createError(502, event.error || R2_RELAY_ERROR.FAILED);
    }
    if (event.phase === R2_RELAY_PHASE.PREPARING) {
      onCommitProgress(event.loadedBytes, event.totalBytes);
    } else if (event.phase === R2_RELAY_PHASE.DONE && event.ok && event.attachment) {
      result = { ok: true, attachment: event.attachment };
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      throwIfAborted(signal);
      if (value?.byteLength) onBytes();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop()!;
      for (const line of lines) consume(line);
      if (result) return result;
      if (pending.length > 65536) throw createError(502, R2_RELAY_ERROR.INVALID);
      if (done) {
        consume(pending);
        break;
      }
    }
    if (!result) throw createError(502, R2_RELAY_ERROR.FAILED);
    return result;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function executeResumableR2Upload<TAttachment>(
  params: R2ResumableUploadParams,
): Promise<{ ok: boolean; attachment: TAttachment } | null> {
  const { serverId, file, onProgress, onPhase, clientUploadId, signal, sessionName, destinationDirectory, deps } = params;
  throwIfAborted(signal);
  const stallTimeoutMs = deps.partStallTimeoutMs ?? R2_RELAY_LIMITS.PART_STALL_TIMEOUT_MS;
  const fetchTimeoutMs = deps.fetchTimeoutMs ?? 30_000;
  const commitStallTimeoutMs = deps.commitStallTimeoutMs ?? R2_RELAY_LIMITS.PART_STALL_TIMEOUT_MS;
  const basePath = `/api/server/${encodeURIComponent(serverId)}/${R2_RELAY_API.ROOT}/${R2_RELAY_API.UPLOADS}`;
  const stageUrl = deps.withSessionName(basePath, sessionName);
  const storageKey = makeResumeStorageKey(deps.getExpectedUserId(), serverId, sessionName, file, clientUploadId);
  const wantsMultipart = file.size > R2_RELAY_LIMITS.MULTIPART_THRESHOLD_BYTES;
  let savedResumeId = wantsMultipart ? readSavedR2UploadId(storageKey) : undefined;

  let highestPct = -1;
  const emitProgress = (pct: number) => {
    const clamped = Math.max(0, Math.min(100, pct));
    if (clamped <= highestPct) return;
    highestPct = clamped;
    onProgress?.(clamped);
  };

  const stageUpload = (resumeId?: string): Promise<R2RelayUploadStageResponse | null> =>
    runWithR2TransientRetry(deps, signal, 2, false, () =>
      withR2RequestWatchdog(signal, fetchTimeoutMs, deps.createError, async (attemptSignal) => {
        const response = await deps.rawFetch(stageUrl, {
          method: 'POST',
          signal: attemptSignal,
          body: JSON.stringify({
            filename: file.name,
            size: file.size,
            clientUploadId,
            destinationDirectory,
            ...(wantsMultipart ? { multipart: true, ...(resumeId ? { resumeUploadId: resumeId } : {}) } : {}),
          }),
        });
        throwIfAborted(attemptSignal);
        if (response.status === 204 || response.status === 404) return null;
        if (!response.ok) throw deps.createError(response.status, await response.text());
        return await response.json() as R2RelayUploadStageResponse;
      }),
    );

  const commitUpload = (uploadId: string): Promise<{ ok: boolean; attachment: TAttachment }> => {
    const commitUrl = deps.withSessionName(
      `${basePath}/${encodeURIComponent(uploadId)}/commit`,
      sessionName,
    );
    return runWithR2TransientRetry(deps, signal, 3, false, () =>
      withR2RequestWatchdog(signal, commitStallTimeoutMs, deps.createError, async (attemptSignal, onBytes) => {
        const response = await deps.rawFetch(commitUrl, {
          method: 'POST',
          signal: attemptSignal,
          headers: { Accept: 'application/x-ndjson' },
        });
        throwIfAborted(attemptSignal);
        onBytes();
        return await consumeCommitResponse<TAttachment>(response, deps.createError, (loaded, total) => {
          const pct = 50 + (loaded * 50) / Math.max(1, total);
          emitProgress(Math.min(99.9, pct));
        }, attemptSignal, onBytes);
      }),
    );
  };

  const cancelRemoteUpload = (uploadId: string) => {
    const deleteUrl = deps.withSessionName(`${basePath}/${encodeURIComponent(uploadId)}`, sessionName);
    void deps.rawFetch(deleteUrl, { method: 'DELETE', keepalive: true }).catch(() => undefined);
  };
  const cancelRemoteUploadByClient = (cid: string) => {
    const deleteUrl = deps.withSessionName(
      `${basePath}?clientUploadId=${encodeURIComponent(cid)}`,
      sessionName,
    );
    void deps.rawFetch(deleteUrl, { method: 'DELETE', keepalive: true }).catch(() => undefined);
  };

  let stage: R2RelayUploadStageResponse | null = null;
  try {
    onPhase?.('staging');
    stage = await stageUpload(savedResumeId);
    if (!stage) return null;
    throwIfAborted(signal);

    onPhase?.('uploading');
    if (stage.mode !== R2_RELAY_UPLOAD_MODE.MULTIPART) {
      let currentStage = stage;
      await runWithR2TransientRetry(deps, signal, R2_RELAY_LIMITS.PART_MAX_RETRIES, true, async (attempt, prevErr) => {
        if (attempt > 1 && (prevErr as { status?: number } | null)?.status === 403) {
          const refreshed = await stageUpload();
          if (!refreshed || refreshed.mode === R2_RELAY_UPLOAD_MODE.MULTIPART) {
            throw deps.createError(502, R2_RELAY_ERROR.FAILED);
          }
          currentStage = refreshed;
        }
        await uploadBlobViaXhr(currentStage.url, file, signal, stallTimeoutMs, deps.createError, (loaded) => {
          if (file.size > 0) emitProgress((loaded * 50) / file.size);
        });
      }, true);
      stage = currentStage;
    } else {
      const multipartStage = stage;
      saveR2UploadId(storageKey, multipartStage.id);
      const { partSize, totalParts } = multipartStage;
      const uploadedSet = new Set<number>(multipartStage.uploadedParts ?? []);
      const partBytes = new Map<number, number>();
      for (const p of uploadedSet) {
        partBytes.set(p, expectedR2PartSize(file.size, partSize, p, totalParts));
      }

      const emitMultipartProgress = () => {
        let sum = 0;
        for (const bytes of partBytes.values()) sum += bytes;
        emitProgress((sum * 50) / Math.max(1, file.size));
      };
      if (uploadedSet.size > 0) {
        emitMultipartProgress();
      }

      const fetchPartSpecs = async (partNumbers: number[], batchSignal: AbortSignal): Promise<Map<number, R2MultipartPartSpec>> => {
        const partsUrl = deps.withSessionName(
          `${basePath}/${encodeURIComponent(multipartStage.id)}/parts`,
          sessionName,
        );
        const result = await runWithR2TransientRetry(deps, batchSignal, R2_RELAY_LIMITS.PART_MAX_RETRIES, false, () =>
          withR2RequestWatchdog(batchSignal, fetchTimeoutMs, deps.createError, async (attemptSignal) => {
            const res = await deps.rawFetch(partsUrl, {
              method: 'POST',
              signal: attemptSignal,
              body: JSON.stringify({ partNumbers }),
            });
            throwIfAborted(attemptSignal);
            if (!res.ok) throw deps.createError(res.status, await res.text());
            return await res.json() as R2RelayPartUrlsResponse;
          }),
        );
        const map = new Map<number, R2MultipartPartSpec>();
        for (const spec of result.parts) map.set(spec.partNumber, spec);
        return map;
      };

      const uploadPartList = async (partNumbers: number[]): Promise<void> => {
        if (partNumbers.length === 0) return;
        const batchController = new AbortController();
        const batchSignal = batchController.signal;
        const onExternalAbort = () => batchController.abort();
        if (signal) {
          if (signal.aborted) batchController.abort();
          else signal.addEventListener('abort', onExternalAbort, { once: true });
        }

        const queue = [...partNumbers];
        const prefetched = new Map<number, R2MultipartPartSpec>();
        let prefetchPromise: Promise<void> | null = null;
        let adaptiveConcurrency: number = R2_RELAY_LIMITS.MULTIPART_CONCURRENCY;
        let failed = false;
        let firstFailure: unknown = null;

        const recordFailure = (err: unknown) => {
          if (!failed) {
            failed = true;
            firstFailure = err;
          }
          batchController.abort();
        };

        const nextPartSpec = async (forceRefreshFor?: number): Promise<R2MultipartPartSpec | null> => {
          throwIfAborted(batchSignal);
          if (forceRefreshFor !== undefined) {
            const refreshed = await fetchPartSpecs([forceRefreshFor], batchSignal);
            const spec = refreshed.get(forceRefreshFor);
            if (!spec) throw deps.createError(502, R2_RELAY_ERROR.FAILED);
            return spec;
          }
          if (failed || batchSignal.aborted) return null;
          const partNumber = queue.shift();
          if (partNumber === undefined) return null;
          if (!prefetched.has(partNumber)) {
            if (!prefetchPromise) {
              const batch = [partNumber, ...queue.slice(0, PART_URL_PREFETCH_BATCH - 1)];
              prefetchPromise = fetchPartSpecs(batch, batchSignal)
                .then((map) => {
                  for (const [k, v] of map) prefetched.set(k, v);
                })
                .finally(() => {
                  prefetchPromise = null;
                });
            }
            await prefetchPromise;
          }
          throwIfAborted(batchSignal);
          const spec = prefetched.get(partNumber);
          prefetched.delete(partNumber);
          if (spec) return spec;
          const fallback = await fetchPartSpecs([partNumber], batchSignal);
          const single = fallback.get(partNumber);
          if (!single) throw deps.createError(502, R2_RELAY_ERROR.FAILED);
          return single;
        };

        const runWorker = async (workerIndex: number): Promise<void> => {
          while (!failed && !batchSignal.aborted && queue.length > 0 && workerIndex < adaptiveConcurrency) {
            let partNumber: number | null = null;
            try {
              const initialSpec = await nextPartSpec();
              if (!initialSpec || failed || batchSignal.aborted) return;
              partNumber = initialSpec.partNumber;
              const startOffset = (partNumber - 1) * partSize;
              const endOffset = Math.min(file.size, startOffset + partSize);
              // CreateMultipartUpload sets the object type. Part PUTs need no Content-Type.
              const slice = file.slice(startOffset, endOffset);
              let currentSpec = initialSpec;
              await runWithR2TransientRetry(deps, batchSignal, R2_RELAY_LIMITS.PART_MAX_RETRIES, true, async (attempt) => {
                throwIfAborted(batchSignal);
                if (attempt > 1) {
                  adaptiveConcurrency = 1;
                  currentSpec = (await nextPartSpec(partNumber!))!;
                }
                await uploadBlobViaXhr(currentSpec.url, slice, batchSignal, stallTimeoutMs, deps.createError, (loaded) => {
                  partBytes.set(partNumber!, loaded);
                  emitMultipartProgress();
                });
              }, true);
              partBytes.set(partNumber, slice.size);
              emitMultipartProgress();
            } catch (err) {
              if (partNumber !== null) partBytes.set(partNumber, 0);
              recordFailure(err);
              return;
            }
          }
        };

        try {
          const workerCount = Math.min(R2_RELAY_LIMITS.MULTIPART_CONCURRENCY, partNumbers.length);
          await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));
        } finally {
          signal?.removeEventListener('abort', onExternalAbort);
        }

        if (signal?.aborted) throw createAbortError();
        if (failed) throw firstFailure;
      };

      if (!multipartStage.completed) {
        const missing: number[] = [];
        for (let p = 1; p <= totalParts; p++) {
          if (!uploadedSet.has(p)) missing.push(p);
        }
        await uploadPartList(missing);
      }

      emitProgress(50);

      for (let repairAttempt = 0; repairAttempt < 3; repairAttempt++) {
        try {
          onPhase?.('committing');
          const committed = await commitUpload(multipartStage.id);
          clearSavedR2UploadId(storageKey);
          emitProgress(100);
          return committed;
        } catch (err) {
          if (err instanceof IncompletePartsError && repairAttempt < 2) {
            for (const missingPart of err.missingParts) partBytes.set(missingPart, 0);
            onPhase?.('uploading');
            await uploadPartList(err.missingParts);
            continue;
          }
          if ((err as { status?: number } | null)?.status === 403 && err instanceof Error && err.message.includes(R2_RELAY_ERROR.EXPIRED)) {
            clearSavedR2UploadId(storageKey);
          }
          throw err;
        }
      }
      throw deps.createError(502, R2_RELAY_ERROR.FAILED);
    }

    emitProgress(50);
    onPhase?.('committing');
    const result = await commitUpload(stage.id);
    emitProgress(100);
    return result;
  } catch (err) {
    if (signal?.aborted && (wantsMultipart || stage?.mode === R2_RELAY_UPLOAD_MODE.MULTIPART)) {
      clearSavedR2UploadId(storageKey);
      const targetId = stage?.id ?? savedResumeId;
      if (targetId) {
        cancelRemoteUpload(targetId);
      } else if (clientUploadId) {
        cancelRemoteUploadByClient(clientUploadId);
      }
    }
    throw err;
  }
}
