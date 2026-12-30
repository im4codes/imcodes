import { constants as fsConstants } from 'node:fs';
import { lstat, open, type FileHandle } from 'node:fs/promises';
import { FS_READ_ERROR_CODES, type FsReadErrorCode } from '../../shared/fs-read-error-codes.js';
import { handleStatWithExactIds, type RegisteredUploadPreview } from './file-transfer-handler.js';

/** Default chunk size (256 KiB) for range/seek `fs.read` calls when `length` is omitted. */
export const FS_READ_RANGE_DEFAULT_BYTES = 256 * 1024;

/** Hard server-side cap (1 MiB) on bytes returned by a single range/seek/tail `fs.read` call. */
export const FS_READ_RANGE_MAX_BYTES = 1024 * 1024;

const MAX_UTF8_CONTINUATION_SKIP = 3;
const MAX_UTF8_SEQUENCE_BYTES = 4;

export type FsReadRangeSpec =
  | {
    mode: 'seek';
    offset: number;
    length: number;
    hardCapBytes: number;
  }
  | {
    mode: 'tail';
    tailBytes: number;
    hardCapBytes: number;
  };

export type FsReadRangeParseResult =
  | { ok: true; range: FsReadRangeSpec }
  | { ok: false; error: FsReadErrorCode };

export type FsReadRangeResult =
  | {
    status: 'ok';
    content: string;
    size: number;
    mtime: number;
    mtimeMs: number;
    offset: number;
    bytesRead: number;
    nextOffset: number;
    eof: boolean;
    truncated: boolean;
  }
  | {
    status: 'error';
    error: FsReadErrorCode | 'ENOENT' | 'fs_read_failed';
  };

/** Returns true when the command carries any range/seek/tail parameter. */
export function hasFsReadRangeParams(cmd: Record<string, unknown>): boolean {
  return cmd.offset !== undefined || cmd.length !== undefined || cmd.tailBytes !== undefined;
}

/**
 * Returns true when a raw or canonical path contains an exact `.env` segment
 * (without matching `.env.example` or `.env.template`).
 */
export function isExactDotEnvPath(candidatePath: string): boolean {
  return candidatePath.replace(/\\/g, '/').split('/').some((seg) => seg.toLowerCase() === '.env');
}

function parseOptionalNonNegativeSafeInt(value: unknown): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return { ok: false };
  return { ok: true, value };
}

function parseOptionalPositiveSafeInt(value: unknown): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return { ok: false };
  return { ok: true, value };
}

/** Validate and normalize `offset` / `length` / `tailBytes` (plus `maxBytes` hard cap). */
export function parseFsReadRangeParams(cmd: Record<string, unknown>): FsReadRangeParseResult {
  const offsetRes = parseOptionalNonNegativeSafeInt(cmd.offset);
  const lengthRes = parseOptionalPositiveSafeInt(cmd.length);
  const tailRes = parseOptionalPositiveSafeInt(cmd.tailBytes);
  if (!offsetRes.ok || !lengthRes.ok || !tailRes.ok) {
    return { ok: false, error: FS_READ_ERROR_CODES.INVALID_RANGE };
  }
  if (offsetRes.value !== undefined && tailRes.value !== undefined) {
    return { ok: false, error: FS_READ_ERROR_CODES.INVALID_RANGE };
  }

  let hardCapBytes = FS_READ_RANGE_MAX_BYTES;
  if (typeof cmd.maxBytes === 'number' && Number.isFinite(cmd.maxBytes) && cmd.maxBytes > 0) {
    const floored = Math.floor(cmd.maxBytes);
    if (floored < 1) return { ok: false, error: FS_READ_ERROR_CODES.INVALID_RANGE };
    hardCapBytes = Math.min(FS_READ_RANGE_MAX_BYTES, floored);
  }

  if (tailRes.value !== undefined) {
    const clampedTail = Math.min(
      tailRes.value,
      lengthRes.value ?? FS_READ_RANGE_MAX_BYTES,
      hardCapBytes,
    );
    return {
      ok: true,
      range: {
        mode: 'tail',
        tailBytes: clampedTail,
        hardCapBytes,
      },
    };
  }

  return {
    ok: true,
    range: {
      mode: 'seek',
      offset: offsetRes.value ?? 0,
      length: Math.min(lengthRes.value ?? FS_READ_RANGE_DEFAULT_BYTES, hardCapBytes),
      hardCapBytes,
    },
  };
}

