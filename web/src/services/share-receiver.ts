import { registerPlugin, type Plugin, type PluginListenerHandle } from '@capacitor/core';
import { FS_READ_ERROR_CODES } from '@shared/fs-read-error-codes.js';
import { FILE_TRANSFER_LIMITS } from '@shared/transport/file-transfer.js';
import { isNative } from '../native.js';
import { attachStagedFileIdentity, STAGED_BLOB_MATERIALIZER, type MaterializableBlob } from '../util/blob-materialize.js';

export interface RawSharedFileItem {
  fileId?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  base64?: string;
}

export interface RawSharedPayload {
  id?: string;
  files?: RawSharedFileItem[];
  text?: string;
  error?: typeof FS_READ_ERROR_CODES.FILE_TOO_LARGE | 'read_failed' | string;
}

export interface SharedPayload {
  id: string;
  files: File[];
  text?: string;
  error?: typeof FS_READ_ERROR_CODES.FILE_TOO_LARGE | 'read_failed' | string;
}

export interface PendingSharedSessionUpload {
  id: string;
  serverId: string;
  sessionName: string;
  files: File[];
  text?: string;
  preserveAggregateView?: boolean;
  /** Target sub-session id when delivering directly to a sub-session window. */
  subSessionId?: string;
  /** Parent main session name when switching servers to reach a sub-session. */
  parentSessionName?: string;
  /** True when the target is a sub-session rather than a main session. */
  isSub?: boolean;
  /** Exact bound account scope (`null` for external relay). */
  accountUserId?: string | null;
  /** Exact external relay origin (`null` for primary relay). */
  relayOrigin?: string | null;
  /** Native capture request ID when originated by PC App screen capture. */
  requestId?: string;
  /** Abort signal cancelled when the capture request times out or is disposed. */
  signal?: AbortSignal;
  /** Returns true once the delivery request has already reached a terminal state. */
  isTerminal?: () => boolean;
  /** Progress heartbeat callback to extend sliding upload timeouts up to the hard cap. */
  onProgress?: (phase?: 'reading' | 'uploading' | 'sending', loaded?: number, total?: number) => void;
  /** Automatically send the message once all files in this upload finish uploading. */
  autoSend?: boolean;
  /** Optional completion callback for callers expecting a delivery receipt (e.g. PC App capture ack). */
  onDeliveryResult?: (result: { ok: boolean; error?: string }) => void;
}

export interface ReadSharedFileChunkResult {
  base64?: string;
  bytesRead?: number;
  eof?: boolean;
}

export interface ShareReceiverPluginContract extends Plugin {
  consumePendingShares(): Promise<{ items?: RawSharedPayload[] }>;
  readSharedFileChunk?(options: {
    fileId: string;
    offset: number;
    length: number;
  }): Promise<ReadSharedFileChunkResult>;
  releaseSharedFiles?(options: {
    fileIds: string[];
  }): Promise<{ released?: number }>;
  addListener(
    eventName: 'sharedPayload',
    listenerFunc: (payload: RawSharedPayload) => void,
  ): Promise<PluginListenerHandle>;
}

declare global {
  interface Window {
    __imcodesConsumePendingShares?: () => void;
  }
}

const ShareReceiver = registerPlugin<ShareReceiverPluginContract>('ShareReceiver');

const consumedPayloadIds = new Set<string>();
const MAX_TRACKED_PAYLOAD_IDS = 200;

function trackPayloadId(id: string): boolean {
  if (consumedPayloadIds.has(id)) return false;
  if (consumedPayloadIds.size >= MAX_TRACKED_PAYLOAD_IDS) {
    const oldest = consumedPayloadIds.values().next().value;
    if (oldest !== undefined) consumedPayloadIds.delete(oldest);
  }
  consumedPayloadIds.add(id);
  return true;
}

