import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { guardChildStdin, safeEndChildStdin, safeWriteChildStdin } from '../src/child-stdin.js';
import { createPcAppLocalAutomationController } from '../src/local-automation-ipc.js';
import { createScreenOcrTranslateEngine } from '../src/screen-ocr-translate.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('child-stdin EPIPE guards', () => {
  it('attaches exactly one error listener across repeated guard/write/end calls', () => {
    const emitter = new EventEmitter();
    const stdin = Object.assign(emitter, {
      write: vi.fn(() => true),
      end: vi.fn(),
      destroyed: false,
      writableEnded: false,
    });

    guardChildStdin(stdin);
    for (let i = 0; i < 200; i += 1) {
      expect(safeWriteChildStdin(stdin, `chunk-${i}\n`)).toBe(true);
    }
    safeEndChildStdin(stdin);

    expect(emitter.listenerCount('error')).toBe(1);
    expect(stdin.write).toHaveBeenCalledTimes(200);
    // Preserve 1-arg write(data) signature expected by Node streams and existing spies.
    expect(stdin.write).toHaveBeenNthCalledWith(1, 'chunk-0\n');
    expect(stdin.end).toHaveBeenCalledTimes(1);

    // Async EPIPE emitted on the guarded stream must never throw uncaught.
    const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    expect(() => emitter.emit('error', epipe)).not.toThrow();
  });

  it('short-circuits null/destroyed/writableEnded streams and surfaces sync errors via onError', () => {
    expect(safeWriteChildStdin(null, 'x')).toBe(false);
    expect(safeWriteChildStdin(undefined, 'x')).toBe(false);

    const destroyedWrite = vi.fn();
    const destroyedEnd = vi.fn();
    expect(safeWriteChildStdin({ write: destroyedWrite, end: destroyedEnd, destroyed: true }, 'x', { end: true })).toBe(false);
    safeEndChildStdin({ write: destroyedWrite, end: destroyedEnd, destroyed: true });
    expect(destroyedWrite).not.toHaveBeenCalled();
    expect(destroyedEnd).not.toHaveBeenCalled();

    const endedWrite = vi.fn();
    const endedEnd = vi.fn();
    expect(safeWriteChildStdin({ write: endedWrite, end: endedEnd, writableEnded: true }, 'x', { end: true })).toBe(false);
    safeEndChildStdin({ write: endedWrite, end: endedEnd, writableEnded: true });
    expect(endedWrite).not.toHaveBeenCalled();
    expect(endedEnd).not.toHaveBeenCalled();

    const syncErr = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
    const onError = vi.fn();
    const ok = safeWriteChildStdin(
      {
        write: () => {
          throw syncErr;
        },
      },
      'payload\n',
      { onError },
    );
    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledWith(syncErr);
  });

  it('suppresses real OS async EPIPE when writing to an exited child stdin', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
      guardChildStdin(child.stdin);
      safeWriteChildStdin(child.stdin, `${JSON.stringify({ cmd: 'shutdown' })}\n`, { end: true });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('local-automation-ipc stop() survives async EPIPE from a dead child without uncaughtException', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const userDataDir = makeTempDir('imcodes-stdin-la-');
      const fakeBin = path.join(userDataDir, 'fake-helper');
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const stdinEmitter = new EventEmitter();
      let capturedStdin: (EventEmitter & { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> }) | null = null;
      const procEmitter = new EventEmitter();

      const controller = createPcAppLocalAutomationController({
        isTrustedSender: () => true,
        userDataDir,
        helperBinaryPath: fakeBin,
        autoStart: false,
        spawnImpl: () => {
          capturedStdin = Object.assign(stdinEmitter, {
            write: vi.fn(() => {
              queueMicrotask(() => {
                stdinEmitter.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
              });
              return true;
            }),
            end: vi.fn(),
          });
          return Object.assign(procEmitter, {
            stdin: capturedStdin,
            stdout: null,
            stderr: null,
            kill: vi.fn(() => true),
          });
        },
      });

      controller.start();
      expect(capturedStdin).not.toBeNull();
      expect(stdinEmitter.listenerCount('error')).toBe(1);

      controller.stop();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(capturedStdin!.write).toHaveBeenCalledWith('{"cmd":"shutdown"}\n');
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('local-automation-ipc stop() survives real dying child pipe teardown', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const userDataDir = makeTempDir('imcodes-stdin-la-real-');
      const fakeBin = path.join(userDataDir, 'fake-real-helper');
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      let spawnedChild: ReturnType<typeof spawn> | null = null;
      const controller = createPcAppLocalAutomationController({
        isTrustedSender: () => true,
        userDataDir,
        helperBinaryPath: fakeBin,
        autoStart: false,
        spawnImpl: (_cmd, _args, opts) => {
          const child = spawn(process.execPath, ['-e', 'process.exit(0)'], {
            env: opts.env,
            stdio: opts.stdio,
          });
          spawnedChild = child;
          return child;
        },
      });

      controller.start();
      expect(spawnedChild).not.toBeNull();
      // Give the child a moment to exit before stop() writes shutdown to its broken pipe.
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.stop();
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('screen-ocr-translate fails fast on destroyed stdin and absorbs async EPIPE', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    try {
      const dir = makeTempDir('imcodes-stdin-ocr-');
      const fakeBin = path.join(dir, 'fake-vision');
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const stdinEmitter = new EventEmitter();
      const procEmitter = new EventEmitter();
      const stdin = Object.assign(stdinEmitter, {
        destroyed: true,
        writableEnded: false,
        write: vi.fn(() => true),
        end: vi.fn(),
      });

      const engine = createScreenOcrTranslateEngine({
        platform: 'darwin',
        visionOcrBinPath: fakeBin,
        spawnWorker: () =>
          Object.assign(procEmitter, {
            stdin,
            stdout: null,
            stderr: null,
            kill: vi.fn(() => true),
          }),
      });

      const res = await engine.recognizePng(Buffer.from('fake-png').toString('base64'));
      expect(res.ok).toBe(false);
      expect(res.error).toContain('vision_worker_write_failed');
      expect(stdin.write).not.toHaveBeenCalled();
      expect(stdinEmitter.listenerCount('error')).toBe(1);

      stdinEmitter.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(uncaught).toEqual([]);
      engine.dispose();
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