function isUtf8ContinuationByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function expectedUtf8SequenceLength(leadByte: number): number {
  if (leadByte < 0x80) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * Trim any incomplete trailing UTF-8 sequence when reading before EOF.
 * Leaves invalid streams of >= 4 continuation bytes untouched so pagination advances.
 */
function trimTrailingIncompleteUtf8Length(buf: Buffer): number {
  const len = buf.length;
  if (len === 0) return 0;
  const maxLookback = Math.min(len, MAX_UTF8_SEQUENCE_BYTES);
  for (let back = 1; back <= maxLookback; back += 1) {
    const idx = len - back;
    const byte = buf[idx]!;
    if (!isUtf8ContinuationByte(byte)) {
      const expected = expectedUtf8SequenceLength(byte);
      if (expected > 1 && back < expected) {
        return idx;
      }
      return len;
    }
  }
  return len;
}

async function readExactRange(
  fh: FileHandle,
  position: number,
  length: number,
): Promise<{ buf: Buffer; complete: boolean }> {
  if (length <= 0) return { buf: Buffer.alloc(0), complete: true };
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(buf, totalRead, length - totalRead, position + totalRead);
    if (bytesRead <= 0) break;
    totalRead += bytesRead;
  }
  return {
    buf: totalRead === length ? buf : buf.subarray(0, totalRead),
    complete: totalRead === length,
  };
}

/**
 * Read a bounded UTF-8 byte slice using true O(1) file-descriptor seeking and O(chunk) memory.
 * Rejects non-regular files (including FIFOs without writers) before blocking on `open()`.
 * Returns `stale_read` if the file is truncated before any planned read completes.
 * When `registeredUploadPreview` is provided, verifies exact `(realPath, device, inode, size, mtimeMs)`
 * identity on the opened descriptor before reading any bytes.
 */
