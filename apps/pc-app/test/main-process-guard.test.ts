import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installMainProcessCrashGuard,
  runGuardedSync,
  type CrashGuardProcessLike,
} from '../src/main-process-guard.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockProcess() {
  const proc = new EventEmitter();
  const stdout = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    destroyed: false,
    writableEnded: false,
  });
  const stderr = Object.assign(new EventEmitter(), {
    write: vi.fn(() => true),
    destroyed: false,
    writableEnded: false,
  });
  return {
    proc: Object.assign(proc, { stdout, stderr }) as unknown as CrashGuardProcessLike & EventEmitter,
    stdout,
    stderr,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('main-process-guard', () => {
  it('intercepts uncaughtException, unhandledRejection, and stdout/stderr EPIPE idempotently', () => {
    const dir = makeTempDir('imcodes-crash-guard-');
    const logPath = path.join(dir, 'pc-app-crash-guard.log');
    const mock = makeMockProcess();
    let now = 1_700_000_000_000;

    const guard = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      now: () => now,
    });
    // Re-installing on the same process must be idempotent and never stack listeners.
    const guardAgain = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      now: () => now,
    });
    expect(guardAgain).toBe(guard);
    expect(mock.proc.listenerCount('uncaughtException')).toBe(1);
    expect(mock.proc.listenerCount('unhandledRejection')).toBe(1);
    expect(mock.stdout.listenerCount('error')).toBe(1);
    expect(mock.stderr.listenerCount('error')).toBe(1);

    try {
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      expect(() => mock.stdout.emit('error', epipe)).not.toThrow();
      expect(() => mock.stderr.emit('error', epipe)).not.toThrow();

      expect(() => mock.proc.emit('uncaughtException', epipe, 'uncaughtException')).not.toThrow();
      expect(() => mock.proc.emit('unhandledRejection', new Error('async boom'))).not.toThrow();

      const text = readFileSync(logPath, 'utf8');
      expect(text).toContain('source=uncaughtException:uncaughtException code=EPIPE Error: write EPIPE');
      expect(text).toContain('source=unhandledRejection Error: async boom');
      expect((statSync(logPath).mode & 0o777)).toBe(0o600);
      expect(mock.stderr.write).toHaveBeenCalledTimes(2);
    } finally {
      guard.uninstall();
    }

    expect(mock.proc.listenerCount('uncaughtException')).toBe(0);
    expect(mock.proc.listenerCount('unhandledRejection')).toBe(0);
  });

  it('deduplicates repeated errors within window and records suppressed count afterward', () => {
    const dir = makeTempDir('imcodes-crash-guard-dedup-');
    const logPath = path.join(dir, 'pc-app-crash-guard.log');
    const mock = makeMockProcess();
    let now = 1_700_000_000_000;

    const guard = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      dedupWindowMs: 10_000,
      now: () => now,
      writeStderr: false,
    });

    try {
      for (let i = 0; i < 5; i += 1) {
        guard.reportError('startup', new Error('same failure'));
        now += 1_000;
      }
      let lines = readFileSync(logPath, 'utf8').trim().split('\n').filter((l) => l.includes('[pc-app crash-guard]'));
      expect(lines).toHaveLength(1);

      now += 15_000;
      guard.reportError('startup', new Error('same failure'));
      lines = readFileSync(logPath, 'utf8').trim().split('\n').filter((l) => l.includes('[pc-app crash-guard]'));
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain('(suppressed=4)');
    } finally {
      guard.uninstall();
    }
  });

  it('rotates log file at maxLogBytes and never throws on unwritable paths or throwing stderr', () => {
    const dir = makeTempDir('imcodes-crash-guard-rot-');
    const logPath = path.join(dir, 'pc-app-crash-guard.log');
    const mock = makeMockProcess();
    mock.stderr.write = vi.fn(() => {
      throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    });

    const guard = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      dedupWindowMs: 0,
      maxLogBytes: 512,
      writeStderr: true,
    });

    try {
      for (let i = 0; i < 12; i += 1) {
        guard.reportError('loop', new Error(`err-${i}-${'x'.repeat(120)}`));
      }
      expect(existsSync(logPath)).toBe(true);
      expect(existsSync(`${logPath}.1`)).toBe(true);
      expect(statSync(logPath).size).toBeLessThanOrEqual(512);
    } finally {
      guard.uninstall();
    }

    // Unwritable path (resolver throws + bad directory path) must be contained silently.
    const mock2 = makeMockProcess();
    const guard2 = installMainProcessCrashGuard({
      targetProcess: mock2.proc,
      resolveLogFilePath: () => '/dev/null/impossible/pc-app-crash-guard.log',
      writeStderr: false,
    });
    try {
      expect(() => guard2.reportError('unwritable', new Error('safe'))).not.toThrow();
    } finally {
      guard2.uninstall();
    }

    const reported: string[] = [];
    runGuardedSync(
      'before-quit.a',
      () => {
        throw new Error('boom-a');
      },
      (src) => reported.push(src),
    );
    runGuardedSync('before-quit.b', () => reported.push('ran-b'), () => {});
    expect(reported).toEqual(['before-quit.a', 'ran-b']);
  });
});
