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

const CLOSE_STDIN_KEEP_ALIVE_SCRIPT = [
  "import fs from 'node:fs';",
  'fs.closeSync(0);',
  "process.stdout.write('STDIN_CLOSED\\n');",
  'setTimeout(() => process.exit(0), 5000);',
].join(' ');

function waitForStdoutToken(stream: NodeJS.ReadableStream | null, token: string, timeoutMs = 4000): Promise<void> {
  if (!stream) return Promise.reject(new Error('missing_stdout'));
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timeout_waiting_for_${token}`));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      if (buf.includes(token)) {
        cleanup();
        resolve();
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`stdout_ended_before_${token}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
  });
}

function waitForErrorEvent(emitter: EventEmitter, timeoutMs = 4000): Promise<NodeJS.ErrnoException> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off('error', onErr);
      reject(new Error('timeout_waiting_for_epipe'));
    }, timeoutMs);
    const onErr = (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      emitter.off('error', onErr);
      resolve(err);
    };
    emitter.on('error', onErr);
  });
}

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

  it('reproduces real OS async EPIPE unguarded in an isolated subprocess and suppresses it when guarded', async () => {
    // Control proof: unguarded write to a live child whose fd 0 is closed triggers uncaught EPIPE.
    const controlScript = [
      "import { spawn } from 'node:child_process';",
      "const c = spawn(process.execPath, ['--input-type=module', '-e', " + JSON.stringify(CLOSE_STDIN_KEEP_ALIVE_SCRIPT) + "], { stdio: ['pipe', 'pipe', 'pipe'] });",
      "process.on('uncaughtException', (err) => {",
      "  process.stdout.write(`UNCAUGHT:${err?.code ?? err?.message}\\n`);",
      '  try { c.kill("SIGKILL"); } catch {}',
      '  process.exit(0);',
      '});',
      "c.stdout.on('data', (d) => {",
      "  if (String(d).includes('STDIN_CLOSED')) {",
      "    c.stdin.write('trigger-epipe\\n');",
      '  }',
      '});',
    ].join('\n');

    const controlOut = await new Promise<string>((resolve, reject) => {
      const runner = spawn(process.execPath, ['--input-type=module', '-e', controlScript], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      runner.stdout.on('data', (d) => {
        stdout += String(d);
      });
      runner.once('error', reject);
      runner.once('exit', () => resolve(stdout));
    });
    expect(controlOut).toContain('UNCAUGHT:EPIPE');

    // Guarded proof: live child closes fd 0, parent verifies actual async EPIPE is emitted
    // while zero uncaughtException fires.
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    const child = spawn(process.execPath, ['--input-type=module', '-e', CLOSE_STDIN_KEEP_ALIVE_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      await waitForStdoutToken(child.stdout, 'STDIN_CLOSED');
      expect(child.stdin.destroyed).toBe(false);
      expect(child.stdin.writableEnded).toBe(false);
      guardChildStdin(child.stdin);
      const errPromise = waitForErrorEvent(child.stdin);
      expect(safeWriteChildStdin(child.stdin, `${JSON.stringify({ cmd: 'shutdown' })}\n`, { end: true })).toBe(true);
      const observedErr = await errPromise;
      expect(observedErr.code).toBe('EPIPE');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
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

  it('local-automation-ipc stop() survives real OS async EPIPE from a live child with closed fd 0', async () => {
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);

    let spawnedChild: ReturnType<typeof spawn> | null = null;
    try {
      const userDataDir = makeTempDir('imcodes-stdin-la-real-');
      const fakeBin = path.join(userDataDir, 'fake-real-helper');
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const controller = createPcAppLocalAutomationController({
        isTrustedSender: () => true,
        userDataDir,
        helperBinaryPath: fakeBin,
        autoStart: false,
        spawnImpl: (_cmd, _args, opts) => {
          const child = spawn(
            process.execPath,
            ['--input-type=module', '-e', CLOSE_STDIN_KEEP_ALIVE_SCRIPT],
            { env: opts.env, stdio: opts.stdio },
          );
          spawnedChild = child;
          return child;
        },
      });

      controller.start();
      expect(spawnedChild).not.toBeNull();
      const childStdin = spawnedChild!.stdin!;
      // Guard listener must already be attached right after spawn.
      expect(childStdin.listenerCount('error')).toBe(1);
      await waitForStdoutToken(spawnedChild!.stdout, 'STDIN_CLOSED');
      expect(childStdin.destroyed).toBe(false);
      expect(childStdin.writableEnded).toBe(false);

      const errPromise = waitForErrorEvent(childStdin);
      controller.stop();
      const observedErr = await errPromise;
      expect(observedErr.code).toBe('EPIPE');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      try { spawnedChild?.kill('SIGKILL'); } catch { /* already exited */ }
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