export async function readFileRangeUtf8(
  realPath: string,
  range: FsReadRangeSpec,
  registeredUploadPreview?: RegisteredUploadPreview,
): Promise<FsReadRangeResult> {
  let fh: FileHandle | null = null;
  try {
    // Reject symlinks and non-regular files (e.g. FIFOs, sockets, dirs) before open() can block.
    const preStat = await lstat(realPath);
    if (preStat.isSymbolicLink()) {
      return { status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH };
    }
    if (typeof preStat.isFile === 'function' && !preStat.isFile()) {
      return { status: 'error', error: 'ENOENT' };
    }

    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fh = await open(realPath, openFlags);

    let size: number;
    let mtimeMs: number;
    if (registeredUploadPreview) {
      const identity = await handleStatWithExactIds(fh);
      if (typeof identity.stat.isFile === 'function' && !identity.stat.isFile()) {
        return { status: 'error', error: 'ENOENT' };
      }
      if (
        registeredUploadPreview.realPath !== realPath
        || registeredUploadPreview.size !== identity.stat.size
        || registeredUploadPreview.mtimeMs !== identity.stat.mtimeMs
        || registeredUploadPreview.device !== identity.device
        || registeredUploadPreview.inode !== identity.inode
      ) {
        return { status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH };
      }
      size = identity.stat.size;
      mtimeMs = identity.stat.mtimeMs;
    } else {
      const st = await fh.stat();
      if (typeof st.isFile === 'function' && !st.isFile()) {
        return { status: 'error', error: 'ENOENT' };
      }
      size = st.size;
      mtimeMs = st.mtimeMs;
    }

    const baseOffset = range.mode === 'tail'
      ? Math.max(0, size - range.tailBytes)
      : range.offset;
    const requestedLen = range.mode === 'tail'
      ? range.tailBytes
      : range.length;

    if (size === 0 || baseOffset >= size) {
      const clampedOffset = Math.min(baseOffset, size);
      return {
        status: 'ok',
        content: '',
        size,
        mtime: mtimeMs,
        mtimeMs,
        offset: clampedOffset,
        bytesRead: 0,
        nextOffset: clampedOffset,
        eof: true,
        truncated: clampedOffset > 0 && size > 0,
      };
    }

    const initialReadLen = Math.min(requestedLen, size - baseOffset);
    const initialRead = await readExactRange(fh, baseOffset, initialReadLen);
    if (!initialRead.complete) {
      return { status: 'error', error: FS_READ_ERROR_CODES.STALE_READ };
    }
    let effectiveOffset = baseOffset;
    let sliceBuf = initialRead.buf;

    // Align leading boundary if a non-zero seek/tail offset landed inside a multi-byte UTF-8 sequence.
    if (baseOffset > 0 && sliceBuf.length > 0 && isUtf8ContinuationByte(sliceBuf[0]!)) {
      let skipped = 0;
      const maxInitialSkip = Math.min(MAX_UTF8_CONTINUATION_SKIP, sliceBuf.length);
      while (skipped < maxInitialSkip && isUtf8ContinuationByte(sliceBuf[skipped]!)) {
        skipped += 1;
      }
      effectiveOffset += skipped;
      if (skipped === sliceBuf.length && effectiveOffset < size && skipped < MAX_UTF8_CONTINUATION_SKIP) {
        const peekLen = Math.min(MAX_UTF8_CONTINUATION_SKIP - skipped, size - effectiveOffset);
        const peekRead = await readExactRange(fh, effectiveOffset, peekLen);
        if (!peekRead.complete) {
          return { status: 'error', error: FS_READ_ERROR_CODES.STALE_READ };
        }
        let extraSkip = 0;
        while (extraSkip < peekRead.buf.length && isUtf8ContinuationByte(peekRead.buf[extraSkip]!)) {
          extraSkip += 1;
        }
        effectiveOffset += extraSkip;
      }

      if (skipped < sliceBuf.length) {
        sliceBuf = sliceBuf.subarray(skipped);
      } else if (effectiveOffset < size) {
        // Re-read a clean slice starting at the aligned UTF-8 character boundary.
        const rereadLen = Math.min(requestedLen, size - effectiveOffset);
        const reread = await readExactRange(fh, effectiveOffset, rereadLen);
        if (!reread.complete) {
          return { status: 'error', error: FS_READ_ERROR_CODES.STALE_READ };
        }
        sliceBuf = reread.buf;
      } else {
        sliceBuf = Buffer.alloc(0);
      }
    }

    if (sliceBuf.length === 0) {
      return {
        status: 'ok',
        content: '',
        size,
        mtime: mtimeMs,
        mtimeMs,
        offset: effectiveOffset,
        bytesRead: 0,
        nextOffset: effectiveOffset,
        eof: effectiveOffset >= size,
        truncated: effectiveOffset > 0 || effectiveOffset < size,
      };
    }

    let safeLen = sliceBuf.length;
    if (effectiveOffset + sliceBuf.length < size) {
      safeLen = trimTrailingIncompleteUtf8Length(sliceBuf);
      // If a tiny requested length (1–3 bytes) stopped inside the very first multi-byte character,
      // expand within `hardCapBytes` to emit that single character losslessly with forward progress.
      if (safeLen === 0 && sliceBuf.length > 0 && !isUtf8ContinuationByte(sliceBuf[0]!)) {
        const needed = expectedUtf8SequenceLength(sliceBuf[0]!);
        if (needed > range.hardCapBytes) {
          return { status: 'error', error: FS_READ_ERROR_CODES.INVALID_RANGE };
        }
        const targetLen = Math.min(needed, size - effectiveOffset);
        const extraLen = targetLen - sliceBuf.length;
        const extraRead = await readExactRange(fh, effectiveOffset + sliceBuf.length, extraLen);
        if (!extraRead.complete) {
          return { status: 'error', error: FS_READ_ERROR_CODES.STALE_READ };
        }
        sliceBuf = Buffer.concat([sliceBuf, extraRead.buf], sliceBuf.length + extraRead.buf.length);
        safeLen = sliceBuf.length;
      }
    }

    const finalBuf = safeLen === sliceBuf.length ? sliceBuf : sliceBuf.subarray(0, safeLen);
    const bytesRead = finalBuf.length;
    const nextOffset = effectiveOffset + bytesRead;
    return {
      status: 'ok',
      content: finalBuf.toString('utf8'),
      size,
      mtime: mtimeMs,
      mtimeMs,
      offset: effectiveOffset,
      bytesRead,
      nextOffset,
      eof: nextOffset >= size,
      truncated: effectiveOffset > 0 || nextOffset < size,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') {
      return { status: 'error', error: 'ENOENT' };
    }
    if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM') {
      return { status: 'error', error: FS_READ_ERROR_CODES.FORBIDDEN_PATH };
    }
    return { status: 'error', error: 'fs_read_failed' };
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }
}