export function resetShareReceiverStateForTests(): void {
  consumedPayloadIds.clear();
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const commaIdx = base64.indexOf(',');
  const raw = commaIdx >= 0 && base64.slice(0, commaIdx).includes('base64')
    ? base64.slice(commaIdx + 1)
    : base64;
  const normalized = raw.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const fromBase64 = (Uint8Array as unknown as { fromBase64?: (src: string) => Uint8Array }).fromBase64;
  if (typeof fromBase64 === 'function') {
    return fromBase64(normalized);
  }
  if (typeof Buffer === 'function') {
    const buf = Buffer.from(normalized, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  if (typeof globalThis.atob === 'function') {
    const binary = globalThis.atob(normalized);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }
  throw new Error('Base64 decoder unavailable');
}

const SHARED_READ_CHUNK_BYTES = 2 * 1024 * 1024;
const STAGED_BLOB_READER = Symbol('imcodes.stagedBlobReader');

interface StagedBlobReader {
  fileId: string;
  fileSize: number;
  start: number;
  end: number;
  type: string;
  plugin: ShareReceiverPluginContract;
}

type StagedBlobLike = MaterializableBlob & {
  [STAGED_BLOB_READER]?: StagedBlobReader;
};

function createNotReadableError(message: string): Error {
  const err = new Error(message);
  err.name = 'NotReadableError';
  return err;
}

function normalizeSliceRange(size: number, start?: number, end?: number): { start: number; end: number } {
  const rawStart = start === undefined
    ? 0
    : start < 0
      ? Math.max(size + start, 0)
      : Math.min(start, size);
  const rawEnd = end === undefined
    ? size
    : end < 0
      ? Math.max(size + end, 0)
      : Math.min(end, size);
  const normStart = Math.trunc(rawStart);
  const normEnd = Math.max(normStart, Math.trunc(rawEnd));
  return { start: normStart, end: normEnd };
}

async function readStagedRangeBytes(reader: StagedBlobReader): Promise<Uint8Array> {
  const total = reader.end - reader.start;
  if (total <= 0) return new Uint8Array(0);
  const readChunk = reader.plugin.readSharedFileChunk;
  if (typeof readChunk !== 'function') {
    throw createNotReadableError('Shared file chunk reader unavailable');
  }
  const out = new Uint8Array(total);
  let cursor = 0;
  while (cursor < total) {
    const requestedLength = Math.min(SHARED_READ_CHUNK_BYTES, total - cursor);
    let res: ReadSharedFileChunkResult;
    try {
      res = await readChunk.call(reader.plugin, {
        fileId: reader.fileId,
        offset: reader.start + cursor,
        length: requestedLength,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'NotReadableError') throw err;
      throw createNotReadableError(err instanceof Error ? err.message : 'Failed to read shared file chunk');
    }
    const base64 = typeof res?.base64 === 'string' ? res.base64 : '';
    const bytes = base64 ? decodeBase64Bytes(base64) : new Uint8Array(0);
    const copyLen = Math.min(bytes.byteLength, total - cursor);
    if (copyLen <= 0) {
      throw createNotReadableError('Unexpected EOF reading staged shared file');
    }
    out.set(bytes.subarray(0, copyLen), cursor);
    cursor += copyLen;
    if (res?.eof && cursor < total) {
      throw createNotReadableError('Unexpected EOF reading staged shared file');
    }
  }
  return out;
}

function createStagedBlobSlice(reader: StagedBlobReader): Blob {
  const size = Math.max(0, reader.end - reader.start);
  const sliceObj: StagedBlobLike = {
    size,
    type: reader.type,
    [STAGED_BLOB_READER]: reader,
    [STAGED_BLOB_MATERIALIZER]: () => materializeStagedReader(reader),
    slice(start?: number, end?: number, contentType?: string): Blob {
      const bounds = normalizeSliceRange(size, start, end);
      return createStagedBlobSlice({
        fileId: reader.fileId,
        fileSize: reader.fileSize,
        start: reader.start + bounds.start,
        end: reader.start + bounds.end,
        type: contentType ?? '',
        plugin: reader.plugin,
      });
    },
    async arrayBuffer(): Promise<ArrayBuffer> {
      const bytes = await readStagedRangeBytes(reader);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    },
    async bytes(): Promise<Uint8Array<ArrayBuffer>> {
      const bytes = await readStagedRangeBytes(reader);
      return bytes as Uint8Array<ArrayBuffer>;
    },
    async text(): Promise<string> {
      const bytes = await readStagedRangeBytes(reader);
      return new TextDecoder().decode(bytes);
    },
    stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
      let cursor = reader.start;
      return new ReadableStream<Uint8Array<ArrayBuffer>>({
        async pull(controller) {
          if (cursor >= reader.end) {
            controller.close();
            return;
          }
          const nextEnd = Math.min(reader.end, cursor + SHARED_READ_CHUNK_BYTES);
          try {
            const chunk = await readStagedRangeBytes({
              ...reader,
              start: cursor,
              end: nextEnd,
            });
            cursor = nextEnd;
            controller.enqueue(chunk as Uint8Array<ArrayBuffer>);
            if (cursor >= reader.end) controller.close();
          } catch (err) {
            controller.error(err);
          }
        },
      });
    },
  };
  return sliceObj;
}

export function isStagedSharedBlob(blob: unknown): blob is Blob {
  return Boolean(blob && typeof blob === 'object' && (blob as StagedBlobLike)[STAGED_BLOB_READER]);
}

export function getStagedSharedFileId(blob: unknown): string | null {
  if (!blob || typeof blob !== 'object') return null;
  return (blob as StagedBlobLike)[STAGED_BLOB_READER]?.fileId ?? null;
}

async function materializeStagedReader(reader: StagedBlobReader): Promise<Blob> {
  const total = Math.max(0, reader.end - reader.start);
  if (total === 0) return new Blob([], { type: reader.type });
  const parts: ArrayBuffer[] = [];
  let offset = reader.start;
  while (offset < reader.end) {
    const nextEnd = Math.min(reader.end, offset + SHARED_READ_CHUNK_BYTES);
    const chunk = await readStagedRangeBytes({
      ...reader,
      start: offset,
      end: nextEnd,
    });
    parts.push(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength) as ArrayBuffer);
    offset = nextEnd;
  }
  return new Blob(parts, { type: reader.type });
}

export async function materializeBlob(blob: Blob): Promise<Blob> {
  const reader = (blob as StagedBlobLike)?.[STAGED_BLOB_READER];
  if (!reader) return blob;
  return materializeStagedReader(reader);
}

export async function releaseSharedFilesForFiles(files: readonly (Blob | null | undefined)[]): Promise<void> {
  const byPlugin = new Map<ShareReceiverPluginContract, Set<string>>();
  for (const file of files) {
    if (!file || typeof file !== 'object') continue;
    const reader = (file as StagedBlobLike)[STAGED_BLOB_READER];
    if (!reader) continue;
    let ids = byPlugin.get(reader.plugin);
    if (!ids) {
      ids = new Set<string>();
      byPlugin.set(reader.plugin, ids);
    }
    ids.add(reader.fileId);
  }
  for (const [plugin, ids] of byPlugin) {
    if (ids.size === 0 || typeof plugin.releaseSharedFiles !== 'function') continue;
    try {
      await plugin.releaseSharedFiles({ fileIds: Array.from(ids) });
    } catch {
      // Best-effort cleanup; 24h orphan sweep handles leftovers.
    }
  }
}

export function createStagedSharedFile(
  item: RawSharedFileItem,
  plugin: ShareReceiverPluginContract = ShareReceiver,
): File | null {
  if (!item || typeof item !== 'object' || typeof item.fileId !== 'string') {
    return null;
  }
  const fileId = item.fileId.trim();
  if (!fileId) return null;
  if (typeof item.size !== 'number' || !Number.isFinite(item.size) || item.size < 0 || item.size > FILE_TRANSFER_LIMITS.MAX_FILE_SIZE) {
    return null;
  }
  const name = typeof item.name === 'string' && item.name.trim()
    ? item.name.trim()
    : 'shared-file';
  const mimeType = typeof item.mimeType === 'string' && item.mimeType.trim()
    ? item.mimeType.trim()
    : 'application/octet-stream';
  const size = Math.trunc(item.size);
  const lastModified = Date.now();
  const baseBlob = createStagedBlobSlice({
    fileId,
    fileSize: size,
    start: 0,
    end: size,
    type: mimeType,
    plugin,
  });
  const stagedFile = Object.assign(baseBlob, {
    name,
    lastModified,
    webkitRelativePath: '',
  }) as unknown as File;
  return attachStagedFileIdentity(stagedFile, fileId);
}

export function base64ToFile(item: RawSharedFileItem): File | null {
  if (!item || typeof item !== 'object' || typeof item.base64 !== 'string') {
    return null;
  }
  const name = typeof item.name === 'string' && item.name.trim()
    ? item.name.trim()
    : 'shared-file';
  const mimeType = typeof item.mimeType === 'string' && item.mimeType.trim()
    ? item.mimeType.trim()
    : 'application/octet-stream';
  try {
    const bytes = decodeBase64Bytes(item.base64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new File([copy], name, { type: mimeType });
  } catch {
    return null;
  }
}

export function parseSharedPayload(
  raw: unknown,
  options?: { plugin?: ShareReceiverPluginContract },
): SharedPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as RawSharedPayload;
  const rawFiles = Array.isArray(candidate.files) ? candidate.files : [];
  const plugin = options?.plugin ?? ShareReceiver;
  const files: File[] = [];
  let hadDecodeFailure = false;

  for (const item of rawFiles) {
    const file = (item && typeof item === 'object' && typeof item.fileId === 'string')
      ? createStagedSharedFile(item, plugin)
      : base64ToFile(item);
    if (file) {
      files.push(file);
    } else {
      hadDecodeFailure = true;
    }
  }

  const text = typeof candidate.text === 'string' && candidate.text.trim()
    ? candidate.text.trim()
    : undefined;
  let error = typeof candidate.error === 'string' && candidate.error.trim()
    ? candidate.error.trim()
    : undefined;
  if (!error && hadDecodeFailure) {
    error = 'read_failed';
  }

  if (files.length === 0 && !text && !error) {
    return null;
  }

  const id = typeof candidate.id === 'string' && candidate.id.trim()
    ? candidate.id.trim()
    : (globalThis.crypto?.randomUUID?.() ?? `share-${Date.now()}-${Math.random().toString(16).slice(2)}`);

  return {
    id,
    files,
    ...(text ? { text } : {}),
    ...(error ? { error } : {}),
  };
}

export function subscribeShareReceiver(
  handler: (payload: SharedPayload) => void,
  options?: {
    plugin?: ShareReceiverPluginContract;
    native?: boolean;
  },
): () => void {
  const native = options?.native ?? isNative();
  if (!native) return () => {};

  const plugin = options?.plugin ?? ShareReceiver;
  let disposed = false;
  let listenerHandle: PluginListenerHandle | null = null;
  let polling = false;
  let pollQueued = false;

  const deliver = (raw: unknown) => {
    if (disposed) return;
    const parsed = parseSharedPayload(raw, { plugin });
    if (!parsed) return;
    if (!trackPayloadId(parsed.id)) return;
    handler(parsed);
  };

  const pollPendingShares = async (): Promise<void> => {
    if (disposed) return;
    if (polling) {
      pollQueued = true;
      return;
    }
    polling = true;
    try {
      do {
        pollQueued = false;
        if (disposed) return;
        if (!listenerHandle) {
          try {
            const handle = await plugin.addListener('sharedPayload', (payload) => {
              deliver(payload);
            });
            if (disposed) {
              void handle.remove().catch(() => {});
              return;
            }
            listenerHandle = handle;
          } catch {
            // Plugin not available yet — will retry on next poll/wakeup
          }
        }

        if (disposed) return;
        try {
          const pending = await plugin.consumePendingShares();
          if (disposed) return;
          const items = Array.isArray(pending?.items) ? pending.items : [];
          for (const item of items) {
            deliver(item);
          }
        } catch {
          // Ignore if plugin is unavailable
        }
      } while (pollQueued && !disposed);
    } finally {
      polling = false;
    }
  };

  const consumeHook = () => {
    void pollPendingShares();
  };
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void pollPendingShares();
    }
  };
  const onFocus = () => {
    void pollPendingShares();
  };

  if (typeof window !== 'undefined') {
    window.__imcodesConsumePendingShares = consumeHook;
    window.addEventListener('focus', onFocus);
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  void pollPendingShares();

  return () => {
    disposed = true;
    if (typeof window !== 'undefined') {
      if (window.__imcodesConsumePendingShares === consumeHook) {
        delete window.__imcodesConsumePendingShares;
      }
      window.removeEventListener('focus', onFocus);
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (listenerHandle) {
      void listenerHandle.remove().catch(() => {});
      listenerHandle = null;
    }
  };
}

export default ShareReceiver;
