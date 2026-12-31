import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootWithCrashGuard,
  installMainProcessCrashGuard,
  runGuardedSync,
  truncateUtf8ToBytes,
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

  it('caps UTF-8 multibyte records strictly by bytes and fails closed when rotation cannot free space', () => {
    const dir = makeTempDir('imcodes-crash-guard-utf8-');
    const logPath = path.join(dir, 'pc-app-crash-guard.log');
    const mock = makeMockProcess();
    const maxLogBytes = 512;

    const guard = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      dedupWindowMs: 0,
      maxLogBytes,
      writeStderr: false,
    });

    try {
      // Exact counterexample from Round 1 audit: 300 CJK chars (900 UTF-8 bytes) > 512 bytes.
      guard.reportError('utf8-cjk', new Error('界'.repeat(300)));
      expect(statSync(logPath).size).toBeLessThanOrEqual(maxLogBytes);
      const cjkText = readFileSync(logPath, 'utf8');
      expect(cjkText).toContain('...(truncated)\n');
      expect(cjkText).not.toContain('\uFFFD');

      // 4-byte emoji characters must also stay strictly within maxLogBytes without splitting pairs.
      guard.reportError('utf8-emoji', new Error('🚀'.repeat(200)));
      expect(statSync(logPath).size).toBeLessThanOrEqual(maxLogBytes);
      const emojiText = readFileSync(logPath, 'utf8');
      expect(emojiText).toContain('...(truncated)\n');
      expect(emojiText).not.toContain('\uFFFD');

      expect(Buffer.byteLength(truncateUtf8ToBytes('界🚀a', 7), 'utf8')).toBeLessThanOrEqual(7);
      expect(truncateUtf8ToBytes('界🚀a', 7)).toBe('界🚀');
    } finally {
      guard.uninstall();
    }

    // Fail-closed rotation check (skip when running as root, which bypasses chmod 0o555).
    if (process.getuid?.() !== 0) {
      const roDir = makeTempDir('imcodes-crash-guard-ro-');
      const roLog = path.join(roDir, 'pc-app-crash-guard.log');
      writeFileSync(roLog, 'x'.repeat(500), { encoding: 'utf8', mode: 0o600 });
      chmodSync(roDir, 0o555);
      const mockRo = makeMockProcess();
      const guardRo = installMainProcessCrashGuard({
        targetProcess: mockRo.proc,
        resolveLogFilePath: () => roLog,
        dedupWindowMs: 0,
        maxLogBytes: 512,
        writeStderr: false,
      });
      try {
        guardRo.reportError('ro-rot', new Error('y'.repeat(120)));
        expect(statSync(roLog).size).toBe(500);
      } finally {
        guardRo.uninstall();
        chmodSync(roDir, 0o755);
      }
    }
  });

  it('catches static dependency import failure and startPcApp errors without awaiting startPcApp', async () => {
    const dir = makeTempDir('imcodes-crash-guard-boot-');
    const logPath = path.join(dir, 'pc-app-crash-guard.log');
    const mock = makeMockProcess();
    const guard = installMainProcessCrashGuard({
      targetProcess: mock.proc,
      resolveLogFilePath: () => logPath,
      dedupWindowMs: 0,
      writeStderr: false,
    });
    try {
      await bootWithCrashGuard(
        () => Promise.reject(Object.assign(new Error("Cannot find module './missing-dep.js'"), { code: 'ERR_MODULE_NOT_FOUND' })),
        guard,
      );

      // Must resolve immediately even when startPcApp() awaits a long-lived promise (e.g. app.whenReady()).
      let rejectPending!: (err: unknown) => void;
      const pendingStart = new Promise<void>((_resolve, reject) => {
        rejectPending = reject;
      });
      await bootWithCrashGuard(() => Promise.resolve({ startPcApp: () => pendingStart }), guard);

      // Synchronous throws inside startPcApp() must also be contained.
      await bootWithCrashGuard(
        () => Promise.resolve({
          startPcApp: () => {
            throw new Error('sync startup boom');
          },
        }),
        guard,
      );

      rejectPending(new Error('startup boom'));
      await new Promise((r) => setImmediate(r));

      const text = readFileSync(logPath, 'utf8');
      expect(text).toContain('source=bootstrap.import code=ERR_MODULE_NOT_FOUND');
      expect(text).toContain('source=startup Error: sync startup boom');
      expect(text).toContain('source=startup Error: startup boom');
    } finally {
      guard.uninstall();
    }
  });

  it('holds Electron ready until delayed main.js import and synchronous pre-ready setup complete', async (ctx) => {
    const pcAppRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const require = createRequire(import.meta.url);
    let electronBin: string | null = null;
    try {
      const resolved: unknown = require('electron');
      if (typeof resolved === 'string' && resolved.length > 0 && existsSync(resolved)) {
        electronBin = resolved;
      }
    } catch {
      electronBin = null;
    }
    if (!electronBin) {
      ctx.skip();
      return;
    }
    // Never invoke npm's Windows .cmd/.bat shim via spawn/spawnSync without a shell (CVE-2024-27980 EINVAL).
    expect(electronBin.toLowerCase()).not.toMatch(/\.(cmd|bat)$/);

    const transpile = (relPath: string): string => {
      const source = readFileSync(path.join(pcAppRoot, relPath), 'utf8');
      return ts.transpileModule(source, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.ES2022,
          esModuleInterop: true,
        },
        fileName: path.basename(relPath),
      }).outputText;
    };

    const bootstrapCode = transpile('src/bootstrap.ts');
    const guardCode = transpile('src/main-process-guard.ts');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    // 1. Delayed main.js dynamic import (150ms): top-level await in bootstrap.ts must hold `ready`.
    const delayedDir = makeTempDir('imcodes-electron-delayed-');
    const delayedUserData = path.join(delayedDir, 'userData');
    writeFileSync(path.join(delayedDir, 'package.json'), JSON.stringify({ name: 'delayed-fixture', type: 'module', main: './bootstrap.js' }));
    writeFileSync(path.join(delayedDir, 'bootstrap.js'), bootstrapCode);
    writeFileSync(path.join(delayedDir, 'main-process-guard.js'), guardCode);
    writeFileSync(
      path.join(delayedDir, 'main.js'),
      [
        'import { app, protocol } from "electron";',
        'await new Promise((r) => setTimeout(r, 150));',
        'export async function startPcApp() {',
        '  const readyBefore = app.isReady();',
        '  protocol.registerSchemesAsPrivileged([{ scheme: "imcodes-test", privileges: { standard: true, secure: true } }]);',
        '  console.log("START_READY=" + readyBefore);',
        '  console.log("REGISTER_OK=true");',
        '  await app.whenReady();',
        '  console.log("READY_OK=" + app.isReady());',
        '  app.exit(readyBefore === false ? 0 : 2);',
        '}',
      ].join('\n'),
    );

    const delayedRes = spawnSync(electronBin, ['--headless', `--user-data-dir=${delayedUserData}`, delayedDir], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(delayedRes.error).toBeUndefined();
    expect(delayedRes.status).toBe(0);
    expect(delayedRes.stdout).toContain('START_READY=false');
    expect(delayedRes.stdout).toContain('REGISTER_OK=true');
    expect(delayedRes.stdout).toContain('READY_OK=true');

    // 2. Broken main.js import: crash guard must log source=bootstrap.import without exiting/crashing.
    const brokenDir = makeTempDir('imcodes-electron-broken-');
    const brokenUserData = path.join(brokenDir, 'userData');
    writeFileSync(path.join(brokenDir, 'package.json'), JSON.stringify({ name: 'broken-fixture', type: 'module', main: './bootstrap.js' }));
    writeFileSync(path.join(brokenDir, 'bootstrap.js'), bootstrapCode);
    writeFileSync(path.join(brokenDir, 'main-process-guard.js'), guardCode);
    writeFileSync(path.join(brokenDir, 'main.js'), 'import "./does-not-exist.js";\nexport async function startPcApp() {}\n');

    const stderrText = await new Promise<string>((resolve, reject) => {
      const child = spawn(electronBin, ['--headless', `--user-data-dir=${brokenUserData}`, brokenDir], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      let done = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const settle = () => {
          if (forceKillTimer) clearTimeout(forceKillTimer);
          if (err) reject(err);
          else resolve(stderr);
        };
        if (child.exitCode !== null || child.signalCode !== null) {
          settle();
          return;
        }
        child.once('close', settle);
        child.kill('SIGTERM');
        forceKillTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
          }
        }, 2_000);
      };
      const timer = setTimeout(() => finish(new Error(`Timed out waiting for bootstrap.import log; stderr=${stderr}`)), 10_000);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
        if (stderr.includes('source=bootstrap.import')) {
          finish();
        }
      });
      child.once('error', (err) => finish(err));
      child.once('exit', (code) => {
        if (!done) {
          finish(new Error(`Electron exited prematurely with code=${code}; stderr=${stderr}`));
        }
      });
    });

    expect(stderrText).toContain('source=bootstrap.import code=ERR_MODULE_NOT_FOUND');
    const brokenLog = readFileSync(path.join(brokenUserData, 'pc-app-crash-guard.log'), 'utf8');
    expect(brokenLog).toContain('source=bootstrap.import code=ERR_MODULE_NOT_FOUND');
  }, 30_000);
});
