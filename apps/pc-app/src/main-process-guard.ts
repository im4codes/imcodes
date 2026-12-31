/**
 * Top-level Electron main-process crash shield.
 *
 * Intercepts `uncaughtException`, `unhandledRejection`, and broken `stdout`/`stderr` pipes
 * so unexpected errors never pop Electron's fatal error dialog or terminate the app.
 * Diagnostics are deduplicated and written to a bounded, rotated `0o600` log file.
 */

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEFAULT_CRASH_GUARD_DEDUP_MS = 10_000;
export const DEFAULT_CRASH_GUARD_MAX_LOG_BYTES = 256 * 1024;
const MAX_DEDUP_ENTRIES = 128;
const MAX_MESSAGE_CHARS = 1_024;
const MAX_STACK_CHARS = 4_096;

interface GuardedStreamLike {
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  write?: (chunk: string) => unknown;
  destroyed?: boolean;
  writableEnded?: boolean;
}

export interface CrashGuardProcessLike {
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  off?: (event: string, listener: (...args: any[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
  stdout?: GuardedStreamLike | null;
  stderr?: GuardedStreamLike | null;
}

export interface InstallMainProcessCrashGuardOptions {
  targetProcess?: CrashGuardProcessLike;
  resolveLogFilePath?: () => string | null;
  dedupWindowMs?: number;
  maxLogBytes?: number;
  now?: () => number;
  writeStderr?: boolean;
}

export interface MainProcessCrashGuardHandle {
  uninstall: () => void;
  reportError: (source: string, err: unknown) => void;
}

interface DedupEntry {
  lastLoggedAt: number;
  suppressed: number;
}

const guardedStdioStreams = new WeakSet<object>();
const activeGuards = new WeakMap<object, MainProcessCrashGuardHandle>();

function guardStdioStream(stream: GuardedStreamLike | null | undefined): void {
  if (!stream || typeof stream !== 'object') return;
  if (guardedStdioStreams.has(stream)) return;
  if (typeof stream.on !== 'function') return;
  guardedStdioStreams.add(stream);
  try {
    stream.on('error', () => {
      // Swallow broken stdout/stderr pipe errors (e.g. EPIPE) to avoid recursive crashes.
    });
  } catch {
    // Ignore non-standard stream doubles.
  }
}

function truncateText(input: string, maxChars: number): string {
  if (input.length <= maxChars) return input;
  return `${input.slice(0, maxChars)}...(truncated)`;
}

function extractErrorFields(err: unknown): {
  name: string;
  code: string;
  message: string;
  stack: string;
} {
  if (err instanceof Error) {
    const rawCode = (err as { code?: unknown }).code;
    const code = typeof rawCode === 'string' && rawCode.trim() ? rawCode.trim() : '';
    return {
      name: truncateText(err.name || 'Error', 120),
      code: truncateText(code, 64),
      message: truncateText(err.message || '', MAX_MESSAGE_CHARS),
      stack: truncateText(err.stack || '', MAX_STACK_CHARS),
    };
  }
  const asObj = err && typeof err === 'object' ? (err as { code?: unknown; name?: unknown; message?: unknown }) : null;
  const code = typeof asObj?.code === 'string' ? asObj.code.trim() : '';
  const name = typeof asObj?.name === 'string' && asObj.name.trim() ? asObj.name.trim() : typeof err;
  let message = '';
  if (typeof asObj?.message === 'string') {
    message = asObj.message;
  } else {
    try {
      message = String(err ?? '');
    } catch {
      message = '[unstringifiable error]';
    }
  }
  return {
    name: truncateText(name, 120),
    code: truncateText(code, 64),
    message: truncateText(message, MAX_MESSAGE_CHARS),
    stack: '',
  };
}

function appendBoundedLog(filePath: string, entry: string, maxLogBytes: number): void {
  const safeMax = Math.max(256, maxLogBytes);
  const boundedEntry = Buffer.byteLength(entry, 'utf8') <= safeMax
    ? entry
    : `${entry.slice(0, Math.max(128, Math.floor(safeMax / 2)))}...(truncated)\n`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    let currentSize = 0;
    try {
      currentSize = statSync(filePath).size;
    } catch {
      currentSize = 0;
    }
    if (currentSize + Buffer.byteLength(boundedEntry, 'utf8') > safeMax) {
      const backupPath = `${filePath}.1`;
      try {
        renameSync(filePath, backupPath);
      } catch {
        try {
          unlinkSync(filePath);
        } catch {
          // Ignore rotation cleanup errors.
        }
      }
    }
    appendFileSync(filePath, boundedEntry, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Never throw recursively from crash guard logging.
  }
}

export function runGuardedSync(
  source: string,
  fn: () => void,
  reportError: (source: string, err: unknown) => void,
): void {
  try {
    fn();
  } catch (err) {
    reportError(source, err);
  }
}

export function installMainProcessCrashGuard(
  opts: InstallMainProcessCrashGuardOptions = {},
): MainProcessCrashGuardHandle {
  const targetProcess: CrashGuardProcessLike = opts.targetProcess ?? process;
  const existing = activeGuards.get(targetProcess);
  if (existing) {
    return existing;
  }

  const dedupWindowMs = Math.max(0, opts.dedupWindowMs ?? DEFAULT_CRASH_GUARD_DEDUP_MS);
  const maxLogBytes = Math.max(256, opts.maxLogBytes ?? DEFAULT_CRASH_GUARD_MAX_LOG_BYTES);
  const nowFn = opts.now ?? Date.now;
  const writeStderr = opts.writeStderr ?? true;
  const dedupMap = new Map<string, DedupEntry>();

  guardStdioStream(targetProcess.stdout);
  guardStdioStream(targetProcess.stderr);

  const reportError = (source: string, err: unknown): void => {
    try {
      const now = nowFn();
      const fields = extractErrorFields(err);
      const dedupKey = `${source}:${fields.code}:${fields.name}:${fields.message.slice(0, 200)}`;
      const prev = dedupMap.get(dedupKey);
      let suppressedPrefix = '';
      if (prev && now - prev.lastLoggedAt < dedupWindowMs) {
        prev.suppressed += 1;
        return;
      }
      if (prev && prev.suppressed > 0) {
        suppressedPrefix = ` (suppressed=${prev.suppressed})`;
      }
      if (dedupMap.size >= MAX_DEDUP_ENTRIES && !dedupMap.has(dedupKey)) {
        const oldestKey = dedupMap.keys().next().value;
        if (typeof oldestKey === 'string') {
          dedupMap.delete(oldestKey);
        }
      }
      dedupMap.set(dedupKey, { lastLoggedAt: now, suppressed: 0 });

      const ts = new Date(now).toISOString();
      const codeTag = fields.code ? ` code=${fields.code}` : '';
      const summary = `[pc-app crash-guard] ${ts} source=${source}${codeTag} ${fields.name}: ${fields.message}${suppressedPrefix}`;
      const record = fields.stack ? `${summary}\n${fields.stack}\n` : `${summary}\n`;

      let logFilePath: string | null = null;
      try {
        logFilePath = opts.resolveLogFilePath?.() ?? null;
      } catch {
        logFilePath = null;
      }
      if (logFilePath) {
        appendBoundedLog(logFilePath, record, maxLogBytes);
      }

      if (writeStderr) {
        const stderr = targetProcess.stderr;
        if (stderr && !stderr.destroyed && !stderr.writableEnded && typeof stderr.write === 'function') {
          guardStdioStream(stderr);
          try {
            stderr.write(`${summary}\n`);
          } catch {
            // Never propagate stderr write failures (e.g. broken EPIPE pipe).
          }
        }
      }
    } catch {
      // Absolute last-resort containment: never escape the crash guard.
    }
  };

  const onUncaughtException = (err: unknown, origin?: unknown): void => {
    const suffix = typeof origin === 'string' && origin.trim() ? `:${origin.trim()}` : '';
    reportError(`uncaughtException${suffix}`, err);
  };

  const onUnhandledRejection = (reason: unknown): void => {
    reportError('unhandledRejection', reason);
  };

  targetProcess.on('uncaughtException', onUncaughtException);
  targetProcess.on('unhandledRejection', onUnhandledRejection);

  const uninstall = (): void => {
    const detach = typeof targetProcess.off === 'function'
      ? targetProcess.off.bind(targetProcess)
      : typeof targetProcess.removeListener === 'function'
        ? targetProcess.removeListener.bind(targetProcess)
        : null;
    if (detach) {
      detach('uncaughtException', onUncaughtException);
      detach('unhandledRejection', onUnhandledRejection);
    }
    if (activeGuards.get(targetProcess) === handle) {
      activeGuards.delete(targetProcess);
    }
  };

  const handle: MainProcessCrashGuardHandle = { uninstall, reportError };
  activeGuards.set(targetProcess, handle);
  return handle;
}
