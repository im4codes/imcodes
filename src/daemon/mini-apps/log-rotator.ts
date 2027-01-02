/**
 * Pure-Node rotating log writer for Mini-Apps.
 * Writes through a managed fd that is closed before rename so Windows never
 * fails log rotation with EBUSY/EPERM on an open child stdio handle.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { MINI_APPS_FILES, MINI_APPS_LIMITS } from '../../../shared/mini-apps.js';
import { assertNoSymlinkEscape } from './store.js';

export interface LogRotatorOptions {
  appDirReal: string;
  maxFileBytes?: number;
  maxFiles?: number;
}

function logFilePath(logsDir: string, index: number): string {
  return index === 0
    ? join(logsDir, MINI_APPS_FILES.LOG_FILE)
    : join(logsDir, `${MINI_APPS_FILES.LOG_FILE}.${index}`);
}

export class MiniAppLogRotator {
  private readonly appDirReal: string;
  private readonly logsDir: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private fd: number | null = null;
  private currentSize = 0;
  private closed = false;

  constructor(options: LogRotatorOptions) {
    this.appDirReal = options.appDirReal;
    this.logsDir = assertNoSymlinkEscape(
      options.appDirReal,
      join(options.appDirReal, MINI_APPS_FILES.LOGS_DIR),
    );
    this.maxFileBytes = Math.max(1024, options.maxFileBytes ?? MINI_APPS_LIMITS.LOG_MAX_FILE_BYTES);
    this.maxFiles = Math.max(2, options.maxFiles ?? MINI_APPS_LIMITS.LOG_MAX_FILES);
    mkdirSync(this.logsDir, { recursive: true });
    assertNoSymlinkEscape(this.appDirReal, this.logsDir);
    this.openActive();
  }

  private openActive(): void {
    const activePath = assertNoSymlinkEscape(this.appDirReal, logFilePath(this.logsDir, 0));
    this.fd = openSync(activePath, 'a', 0o600);
    try {
      this.currentSize = statSync(activePath).size;
    } catch {
      this.currentSize = 0;
    }
  }

  private closeFd(): void {
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* already closed */ }
      this.fd = null;
    }
  }

  private rotate(): void {
    this.closeFd();
    for (let idx = this.maxFiles - 1; idx >= 1; idx -= 1) {
      const target = assertNoSymlinkEscape(this.appDirReal, logFilePath(this.logsDir, idx));
      const prev = assertNoSymlinkEscape(this.appDirReal, logFilePath(this.logsDir, idx - 1));
      if (idx === this.maxFiles - 1 && existsSync(target)) {
        try { unlinkSync(target); } catch { /* best effort */ }
      }
      if (existsSync(prev)) {
        renameSync(prev, target);
      }
    }
    this.currentSize = 0;
    if (!this.closed) {
      this.openActive();
    }
  }

  append(chunk: Buffer | string): void {
    if (this.closed) return;
    let remaining = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    while (remaining.length > 0) {
      if (this.fd === null) this.openActive();
      const available = this.maxFileBytes - this.currentSize;
      if (available <= 0) {
        this.rotate();
        continue;
      }
      const slice = remaining.length > available ? remaining.subarray(0, available) : remaining;
      writeSync(this.fd!, slice);
      this.currentSize += slice.length;
      remaining = remaining.subarray(slice.length);
      if (remaining.length > 0) {
        this.rotate();
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeFd();
  }
}

export interface MiniAppLogTailResult {
  lines: string[];
  hasMore: boolean;
}

export function readMiniAppLogTailWithMeta(
  appDirReal: string,
  maxLines: number = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES,
  opts?: { maxFiles?: number; maxBytes?: number },
): MiniAppLogTailResult {
  const cappedLines = Math.max(1, Math.min(MINI_APPS_LIMITS.LOG_MAX_TAIL_LINES, Math.trunc(maxLines)));
  const maxFiles = Math.max(1, opts?.maxFiles ?? MINI_APPS_LIMITS.LOG_MAX_FILES);
  const maxBytes = Math.max(1024, opts?.maxBytes ?? MINI_APPS_LIMITS.LOG_TAIL_MAX_BYTES);
  const logsDir = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.LOGS_DIR));
  if (!existsSync(logsDir)) return { lines: [], hasMore: false };

  let budget = maxBytes;
  let byteHasMore = false;
  const chunks: Buffer[] = [];
  for (let idx = 0; idx < maxFiles; idx += 1) {
    const filePath = assertNoSymlinkEscape(appDirReal, logFilePath(logsDir, idx));
    if (!existsSync(filePath)) continue;
    let size = 0;
    try { size = statSync(filePath).size; } catch { continue; }
    if (size <= 0) continue;
    if (budget <= 0) {
      byteHasMore = true;
      break;
    }
    const toRead = Math.min(size, budget);
    const offset = size - toRead;
    if (offset > 0) {
      byteHasMore = true;
    }
    const buf = Buffer.allocUnsafe(toRead);
    const fd = openSync(filePath, 'r');
    try {
      const readBytes = readSync(fd, buf, 0, toRead, offset);
      chunks.unshift(buf.subarray(0, readBytes));
      budget -= readBytes;
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  if (chunks.length === 0) return { lines: [], hasMore: false };
  const combined = Buffer.concat(chunks).toString('utf8');
  const lines = combined.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const lineHasMore = lines.length > cappedLines;
  return {
    lines: lines.slice(-cappedLines),
    hasMore: lineHasMore || byteHasMore,
  };
}

export function readMiniAppLogTail(
  appDirReal: string,
  maxLines: number = MINI_APPS_LIMITS.LOG_DEFAULT_TAIL_LINES,
  opts?: { maxFiles?: number; maxBytes?: number },
): string[] {
  return readMiniAppLogTailWithMeta(appDirReal, maxLines, opts).lines;
}
